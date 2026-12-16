import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeRedis } from '../fake-redis.js';

let fake: FakeRedis;

vi.mock('@drobek/core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@drobek/core')>();
  return {
    ...actual,
    getRedis: () => fake as unknown as ReturnType<typeof actual.getRedis>,
  };
});

vi.mock('../logger.server.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  serializeError: (err: unknown) => ({ message: String(err) }),
}));

vi.mock('../session.server.js', () => ({
  getSessionUser: vi.fn(async () => null),
}));

/** The addresses with an account (the only thing the login asks the database). */
const accounts = new Set<string>();
vi.mock('../known-address.server.js', () => ({ isKnownAddress: vi.fn(async (email: string) => accounts.has(email)) }));

import type { ActionFunctionArgs } from 'react-router';
import { solveProof } from '@drobek/sdk/proof';
import { createHash } from 'node:crypto';
import { consumeEmailLoginCode } from '../email-code.server.js';
import { issueProofChallenge } from '../form-proof.server.js';
import { action } from './login.server.js';

const IP = '203.0.113.9';
const SEND_FAILED = 'We could not send the email. Please try again in a moment.';

/** The Resend API as the operator's transport: down for `failures` sends, then up; delivered texts land in `outbox`. */
function transport(failures: number): { outbox: string[] } {
  const outbox: string[] = [];
  let down = failures;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: string, init: RequestInit) => {
      if (down > 0) {
        down -= 1;
        throw new TypeError('fetch failed');
      }
      outbox.push((JSON.parse(String(init.body)) as { text: string }).text);
      return new Response(JSON.stringify({ id: `msg_${outbox.length}` }), { status: 200 });
    })
  );
  return { outbox };
}

/** The request of a page that did its automatic check, or with `proof` as given (null = none). */
async function loginRequest(email: string, opts: { ip?: string; proof?: string | null } = {}): Promise<ActionFunctionArgs> {
  const proof = opts.proof === undefined ? await solveProof(issueProofChallenge()) : opts.proof;
  const request = new Request('http://localhost/login', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-real-ip': opts.ip ?? IP },
    body: new URLSearchParams({ email, ...(proof === null ? {} : { proof }) }).toString(),
  });
  return { request, params: {}, context: {} } as unknown as ActionFunctionArgs;
}

/** The redirect target, or the HTTP status and message of the form error. */
async function submit(
  email: string,
  opts: { ip?: string; proof?: string | null } = {}
): Promise<{ redirect: string } | { status: number; error: string }> {
  const request = await loginRequest(email, opts);
  try {
    const res = (await action(request)) as { data: { error: string }; init: { status: number } };
    return { status: res.init.status, error: res.data.error };
  } catch (thrown) {
    if (!(thrown instanceof Response)) throw thrown;
    expect(thrown.status).toBe(302);
    return { redirect: thrown.headers.get('location') ?? '' };
  }
}

const emailHash = (e: string) => createHash('sha256').update(e).digest('hex');

beforeEach(() => {
  fake = new FakeRedis();
  accounts.clear();
  vi.stubEnv('DROBEK_MASTER_KEY', 'a1'.repeat(32));
  vi.stubEnv('OTP_PROOF_BITS', '4');
  vi.stubEnv('OTP_PROOF_MIN_AGE_MS', '0');
  vi.stubEnv('GOOGLE_CLIENT_ID', '');
  vi.stubEnv('TRUST_PROXY', 'x-real-ip');
  vi.stubEnv('EMAIL_TRANSPORT', 'resend');
  vi.stubEnv('RESEND_API_KEY', 're_test_fake_login_0123');
  vi.stubEnv('EMAIL_FROM', 'drobek <no-reply@drobek.app>');
  for (const name of ['OTP_IP_SHORT_LIMIT', 'OTP_IP_DAILY_LIMIT', 'OTP_EMAIL_HOURLY_LIMIT', 'OTP_EMAIL_COOLDOWN_MS', 'OTP_GLOBAL_HOURLY_MAX', 'OTP_LOGIN_DISABLED']) {
    vi.stubEnv(name, '');
  }
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('POST /login — a mail outage (production defaults: 3 codes per address an hour, 5 attempts per IP in 15 min)', () => {
  it('failed sends do not use up the address: after 4 failures the mail is back, the next attempt sends a code that signs in', async () => {
    const email = 'ana@example.com';
    const mail = transport(4);
    for (let i = 0; i < 4; i += 1) {
      expect(await submit(email)).toEqual({ status: 502, error: SEND_FAILED });
    }
    expect(mail.outbox).toEqual([]);
    expect(await fake.get(`drobek:rl:otp-email-1h:${emailHash(email)}`)).toBeNull();
    expect(await fake.get('drobek:rl:otp-global-1h:all')).toBeNull();

    expect(await submit(email)).toEqual({ redirect: `/login/verify?${new URLSearchParams({ email })}` });
    expect(mail.outbox).toHaveLength(1);
    const code = /\b(\d{6})\b/.exec(mail.outbox[0])![1];
    expect(await consumeEmailLoginCode(email, code)).toEqual({ ok: true });
    // The one code that went out is charged once; the IP counted every attempt.
    expect(await fake.get(`drobek:rl:otp-email-1h:${emailHash(email)}`)).toBe('1');
    expect(await fake.get('drobek:rl:otp-global-1h:all')).toBe('1');
    expect(await fake.get(`drobek:rl:otp-ip-15m:${IP}`)).toBe('5');
  });

  it('the per-IP limit still counts failed attempts: the sixth attempt from one IP is refused', async () => {
    const mail = transport(5);
    for (let i = 0; i < 5; i += 1) {
      expect(await submit(`u${i}@example.com`)).toEqual({ status: 502, error: SEND_FAILED });
    }
    expect(await submit('u9@example.com')).toEqual({ status: 429, error: 'Too many attempts from this network. Please try again later.' });
    expect(mail.outbox).toEqual([]);
  });

  it('a delivered code still counts against the address: the fourth within the hour sends nothing new', async () => {
    vi.stubEnv('OTP_EMAIL_COOLDOWN_MS', '1');
    const email = 'eva@example.com';
    const mail = transport(0);
    for (let i = 0; i < 3; i += 1) {
      await new Promise((r) => setTimeout(r, 2));
      expect(await submit(email)).toEqual({ redirect: `/login/verify?${new URLSearchParams({ email })}` });
    }
    await new Promise((r) => setTimeout(r, 2));
    expect(await submit(email)).toEqual({ redirect: `/login/verify?${new URLSearchParams({ email })}` });
    expect(mail.outbox).toHaveLength(3);
  });
});

describe('POST /login on a personal instance (APPS_ROUTING_MODE=path)', () => {
  beforeEach(() => {
    vi.stubEnv('APPS_ROUTING_MODE', 'path');
    vi.stubEnv('APPS_BASE_URL', 'http://apps.localhost:3041');
    vi.stubEnv('PUBLIC_APP_URL', 'http://localhost:3041');
    vi.stubEnv('APPS_DOMAIN', '');
    vi.stubEnv('APPS_URL_SCHEME', '');
    vi.stubEnv('SUPERADMIN_EMAIL', 'owner@example.com');
  });

  it('sends a code to the owner only; another address gets the same answer and no mail', async () => {
    const { outbox } = transport(0);
    expect(await submit('stranger@example.com')).toEqual({ redirect: '/login/verify?email=stranger%40example.com' });
    expect(outbox).toEqual([]);
    expect(await submit('Owner@Example.com')).toMatchObject({ redirect: expect.stringContaining('/login/verify?email=') });
    expect(outbox).toHaveLength(1);
  });
});

const verify = (email: string) => ({ redirect: `/login/verify?${new URLSearchParams({ email })}` });

/** `n` visitors nobody here knows, each from another network, hours of the day ignored. */
const stranger = (i: number) => ({ email: `s${i}@example.com`, ip: `198.18.${i}.7` });

describe('POST /login — the automatic check of the form', () => {
  it('a script that only posts an address sends nothing, whoever the address belongs to', async () => {
    const { outbox } = transport(0);
    accounts.add('ana@example.com');
    for (const email of ['ana@example.com', 'stranger@example.com']) {
      expect(await submit(email, { proof: null })).toMatchObject({ status: 403, error: expect.stringContaining('Turn on JavaScript') });
      expect(await submit(email, { proof: 'x' })).toMatchObject({ status: 403 });
    }
    expect(outbox).toEqual([]);
    expect(await fake.exists(`drobek:otp:code:${emailHash('ana@example.com')}`)).toBe(0);
  });

  it('a slow distributed bot — another address from another network every few hours — gets no mail out, while a person signs in', async () => {
    const { outbox } = transport(0);
    for (let i = 0; i < 40; i += 1) {
      const { email, ip } = stranger(i);
      expect(await submit(email, { ip, proof: null })).toMatchObject({ status: 403 });
    }
    expect(outbox).toEqual([]);
    expect(await submit('new-person@example.com', { ip: '203.0.113.50' })).toEqual(verify('new-person@example.com'));
    expect(outbox).toHaveLength(1);
  });

  it('one solved check sends one code: replaying it for other addresses sends nothing and offers a new challenge', async () => {
    const { outbox } = transport(0);
    const proof = await solveProof(issueProofChallenge());
    expect(await submit('a@example.com', { proof })).toEqual(verify('a@example.com'));
    const replay = (await action(await loginRequest('b@example.com', { proof }))) as { data: { retry: boolean; proof: string }; init: { status: number } };
    expect(replay.init.status).toBe(409);
    expect(replay.data.retry).toBe(true);
    expect(outbox).toHaveLength(1);
    expect(await submit('b@example.com', { proof: await solveProof(replay.data.proof) })).toEqual(verify('b@example.com'));
  });
});

describe('POST /login — addresses nobody here knows', () => {
  it('are capped per network and in total; the capped answer is the one of a sent code; an account is not affected', async () => {
    vi.stubEnv('OTP_IP_SHORT_LIMIT', '1000');
    vi.stubEnv('OTP_IP_DAILY_LIMIT', '1000');
    const { outbox } = transport(0);
    // One /24, a new IP every time: 5 an hour.
    for (let i = 0; i < 8; i += 1) expect(await submit(`n${i}@example.com`, { ip: `198.51.100.${i + 1}` })).toEqual(verify(`n${i}@example.com`));
    expect(outbox).toHaveLength(5);
    // Other networks: 20 an hour altogether.
    for (let i = 0; i < 25; i += 1) {
      const { email, ip } = stranger(i);
      expect(await submit(email, { ip })).toEqual(verify(email));
    }
    expect(outbox).toHaveLength(20);

    accounts.add('ana@example.com');
    expect(await submit('ana@example.com', { ip: '198.51.100.77' })).toEqual(verify('ana@example.com'));
    expect(outbox).toHaveLength(21);
  });

  it('a capped answer takes about as long as a send', async () => {
    vi.stubEnv('OTP_NEW_HOURLY_MAX', '21');
    vi.stubGlobal('fetch', vi.fn(async () => {
      await new Promise((r) => setTimeout(r, 60));
      return new Response('{}', { status: 200 });
    }));
    const took = async (i: number) => {
      const request = await loginRequest(stranger(i).email, { ip: stranger(i).ip });
      const t = Date.now();
      await Promise.resolve(action(request)).catch(() => undefined);
      return Date.now() - t;
    };
    // Enough sends to replace the samples of the tests before.
    for (let i = 0; i < 21; i += 1) expect(await took(i)).toBeGreaterThanOrEqual(58);
    const capped = await took(30);
    expect(fetch).toHaveBeenCalledTimes(21);
    expect(capped).toBeGreaterThanOrEqual(55);
    expect(capped).toBeLessThan(400);
  });

  it('a failed send gives the slot back', async () => {
    vi.stubEnv('OTP_NEW_HOURLY_MAX', '1');
    const { outbox } = transport(3);
    for (let i = 0; i < 3; i += 1) expect(await submit(stranger(i).email, { ip: stranger(i).ip })).toEqual({ status: 502, error: SEND_FAILED });
    expect(await submit(stranger(3).email, { ip: stranger(3).ip })).toEqual(verify(stranger(3).email));
    expect(outbox).toHaveLength(1);
  });
});

describe('POST /login — mail that cannot arrive or cannot leave', () => {
  it('an undeliverable domain is refused the same way with and without an account', async () => {
    vi.stubEnv('EMAIL_DOMAIN_CHECK', 'on');
    const { outbox } = transport(0);
    accounts.add('ana@example.com');
    const ana = await submit('ana@example.com');
    expect(ana).toMatchObject({ status: 400, error: expect.stringContaining('cannot receive email') });
    expect(await submit('eve@example.com')).toEqual(ana);
    expect(outbox).toEqual([]);
  });

  it('a transport that refuses everything: an honest message that names the other way to sign in, gone once mail works', async () => {
    let down = true;
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{"name":"invalid_api_key"}', { status: down ? 403 : 200 })));
    expect(await submit('ana@example.com')).toMatchObject({ status: 503, error: expect.stringMatching(/problem on our side.*try again later/i) });
    vi.stubEnv('GOOGLE_CLIENT_ID', 'id');
    vi.stubEnv('GOOGLE_CLIENT_SECRET', 'secret');
    expect(await submit('ana@example.com')).toMatchObject({ status: 503, error: expect.stringContaining('Continue with Google') });
    down = false;
    expect(await submit('ana@example.com')).toEqual(verify('ana@example.com'));
    await vi.waitFor(async () => expect(await fake.exists('drobek:mail:transport_down')).toBe(0));
  });
});
