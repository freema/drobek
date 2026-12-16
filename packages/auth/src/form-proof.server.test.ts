import { beforeEach, describe, expect, it, vi } from 'vitest';
import { solveProof } from '@drobek/sdk/proof';
import { FakeRedis } from './fake-redis.js';

let fake: FakeRedis;

vi.mock('@drobek/core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@drobek/core')>();
  return { ...actual, getRedis: () => fake as unknown as ReturnType<typeof actual.getRedis> };
});
vi.mock('./logger.server.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  serializeError: (err: unknown) => ({ message: String(err) }),
}));

import { PROOF_TTL_MS, issueProofChallenge, redeemProof } from './form-proof.server.js';

const env = { DROBEK_MASTER_KEY: 'b2'.repeat(32), OTP_PROOF_BITS: '6', OTP_PROOF_MIN_AGE_MS: '0' };
const NOW = 1_800_000_000_000;
const answerOf = (scope?: string, e: NodeJS.ProcessEnv = env) => solveProof(issueProofChallenge(scope, { now: NOW, env: e }));

beforeEach(() => {
  fake = new FakeRedis();
});

describe('redeemProof', () => {
  it('accepts an answer once, also when it arrives twice at the same moment', async () => {
    const answer = await answerOf();
    const both = await Promise.all([1, 2].map(() => redeemProof(answer, {}, { now: NOW + 5_000, env })));
    expect(both.filter((r) => r.ok)).toHaveLength(1);
    expect(both).toContainEqual({ ok: false, reason: 'stale' });
  });

  it('refuses a missing, malformed or re-signed answer, less work than asked, and a challenge of another scope or key', async () => {
    const answer = await answerOf('eu:app_1');
    const parts = answer.split('.');
    const easier = [...parts];
    easier[2] = '1';
    // An n that does not fit.
    let n = 0;
    while ((await redeemProof([...parts.slice(0, 5), n].join('.'), { scope: 'eu:app_1' }, { now: NOW, env })).ok) n += 1;
    for (const [value, scope, e] of [
      [undefined, 'eu:app_1', env],
      ['', 'eu:app_1', env],
      ['a.b.c', 'eu:app_1', env],
      [{}, 'eu:app_1', env],
      [easier.join('.'), 'eu:app_1', env],
      [[...parts.slice(0, 5), n].join('.'), 'eu:app_1', env],
      [answer, 'eu:app_2', env],
      [answer, undefined, env],
      [answer, 'eu:app_1', { ...env, DROBEK_MASTER_KEY: 'c3'.repeat(32) }],
    ] as const) {
      expect(await redeemProof(value, { scope }, { now: NOW, env: e }), String(value)).toEqual({ ok: false, reason: 'invalid' });
    }
    expect(await redeemProof(answer, { scope: 'eu:app_1' }, { now: NOW, env })).toEqual({ ok: true });
  });

  it('too early and too old are stale, not used up', async () => {
    const e = { ...env, OTP_PROOF_MIN_AGE_MS: '50' };
    const answer = await answerOf(undefined, e);
    expect(await redeemProof(answer, {}, { now: NOW + 49, env: e })).toEqual({ ok: false, reason: 'stale' });
    expect(await redeemProof(answer, {}, { now: NOW + PROOF_TTL_MS, env: e })).toEqual({ ok: false, reason: 'stale' });
    expect(await redeemProof(answer, {}, { now: NOW + 50, env: e })).toEqual({ ok: true });
  });

  it('Redis down → unavailable (fail closed)', async () => {
    const answer = await answerOf();
    fake.failing = true;
    expect(await redeemProof(answer, {}, { now: NOW, env })).toEqual({ ok: false, reason: 'unavailable' });
  });
});
