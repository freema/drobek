/**
 * The sign-in proof: what a request must carry before a sign-in code is
 * e-mailed (the dashboard's /login and the `auth` module's send-code). A
 * script that only posts an address to the endpoint sends nothing.
 *
 * The server hands the form a challenge, `<issued>.<nonce>.<bits>.<wait>.<mac>`:
 * signed (HMAC under a key derived from DROBEK_MASTER_KEY, bound to the scope,
 * so one app's challenge is worth nothing on another host or on the
 * dashboard), good for PROOF_TTL_MS and for ONE request. The page's own script
 * answers with a small proof of work (@drobek/sdk/proof solves it), not sooner
 * than `wait` ms after the challenge was issued. Issuing stores nothing; a
 * redeemed nonce is remembered in Redis until its challenge would have expired.
 *
 * It asks nothing of the person (no puzzle, no third party), so it works the
 * same with a keyboard or a screen reader. It cannot stop somebody who drives a
 * real browser: what such a visitor can send to addresses nobody here knows is
 * capped separately (otp-guard.server.ts, "new addresses").
 */
import { createHash, createHmac, hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto';
import { getRedis } from '@drobek/core';
import { otpKeyPrefix, type OtpScope } from './email-code.server.js';
import { logger, serializeError } from './logger.server.js';

/** How long an opened form stays usable; the page asks for a new challenge after it. */
export const PROOF_TTL_MS = 30 * 60_000;

const BITS = { name: 'OTP_PROOF_BITS', fallback: 17, min: 1, max: 24 } as const;
const MIN_AGE = { name: 'OTP_PROOF_MIN_AGE_MS', fallback: 2_000, min: 0, max: 60_000 } as const;

function setting(env: NodeJS.ProcessEnv, s: { name: string; fallback: number; min: number; max: number }): number {
  const raw = env[s.name]?.trim();
  const n = Number(raw);
  return raw && Number.isInteger(n) && n >= s.min && n <= s.max ? n : s.fallback;
}

function signingKey(env: NodeJS.ProcessEnv): Buffer {
  const master = env.DROBEK_MASTER_KEY?.trim();
  if (!master) throw new Error('the sign-in form needs DROBEK_MASTER_KEY');
  return Buffer.from(hkdfSync('sha256', Buffer.from(master), Buffer.alloc(0), 'drobek/sign-in-proof/v1', 32));
}

function macOf(body: string, scope: OtpScope, env: NodeJS.ProcessEnv): string {
  return createHmac('sha256', signingKey(env)).update(`${scope ?? 'dashboard'}\n${body}`).digest('base64url');
}

/** A new challenge for one sign-in form (`scope` as in the OTP guard: undefined = the dashboard). */
export function issueProofChallenge(scope?: OtpScope, opts: { now?: number; env?: NodeJS.ProcessEnv } = {}): string {
  const env = opts.env ?? process.env;
  const issued = (opts.now ?? Date.now()).toString(36);
  const body = `${issued}.${randomBytes(16).toString('base64url')}.${setting(env, BITS)}.${setting(env, MIN_AGE)}`;
  return `${body}.${macOf(body, scope, env)}`;
}

/**
 * `stale`: a real challenge that was too old, already used or answered too
 * early — the page gets a new one and tries again by itself. `invalid`: no
 * proof, or not one this server asked for. `unavailable`: Redis could not say
 * whether it was used (fail closed: no e-mail).
 */
export type ProofResult = { ok: true } | { ok: false; reason: 'invalid' | 'stale' | 'unavailable' };

const ANSWER_RE = /^(([0-9a-z]{1,12})\.([A-Za-z0-9_-]{22})\.(\d{1,2})\.(\d{1,5}))\.([A-Za-z0-9_-]{43})\.(\d{1,15})$/;

/** Check an answer and use it up: the same one never passes twice. Refusals are logged (`otp_proof_refused`) without the address. */
export async function redeemProof(
  answer: unknown,
  ctx: { scope?: OtpScope; ip?: string },
  opts: { now?: number; env?: NodeJS.ProcessEnv } = {}
): Promise<ProofResult> {
  const env = opts.env ?? process.env;
  const now = opts.now ?? Date.now();
  const refuse = (reason: 'invalid' | 'stale', why: string): ProofResult => {
    logger.info(`[form-proof] refused: ${why}`, {
      event: 'otp_proof_refused',
      reason: why,
      ...(ctx.scope ? { scope: ctx.scope } : {}),
      ip: ctx.ip ?? 'unknown',
    });
    return { ok: false, reason };
  };

  if (answer === undefined || answer === null || answer === '') return refuse('invalid', 'missing');
  const m = typeof answer === 'string' ? ANSWER_RE.exec(answer) : null;
  if (!m) return refuse('invalid', 'malformed');
  const [, body, issued36, nonce, bits, wait, mac, n] = m;
  if (!timingSafeEqual(Buffer.from(mac), Buffer.from(macOf(body, ctx.scope, env)))) return refuse('invalid', 'signature');
  const head = createHash('sha256').update(`${nonce}.${n}`).digest().readUInt32BE(0);
  if (Math.clz32(head) < Number(bits)) return refuse('invalid', 'work');

  const age = now - parseInt(issued36, 36);
  if (age < Number(wait)) return refuse('stale', 'early');
  if (age >= PROOF_TTL_MS) return refuse('stale', 'expired');
  try {
    const first = await getRedis().set(`${otpKeyPrefix(undefined)}proof:${nonce}`, '1', 'PX', PROOF_TTL_MS - age, 'NX');
    if (first === null) return refuse('stale', 'used');
  } catch (err) {
    logger.error('[form-proof] could not check a proof — fail-closed', { err: serializeError(err) });
    return { ok: false, reason: 'unavailable' };
  }
  return { ok: true };
}
