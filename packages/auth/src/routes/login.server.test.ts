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

import type { ActionFunctionArgs } from 'react-router';
import { createHash } from 'node:crypto';
import { consumeEmailLoginCode } from '../email-code.server.js';
import { installHumanCheck } from '@drobek/core';
import { action, loader } from './login.server.js';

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

function loginRequest(email: string, extra: Record<string, string> = {}): ActionFunctionArgs {
  const request = new Request('http://localhost/login', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-real-ip': IP },
    body: new URLSearchParams({ email, ...extra }).toString(),
  });
  return { request, params: {}, context: {} } as unknown as ActionFunctionArgs;
}

/** The redirect target, or the HTTP status and message of the form error. */
async function submit(email: string, extra: Record<string, string> = {}): Promise<{ redirect: string } | { status: number; error: string }> {
  try {
    const res = (await action(loginRequest(email, extra))) as { data: { error: string }; init: { status: number } };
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

describe('POST /login with a human check (HUMAN_CHECK)', () => {
  afterEach(() => installHumanCheck(null));

  it('the page gets the widget; no or a wrong token sends nothing, a good one sends the code', async () => {
    installHumanCheck(
      {
        id: 'probe',
        label: 'Probe',
        widget: () => ({ scriptSrc: 'https://check.example.com/api.js', className: 'probe', tokenField: 'probe-token' }),
        verify: async ({ token }) => token === 'good',
      },
      {}
    );
    const page = (await loader({ request: new Request('http://localhost/login'), params: {}, context: {} } as never)) as { humanCheck: unknown };
    expect(page.humanCheck).toMatchObject({ tokenField: 'probe-token' });

    const { outbox } = transport(0);
    expect(await submit('bot@example.com')).toMatchObject({ status: 400 });
    expect(await submit('bot@example.com', { 'probe-token': 'forged' })).toMatchObject({ status: 400 });
    expect(outbox).toHaveLength(0);
    expect(await submit('person@example.com', { 'probe-token': 'good' })).toEqual({ redirect: '/login/verify?email=person%40example.com' });
    expect(outbox).toHaveLength(1);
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
