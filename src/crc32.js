const CRC32_POLYNOMIAL = 0xedb88320

const nextCrc = (crc) => ((crc & 1) === 1 ? CRC32_POLYNOMIAL ^ (crc >>> 1) : crc >>> 1)

const entryFor = (index) => {
  let crc = index
  for (let bit = 0; bit < 8; bit++) crc = nextCrc(crc)
  return crc
}

const CRC32_TABLE = Uint32Array.from({ length: 256 }, (_, index) => entryFor(index))

const crc32Update = (crc, bytes) => {
  let value = (crc ^ 0xffffffff) >>> 0
  for (let index = 0; index < bytes.length; index++) {
    value = CRC32_TABLE[(value ^ bytes[index]) & 0xff] ^ (value >>> 8)
  }
  return (value ^ 0xffffffff) >>> 0
}

const crc32 = (bytes) => crc32Update(0, bytes)

const crc32Hex = (crc) => (crc >>> 0).toString(16).padStart(8, '0')

module.exports = { crc32, crc32Hex, crc32Update }