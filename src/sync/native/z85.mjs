// @ts-check
// ZeroMQ Z85 (RFC 32). Each five characters represent one big-endian uint32.
const alphabet = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ.-:+=^!/*?&<>()[]{}@%$#";
const digits = new Uint8Array(256);
for (let i = 0; i < alphabet.length; i++) digits[alphabet.charCodeAt(i)] = i + 1;

/** @typedef {[byteLength: number, text: string]} PackedAsset */

/**
 * Zero-pad the last word and keep the original gzip byte length.
 * @param {Uint8Array} bytes
 * @returns {PackedAsset}
 */
export function encodeZ85(bytes) {
  const text = new Uint8Array(Math.ceil(bytes.length / 4) * 5);
  for (let i = 0, pos = 0; i < bytes.length; i += 4, pos += 5) {
    let word = 0;
    for (let j = 0; j < 4; j++) word = word * 256 + (bytes[i + j] ?? 0);
    for (let j = 4; j >= 0; j--) {
      text[pos + j] = alphabet.charCodeAt(word % 85);
      word = Math.floor(word / 85);
    }
  }
  return [bytes.length, new TextDecoder().decode(text)];
}

/**
 * @param {string} asset
 * @param {PackedAsset} packed
 */
export function decodeZ85(asset, [byteLength, text]) {
  if (text.length % 5 !== 0) throw new Error(`Invalid Z85 group length for ${asset}`);
  if (!Number.isSafeInteger(byteLength) || byteLength < 0 || Math.ceil(byteLength / 4) !== text.length / 5)
    throw new Error(`Invalid Z85 byte length for ${asset}`);

  const bytes = new Uint8Array(byteLength);
  let offset = 0;
  for (let i = 0; i < text.length;) {
    let word = 0;
    for (let j = 0; j < 5; j++) {
      const digit = digits[text.charCodeAt(i++)];
      if (!digit) throw new Error(`Invalid Z85 character for ${asset}`);
      word = word * 85 + digit - 1;
    }
    if (word > 0xffffffff) throw new Error(`Z85 word overflows uint32 for ${asset}`);
    for (let shift = 24; shift >= 0; shift -= 8) {
      const byte = (word >>> shift) & 255;
      if (offset < byteLength) bytes[offset++] = byte;
      else if (byte !== 0) throw new Error(`Nonzero Z85 padding for ${asset}`);
    }
  }
  return bytes;
}
