import { randomInt } from 'node:crypto';
import {
  expect,
  test,
  type APIRequestContext,
  type Page,
} from '@playwright/test';
import { Redis } from 'ioredis';
import { TEST_ENV } from '../../playwright.config';
import { answerChallenge, challengeOf } from '../../sign-in-proof.mjs';
import { hostRequest } from './apps-host';

/**
 * Shared helpers for the auth specs (auth-flow, auth-google) — mailpit
 * polling, unique test addresses, @local gating. Not a spec file: Playwright's
 * testMatch never collects it.
 */

export const MAILPIT_URL = process.env.MAILPIT_URL ?? 'http://localhost:8025';

export function skipUnlessLocal(): void {
  test.skip(
    TEST_ENV !== 'local',
    'requires TEST_ENV=local (local compose stack + mailpit)'
  );
}

/** Unique self-cleaning address per run — never collides across reruns. */
export function uniqueEmail(tag: string): string {
  return `e2e-${tag}-${Date.now()}-${Math.floor(Math.random() * 1e6)}@example.com`;
}

interface MailpitAddress {
  Address?: string;
}
export interface MailpitMessageMeta {
  ID: string;
  Subject?: string;
  To?: MailpitAddress[];
}

export async function mailpitMessagesFor(
  request: APIRequestContext,
  email: string
): Promise<MailpitMessageMeta[]> {
  const res = await request.get(`${MAILPIT_URL}/api/v1/messages?limit=200`);
  expect(res.ok(), 'mailpit REST API must be reachable').toBeTruthy();
  const body = (await res.json()) as { messages?: MailpitMessageMeta[] };
  return (body.messages ?? []).filter((m) =>
    (m.To ?? []).some((t) => t.Address?.toLowerCase() === email)
  );
}

/** The HTML part of one Mailpit message. */
export async function mailpitHtml(request: APIRequestContext, id: string): Promise<string> {
  const res = await request.get(`${MAILPIT_URL}/api/v1/message/${id}`);
  expect(res.ok(), 'mailpit message must be readable').toBeTruthy();
  return ((await res.json()) as { HTML?: string }).HTML ?? '';
}

export async function pollLoginCode(
  request: APIRequestContext,
  email: string,
  timeoutMs = 30_000,
  /** Message IDs to ignore — snapshot them BEFORE send-code when the address already received a code in this run. */
  skipIds: ReadonlySet<string> = new Set()
): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const msgs = (await mailpitMessagesFor(request, email)).filter((m) => !skipIds.has(m.ID));
    if (msgs.length > 0) {
      const detail = await request.get(
        `${MAILPIT_URL}/api/v1/message/${msgs[0].ID}`
      );
      if (detail.ok()) {
        const d = (await detail.json()) as { Subject?: string; Text?: string };
        const m = /\b(\d{6})\b/.exec(`${d.Subject ?? ''}\n${d.Text ?? ''}`);
        if (m) return m[1];
      }
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`no login-code email for ${email} within ${timeoutMs}ms`);
}

/** The form fields a page posts to /login for `email`, its automatic check done. */
export async function loginForm(request: APIRequestContext, email: string): Promise<{ email: string; proof: string }> {
  const page = await request.get('/login');
  expect(page.status(), '/login').toBe(200);
  return { email, proof: await answerChallenge(challengeOf(await page.text())) };
}

/** The body drobek.auth.sendCode posts on an app host for `email`, its automatic check done. */
export async function sendCodeBody(host: string, email: string): Promise<{ email: string; proof: string }> {
  const r = await hostRequest(host, '/__drobek/v1/auth/challenge');
  expect(r.status, r.body).toBe(200);
  return { email, proof: await answerChallenge((JSON.parse(r.body) as { challenge: string }).challenge) };
}

const LOCAL_REDIS_HOSTS = ['localhost', '127.0.0.1', 'redis'];

/**
 * Drop one per-IP rate-limit family (`drobek:rl:<bucket>:*`). Local-only
 * (TEST_ENV=local + a local REDIS_URL, mirroring the global-setup guard); a
 * no-op anywhere else. Needed behind the e2e Caddy (`task e2e:image`, CI):
 * Caddy sets X-Real-IP from the TCP peer, so every request of the run comes
 * from ONE real client IP and would trip the low per-IP limits (DCR, forms,
 * abuse reports) mid-suite. On the plain-HTTP dev stack a request without an
 * X-Real-IP has no per-IP bucket at all — there the resets
 * find nothing to drop. The OTP verify limit needs no reset: the compose files
 * relax OTP_VERIFY_IP_LIMIT.
 */
export async function resetRateLimitBucket(bucket: string): Promise<void> {
  const url = process.env.REDIS_URL;
  if (!url || TEST_ENV !== 'local') return;
  if (!LOCAL_REDIS_HOSTS.includes(new URL(url).hostname)) return;
  const redis = new Redis(url, { maxRetriesPerRequest: 2, lazyConnect: true });
  await redis.connect();
  try {
    const keys = await redis.keys(`drobek:rl:${bucket}:*`);
    if (keys.length > 0) await redis.del(...keys);
  } finally {
    redis.disconnect();
  }
}

/**
 * /oauth/register allows 10 registrations per IP per hour and the
 * suite registers far more — behind Caddy all from the runner's one IP: drop
 * that bucket before each registration.
 */
export async function resetDcrIpRateLimit(): Promise<void> {
  await resetRateLimitBucket('oauth-register-ip');
}

/**
 * Headers giving a spec a client IP of its own, for a test that counts a
 * per-IP limit up to its 429. On the plain-HTTP dev stack
 * (TRUST_PROXY unset) drobek honours a client-sent X-Real-IP, and a request
 * without one has NO per-IP bucket — the limit would never trip. A random
 * address from the IPv6 documentation prefix is shared with nobody, so no
 * reset is needed there. Behind Caddy (TRUST_PROXY=x-real-ip) Caddy replaces
 * the header with the runner's address, which is why those specs still call
 * resetRateLimitBucket first.
 */
export function ownClientIpHeaders(): Record<string, string> {
  return { 'X-Real-IP': `2001:db8::${randomInt(1, 0xffff).toString(16)}:${randomInt(1, 0xffff).toString(16)}` };
}

/**
 * The dashboard's per-IP OTP send windows (OTP_IP_SHORT_LIMIT /
 * OTP_IP_DAILY_LIMIT): behind Caddy every sign-in of the run comes from one IP,
 * and the suite signs in more often than the relaxed daily limit allows.
 */
async function resetOtpIpLimits(): Promise<void> {
  await resetRateLimitBucket('otp-ip-15m');
  await resetRateLimitBucket('otp-ip-24h');
}

/**
 * Full magic-code sign-in via the UI; leaves the page authenticated on /me, or
 * on `landing` when an earlier `/login?returnTo=` visit set where to come back.
 */
export async function loginViaEmail(
  page: Page,
  request: APIRequestContext,
  email: string,
  landing: RegExp = /\/me$/
): Promise<void> {
  const seen = new Set((await mailpitMessagesFor(request, email)).map((m) => m.ID));
  const deadline = Date.now() + 30_000;
  let code: string | null = null;
  while (code === null) {
    await resetOtpIpLimits();
    await page.goto('/login');
    await page.getByLabel('Email').fill(email);
    await page.getByRole('button', { name: 'Send code' }).click();
    await page.waitForURL(/\/login\/verify/);
    try {
      code = await pollLoginCode(request, email, seen.size > 0 ? 3_000 : 30_000, seen);
    } catch (err) {
      if (seen.size === 0 || Date.now() > deadline) throw err;
    }
  }
  await page.getByLabel('Code').fill(code);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.waitForURL(landing);
}

/** Sign out the current session; leaves the page on the home route. */
export async function logout(page: Page): Promise<void> {
  await page.goto('/me');
  await page.getByRole('button', { name: 'Sign out' }).click();
  await page.waitForURL((url) => url.pathname === '/');
}
