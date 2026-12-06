/**
 * CRC-16/CCITT-FALSE (poly 0x1021, init 0xFFFF, no reflect, xorout 0x0000).
 * Shared by Host and Browser protocol codecs.
 */

const CRC16_TABLE = (() => {
  const table = new Uint16Array(256)
  for (let i = 0; i < 256; i++) {
    let crc = i << 8
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc & 0x8000) !== 0 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff
    }
    table[i] = crc
  }
  return table
})()

/**
 * Compute CRC-16/CCITT-FALSE over a byte view.
 * @param {Uint8Array} bytes
 * @returns {number} unsigned 16-bit integer
 */
export function crc16CcittFalse(bytes) {
  let crc = 0xffff
  for (let i = 0; i < bytes.length; i++) {
    crc = ((crc << 8) & 0xffff) ^ CRC16_TABLE[((crc >>> 8) ^ bytes[i]) & 0xff]
  }
  return crc
}
