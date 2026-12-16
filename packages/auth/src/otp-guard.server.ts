/**
 * Layered protection for the endpoint that triggers an OTP e-mail send
 * ("OTP bombing" abuse). All counters live in Redis (atomic INCR / SET NX) —
 * no DB count queries, so there are no race conditions, and the sending
 * mailbox (Hostinger SMTP in prod) is protected from repeated suspends.
 *
 * Check order (cheapest first, fail-fast):
 *   0. kill switch / global auto-pause
 *   1. per-IP short window   (default 5 / 15 min)
 *   2. per-IP daily window   (default 20 / 24 h)
 *   3. per-e-mail cooldown   (default 60 s between sends — double-click dedup)
 *   4. per-e-mail hourly     (default 3 codes sent / h)
 *   5. global hourly brake   (OTP_GLOBAL_HOURLY_MAX codes sent / h) → auto-pause + ALERT
 *   6. new addresses only    (`known: false`): their own hourly and daily caps,
 *      per network (IPv4 /24, IPv6 /64) and for the whole scope → nothing is
 *      sent, the answer is the one of a sent code, + ALERT once per window
 *
 * Before any of it the request must carry a redeemed sign-in proof
 * (form-proof.server.ts).
 *
 * NEW ADDRESSES: an address with no account and no invite is either a person
 * signing up or somebody's address typed in by a third party, so far fewer of
 * them may be mailed. The network counters are shared by every scope, so a
 * sender cannot start over on the next app. The caller must not be able to
 * tell a capped address from a mailed one: the answer is the same and
 * `waitLikeASend` gives it the duration of a real send.
 * These four counters are taken by the check, not by the send (a burst of
 * parallel requests must not pass the last free slot together), and given back
 * by `releaseOtpCooldown` when the send fails.
 *
 * No resolvable client IP (`ip` undefined — no trusted proxy header) → steps 1
 * and 2 are SKIPPED, never keyed on a shared `unknown` bucket: that
 * bucket coupled every such client and ~5 sends per 15 min locked the whole
 * instance out. Steps 3–5 (per-e-mail + the global brake) still apply, and a
 * client able to hide its IP could equally rotate spoofed headers.
 *
 * On Redis errors the decision is FAIL-CLOSED (better a temporarily
 * unavailable login than thousands of un-throttled e-mails).
 *
 * CHARGE AFTER SEND: the per-e-mail hour and the hourly brake count codes
 * that went out, never a send that failed — a mail outage must not use up an
 * address's share or trip the brake, so once mail is back the next attempt
 * sends. The cooldown is claimed by the check (a double-click sends once)
 * and released by the caller when the send fails.
 *  - The dashboard login runs `guardOtpRequest`: the per-IP windows count
 *    every attempt (also one whose e-mail fails), the rest is only READ;
 *    `chargeOtpSent` charges the address and the brake after the send.
 *  - The platform `auth` module sends through the module e-mail path, which
 *    can also refuse a send (e-mail paused, the app's share used up) — it
 *    runs `checkOtpRequest` (every counter only READ; its route has its own
 *    per-IP attempt limit) and `chargeOtpRequest` (the per-IP windows too)
 *    once the code went out. A user who retries while e-mail is paused is
 *    not left limited after the pause by attempts that sent nothing.
 * Two concurrent checks may both pass the last free slot of the brake; the
 * per-e-mail hour is serialized by the cooldown, and the module e-mail
 * budgets (per app and per workspace, @drobek/modules mail-guard) bound the
 * module's sends.
 *
 * SCOPES: `scope` undefined = the dashboard login (the original keys);
 * `eu:<app_id>` = the end users of one app (platform module `auth`). A scoped
 * request has its OWN per-IP, per-e-mail and hourly counters, cooldown and
 * auto-pause (one app's abuse never pauses the dashboard login or another
 * app), and still obeys the operator-wide switches that protect the mailbox:
 * `OTP_LOGIN_DISABLED`, the manual kill switch and the dashboard's global
 * auto-pause.
 */
import { createHash, randomInt } from 'node:crypto';
import { getRedis, hitFixedWindow, ipNetwork, peekFixedWindow, perIpLimitKey } from '@drobek/core';
import { otpKeyPrefix, type OtpScope } from './email-code.server.js';
import { logger, serializeError } from './logger.server.js';
import { maskEmail } from './mask-email.js';
import { rateLimitRedis } from './rate-limit.server.js';

// ---- Fixed windows (limits are env-tunable, windows are not) ----
const IP_SHORT_WINDOW_MS = 15 * 60_000;
const IP_DAILY_WINDOW_MS = 24 * 60 * 60_000;
const EMAIL_HOURLY_WINDOW_MS = 60 * 60_000;
const GLOBAL_WINDOW_MS = 60 * 60_000;
const GLOBAL_AUTOPAUSE_MS = 15 * 60_000;

const KILLSWITCH_KEY = 'drobek:otp:killswitch'; // manual off (operator via redis-cli, no TTL)
const AUTOPAUSE_KEY = 'drobek:otp:autopause'; // automatic pause after the global brake trips (TTL)

// ---- Generic (anti-enumeration) messages — never reveal account existence ----
const MSG_PAUSED =
  'Email sign-in is temporarily unavailable. Please try again in a little while.';
const MSG_IP = 'Too many attempts from this network. Please try again later.';
const MSG_BUSY = 'Sign-in is temporarily unavailable. Please try again shortly.';

/** Tunable limits — env-driven in production, injectable in unit tests. */
export interface OtpGuardLimits {
  ipShortLimit: number;
  ipDailyLimit: number;
  emailHourlyLimit: number;
  emailCooldownMs: number;
  globalHourlyMax: number;
}

function envInt(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: number
): number {
  const n = Number(env[name]);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/** Defaults: 5 / 15 min, 20 / 24 h, 3 / 1 h, 60 s, 100 / h. */
export function otpGuardLimitsFromEnv(
  env: NodeJS.ProcessEnv = process.env
): OtpGuardLimits {
  return {
    ipShortLimit: envInt(env, 'OTP_IP_SHORT_LIMIT', 5),
    ipDailyLimit: envInt(env, 'OTP_IP_DAILY_LIMIT', 20),
    emailHourlyLimit: envInt(env, 'OTP_EMAIL_HOURLY_LIMIT', 3),
    emailCooldownMs: envInt(env, 'OTP_EMAIL_COOLDOWN_MS', 60_000),
    globalHourlyMax: envInt(env, 'OTP_GLOBAL_HOURLY_MAX', 100),
  };
}

/** Caps on codes sent to addresses with no account and no invite. */
interface NewAddressLimits {
  networkHourly: number;
  networkDaily: number;
  hourly: number;
  daily: number;
}

/** Defaults: 5 / h and 10 / 24 h per network, 20 / h and 60 / 24 h per scope. */
function newAddressLimitsFromEnv(env: NodeJS.ProcessEnv = process.env): NewAddressLimits {
  return {
    networkHourly: envInt(env, 'OTP_NEW_NETWORK_HOURLY_MAX', 5),
    networkDaily: envInt(env, 'OTP_NEW_NETWORK_DAILY_MAX', 10),
    hourly: envInt(env, 'OTP_NEW_HOURLY_MAX', 20),
    daily: envInt(env, 'OTP_NEW_DAILY_MAX', 60),
  };
}

export type OtpGuardDecision =
  | { ok: true }
  /** Show the user an error with the given HTTP status (429/503). */
  | { ok: false; kind: 'error'; status: number; reason: string; message: string }
  /** Pretend success and redirect to /login/verify — but send NOTHING new. */
  | { ok: false; kind: 'redirect_verify'; reason: string };

function hashEmail(email: string): string {
  return createHash('sha256').update(email.trim().toLowerCase()).digest('hex');
}

function cooldownKey(emailHash: string, scope?: OtpScope): string {
  return `${otpKeyPrefix(scope)}cd:${emailHash}`;
}

function autopauseKey(scope?: OtpScope): string {
  return scope === undefined ? AUTOPAUSE_KEY : `${otpKeyPrefix(scope)}autopause`;
}

/** Rate-limit bucket of a scope: `otp-ip-15m` / `eu:<app_id>:otp-ip-15m`. */
function bucket(name: string, scope?: OtpScope): string {
  return scope === undefined ? name : `${otpKeyPrefix(scope).slice('drobek:otp:'.length)}${name}`;
}

function logBlock(
  reason: string,
  ctx: { ip?: string; email: string; alert?: boolean; scope?: OtpScope }
): void {
  const meta = {
    event: 'otp_send_blocked',
    reason,
    ...(ctx.scope ? { scope: ctx.scope } : {}),
    ip: ctx.ip ?? 'unknown',
    email: maskEmail(ctx.email),
    emailHash: hashEmail(ctx.email).slice(0, 12),
    ...(ctx.alert ? { alert: true } : {}),
  };
  if (ctx.alert) logger.warn(`[otp-guard] ALERT: ${reason}`, meta);
  else logger.info(`[otp-guard] blocked: ${reason}`, meta);
}

/** Log a successful code send (the login route calls this after the e-mail). */
export function logOtpSent(ctx: { ip?: string; email: string; scope?: OtpScope }): void {
  logger.info('[otp-guard] sent', {
    event: 'otp_send_ok',
    ...(ctx.scope ? { scope: ctx.scope } : {}),
    ip: ctx.ip ?? 'unknown',
    email: maskEmail(ctx.email),
    emailHash: hashEmail(ctx.email).slice(0, 12),
  });
}

/**
 * Is OTP sending paused? (env kill switch | manual Redis flag | auto-pause).
 * A scoped check also honours the scope's own auto-pause (`scope_autopause`).
 */
export async function isOtpSendingPaused(scope?: OtpScope): Promise<
  { paused: true; reason: string } | { paused: false }
> {
  if (String(process.env.OTP_LOGIN_DISABLED ?? '') === '1') {
    return { paused: true, reason: 'env_kill_switch' };
  }
  const r = getRedis();
  const [manual, auto, scoped] = await Promise.all([
    r.exists(KILLSWITCH_KEY),
    r.exists(AUTOPAUSE_KEY),
    scope === undefined ? Promise.resolve(0) : r.exists(autopauseKey(scope)),
  ]);
  if (manual) return { paused: true, reason: 'manual_kill_switch' };
  if (auto) return { paused: true, reason: 'global_autopause' };
  if (scoped) return { paused: true, reason: 'scope_autopause' };
  return { paused: false };
}

/**
 * Call when the e-mail send FAILED: releases the per-e-mail cooldown, so the
 * user can retry immediately, and gives back what a new address took from its
 * caps (pass the same `ip` and `known` as to the check).
 */
export async function releaseOtpCooldown(
  email: string,
  scope?: OtpScope,
  taken: { ip?: string; known?: boolean } = {}
): Promise<void> {
  try {
    await getRedis().del(cooldownKey(hashEmail(email), scope));
    if (taken.known === false) await giveBack(newAddressWindows(taken.ip, scope));
  } catch {
    /* best-effort */
  }
}

interface NewAddressWindow {
  reason: string;
  key: string;
  limit: number;
  windowMs: number;
}

function newAddressWindows(ip: string | undefined, scope?: OtpScope): NewAddressWindow[] {
  const limits = newAddressLimitsFromEnv();
  const network = ipNetwork(ip);
  const at = (name: string, key: string) => `drobek:rl:${name}:${key}`;
  return [
    ...(network
      ? [
          { reason: 'new_network_hourly', key: at('otp-new-net-1h', network), limit: limits.networkHourly, windowMs: EMAIL_HOURLY_WINDOW_MS },
          { reason: 'new_network_daily', key: at('otp-new-net-24h', network), limit: limits.networkDaily, windowMs: IP_DAILY_WINDOW_MS },
        ]
      : []),
    { reason: 'new_hourly', key: at(bucket('otp-new-1h', scope), 'all'), limit: limits.hourly, windowMs: GLOBAL_WINDOW_MS },
    { reason: 'new_daily', key: at(bucket('otp-new-24h', scope), 'all'), limit: limits.daily, windowMs: IP_DAILY_WINDOW_MS },
  ];
}

async function giveBack(windows: NewAddressWindow[]): Promise<void> {
  for (const w of windows) await hitFixedWindow(getRedis(), w.key, w.windowMs, -1);
}

/** Take one slot of every new-address cap, or none of them and the cap that was full. */
async function takeNewAddressSlot(ip: string | undefined, scope?: OtpScope): Promise<(NewAddressWindow & { ttlMs: number }) | null> {
  const taken: NewAddressWindow[] = [];
  for (const w of newAddressWindows(ip, scope)) {
    const { count, ttlMs } = await hitFixedWindow(getRedis(), w.key, w.windowMs);
    taken.push(w);
    if (count > w.limit) {
      await giveBack(taken);
      return { ...w, ttlMs };
    }
  }
  return null;
}

// ---- The duration of a real send, for answers that sent nothing ----
const SEND_SAMPLES = 20;
const sendDurations: number[] = [];

/** Run the send and remember how long it took. */
export async function timedSend<T>(send: () => Promise<T>): Promise<T> {
  const t = Date.now();
  const result = await send();
  sendDurations.push(Date.now() - t);
  if (sendDurations.length > SEND_SAMPLES) sendDurations.shift();
  return result;
}

/** Wait as long as one of the last sends took (0.3–0.8 s before there was one), so "nothing was sent" does not show in the timing. */
export async function waitLikeASend(): Promise<void> {
  const ms = sendDurations.length > 0 ? sendDurations[randomInt(sendDurations.length)] : randomInt(300, 800);
  await new Promise((resolve) => setTimeout(resolve, ms));
}

/** Step 0: the kill switch / auto-pause as a refusal, or null. */
async function pausedDecision(ip: string | undefined, email: string, scope?: OtpScope): Promise<OtpGuardDecision | null> {
  const paused = await isOtpSendingPaused(scope);
  if (!paused.paused) return null;
  logBlock(paused.reason, {
    ip,
    email,
    scope,
    alert: paused.reason === 'global_autopause' || paused.reason === 'scope_autopause',
  });
  return { ok: false, kind: 'error', status: 503, reason: paused.reason, message: MSG_PAUSED };
}

/** The current value of a fixed-window counter of `rateLimitRedis` (0 when absent; `peekFixedWindow`). */
async function counterValue(bucketName: string, key: string, windowMs: number): Promise<number> {
  return peekFixedWindow(getRedis(), `drobek:rl:${bucketName}:${key}`, windowMs);
}

interface OtpRequestArgs {
  ip: string | undefined;
  email: string;
  limits?: OtpGuardLimits;
  /** undefined = the dashboard login; `eu:<app_id>` = one app's end users. */
  scope?: OtpScope;
  /** false = the address has no account and no invite here (layer 6 applies); unset = not a question for this caller. */
  known?: boolean;
}

/**
 * Every layer in order. The per-IP windows are charged for this attempt
 * (`chargeIp`) or only read; the per-e-mail hour and the hourly brake are
 * only read — the caller charges them once the code went out. The cooldown
 * is claimed. FAIL-CLOSED on Redis errors.
 */
async function decide(args: OtpRequestArgs, chargeIp: boolean): Promise<OtpGuardDecision> {
  const { ip, email, scope } = args;
  const limits = args.limits ?? otpGuardLimitsFromEnv();
  const emailHash = hashEmail(email);

  try {
    // 0. Kill switch / auto-pause
    const paused = await pausedDecision(ip, email, scope);
    if (paused) return paused;

    // 1 + 2. per-IP windows (skipped without a client IP)
    const ipKey = perIpLimitKey(ip, scope === undefined ? 'otp-ip' : 'eu:otp-ip', logger);
    const ipWindows = [
      { name: 'otp-ip-15m', limit: limits.ipShortLimit, windowMs: IP_SHORT_WINDOW_MS, reason: 'ip_short' },
      { name: 'otp-ip-24h', limit: limits.ipDailyLimit, windowMs: IP_DAILY_WINDOW_MS, reason: 'ip_daily' },
    ];
    if (ipKey) {
      for (const w of ipWindows) {
        const within = chargeIp
          ? (await rateLimitRedis(bucket(w.name, scope), ipKey, w.limit, w.windowMs)).ok
          : (await counterValue(bucket(w.name, scope), ipKey, w.windowMs)) < w.limit;
        if (!within) {
          logBlock(w.reason, { ip, email, scope, alert: true });
          return { ok: false, kind: 'error', status: 429, reason: w.reason, message: MSG_IP };
        }
      }
    }

    // 3. per-e-mail cooldown — atomic SET NX PX, claimed now so a double-click
    //    sends once. First of the e-mail checks.
    const r = getRedis();
    const acquired = await r.set(cooldownKey(emailHash, scope), '1', 'PX', limits.emailCooldownMs, 'NX');
    if (acquired === null) {
      // A code was just sent → send nothing new, redirect to verify (generic).
      logBlock('cooldown', { ip, email, scope });
      return { ok: false, kind: 'redirect_verify', reason: 'cooldown' };
    }

    // 4. per-e-mail hourly limit (codes that went out)
    if ((await counterValue(bucket('otp-email-1h', scope), emailHash, EMAIL_HOURLY_WINDOW_MS)) >= limits.emailHourlyLimit) {
      logBlock('email_hourly', { ip, email, scope });
      return { ok: false, kind: 'redirect_verify', reason: 'email_hourly' };
    }

    // 5. Hourly brake (codes that went out, server-wide or in the scope)
    if ((await counterValue(bucket('otp-global-1h', scope), 'all', GLOBAL_WINDOW_MS)) >= limits.globalHourlyMax) {
      // Auto-pause: temporarily stop ALL sends — protect the mailbox before
      // the provider does it for us.
      await r.set(autopauseKey(scope), '1', 'PX', GLOBAL_AUTOPAUSE_MS);
      logger.warn('[otp-guard] ALERT: global hourly OTP cap exceeded — auto-pausing sends', {
        event: 'otp_global_brake',
        ...(scope ? { scope } : {}),
        max: limits.globalHourlyMax,
        autopauseMs: GLOBAL_AUTOPAUSE_MS,
        alert: true,
      });
      logBlock('global_brake', { ip, email, scope, alert: true });
      return { ok: false, kind: 'error', status: 503, reason: 'global_brake', message: MSG_PAUSED };
    }

    // 6. New addresses: answered like a sent code, whatever cap was full.
    if (args.known === false) {
      const full = await takeNewAddressSlot(ip, scope);
      if (full) {
        const alert = (await r.set(`${full.key}:alerted`, '1', 'PX', Math.max(1, full.ttlMs), 'NX')) !== null;
        logBlock(full.reason, { ip, email, scope, alert });
        return { ok: false, kind: 'redirect_verify', reason: full.reason };
      }
    }

    return { ok: true };
  } catch (err) {
    // FAIL-CLOSED: if we cannot enforce the limits (typically a Redis outage)
    // we do NOT send e-mails — protect the mailbox.
    logger.error('[otp-guard] guard error — fail-closed', {
      ...(scope ? { scope } : {}),
      err: serializeError(err),
      email: maskEmail(email),
    });
    return { ok: false, kind: 'error', status: 503, reason: 'guard_error', message: MSG_BUSY };
  }
}

/**
 * The dashboard login: run all protection layers. The per-IP windows count
 * this attempt, also when its e-mail then fails; the per-e-mail hour and the
 * hourly brake are only read — charge a code that went out with
 * `chargeOtpSent`. Limits injectable for unit tests.
 */
export async function guardOtpRequest(args: OtpRequestArgs): Promise<OtpGuardDecision> {
  return decide(args, true);
}

/**
 * Every layer of `guardOtpRequest`, but the per-IP windows are only READ as
 * well — nothing is charged until `chargeOtpRequest` runs after the code
 * went out. The per-e-mail cooldown IS claimed (release it with
 * `releaseOtpCooldown` when the send fails). FAIL-CLOSED on Redis errors.
 */
export async function checkOtpRequest(args: OtpRequestArgs): Promise<OtpGuardDecision> {
  return decide(args, false);
}

/** Best-effort: the code is already sent, so a Redis error is logged, not thrown. */
async function charge(ip: string | undefined, email: string, scope?: OtpScope): Promise<void> {
  const uncapped = Number.MAX_SAFE_INTEGER;
  const ipKey = ip?.trim();
  try {
    if (ipKey) {
      await rateLimitRedis(bucket('otp-ip-15m', scope), ipKey, uncapped, IP_SHORT_WINDOW_MS);
      await rateLimitRedis(bucket('otp-ip-24h', scope), ipKey, uncapped, IP_DAILY_WINDOW_MS);
    }
    await rateLimitRedis(bucket('otp-email-1h', scope), hashEmail(email), uncapped, EMAIL_HOURLY_WINDOW_MS);
    await rateLimitRedis(bucket('otp-global-1h', scope), 'all', uncapped, GLOBAL_WINDOW_MS);
  } catch (err) {
    logger.error('[otp-guard] could not charge a sent code', {
      ...(scope ? { scope } : {}),
      err: serializeError(err),
      email: maskEmail(email),
    });
  }
}

/**
 * After `guardOtpRequest` (it already counted the attempt per IP): charge
 * one sent code to the per-e-mail hour and the hourly brake. Call it only
 * after the code went out. Best-effort: a Redis error is logged, not thrown.
 */
export async function chargeOtpSent(args: { email: string; scope?: OtpScope }): Promise<void> {
  await charge(undefined, args.email, args.scope);
}

/**
 * After `checkOtpRequest`: charge one sent code to every counter it read —
 * the per-IP windows (when the IP is known), the per-e-mail hour and the
 * scope's hour. Call it only after the code went out. Best-effort: a Redis
 * error is logged, not thrown.
 */
export async function chargeOtpRequest(args: { ip: string | undefined; email: string; scope?: OtpScope }): Promise<void> {
  await charge(args.ip, args.email, args.scope);
}
