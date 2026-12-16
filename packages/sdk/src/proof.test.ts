import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { solveProof } from './proof.js';

const MAC = 'm'.repeat(43);

function zeroBits(text: string): number {
  return Math.clz32(createHash('sha256').update(text).digest().readUInt32BE(0));
}

describe('solveProof', () => {
  it('finds an n whose SHA-256 (as node computes it) has the asked zero bits, for many nonces', async () => {
    for (let i = 0; i < 25; i += 1) {
      const nonce = createHash('sha256').update(`nonce ${i}`).digest('base64url').slice(0, 22);
      const challenge = `abc123.${nonce}.10.0.${MAC}`;
      const answer = await solveProof(challenge);
      expect(answer.startsWith(`${challenge}.`)).toBe(true);
      const n = Number(answer.slice(challenge.length + 1));
      expect(zeroBits(`${nonce}.${n}`)).toBeGreaterThanOrEqual(10);
      // The first one that fits: none before it was skipped by a wrong hash.
      for (let j = 0; j < n; j += 1) expect(zeroBits(`${nonce}.${j}`)).toBeLessThan(10);
    }
  });

  it('answers no earlier than the wait of the challenge', async () => {
    const t = Date.now();
    await solveProof(`abc123.${'a'.repeat(22)}.1.120.${MAC}`);
    expect(Date.now() - t).toBeGreaterThanOrEqual(115);
  });

  it('stops when aborted and refuses a challenge it does not know', async () => {
    await expect(solveProof(`abc123.${'a'.repeat(22)}.30.0.${MAC}`, AbortSignal.timeout(40))).rejects.toThrow();
    await expect(solveProof('nope')).rejects.toThrow('unknown sign-in challenge');
  });
});
