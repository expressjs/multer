var is = require('type-is')
var AsyncResource = require('async_hooks').AsyncResource
var Busboy = require('busboy')
var appendField = require('append-field')

var Counter = require('./counter')
var MulterError = require('./multer-error')
var FileAppender = require('./file-appender')
var removeUploadedFiles = require('./remove-uploaded-files')
var validateLimits = require('./validate-limits')

// busboy's own default for limits.fieldSize. fileSize and parts default to
// Infinity, but this one is finite, so the "max allowed" adjustment below has
// to be made even when the caller passed no limits at all.
var DEFAULT_FIELD_SIZE = 1024 * 1024

// append-field only builds nested objects and arrays when the whole field
// name is a bracket path such as `a[b][3]`. A name it cannot parse that way
// (e.g. `a[b][c]suffix`, `a[[[[`, `[a][b]`) is stored as one literal key, so
// it has no nesting depth and no array index for the limits below to bound.
// A bracket inside a key is part of that key too: `a[[6]` sets the key `[6`
// on `a`, one level deep, and builds no array. Parse the name the same way
// append-field does and report the depth and array indexes it will create,
// or null when the name is a literal key.
function parseFieldPath (fieldname) {
  var firstKey = /^[^[]+/.exec(fieldname)
  if (!firstKey) return null

  var pos = firstKey[0].length
  var depth = 0
  var indexes = []

  while (pos < fieldname.length) {
    if (fieldname[pos] === '[' && fieldname[pos + 1] === ']') {
      // A trailing `[]` appends to an array; anywhere else append-field
      // gives up on the path and stores the whole name as a literal key.
      if (pos + 2 !== fieldname.length) return null
      depth++
      pos += 2
      continue
    }

    var match = /^\[([^\]]+)\]/.exec(fieldname.slice(pos))
    if (!match) return null

    depth++
    if (/^\d+$/.test(match[1])) indexes.push(Number(match[1]))
    pos += match[0].length
  }

  return { depth: depth, indexes: indexes }
}

function drainStream (stream) {
  stream.on('readable', () => {
    while (stream.read() !== null) {}
  })
}

// The WHATWG HTML spec requires user agents to escape the bytes 0x0A (LF),
// 0x0D (CR) and 0x22 (") as %0A, %0D and %22 when serialising field names and
// filenames in a multipart/form-data body. Busboy leaves them escaped, so we
// reverse exactly those three sequences here to recover the original name.
// Only these are decoded on purpose: a bare `%` is never escaped by the spec,
// so a full decodeURIComponent would corrupt legitimate names like `50%.pdf`.
// https://html.spec.whatwg.org/multipage/form-control-infrastructure.html#multipart-form-data
function decodeFormDataName (str) {
  return str.replace(/%0A|%0D|%22/gi, function (match) {
    switch (match.toUpperCase()) {
      case '%0A': return '\n'
      case '%0D': return '\r'
      default: return '"'
    }
  })
}

// By default the request is piped into busboy. Environments that have already
// consumed the request body (e.g. Google Cloud Functions, which exposes it as
// `req.rawBody`) can provide a `streamHandler` that feeds busboy instead.
function defaultStreamHandler (req, busboy) {
  req.pipe(busboy)
}

function makeMiddleware (setup) {
  return function multerMiddleware (req, res, next) {
    // Preserve the caller's async context (AsyncLocalStorage, CLS) across the
    // busboy stream events that eventually call next(). runInAsyncScope exists
    // since Node 9 and passes arguments through on every version, unlike the
    // static AsyncResource.bind, which drops them on Node 14.
    var resource = new AsyncResource('multer')
    var originalNext = next
    next = function (err) {
      resource.runInAsyncScope(originalNext, null, err)
    }

    if (!is(req, ['multipart'])) return next()

    var options = setup()

    var limits = options.limits

    // limits can be a function of the request, evaluated once per request
    if (typeof limits === 'function') {
      try {
        limits = limits(req)
        if (limits) validateLimits(limits)
      } catch (err) {
        return next(err)
      }
    }

    var busboyLimits = {}
    var key

    for (key in limits) {
      busboyLimits[key] = limits[key]
    }

    // busboy fires 'limit' when the file size reaches limits.fileSize, fires
    // 'partsLimit' when the part count reaches limits.parts, and marks a field
    // value truncated when it reaches limits.fieldSize. Multer treats all three
    // as "max allowed", so pass one more to busboy and let it report only once
    // the limit is actually exceeded. fieldSize is adjusted even when the
    // caller set no limits, because busboy defaults it to a finite 1MB.
    var fieldSize = limits && typeof limits.fieldSize === 'number'
      ? limits.fieldSize
      : DEFAULT_FIELD_SIZE

    if (isFinite(fieldSize)) {
      busboyLimits.fieldSize = fieldSize + 1
    }

    if (limits && typeof limits.fileSize === 'number' && isFinite(limits.fileSize)) {
      busboyLimits.fileSize = limits.fileSize + 1
    }

    if (limits && typeof limits.parts === 'number' && isFinite(limits.parts)) {
      busboyLimits.parts = limits.parts + 1
    }

    var storage = options.storage
    var fileFilter = options.fileFilter
    var fileStrategy = options.fileStrategy
    var preservePath = options.preservePath
    var defParamCharset = options.defParamCharset
    var defCharset = options.defCharset
    var highWaterMark = options.highWaterMark
    var fileHwm = options.fileHwm
    var streamHandler = options.streamHandler || defaultStreamHandler

    req.body = Object.create(null)

    var busboy
    var appender = null
    var isDone = false
    var readFinished = false
    var errorOccured = false
    var abortCleanupDone = false
    var abortRemovedFiles = new Set()
    var pendingWrites = new Counter()
    var uploadedFiles = []
    var pendingFiles = []

    function done (err) {
      var called = false
      function onFinished () {
        if (called) return
        called = true
        next(err)
      }

      if (isDone) return
      isDone = true
      if (busboy) {
        req.unpipe(busboy)
        setImmediate(() => {
          busboy.removeAllListeners()
          // Keep an error listener so a late busboy error after teardown cannot
          // crash the process; the request has already finished.
          busboy.on('error', function () {})
        })
      }
      drainStream(req)
      req.resume()

      // - if responding with an error, drain request body before calling
      //     next(err) -- avoids EPIPE on the client (server closing connection
      //     while the client is still sending the request body)
      // - also listen for 'close' so we don't hang when the client aborts (stream may never 'end')
      // - skip waiting if the stream is already destroyed (e.g. client aborted)
      if (err && req.readable && !req.destroyed) {
        req.once('end', onFinished)
        req.once('error', onFinished)
        req.once('close', onFinished)
        return
      }
      next(err)
    }

    function indicateDone () {
      if (readFinished && pendingWrites.isZero() && !errorOccured) done()
    }

    function abortWithError (uploadError, skipPendingWait) {
      if (errorOccured) return
      errorOccured = true

      function finishAbort () {
        // Mark that the abort cleanup has committed its removal list. A file
        // whose engine completes after this point was not in that list, so the
        // completion callback must remove it directly (see _handleFile).
        abortCleanupDone = true

        function remove (file, cb) {
          storage._removeFile(req, file, cb)
        }

        var pendingToRemove = pendingFiles.filter(function (f) { return f.path })
        pendingToRemove.forEach(function (f) { abortRemovedFiles.add(f) })

        var filesToRemove = uploadedFiles.concat(pendingToRemove)
        pendingFiles = []

        removeUploadedFiles(filesToRemove, remove, function (err, storageErrors) {
          if (err) return done(err)

          uploadError.storageErrors = storageErrors
          done(uploadError)
        })
      }

      if (skipPendingWait) {
        finishAbort()
      } else {
        pendingWrites.onceZero(finishAbort)
      }
    }

    function abortWithCode (code, optionalField, optionalFilename) {
      abortWithError(new MulterError(code, optionalField, optionalFilename))
    }

    function handleRequestFailure (err) {
      if (isDone) return
      if (busboy) {
        req.unpipe(busboy)
        busboy.destroy(err)
      }
      abortWithError(err, true)
    }

    req.on('error', function (err) {
      handleRequestFailure(err || new Error('Request error'))
    })

    req.on('aborted', function () {
      handleRequestFailure(new Error('Request aborted'))
    })

    req.on('close', function () {
      if (req.readableEnded) return
      handleRequestFailure(new Error('Request closed'))
    })

    try {
      busboy = Busboy({
        headers: req.headers,
        limits: busboyLimits,
        preservePath: preservePath,
        defParamCharset: defParamCharset,
        defCharset: defCharset,
        highWaterMark: highWaterMark,
        fileHwm: fileHwm
      })
    } catch (err) {
      return next(err)
    }

    appender = new FileAppender(fileStrategy, req)

    // handle text field data
    busboy.on('field', function (fieldname, value, { nameTruncated, valueTruncated }) {
      if (fieldname == null) return abortWithCode('MISSING_FIELD_NAME')

      // fieldNameSize limits the name as it arrived, so keep the raw form for
      // that check before the escapes are reversed.
      var rawFieldname = fieldname
      fieldname = decodeFormDataName(fieldname)

      if (nameTruncated) return abortWithCode('LIMIT_FIELD_KEY')
      if (valueTruncated) return abortWithCode('LIMIT_FIELD_VALUE', fieldname)

      // Work around bug in Busboy (https://github.com/mscdex/busboy/issues/6)
      if (limits && Object.prototype.hasOwnProperty.call(limits, 'fieldNameSize')) {
        if (rawFieldname.length > limits.fieldNameSize) return abortWithCode('LIMIT_FIELD_KEY')
      }

      var hasNestingLimit = limits && Object.prototype.hasOwnProperty.call(limits, 'fieldNestingDepth')
      var hasArrayIndexLimit = limits && Object.prototype.hasOwnProperty.call(limits, 'fieldArrayIndexLimit')

      if (hasNestingLimit || hasArrayIndexLimit) {
        var fieldPath = parseFieldPath(fieldname)

        if (fieldPath && hasNestingLimit && fieldPath.depth > limits.fieldNestingDepth) {
          return abortWithCode('LIMIT_FIELD_NESTING', fieldname)
        }

        if (fieldPath && hasArrayIndexLimit && fieldPath.indexes.some(function (index) {
          return index > limits.fieldArrayIndexLimit
        })) {
          return abortWithCode('LIMIT_FIELD_ARRAY_INDEX', fieldname)
        }
      }

      try {
        appendField(req.body, fieldname, value)
      } catch {
        return abortWithCode('INVALID_FIELD_NAME', fieldname)
      }
    })

    // handle files
    busboy.on('file', function (fieldname, fileStream, { filename, encoding, mimeType }) {
      var pendingWritesIncremented = false
      var aborting = false
      var accepted = false
      var fileSizeLimitReached = false

      // Reverse the WHATWG escapes once, before anything can build an error
      // about this file, so err.filename and file.originalname are the same
      // string. busboy reports filename as undefined for a part that carries
      // no file, and such a part never reaches an error that names a file.
      var originalname = filename && decodeFormDataName(filename)

      function decrementPendingWrites () {
        if (!pendingWritesIncremented) return
        pendingWritesIncremented = false
        pendingWrites.decrement()
      }

      fileStream.on('error', function (err) {
        decrementPendingWrites()
        abortWithError(err)
      })

      // Register 'limit' synchronously so an async fileFilter can't miss it.
      // Only abort once the file has been accepted.
      fileStream.on('limit', function () {
        fileSizeLimitReached = true
        if (accepted) {
          aborting = true
          abortWithCode('LIMIT_FILE_SIZE', fieldname, originalname)
        }
      })

      if (fieldname == null) return abortWithCode('MISSING_FIELD_NAME')

      // fieldNameSize limits the name as it arrived, so keep the raw form for
      // that check before the escapes are reversed.
      var rawFieldname = fieldname
      fieldname = decodeFormDataName(fieldname)

      // don't attach to the files object, if there is no file
      if (!filename) return fileStream.resume()

      // Work around bug in Busboy (https://github.com/mscdex/busboy/issues/6)
      if (limits && Object.prototype.hasOwnProperty.call(limits, 'fieldNameSize')) {
        if (rawFieldname.length > limits.fieldNameSize) return abortWithCode('LIMIT_FIELD_KEY')
      }

      var file = {
        fieldname: fieldname,
        originalname: originalname,
        encoding: encoding,
        mimetype: mimeType
      }

      var placeholder = appender.insertPlaceholder(file)

      fileFilter(req, file, function (err, includeFile) {
        if (errorOccured) {
          appender.removePlaceholder(placeholder)
          return fileStream.resume()
        }

        if (err) {
          appender.removePlaceholder(placeholder)
          return abortWithError(err)
        }

        if (!includeFile) {
          appender.removePlaceholder(placeholder)
          return fileStream.resume()
        }

        // 'limit' may have fired while an async fileFilter was pending.
        if (fileSizeLimitReached) {
          appender.removePlaceholder(placeholder)
          return abortWithCode('LIMIT_FILE_SIZE', fieldname, originalname)
        }

        accepted = true
        pendingWritesIncremented = true
        pendingWrites.increment()

        Object.defineProperty(file, 'stream', {
          configurable: true,
          enumerable: false,
          value: fileStream
        })

        pendingFiles.push(file)

        storage._handleFile(req, file, function (err, info) {
          var idx = pendingFiles.indexOf(file)
          if (idx !== -1) pendingFiles.splice(idx, 1)

          if (aborting) {
            appender.removePlaceholder(placeholder)
            // On error the engine stored nothing and the file has no path, so
            // there is nothing to clean up; only record a successfully stored
            // file for the abort cleanup list.
            if (!err) uploadedFiles.push({ ...file, ...info })
            return decrementPendingWrites()
          }

          if (err) {
            appender.removePlaceholder(placeholder)
            decrementPendingWrites()
            return abortWithError(err)
          }

          var fileInfo = { ...file, ...info }

          // If the abort cleanup already ran while the engine was still
          // naming/writing this file, finishAbort has drained uploadedFiles and
          // will not run again, so pushing here would orphan the file. Remove it
          // directly (this also covers engines slower than the abort: multer-s3,
          // GridFS, async filename). While the abort is still waiting on pending
          // writes, fall through so finishAbort cleans it and keeps storageErrors.
          if (abortCleanupDone) {
            // finishAbort already removed this file if it had a path when the
            // abort ran; removing again could double-clean an engine that does
            // not support it. Just settle the bookkeeping in that case.
            if (abortRemovedFiles.has(file)) {
              appender.removePlaceholder(placeholder)
              decrementPendingWrites()
              return
            }

            return storage._removeFile(req, fileInfo, function () {
              appender.removePlaceholder(placeholder)
              decrementPendingWrites()
            })
          }

          appender.replacePlaceholder(placeholder, fileInfo)
          uploadedFiles.push(fileInfo)
          decrementPendingWrites()
          indicateDone()
        })
      })
    })

    busboy.on('error', function (err) { abortWithError(err) })
    busboy.on('partsLimit', function () { abortWithCode('LIMIT_PART_COUNT') })
    busboy.on('filesLimit', function () { abortWithCode('LIMIT_FILE_COUNT') })
    busboy.on('fieldsLimit', function () { abortWithCode('LIMIT_FIELD_COUNT') })
    busboy.on('close', function () {
      readFinished = true
      indicateDone()
    })

    streamHandler(req, busboy)
  }
}

module.exports = makeMiddleware
