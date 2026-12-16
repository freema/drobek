/**
 * `/__drobek/v1/auth/…` on every app host:
 *
 *   GET  challenge                  → { challenge } the automatic check the
 *                                     page solves before send-code
 *   POST send-code { email, proof } → e-mail a 6-digit code (proof, then allowlist)
 *   POST verify    { email, code }  → session cookie + { user }
 *   GET  me                         → { user | null } (+ rolls the session)
 *   POST logout                     → { ok: true } (+ clears the cookie)
 *   GET  providers                  → { providers: [{ id, label }] } — the
 *                                     sign-in methods that are on
 *   POST begin { provider, return_to? } → { url } of the IdP (+ flow cookie)
 *   GET  complete?code=             → session cookie + 302 return_to
 *                                     (provider sign-in, see flow.ts)
 *
 * The code and its limits are the dashboard login's own machinery from
 * @drobek/auth (atomic INCR guess counter; the OTP guard layers),
 * scoped to `eu:<app_id>` so one app's end users never share codes, counters
 * or pauses with the dashboard or another app. Sessions are the core
 * end-user sessions of @drobek/modules (`drobek:eu:<app_id>:<token>`, epoch
 * revocation), so every other module sees the signed-in user as
 * `ctx.principal` without importing this one.
 */
import {
  CODE_TTL_S,
  chargeOtpRequest,
  checkOtpRequest,
  consumeEmailLoginCode,
  createEmailLoginCode,
  isKnownAddress,
  issueProofChallenge,
  logOtpSent,
  maskEmail,
  otpGuardLimitsFromEnv,
  redeemProof,
  releaseOtpCooldown,
  timedSend,
  waitLikeASend,
  type OtpGuardLimits,
} from '@drobek/auth';
import { pathRouting } from '@drobek/apps';
import { getRedis } from '@drobek/core';
import {
  END_USER_SESSION_TTL_SEC,
  ModuleError,
  isModuleError,
  createEndUserSession,
  destroyEndUserSession,
  endUserCookieHeader,
  endUserCookieScope,
  endUserCookiesSecure,
  loadEndUserSession,
  readEndUserToken,
  renewEndUserSession,
  respond,
  z,
  type EndUserRedis,
  type ModuleContext,
  type ModuleRouter,
} from '@drobek/modules';
import { dbErrorForLog } from '@drobek/db';
import { mailTransportDown, undeliverableDomain } from '@drobek/email';
import type { AuthSignedInObserver } from '@drobek/modules';
import { EMAIL_CODE_KEY, decideSignIn, methodEnabled, type AccessResult, type AuthConfig } from './config.js';
import { currentUser } from './current.js';
import { begin, beginBody, complete } from './flow.js';
import { SIGNED_IN_SLOT, notifySignedIn, signInMethods } from './providers.js';
import type { AuthUserRow } from './schema.js';
import {
  appDisplayName,
  countUsers,
  findUserByEmail,
  isWorkspaceEditor,
  recordSignIn,
  setUserRole,
} from './users.js';

type Ctx = ModuleContext<AuthConfig>;

export interface PublicUser {
  id: string;
  email: string;
  role: 'user' | 'admin';
}

const ATTEMPT_WINDOW_MS = 15 * 60_000;
const MAX_NAME = 60;

const emailField = z.string().trim().toLowerCase().max(254).pipe(z.email({ message: 'must be an e-mail address' }));
const sendCodeBody = z.strictObject({ email: emailField, proof: z.string().max(200).optional() });
const verifyBody = z.strictObject({
  email: emailField,
  code: z.string().trim().regex(/^\d{6}$/, 'must be the 6-digit code from the e-mail'),
});

function redis(): EndUserRedis {
  return getRedis() as unknown as EndUserRedis;
}

/** The OTP scope of one app's end users (keys `drobek:otp:eu:<app_id>:…`). */
export function otpScope(appId: string): string {
  return `eu:${appId}`;
}

function publicUser(row: Pick<AuthUserRow, 'id' | 'email' | 'role'>): PublicUser {
  return { id: row.id, email: row.email, role: row.role };
}

/** A name that is safe on one line of plain text: no control characters, capped. */
export function safeName(name: string): string {
  const clean = name.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ').replace(/\s{2,}/g, ' ').trim();
  return clean.length > MAX_NAME ? `${clean.slice(0, MAX_NAME - 1)}…` : clean || 'this app';
}

/** The Host header, if it is a plain host[:port] (it is already a resolved app host). */
function safeHost(host: string | null): string | null {
  const h = (host ?? '').trim().toLowerCase();
  return /^[a-z0-9.-]+(?::\d{1,5})?$/.test(h) ? h : null;
}

export function signInEmail(input: { appName: string; host: string | null; code: string }): { subject: string; text: string } {
  const name = safeName(input.appName);
  const where = input.host ? ` on ${input.host}` : '';
  return {
    subject: `${input.code} is your sign-in code for ${name}`,
    text: [
      `Your sign-in code for "${name}":`,
      '',
      input.code,
      '',
      `Enter it${where} within ${Math.round(CODE_TTL_S / 60)} minutes. It works once.`,
      'If you did not try to sign in, ignore this e-mail: nobody can sign in without the code.',
    ].join('\n'),
  };
}

/** The e-mail code is turned off for this app (`providers.emailCode.enabled: false`). */
function assertEmailCodeOn(ctx: Ctx): void {
  if (!methodEnabled(ctx.config, 'email')) {
    throw new ModuleError('provider_not_enabled', 'Sign-in with an e-mail code is turned off for this app — use drobek.auth.signIn(<provider>).', {
      status: 404,
    });
  }
}

function notAllowed(): ModuleError {
  return new ModuleError('email_not_allowed', 'This e-mail address may not sign in to this app.', { status: 403 });
}

/**
 * The app's hourly code cap: AUTH_CODES_PER_APP_HOUR, but never more than the
 * app's share of the server's sign-in e-mail budget — the app
 * pauses on its own before it could eat into other apps' sign-in codes.
 */
export function appHourlyCodeCap(limit: number, signInShare: number | undefined): number {
  return signInShare !== undefined && signInShare > 0 ? Math.min(limit, signInShare) : limit;
}

async function guardLimits(ctx: Ctx): Promise<OtpGuardLimits> {
  const l = await ctx.limits();
  return {
    ipShortLimit: l.AUTH_CODES_PER_IP_15MIN,
    ipDailyLimit: l.AUTH_CODES_PER_IP_DAY,
    emailHourlyLimit: l.AUTH_CODES_PER_EMAIL_HOUR,
    emailCooldownMs: otpGuardLimitsFromEnv().emailCooldownMs,
    globalHourlyMax: appHourlyCodeCap(l.AUTH_CODES_PER_APP_HOUR, ctx.email.signInShare),
  };
}

/** Who `email` is to this app right now (allowlist, workspace editors, disabled, end-user cap). */
async function checkSignIn(
  ctx: Ctx,
  email: string
): Promise<{ access: Extract<AccessResult, { allowed: true }>; existing: AuthUserRow | null }> {
  const workspaceEditor = await isWorkspaceEditor(ctx.db, ctx.app.workspaceId, email);
  const access = decideSignIn({ config: ctx.config, email, workspaceEditor });
  const existing = await findUserByEmail(ctx.db, ctx.app.id, email);
  if (!access.allowed || existing?.disabledAt) {
    ctx.log.info('auth: sign-in refused', {
      app_id: ctx.app.id,
      reason: access.allowed ? 'disabled' : 'not_allowed',
      email: maskEmail(email),
    });
    throw notAllowed();
  }
  if (!existing) {
    const max = (await ctx.limits()).END_USERS_MAX_PER_APP;
    if ((await countUsers(ctx.db, ctx.app.id)) >= max) {
      throw new ModuleError('limit_exceeded', `This app already has its maximum of ${max} users.`, {
        details: { limit: 'END_USERS_MAX_PER_APP', value: max },
      });
    }
  }
  return { access, existing };
}

/**
 * The page did the automatic check (`GET challenge`), or the request is
 * refused before anything is looked up or sent. A request without any proof
 * may come from an sdk.js of an earlier release that the browser keeps as
 * immutable: `Clear-Site-Data` drops it, so reloading the page is enough.
 */
async function assertProof(proof: string | undefined, scope: string, ip: string | undefined): Promise<void> {
  const result = await redeemProof(proof, { scope, ip });
  if (result.ok) return;
  if (result.reason === 'unavailable') throw new ModuleError('unavailable', 'Sign-in is unavailable right now. Try again in a moment.');
  throw new ModuleError('proof_required', 'The automatic check of this form is missing. Reload the page and try again. Code must use drobek.auth.sendCode(email) or <LoginGate>.', {
    status: 403,
    details: { reason: result.reason },
    ...(proof === undefined ? { headers: { 'Clear-Site-Data': '"cache"' } } : {}),
  });
}

/** The server's mail is down for everyone (@drobek/email mail-health). */
function mailDown(): ModuleError {
  return new ModuleError('unavailable', 'Sign-in e-mails cannot be sent right now. This is a problem of this server, not of the address. Try again later.', {
    details: { reason: 'email_down' },
    headers: { 'Retry-After': '900' },
  });
}

/**
 * Did somebody of this app name the address: it has signed in here before,
 * the allowlist or the admins contain it or its domain, or the person has a
 * drobek account? Otherwise only `allow.anyone` lets it in, and it is a new
 * address for the OTP guard.
 */
async function knownToApp(ctx: Ctx, email: string, existing: AuthUserRow | null): Promise<boolean> {
  const account = await isKnownAddress(email);
  const named = decideSignIn({ config: { ...ctx.config, allow: { ...ctx.config.allow, anyone: false } }, email, workspaceEditor: false });
  return account || named.allowed || existing !== null;
}

function sessionCookie(token: string, appId: string): Record<string, string> {
  return {
    'Set-Cookie': endUserCookieHeader(token, { maxAgeSec: END_USER_SESSION_TTL_SEC }, endUserCookiesSecure(), endUserCookieScope(appId)),
  };
}

function clearedCookie(appId: string): Record<string, string> {
  return { 'Set-Cookie': endUserCookieHeader('', { maxAgeSec: 0, clear: true }, endUserCookiesSecure(), endUserCookieScope(appId)) };
}

function pathRoutingOn(): boolean {
  try {
    return pathRouting();
  } catch {
    return false;
  }
}

export function registerRoutes(r: ModuleRouter<AuthConfig>): void {
  const attempts = { bucket: 'attempts', max: 'AUTH_ATTEMPTS_PER_IP_15MIN', windowMs: ATTEMPT_WINDOW_MS, per: 'ip' as const };

  r.get('/challenge', { rule: 'public' }, (_req, ctx) =>
    respond(200, { challenge: issueProofChallenge(otpScope(ctx.app.id)) }, { 'Cache-Control': 'no-store' })
  );

  r.post('/send-code', { rule: 'public', body: sendCodeBody, rateLimit: attempts, maxBodyBytes: 1024 }, async (req, ctx) => {
    const email = req.body.email;
    assertEmailCodeOn(ctx);
    const scope = otpScope(ctx.app.id);
    const ip = req.clientIp ?? undefined;
    await assertProof(req.body.proof, scope, ip);
    const { existing } = await checkSignIn(ctx, email);
    if (await undeliverableDomain(email)) {
      throw new ModuleError('invalid_request', 'This address cannot receive e-mail: its domain has no mail server.', {
        details: [{ path: 'email', message: 'the domain has no mail server' }],
      });
    }

    const known = await knownToApp(ctx, email, existing);
    const sent = { sent: true as const, email, expires_in: CODE_TTL_S };
    // The OTP counters are only READ here and charged once the code went out:
    // a send the module e-mail guard refuses (paused, the app's
    // share used up) costs the user nothing, so retries during a pause do not
    // leave them limited after it.
    const decision = await checkOtpRequest({ ip, email, limits: await guardLimits(ctx), scope, known });
    if (!decision.ok) {
      // A code went out a moment ago (cooldown), this address had its hourly
      // share or new addresses theirs: answer exactly like a send, after as
      // long as one takes, and send nothing new.
      if (decision.kind === 'redirect_verify') {
        await waitLikeASend();
        if (await mailTransportDown()) throw mailDown();
        return sent;
      }
      if (decision.status === 429) {
        throw new ModuleError('rate_limited', 'Too many sign-in codes from here. Try again later.', {
          headers: { 'Retry-After': decision.reason === 'ip_short' ? '900' : '3600' },
        });
      }
      throw new ModuleError('unavailable', 'Sign-in e-mails are paused for a while. Try again later.', {
        headers: { 'Retry-After': '900' },
      });
    }

    const code = await createEmailLoginCode(email, ip, scope);
    const appName = await appDisplayName(ctx.db, ctx.app.id, ctx.app.slug);
    const message = signInEmail({ appName, host: safeHost(req.header('host')), code });
    try {
      const out = await timedSend(() => ctx.email.send({ to: { signInAddress: email }, ...message }));
      if (out.sent !== 1) throw new Error('the address was not accepted');
    } catch (err) {
      await releaseOtpCooldown(email, scope, { ip, known });
      // The server's sign-in e-mail budget is used up: pass the
      // pause on as it is (details.reason email_paused + Retry-After).
      if (isModuleError(err) && (err.details as { reason?: unknown } | undefined)?.reason === 'email_paused') throw err;
      ctx.log.error('auth: sign-in e-mail failed', { app_id: ctx.app.id, email: maskEmail(email), error: dbErrorForLog(err) });
      if (await mailTransportDown()) throw mailDown();
      throw new ModuleError('unavailable', 'The sign-in e-mail could not be sent. Try again in a moment.');
    }
    await chargeOtpRequest({ ip, email, scope });
    logOtpSent({ ip, email, scope });
    return sent;
  });

  r.post('/verify', { rule: 'public', body: verifyBody, rateLimit: attempts, maxBodyBytes: 1024 }, async (req, ctx) => {
    const { email, code } = req.body;
    assertEmailCodeOn(ctx);
    const consumed = await consumeEmailLoginCode(email, code, otpScope(ctx.app.id));
    if (!consumed.ok) {
      if (consumed.reason === 'too_many_attempts') {
        throw new ModuleError('too_many_attempts', 'Too many wrong codes. Request a new code.', { status: 429 });
      }
      throw new ModuleError('invalid_code', 'That code is not valid or has expired. Check it, or request a new code.', { status: 400 });
    }
    // The allowlist may have changed since the code was sent — decide again.
    const { access, existing } = await checkSignIn(ctx, email);
    const row = await recordSignIn(ctx.db, ctx.app.id, email, access.role);
    const token = await createEndUserSession(redis(), ctx.app.id, { ...publicUser(row), provider: 'email' });
    await ctx.audit('sign_in', { user_id: row.id, role: row.role, new_user: !existing, provider: 'email' });
    void notifySignedIn(ctx.contributions<AuthSignedInObserver>(SIGNED_IN_SLOT), {
      app: ctx.app,
      user: publicUser(row),
      provider: 'email',
      isNew: !existing,
      db: ctx.db,
      log: ctx.log,
    });
    return respond(200, { user: publicUser(row) }, sessionCookie(token, ctx.app.id));
  });

  r.get('/me', { rule: 'public' }, async (req, ctx) => {
    const token = readEndUserToken(req.header('cookie'), endUserCookiesSecure(), endUserCookieScope(ctx.app.id));
    if (!token) return { user: null };
    const store = redis();
    const session = await loadEndUserSession(store, ctx.app.id, token);
    if (!session) return respond(200, { user: null }, clearedCookie(ctx.app.id));

    // The same decision core makes for every module request (current.ts):
    // removed from the allowlist, disabled or deleted → signed out; the role
    // follows the config (and is written back to the row here).
    const now = await currentUser(ctx.db, ctx.app, ctx.config, session, ctx.contributions);
    if (!now) {
      await destroyEndUserSession(store, ctx.app.id, token);
      return respond(200, { user: null }, clearedCookie(ctx.app.id));
    }
    const user: PublicUser = now.user;
    if (now.row.role !== user.role) await setUserRole(ctx.db, ctx.app.id, user.id, user.role);
    await renewEndUserSession(store, ctx.app.id, token, { ...session, ...user });
    return respond(200, { user }, sessionCookie(token, ctx.app.id));
  });

  r.post('/logout', { rule: 'public' }, async (req, ctx) => {
    const token = readEndUserToken(req.header('cookie'), endUserCookiesSecure(), endUserCookieScope(ctx.app.id));
    if (token) await destroyEndUserSession(redis(), ctx.app.id, token);
    return respond(200, { ok: true }, clearedCookie(ctx.app.id));
  });

  // ── sign-in providers (flow.ts) ──

  // Path routing turns provider sign-in off (flow.ts): only the e-mail code is listed there.
  r.get('/providers', { rule: 'public' }, (_req, ctx) => ({
    providers: signInMethods(ctx.contributions, ctx.config).filter((m) => m.id === EMAIL_CODE_KEY || !pathRoutingOn()),
  }));

  r.post('/begin', { rule: 'public', body: beginBody, rateLimit: attempts, maxBodyBytes: 4096 }, (req, ctx) =>
    begin(ctx, { provider: req.body.provider, return_to: req.body.return_to, host: req.header('host') })
  );

  // A top-level navigation from the dashboard host's redirect: no SDK header
  // (GET is never CSRF-checked). The single-use code bound to this app host
  // and the flow cookie of the browser that began the sign-in protect it.
  r.get('/complete', { rule: 'public', rateLimit: attempts }, (req, ctx) =>
    complete(ctx, { code: req.query.code, host: req.header('host'), cookie: req.header('cookie') })
  );
}
