/**
 * Is the operator's mail transport refusing everything? A disabled mailbox or
 * a rejected password fails every sign-in code until somebody fixes the
 * account, so it is told apart from a failure of one message:
 *  - the first such failure is logged as ONE `ALERT` line
 *    (`event: email_transport_down`) and handed to the error reporter; while
 *    it lasts both repeat once a day, not once per attempt;
 *  - /healthz shows `mail: "down"` (its status stays 200: restarting drobek
 *    repairs nothing);
 *  - the sign-in forms say so instead of asking people to try again.
 * The state is a Redis key bound to the configured transport: the next mail
 * that goes out clears it, and so does switching to another server, account or
 * provider. Sending is never held back by it.
 */
import { createHash } from 'node:crypto';
import { createConsoleLogger, getRedis, redactForReport, reportError } from '@drobek/core';
import { emailTransportId } from './transport.server.js';

const log = createConsoleLogger('email');

const MAIL_DOWN_KEY = 'drobek:mail:transport_down';
const MAIL_DOWN_ALERTED_KEY = 'drobek:mail:transport_down:alerted';
/** Forgotten after a day without another failed attempt. */
const DOWN_TTL_SEC = 24 * 60 * 60;
const ALERT_EVERY_SEC = 24 * 60 * 60;

/** Which transport the state is about: another host, user or provider starts clean. Holds no readable setting. */
function transportFingerprint(env: NodeJS.ProcessEnv): string {
  const parts = [emailTransportId(env), env.SMTP_HOST, env.SMTP_PORT, env.SMTP_USER, env.EMAIL_FROM];
  return createHash('sha256').update(JSON.stringify(parts.map((p) => p ?? ''))).digest('hex').slice(0, 16);
}

const AUTH_REPLIES = new Set([530, 534, 535, 538]);
const REFUSED = '(?:disabled|suspended|blocked|deactivated|locked)';
const SENDER = '(?:outbound|sending|account|mailbox|sender|domain)';
const SENDER_REFUSED = new RegExp(`\\b${SENDER}\\b.{0,80}\\b${REFUSED}\\b|\\b${REFUSED}\\b.{0,80}\\b${SENDER}\\b`, 'is');
/** A reply about the recipient (address status 5.1.x, mailbox status 5.2.x, or in words): this message only. */
const ABOUT_RECIPIENT = /\b5\.[12]\.\d+\b|recipient|tried to reach|user unknown|no such user/i;

/**
 * Will every other message fail as well? `auth`: the credentials (or the API
 * key) were refused. `account_refused`: the server permanently (5xx) refuses
 * this sender. null: anything else — a busy or unreachable server, a problem
 * with one recipient.
 */
export function permanentTransportFailure(err: unknown): 'auth' | 'account_refused' | null {
  const e = (err ?? {}) as { name?: unknown; code?: unknown; responseCode?: unknown; response?: unknown; command?: unknown };
  if (e.name === 'EmailSendError') return e.code === 'unauthorized' ? 'auth' : null;
  const reply = Number(e.responseCode);
  if (AUTH_REPLIES.has(reply) || (e.code === 'EAUTH' && !(reply >= 400 && reply < 500))) return 'auth';
  if (!(reply >= 500 && reply < 600)) return null;
  const text = String(e.response ?? '');
  if (ABOUT_RECIPIENT.test(text)) return null;
  return e.command === 'MAIL FROM' || SENDER_REFUSED.test(text) ? 'account_refused' : null;
}

/**
 * Note a permanent failure. True when the caller should not report the error
 * itself: the alert has been raised (now or earlier in its interval).
 */
export async function noteTransportFailure(err: unknown, env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  const reason = permanentTransportFailure(err);
  if (reason === null) return false;
  try {
    const redis = getRedis();
    const fingerprint = transportFingerprint(env);
    await redis.set(MAIL_DOWN_KEY, fingerprint, 'EX', DOWN_TTL_SEC);
    if ((await redis.set(`${MAIL_DOWN_ALERTED_KEY}:${fingerprint}`, '1', 'EX', ALERT_EVERY_SEC, 'NX')) === null) return true;
  } catch {
    // Without Redis the alert cannot be deduplicated; one too many is better than none.
  }
  const reply = redactForReport(String((err as { response?: unknown } | null)?.response ?? (err as Error | null)?.message ?? '')).slice(0, 300);
  const message = 'ALERT: the mail transport refuses every message — nobody can get a sign-in code';
  log.error(message, {
    event: 'email_transport_down',
    alert: true,
    audience: 'super_admin',
    transport: emailTransportId(env),
    reason,
    reply,
    fix: 'check the sending account with your mail provider, or switch EMAIL_TRANSPORT; the next mail that goes out clears this',
  });
  void reportError({ level: 'fatal', message, error: err, context: { kind: 'email' } });
  return true;
}

/** A mail went out: clear the state (best effort, never holds up the caller). */
export async function noteTransportSuccess(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  try {
    const cleared = await getRedis().del(MAIL_DOWN_KEY, `${MAIL_DOWN_ALERTED_KEY}:${transportFingerprint(env)}`);
    if (cleared > 0) log.info('the mail transport works again', { event: 'email_transport_up', transport: emailTransportId(env) });
  } catch {
    /* tried again with the next mail */
  }
}

/** Does the configured transport refuse everything right now? Unknown (Redis down) reads as no. */
export async function mailTransportDown(env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  try {
    return (await getRedis().get(MAIL_DOWN_KEY)) === transportFingerprint(env);
  } catch {
    return false;
  }
}
