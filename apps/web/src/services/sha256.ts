import { CHUNK_SIZE } from "@klipdrop/protocol";

const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function rotr(value: number, bits: number): number {
  return (value >>> bits) | (value << (32 - bits));
}

/**
 * Incremental FIPS 180-4 SHA-256 hasher so multi-hundred-MB files can be hashed
 * in 64 KiB slices with constant ~1 KB RAM overhead.
 */
export class StreamingSha256 {
  private readonly state = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
    0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  private readonly buffer = new Uint8Array(64);
  private readonly words = new Uint32Array(64);
  private bufferLen = 0;
  private totalBytes = 0;

  update(chunk: Uint8Array): this {
    this.totalBytes += chunk.byteLength;
    let offset = 0;

    if (this.bufferLen > 0) {
      const needed = 64 - this.bufferLen;
      const copyLen = Math.min(needed, chunk.byteLength);
      this.buffer.set(chunk.subarray(0, copyLen), this.bufferLen);
      this.bufferLen += copyLen;
      offset += copyLen;

      if (this.bufferLen === 64) {
        this.compress(this.buffer, 0);
        this.bufferLen = 0;
      }
    }

    while (offset + 64 <= chunk.byteLength) {
      this.compress(chunk, offset);
      offset += 64;
    }

    if (offset < chunk.byteLength) {
      const remainder = chunk.subarray(offset);
      this.buffer.set(remainder, 0);
      this.bufferLen = remainder.byteLength;
    }

    return this;
  }

  digestHex(): string {
    const bitLen = this.totalBytes * 8;
    const padBuf = new Uint8Array(this.bufferLen < 56 ? 64 : 128);
    padBuf.set(this.buffer.subarray(0, this.bufferLen), 0);
    padBuf[this.bufferLen] = 0x80;

    const view = new DataView(padBuf.buffer);
    const highBits = Math.floor(bitLen / 0x100000000);
    const lowBits = bitLen >>> 0;
    view.setUint32(padBuf.byteLength - 8, highBits, false);
    view.setUint32(padBuf.byteLength - 4, lowBits, false);

    for (let i = 0; i < padBuf.byteLength; i += 64) {
      this.compress(padBuf, i);
    }

    let hex = "";
    for (let i = 0; i < 8; i++) {
      hex += (this.state[i] ?? 0).toString(16).padStart(8, "0");
    }
    return hex;
  }

  private compress(block: Uint8Array, offset: number): void {
    const w = this.words;
    for (let i = 0; i < 16; i++) {
      const j = offset + i * 4;
      w[i] =
        (((block[j] ?? 0) << 24) |
          ((block[j + 1] ?? 0) << 16) |
          ((block[j + 2] ?? 0) << 8) |
          (block[j + 3] ?? 0)) >>>
        0;
    }
    for (let i = 16; i < 64; i++) {
      const w15 = w[i - 15] ?? 0;
      const w2 = w[i - 2] ?? 0;
      const s0 = rotr(w15, 7) ^ rotr(w15, 18) ^ (w15 >>> 3);
      const s1 = rotr(w2, 17) ^ rotr(w2, 19) ^ (w2 >>> 10);
      w[i] = ((w[i - 16] ?? 0) + s0 + (w[i - 7] ?? 0) + s1) >>> 0;
    }

    let a = this.state[0] ?? 0;
    let b = this.state[1] ?? 0;
    let c = this.state[2] ?? 0;
    let d = this.state[3] ?? 0;
    let e = this.state[4] ?? 0;
    let f = this.state[5] ?? 0;
    let g = this.state[6] ?? 0;
    let h = this.state[7] ?? 0;

    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + (K[i] ?? 0) + (w[i] ?? 0)) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    this.state[0] = ((this.state[0] ?? 0) + a) >>> 0;
    this.state[1] = ((this.state[1] ?? 0) + b) >>> 0;
    this.state[2] = ((this.state[2] ?? 0) + c) >>> 0;
    this.state[3] = ((this.state[3] ?? 0) + d) >>> 0;
    this.state[4] = ((this.state[4] ?? 0) + e) >>> 0;
    this.state[5] = ((this.state[5] ?? 0) + f) >>> 0;
    this.state[6] = ((this.state[6] ?? 0) + g) >>> 0;
    this.state[7] = ((this.state[7] ?? 0) + h) >>> 0;
  }
}

const SUBTLE_MAX_BYTES = 16 * 1024 * 1024; // 16 MiB cap for one-shot WebCrypto digest

function bytesToHex(bytes: Uint8Array): string {
  let hex = "";
  for (let i = 0; i < bytes.byteLength; i++) {
    hex += (bytes[i] ?? 0).toString(16).padStart(2, "0");
  }
  return hex;
}

/**
 * Pure-TypeScript SHA-256 fallback used automatically whenever
 * `globalThis.crypto?.subtle` is undefined (e.g. plain HTTP LAN origins).
 */
export function sha256BytesHex(data: Uint8Array): string {
  return new StreamingSha256().update(data).digestHex();
}

export function sha256TextHex(text: string): string {
  return sha256BytesHex(new TextEncoder().encode(text));
}

export async function sha256BytesAsync(data: Uint8Array): Promise<string> {
  const subtle = globalThis.crypto?.subtle;
  if (subtle && data.byteLength <= SUBTLE_MAX_BYTES) {
    try {
      const copy = new Uint8Array(data.byteLength);
      copy.set(data);
      const digest = await subtle.digest("SHA-256", copy.buffer);
      return bytesToHex(new Uint8Array(digest));
    } catch {
      // Fall back to pure-TS SHA-256 if subtle.digest fails
    }
  }
  return sha256BytesHex(data);
}

export async function sha256BlobStreaming(blob: Blob): Promise<string> {
  const subtle = globalThis.crypto?.subtle;
  if (subtle && blob.size <= SUBTLE_MAX_BYTES) {
    try {
      const buf = await blob.arrayBuffer();
      const digest = await subtle.digest("SHA-256", buf);
      return bytesToHex(new Uint8Array(digest));
    } catch {
      // Fall back to pure-TS streaming SHA-256
    }
  }
  const hasher = new StreamingSha256();
  let offset = 0;
  while (offset < blob.size) {
    const end = Math.min(blob.size, offset + CHUNK_SIZE);
    const buf = await blob.slice(offset, end).arrayBuffer();
    hasher.update(new Uint8Array(buf));
    offset = end;
  }
  return hasher.digestHex();
}
