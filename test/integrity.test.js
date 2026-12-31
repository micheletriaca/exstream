const _ = require('../src/index.js')
const { crc32, crc32Hex, crc32Update } = require('../src/crc32.js')

const encoder = new TextEncoder()
const decoder = new TextDecoder()

const bytesOf = (text) => encoder.encode(text)
const crcOf = (text) => crc32Hex(crc32(bytesOf(text)))

const reusedBufferSource = (chunks, shared) => {
  const state = { index: 0 }
  return {
    [Symbol.asyncIterator]() {
      return {
        next: () => {
          const bytes = chunks[state.index]
          if (bytes === void 0) return Promise.resolve({ done: true, value: void 0 })
          state.index += 1
          shared.set(bytes)
          return Promise.resolve({ done: false, value: shared.subarray(0, bytes.length) })
        },
      }
    },
  }
}

test('crc32 matches the standard check value and incremental updates', () => {
  expect(crc32(bytesOf('123456789'))).toBe(0xcbf43926)
  expect(crc32Hex(0xcbf43926)).toBe('cbf43926')
  expect(crc32Hex(0)).toBe('00000000')

  let value = 0
  for (const byte of bytesOf('123456789')) value = crc32Update(value, Uint8Array.of(byte))
  expect(value).toBe(crc32(bytesOf('123456789')))
})

test('seal hashes strings and byte chunks, then appends the computed trailer', async () => {
  const stats = []
  const chunks = ['first\n', bytesOf('second\n')]
  const result = await _(chunks)
    .seal({
      trailer: (current) => {
        stats.push(current)
        return `footer:${current.hex}\n`
      },
    })
    .toArray()

  expect(result).toEqual(['first\n', chunks[1], `footer:${crcOf('first\nsecond\n')}\n`])
  expect(stats).toEqual([
    {
      bytes: bytesOf('first\nsecond\n').length,
      chunks: 2,
      value: crc32(bytesOf('first\nsecond\n')),
      hex: crcOf('first\nsecond\n'),
    },
  ])
})

test('seal supports empty streams and omitted trailers', async () => {
  let emptyStats
  expect(
    await _([])
      .seal({
        trailer: (stats) => {
          emptyStats = stats
          return 'end'
        },
      })
      .toArray(),
  ).toEqual(['end'])
  expect(emptyStats).toEqual({ bytes: 0, chunks: 0, value: 0, hex: '00000000' })
  expect(
    await _(['a'])
      .seal({ trailer: () => undefined })
      .toArray(),
  ).toEqual(['a'])
})

test('seal hashes strings using the requested encoding', async () => {
  const chunk = '€'
  const encoded = Buffer.from(chunk, 'utf16le')
  const result = await _(chunk)
    .seal({
      encoding: 'utf16le',
      trailer: ({ hex }) => hex,
    })
    .toArray()
  expect(result).toEqual([chunk, crc32Hex(crc32(encoded))])
})

test('seal preserves record contexts and validates options', async () => {
  const contexts = []
  const values = await _(['a', 'b'])
    .withContext((value) => ({ label: value }))
    .seal({ trailer: () => 'end' })
    .map((value, context) => {
      contexts.push({ input: context.input, label: context.label, value })
      return value
    })
    .toArray()

  expect(values).toEqual(['a', 'b', 'end'])
  expect(contexts.slice(0, 2)).toEqual([
    { input: 'a', label: 'a', value: 'a' },
    { input: 'b', label: 'b', value: 'b' },
  ])
  expect(contexts[2].input).toBe('end')

  expect(() => _(['a']).seal()).toThrow('seal trailer must be a function')
  expect(() => _(['a']).seal({ trailer: 'no' })).toThrow('seal trailer must be a function')
  expect(() => _(['a']).seal({ algorithm: 'md5', trailer: () => 'x' })).toThrow(
    'seal algorithm must be crc32',
  )
  expect(() => _(['a']).seal({ encoding: '', trailer: () => 'x' })).toThrow(
    'seal encoding must be a non-empty string',
  )
  expect(() => _(['a']).seal([])).toThrow('seal options must be an object')
})

test('seal failures are fatal operator errors with provenance', async () => {
  const failure = Error('trailer failed')
  const seen = []
  const result = _(['a'])
    .seal({
      trailer: () => {
        throw failure
      },
    })
    .errors((error) => seen.push(error))
    .toArray()

  await expect(result).rejects.toBe(failure)
  expect(seen).toEqual([failure])
  expect(_.errorInfo(failure)).toMatchObject({ origin: 'operator', stage: 'seal' })

  const unhashable = []
  const invalid = _([42])
    .seal({ trailer: () => 'end' })
    .errors((error) => unhashable.push(error))
    .toArray()
  await expect(invalid).rejects.toBe(unhashable[0])
  expect(_.errorInfo(unhashable[0])).toMatchObject({ origin: 'operator', stage: 'seal' })
})

test('seal is available on reusable pipelines', async () => {
  const pipeline = _.pipeline().seal({ trailer: ({ hex }) => `#${hex}` })
  expect(await _(['a']).through(pipeline).toArray()).toEqual(['a', `#${crcOf('a')}`])
})

test('holdback hashes all but the final line and reports the trailer bytes', async () => {
  const observed = []
  const lines = ['row-one\n', 'row-two\n', 'footer-line\n']
  const result = await _(lines)
    .holdback({
      onTrailer: (trailer) => {
        observed.push(trailer)
      },
    })
    .toArray()

  expect(result).toEqual(lines)
  expect(observed).toHaveLength(1)
  expect(decoder.decode(observed[0].bytes)).toBe('footer-line\n')
  expect(observed[0].hex).toBe(crcOf('row-one\nrow-two\n'))
  expect(observed[0].value).toBe(crc32(bytesOf('row-one\nrow-two\n')))
})

test('holdback handles arbitrarily fragmented and string chunks', async () => {
  const text = 'row-one\nrow-two\nfooter-line\n'
  const observed = []
  const result = await _([...text])
    .holdback({
      onTrailer: (trailer) => observed.push(decoder.decode(trailer.bytes)),
    })
    .toArray()

  expect(result.join('')).toBe(text)
  expect(observed).toEqual(['footer-line\n'])
})

test('holdback accepts a final line without newline and empty streams', async () => {
  const observed = []
  const result = await _(['row-one\n', 'row-two\n', 'footer'])
    .holdback({
      onTrailer: (trailer) =>
        observed.push({ bytes: decoder.decode(trailer.bytes), hex: trailer.hex }),
    })
    .toArray()

  expect(result).toEqual(['row-one\n', 'row-two\n', 'footer'])
  expect(observed).toEqual([{ bytes: 'footer', hex: crcOf('row-one\nrow-two\n') }])

  const empty = []
  expect(
    await _([])
      .holdback({ onTrailer: (trailer) => empty.push(trailer) })
      .toArray(),
  ).toEqual([])
  expect(empty).toHaveLength(1)
  expect(empty[0].bytes).toEqual(new Uint8Array(0))
  expect(empty[0].hex).toBe('00000000')

  const onlyLine = []
  expect(
    await _(['only\n'])
      .holdback({ onTrailer: (trailer) => onlyLine.push(trailer) })
      .toArray(),
  ).toEqual(['only\n'])
  expect(decoder.decode(onlyLine[0].bytes)).toBe('only\n')
  expect(onlyLine[0].hex).toBe('00000000')
})

test('holdback returns original chunks unchanged and copies a reused source buffer', async () => {
  const chunks = [Buffer.from('a\n'), Buffer.from('b\n'), Buffer.from('end')]
  const output = await _(chunks)
    .holdback({ onTrailer: () => {} })
    .toArray()
  expect(output).toEqual(chunks)
  expect(output.every((chunk, index) => chunk === chunks[index])).toBe(true)

  const sharedBytes = chunks.map((chunk) => new Uint8Array(chunk))
  const shared = new Uint8Array(Math.max(...sharedBytes.map((bytes) => bytes.length)))
  const observed = {}
  const observedChunks = []
  await _(reusedBufferSource(sharedBytes, shared))
    .holdback({
      onTrailer: (trailer) => {
        observed.trailer = trailer
      },
    })
    .map((bytes) => {
      observedChunks.push(decoder.decode(bytes))
      return bytes
    })
    .toArray()

  expect(observedChunks.join('')).toBe('a\nb\nend')
  expect(decoder.decode(observed.trailer.bytes)).toBe('end')
  expect(observed.trailer.hex).toBe(crcOf('a\nb\n'))
})

test('holdback enforces maxLineBytes incrementally with located errors', async () => {
  const tooLongWithNewline = _(['123456\n']).holdback({ maxLineBytes: 5 }).toArray()
  await expect(tooLongWithNewline).rejects.toMatchObject({
    code: 'EXSTREAM_HOLDBACK_LINE_TOO_LONG',
    line: 1,
    maxLineBytes: 5,
  })

  const tooLongWithoutNewline = _(['12345', '6']).holdback({ maxLineBytes: 5 }).toArray()
  await expect(tooLongWithoutNewline).rejects.toMatchObject({
    code: 'EXSTREAM_HOLDBACK_LINE_TOO_LONG',
    line: 1,
  })

  const secondLine = _(['ok\n', '123456\n']).holdback({ maxLineBytes: 5 }).toArray()
  await expect(secondLine).rejects.toMatchObject({ line: 2 })

  expect(await _(['1234\n']).holdback({ maxLineBytes: 5 }).toArray()).toEqual(['1234\n'])
})

test('holdback maps line bound failures through a custom factory and validates options', async () => {
  const failure = Object.assign(Error('custom too long'), { code: 'CUSTOM_LINE' })
  const result = _(['123456\n'])
    .holdback({
      maxLineBytes: 5,
      lineTooLong: (line) => {
        failure.line = line
        return failure
      },
    })
    .toArray()

  await expect(result).rejects.toBe(failure)
  expect(_.errorInfo(failure)).toMatchObject({ origin: 'operator', stage: 'holdback' })

  expect(() => _(['a']).holdback({ maxLineBytes: 0 })).toThrow(
    'holdback maxLineBytes must be a positive integer or Infinity',
  )
  expect(() => _(['a']).holdback({ algorithm: 'md5' })).toThrow('holdback algorithm must be crc32')
  expect(() => _(['a']).holdback({ encoding: '' })).toThrow(
    'holdback encoding must be a non-empty string',
  )
  expect(() => _(['a']).holdback({ lineTooLong: true })).toThrow(
    'holdback lineTooLong must be a function',
  )
  expect(() => _(['a']).holdback({ onTrailer: true })).toThrow(
    'holdback onTrailer must be a function',
  )
  expect(() => _(['a']).holdback([])).toThrow('holdback options must be an object')
})

test('seal and holdback forward upstream errors without hashing them', async () => {
  const upstream = Error('upstream failure')
  const sealErrors = []
  const sealedValues = await _(['a', upstream, 'b'])
    .seal({ trailer: ({ hex }) => hex })
    .errors((error) => sealErrors.push(error))
    .toArray()

  expect(sealedValues).toEqual(['a', 'b', crcOf('ab')])
  expect(sealErrors).toEqual([upstream])

  const holdbackErrors = []
  const trailers = []
  const heldValues = await _(['a\n', upstream, 'b\n'])
    .holdback({ onTrailer: (trailer) => trailers.push(trailer) })
    .errors((error) => holdbackErrors.push(error))
    .toArray()

  expect(heldValues).toEqual(['a\n', 'b\n'])
  expect(holdbackErrors).toEqual([upstream])
  expect(trailers).toHaveLength(1)
  expect(decoder.decode(trailers[0].bytes)).toBe('b\n')
  expect(trailers[0].hex).toBe(crcOf('a\n'))
})

test('holdback trailer failures are fatal operator errors and preserve context', async () => {
  const failure = Error('invalid footer')
  const seen = []
  const failed = _(['a\n', 'footer\n'])
    .withContext((value) => ({ label: value }))
    .holdback({
      onTrailer: () => {
        throw failure
      },
    })
    .errors((error) => seen.push(error))
    .toArray()

  await expect(failed).rejects.toBe(failure)
  expect(seen).toEqual([failure])
  expect(_.errorInfo(failure)).toMatchObject({ origin: 'operator', stage: 'holdback' })

  const contexts = []
  await _(['a\n', 'b\n'])
    .withContext((value) => ({ label: value }))
    .holdback({ onTrailer: () => {} })
    .map((value, context) => {
      contexts.push({ input: context.input, label: context.label, value })
      return value
    })
    .toArray()
  expect(contexts).toEqual([
    { input: 'a\n', label: 'a\n', value: 'a\n' },
    { input: 'b\n', label: 'b\n', value: 'b\n' },
  ])
})

test('holdback is available on reusable pipelines', async () => {
  const observed = []
  const pipeline = _.pipeline().holdback({
    maxLineBytes: 1024,
    onTrailer: (trailer) => observed.push(decoder.decode(trailer.bytes)),
  })
  expect(await _(['a\n', 'b\n']).through(pipeline).toArray()).toEqual(['a\n', 'b\n'])
  expect(observed).toEqual(['b\n'])
})