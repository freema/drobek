/**
 * The browser half of the sign-in proof: the short automatic check a page does
 * before the server e-mails a sign-in code (`@drobek/auth` form-proof.server.ts
 * issues and checks it). It is used by the dashboard's /login and by
 * `drobek.auth.sendCode`.
 *
 * A challenge is `<issued>.<nonce>.<bits>.<wait>.<mac>`. The answer is
 * `<challenge>.<n>` where SHA-256("<nonce>.<n>") starts with `bits` zero bits,
 * sent no earlier than `wait` ms after the challenge was issued. Plain
 * JavaScript, not `crypto.subtle`: that one is missing on plain-http origins
 * and costs a promise per hash. No worker, no third party, nothing to click.
 */

const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be,
  0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa,
  0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85,
  0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3,
  0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f,
  0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const w = new Uint32Array(64);

/** The first 32 bits of SHA-256 of one ASCII string of at most 55 characters (one block). */
function sha256Head(text: string): number {
  w.fill(0, 0, 16);
  const n = text.length;
  for (let i = 0; i < n; i += 1) w[i >> 2] |= text.charCodeAt(i) << (24 - (i & 3) * 8);
  w[n >> 2] |= 0x80 << (24 - (n & 3) * 8);
  w[15] = n * 8;
  for (let i = 16; i < 64; i += 1) {
    const x = w[i - 15];
    const y = w[i - 2];
    const s0 = ((x >>> 7) | (x << 25)) ^ ((x >>> 18) | (x << 14)) ^ (x >>> 3);
    const s1 = ((y >>> 17) | (y << 15)) ^ ((y >>> 19) | (y << 13)) ^ (y >>> 10);
    w[i] = w[i - 16] + s0 + w[i - 7] + s1;
  }
  let a = 0x6a09e667;
  let b = 0xbb67ae85 | 0;
  let c = 0x3c6ef372;
  let d = 0xa54ff53a | 0;
  let e = 0x510e527f;
  let f = 0x9b05688c | 0;
  let g = 0x1f83d9ab;
  let h = 0x5be0cd19;
  for (let i = 0; i < 64; i += 1) {
    const s1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
    const t1 = (h + s1 + ((e & f) ^ (~e & g)) + K[i] + w[i]) | 0;
    const s0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
    const t2 = (s0 + ((a & b) ^ (a & c) ^ (b & c))) | 0;
    h = g;
    g = f;
    f = e;
    e = (d + t1) | 0;
    d = c;
    c = b;
    b = a;
    a = (t1 + t2) | 0;
  }
  return (a + 0x6a09e667) >>> 0;
}

/** Let the page paint and react: a message is not slowed down in a background tab like a timer is. */
function yieldToPage(): Promise<void> {
  return new Promise((resolve) => {
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = () => {
      port1.close();
      resolve();
    };
    port2.postMessage(0);
  });
}

const SLICE_MS = 12;
const CHALLENGE_RE = /^[0-9a-z]{1,12}\.([A-Za-z0-9_-]{22})\.(\d{1,2})\.(\d{1,5})\.[A-Za-z0-9_-]{43}$/;

/**
 * Work out the answer to `challenge`; resolves once it may be sent. Pass a
 * signal to stop when the page no longer needs it. Rejects on a challenge it
 * does not understand.
 */
export async function solveProof(challenge: string, signal?: AbortSignal): Promise<string> {
  const m = CHALLENGE_RE.exec(challenge);
  if (!m) throw new Error('unknown sign-in challenge');
  const started = Date.now();
  const [, nonce, bits, wait] = m;
  const limit = 2 ** (32 - Number(bits));
  let n = 0;
  let sliceEnd = Date.now() + SLICE_MS;
  while (sha256Head(`${nonce}.${n}`) >= limit) {
    n += 1;
    if ((n & 255) === 0 && Date.now() >= sliceEnd) {
      await yieldToPage();
      signal?.throwIfAborted();
      sliceEnd = Date.now() + SLICE_MS;
    }
  }
  const left = Number(wait) - (Date.now() - started);
  if (left > 0) await new Promise((resolve) => setTimeout(resolve, left));
  signal?.throwIfAborted();
  return `${challenge}.${n}`;
}
