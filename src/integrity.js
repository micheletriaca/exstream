const _ = require('./utils.js')
const { ExstreamError } = require('./exstream.js')
const { runtime } = require('./runtime.js')
const { kAbort } = require('./stream-control.js')
const { crc32Hex, crc32Update } = require('./crc32.js')

const LF = 0x0a

const objectOptions = (options, name) => {
  if (options === null || options === void 0) return {}
  if (typeof options !== 'object' || Array.isArray(options)) {
    throw Error(`${name} options must be an object`)
  }
  return options
}

const normalizeEncoding = (encoding, name) => {
  if (typeof encoding !== 'string' || encoding.length === 0) {
    throw Error(`${name} encoding must be a non-empty string`)
  }
  return encoding
}

const normalizeAlgorithm = (algorithm, name) => {
  if (algorithm === 'crc32') return algorithm
  throw Error(`${name} algorithm must be crc32`)
}

const asLimit = (value, name) => {
  if (value === void 0 || value === Infinity) return Infinity
  const number = Number(value)
  if (!Number.isInteger(number) || number <= 0) {
    throw Error(`${name} must be a positive integer or Infinity`)
  }
  return number
}

const failBranch = (result, push, reason, stage, input) => {
  const error = new ExstreamError(reason, input, { origin: 'operator', stage })
  try {
    push(error)
  } finally {
    result[kAbort](error)
  }
}

const normalizeSealOptions = (options) => {
  options = objectOptions(options, 'seal')
  options = {
    algorithm: 'crc32',
    encoding: 'utf8',
    ...options,
  }
  normalizeAlgorithm(options.algorithm, 'seal')
  normalizeEncoding(options.encoding, 'seal')
  if (typeof options.trailer !== 'function') {
    throw Error('seal trailer must be a function')
  }
  return options
}

const seal = (options, source) => {
  options = normalizeSealOptions(options)
  const state = { bytes: 0, chunks: 0, value: 0 }
  let result
  result = source.consumeSync((error, value, push) => {
    if (error) {
      push(error)
      return
    }
    if (value === _.nil) {
      let trailer
      try {
        trailer = options.trailer({
          bytes: state.bytes,
          chunks: state.chunks,
          value: state.value,
          hex: crc32Hex(state.value),
        })
      } catch (reason) {
        failBranch(result, push, reason, 'seal')
        return
      }
      if (trailer !== void 0) push(null, trailer)
      push(null, _.nil)
      return
    }
    try {
      const bytes = runtime.asBytes(value, options.encoding)
      state.bytes += bytes.length
      state.chunks += 1
      state.value = crc32Update(state.value, bytes)
    } catch (reason) {
      failBranch(result, push, reason, 'seal', value)
      return
    }
    push(null, value)
  })
  return result
}

const defaultLineTooLong = (maxLineBytes) => (line) =>
  Object.assign(new RangeError(`holdback line ${line} exceeds maxLineBytes (${maxLineBytes})`), {
    code: 'EXSTREAM_HOLDBACK_LINE_TOO_LONG',
    line,
    maxLineBytes,
  })

const normalizeHoldbackOptions = (options) => {
  options = objectOptions(options, 'holdback')
  options = {
    algorithm: 'crc32',
    encoding: 'utf8',
    maxLineBytes: Infinity,
    ...options,
  }
  normalizeAlgorithm(options.algorithm, 'holdback')
  normalizeEncoding(options.encoding, 'holdback')
  options.maxLineBytes = asLimit(options.maxLineBytes, 'holdback maxLineBytes')
  if (options.lineTooLong !== void 0 && typeof options.lineTooLong !== 'function') {
    throw Error('holdback lineTooLong must be a function')
  }
  if (options.onTrailer !== void 0 && typeof options.onTrailer !== 'function') {
    throw Error('holdback onTrailer must be a function')
  }
  if (options.lineTooLong === void 0) {
    options.lineTooLong = defaultLineTooLong(options.maxLineBytes)
  }
  if (options.onTrailer === void 0) options.onTrailer = () => {}
  return options
}

const concatBytes = (left, right) => runtime.concatBytes([left, right], left.length + right.length)

const assertLineBounds = (state, length, limits) => {
  if (length > limits.maxLineBytes) throw limits.lineTooLong(state.line + 1)
}

const completeLine = (state, segment, limits) => {
  assertLineBounds(state, state.partial.length + segment.length, limits)
  const line = concatBytes(state.partial, segment)
  state.partial = new Uint8Array(0)
  state.line += 1
  if (state.pendingLine !== null) state.crc = crc32Update(state.crc, state.pendingLine)
  state.pendingLine = line
}

const appendPartial = (state, tail, limits) => {
  if (tail.length === 0) return
  assertLineBounds(state, state.partial.length + tail.length, limits)
  state.partial = concatBytes(state.partial, tail)
}

const processChunk = (state, chunk, limits) => {
  let position = 0
  while (position < chunk.length) {
    const newline = runtime.indexOfByte(chunk, LF, position)
    if (newline === -1) break
    completeLine(state, chunk.subarray(position, newline + 1), limits)
    position = newline + 1
  }
  appendPartial(state, chunk.subarray(position), limits)
}

const flushTrailer = (state) => {
  if (state.partial.length === 0) return state.pendingLine ?? new Uint8Array(0)
  if (state.pendingLine !== null) state.crc = crc32Update(state.crc, state.pendingLine)
  const trailer = state.partial
  state.partial = new Uint8Array(0)
  state.pendingLine = null
  return trailer
}

const holdback = (options, source) => {
  options = normalizeHoldbackOptions(options)
  const state = {
    crc: 0,
    line: 0,
    partial: new Uint8Array(0),
    pendingLine: null,
  }
  const limits = {
    maxLineBytes: options.maxLineBytes,
    lineTooLong: options.lineTooLong,
  }
  let result
  result = source.consumeSync((error, value, push) => {
    if (error) {
      push(error)
      return
    }
    if (value === _.nil) {
      try {
        const trailer = flushTrailer(state)
        options.onTrailer({
          bytes: trailer,
          value: state.crc,
          hex: crc32Hex(state.crc),
        })
      } catch (reason) {
        failBranch(result, push, reason, 'holdback')
        return
      }
      push(null, _.nil)
      return
    }
    try {
      const bytes = runtime.asBytes(value, options.encoding)
      processChunk(state, bytes, limits)
    } catch (reason) {
      failBranch(result, push, reason, 'holdback', value)
      return
    }
    push(null, value)
  })
  return result
}

module.exports = { holdback, seal }