/**
 * GET/POST /login — server half of the route module. Split from
 * the component file so the client bundle never touches server-only deps
 * (redis/db/nodemailer); both apps re-export this next to ./login.tsx.
 * Typed with the generic react-router arg types — the package cannot use the
 * app-generated ./+types/* (RR7 typegen is app-local).
 */
import {
  data,
  redirect,
  type ActionFunctionArgs,
  type LoaderFunctionArgs,
} from 'react-router';
import {
  createEmailLoginCode,
  getClientIp,
  isValidAuthEmail,
  normalizeAuthEmail,
} from '../email-code.server.js';
import { docPageUrl } from '@drobek/agent-dx';
import { mailTransportDown, undeliverableDomain } from '@drobek/email';
import { issueProofChallenge, redeemProof } from '../form-proof.server.js';
import { isGoogleLoginEnabled } from '../google-oauth.server.js';
import {
  chargeOtpSent,
  guardOtpRequest,
  logOtpSent,
  releaseOtpCooldown,
  timedSend,
  waitLikeASend,
} from '../otp-guard.server.js';
import { isKnownAddress } from '../known-address.server.js';
import {
  loginReturnCookieHeader,
  safeReturnPath,
} from '../return-to.server.js';
import { getSessionUser } from '../session.server.js';
import { logger, serializeError } from '../logger.server.js';
import { maskEmail } from '../mask-email.js';
import { mayHoldAccount } from '../personal.server.js';

// ONE generic message for every Google-login failure mode — the real
// reason is logged server-side only (no detail leak to the browser).
const GENERIC_GOOGLE_ERROR =
  'Google sign-in did not complete. Please try again, or sign in with an email code below.';

/** The operator's mail transport refuses everything (@drobek/email mail-health): trying again at once is no use. */
function mailDownMessage(): string {
  const other = isGoogleLoginEnabled() ? 'Continue with Google below, or try again later.' : 'Please try again later.';
  return `Sign-in emails cannot be sent right now. This is a problem on our side, not with your address. ${other}`;
}

/** A form error. Every answer carries a fresh challenge: the one this request used is spent. `retry`: the page may send again by itself. */
function formError(error: string, status: number, retry = false) {
  return data({ error, retry, proof: issueProofChallenge() }, { status });
}

export async function loader({ request }: LoaderFunctionArgs) {
  const url = new URL(request.url);
  // A same-origin ?returnTo= (e.g. the OAuth /oauth/authorize URL) is
  // stashed in a cookie so the email-code + Google round-trips land back there
  // instead of on /me. Only same-origin relative paths survive validation.
  const returnTo = safeReturnPath(url.searchParams.get('returnTo'));

  const user = await getSessionUser(request);
  if (user) throw redirect(returnTo ?? '/me');

  const body = {
    googleEnabled: isGoogleLoginEnabled(),
    docsUrl: docPageUrl('overview'),
    // Solved by the page before it may ask for a code (form-proof.server.ts).
    proof: issueProofChallenge(),
    mailDown: (await mailTransportDown()) ? mailDownMessage() : null,
    googleError:
      url.searchParams.get('error') === 'google' ? GENERIC_GOOGLE_ERROR : null,
    // The redirect after /me/delete.
    accountDeleted: url.searchParams.get('deleted') === 'account',
  };
  if (returnTo) {
    return data(body, {
      headers: { 'Set-Cookie': loginReturnCookieHeader(returnTo) },
    });
  }
  return body;
}

export async function action({ request }: ActionFunctionArgs) {
  const form = await request.formData();
  const raw = String(form.get('email') ?? '');
  const email = normalizeAuthEmail(raw);

  // Server-side sanity check; the input itself is type=email.
  if (!isValidAuthEmail(email)) {
    return formError('Enter a valid email address.', 400);
  }

  const ip = getClientIp(request);

  // Before anything else is looked at or sent: the page did its automatic check.
  const proof = await redeemProof(form.get('proof'), { ip });
  if (!proof.ok) {
    if (proof.reason === 'unavailable') return formError('Sign-in is temporarily unavailable. Please try again shortly.', 503);
    return proof.reason === 'stale'
      ? formError('This page was open for too long. Please try again.', 409, true)
      : formError('The automatic check of this form did not finish. Turn on JavaScript, reload the page and try again.', 403);
  }

  // The same for an address with an account and one without.
  if (await undeliverableDomain(email)) {
    return formError('This address cannot receive email: its domain has no mail server. Check it for a typo.', 400);
  }

  // Nothing is sent, and the answer must not tell: it looks like a sent code and takes as long.
  const pretendSent = async () => {
    await waitLikeASend();
    if (await mailTransportDown()) return formError(mailDownMessage(), 503);
    throw redirect(`/login/verify?${new URLSearchParams({ email })}`);
  };

  // A personal instance (path routing) sends codes to its owner only.
  if (!mayHoldAccount(email)) return pretendSent();

  // Layered protection: kill switch → per-IP → per-email → global brake → new addresses.
  // The per-IP windows count this attempt; the address's hourly share and
  // the global brake count only a code that went out (chargeOtpSent below).
  const known = await isKnownAddress(email);
  const decision = await guardOtpRequest({ ip, email, known });
  if (!decision.ok) {
    if (decision.kind === 'redirect_verify') return pretendSent();
    return formError(decision.message, decision.status);
  }

  const code = await createEmailLoginCode(email, ip);

  try {
    const { sendLoginCodeEmail } = await import(
      '../email/send-login-code.server.js'
    );
    await timedSend(() => sendLoginCodeEmail({ email, code }));
  } catch (err) {
    // Send failed → release the cooldown so the user can retry right away;
    // the address and the brake were not charged.
    await releaseOtpCooldown(email, undefined, { ip, known });
    logger.error('[login] sendLoginCodeEmail failed', {
      err: serializeError(err),
      email: maskEmail(email),
    });
    return (await mailTransportDown())
      ? formError(mailDownMessage(), 503)
      : formError('We could not send the email. Please try again in a moment.', 502);
  }

  await chargeOtpSent({ email });
  logOtpSent({ ip, email });
  throw redirect(`/login/verify?${new URLSearchParams({ email })}`);
}
