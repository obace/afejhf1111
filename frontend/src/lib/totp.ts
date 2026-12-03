/**
 * Pure TypeScript RFC 6238 TOTP generator (HMAC-SHA1, 6 digits, 30s period).
 * Synchronous so UI renders 6-digit MFA codes immediately with zero flicker.
 */

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function normalizeBase32(input: string): string {
  return input.trim().replace(/\s+/g, '').replace(/=+$/g, '').toUpperCase();
}

export function isValidBase32(input: string): boolean {
  const clean = normalizeBase32(input);
  return clean.length >= 16 && /^[A-Z2-7]+$/.test(clean);
}

function decodeBase32(input: string): Uint8Array {
  const clean = normalizeBase32(input);
  if (!clean || !/^[A-Z2-7]+$/.test(clean)) {
    throw new Error('无效的 Base32 MFA 密钥种子');
  }
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (let i = 0; i < clean.length; i++) {
    const idx = BASE32_ALPHABET.indexOf(clean[i]);
    if (idx === -1) throw new Error('无效的 Base32 MFA 密钥种子');
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return new Uint8Array(out);
}

function rotl(n: number, s: number): number {
  return ((n << s) | (n >>> (32 - s))) >>> 0;
}

function sha1(data: Uint8Array): Uint8Array {
  const len = data.length;
  const bitLen = len * 8;
  const paddedLen = Math.ceil((len + 9) / 64) * 64;
  const buf = new Uint8Array(paddedLen);
  buf.set(data);
  buf[len] = 0x80;
  const view = new DataView(buf.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  let h0 = 0x67452301;
  let h1 = 0xefcdab89;
  let h2 = 0x98badcfe;
  let h3 = 0x10325476;
  let h4 = 0xc3d2e1f0;

  const w = new Uint32Array(80);
  for (let i = 0; i < paddedLen; i += 64) {
    for (let j = 0; j < 16; j++) {
      w[j] = view.getUint32(i + j * 4, false);
    }
    for (let j = 16; j < 80; j++) {
      w[j] = rotl(w[j - 3] ^ w[j - 8] ^ w[j - 14] ^ w[j - 16], 1);
    }
    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    for (let j = 0; j < 80; j++) {
      let f: number;
      let k: number;
      if (j < 20) {
        f = (b & c) | (~b & d);
        k = 0x5a827999;
      } else if (j < 40) {
        f = b ^ c ^ d;
        k = 0x6ed9eba1;
      } else if (j < 60) {
        f = (b & c) | (b & d) | (c & d);
        k = 0x8f1bbcdc;
      } else {
        f = b ^ c ^ d;
        k = 0xca62c1d6;
      }
      const temp = (rotl(a, 5) + f + e + k + w[j]) >>> 0;
      e = d;
      d = c;
      c = rotl(b, 30);
      b = a;
      a = temp;
    }
    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
  }

  const out = new Uint8Array(20);
  const ov = new DataView(out.buffer);
  ov.setUint32(0, h0, false);
  ov.setUint32(4, h1, false);
  ov.setUint32(8, h2, false);
  ov.setUint32(12, h3, false);
  ov.setUint32(16, h4, false);
  return out;
}

function hmacSha1(key: Uint8Array, message: Uint8Array): Uint8Array {
  const blockSize = 64;
  const k = key.length > blockSize ? sha1(key) : key;
  const oPad = new Uint8Array(blockSize);
  const iPad = new Uint8Array(blockSize);
  oPad.fill(0x5c);
  iPad.fill(0x36);
  for (let i = 0; i < k.length; i++) {
    oPad[i] ^= k[i];
    iPad[i] ^= k[i];
  }
  const inner = new Uint8Array(blockSize + message.length);
  inner.set(iPad);
  inner.set(message, blockSize);
  const innerHash = sha1(inner);

  const outer = new Uint8Array(blockSize + 20);
  outer.set(oPad);
  outer.set(innerHash, blockSize);
  return sha1(outer);
}

export function generateTotp(
  secretBase32: string,
  nowMs = Date.now(),
  stepSeconds = 30,
  digits = 6,
): { code: string; remainingSeconds: number } {
  const key = decodeBase32(secretBase32);
  const epochSec = Math.floor(nowMs / 1000);
  const counter = Math.floor(epochSec / stepSeconds);
  const remainingSeconds = stepSeconds - (epochSec % stepSeconds);

  const msg = new Uint8Array(8);
  const mv = new DataView(msg.buffer);
  mv.setUint32(0, Math.floor(counter / 0x100000000), false);
  mv.setUint32(4, counter >>> 0, false);

  const digest = hmacSha1(key, msg);
  const offset = digest[digest.length - 1] & 0x0f;
  const binary =
    ((digest[offset] & 0x7f) << 24) |
    ((digest[offset + 1] & 0xff) << 16) |
    ((digest[offset + 2] & 0xff) << 8) |
    (digest[offset + 3] & 0xff);
  const code = String(binary % 10 ** digits).padStart(digits, '0');
  return { code, remainingSeconds };
}
