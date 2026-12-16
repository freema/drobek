import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { FakeRedis } from './fake-redis.js';

const fake = new FakeRedis();
let rows: { id: string }[] = [];

vi.mock('@drobek/core', async (importOriginal) => ({ ...(await importOriginal<typeof import('@drobek/core')>()), getRedis: () => fake }));
vi.mock('@drobek/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@drobek/db')>()),
  getDb: () => ({ select: () => ({ from: () => ({ where: () => ({ limit: async () => rows }) }) }) }),
}));

import { isKnownAddress, rememberInvitedAddress } from './known-address.server.js';

beforeAll(() => void vi.stubEnv('SUPERADMIN_EMAIL', 'boss@example.com'));
afterAll(() => void vi.unstubAllEnvs());

it('an account, an invite or a super-admin address is known; anything else is new', async () => {
  expect(await isKnownAddress('eve@example.com')).toBe(false);
  expect(await isKnownAddress(' Boss@Example.com ')).toBe(true);
  await rememberInvitedAddress('Ann@Example.com', 60);
  expect(await isKnownAddress('ann@example.com')).toBe(true);
  expect([...fake.store.keys()].join()).not.toContain('ann');
  rows = [{ id: 'u1' }];
  expect(await isKnownAddress('eve@example.com')).toBe(true);
});
