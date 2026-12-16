/**
 * The human check on the dashboard's /login: a challenge a platform module
 * contributes to the core-hosted `login.check` slot, chosen with
 * HUMAN_CHECK=<its id>. Without one the form sends codes as before.
 *
 * The module describes a widget (a script the page loads and the element it
 * turns into the challenge; the script puts a token into a form field) and
 * a `verify` the OTP guard calls before any per-address work. Its secrets
 * and the values it shows in the page (`publicEnv`, e.g. a site key) are
 * operator env vars, read once at start. A check that throws, times out
 * (HUMAN_CHECK_TIMEOUT_MS) or answers false refuses the code: the mailbox
 * is worth more than one sign-in that has to be retried.
 */
import { createConsoleLogger, type Logger } from './logger.js';

export const HUMAN_CHECK_API_VERSION = 1;
export const HUMAN_CHECK_ID_RE = /^[a-z][a-z0-9]{1,15}$/;
const HUMAN_CHECK_TIMEOUT_DEFAULT_MS = 5_000;
const TIMEOUT_MIN_MS = 500;
const TIMEOUT_MAX_MS = 30_000;
const MAX_TOKEN = 4_096;

/** What /login renders: `<script src=scriptSrc async>` and `<div class=className …attributes>` inside the form. */
export interface HumanCheckWidget {
  /** An https URL. */
  scriptSrc: string;
  className: string;
  /** `data-*` attributes of the element. */
  attributes?: Record<string, string>;
  /** The form field the script fills with the token. */
  tokenField: string;
}

export interface HumanCheckContext {
  /** The values of the env vars the check declared in `secrets`. Never log them. */
  secrets: Readonly<Record<string, string>>;
  /** Aborted after HUMAN_CHECK_TIMEOUT_MS: pass it to `fetch`. */
  signal: AbortSignal;
}

export interface HumanCheck {
  apiVersion?: typeof HUMAN_CHECK_API_VERSION;
  /** `HUMAN_CHECK_ID_RE`; unique within the slot. */
  id: string;
  /** The provider's name for logs and docs (1–40 characters). */
  label: string;
  /** Server-only operator env vars (UPPER_SNAKE). */
  secrets?: string[];
  /** Operator env vars the widget may show in the page (UPPER_SNAKE). */
  publicEnv?: string[];
  widget(publicValues: Readonly<Record<string, string>>): HumanCheckWidget;
  /** True when the token proves a person solved the challenge. */
  verify(input: { token: string; ip: string | undefined }, ctx: HumanCheckContext): Promise<boolean>;
}

interface Installed {
  check: HumanCheck;
  log: Logger;
  secrets: Readonly<Record<string, string>>;
  widget: HumanCheckWidget;
  timeoutMs: number;
}

const KEY = Symbol.for('drobek.auth.humanCheck');
type Holder = { [KEY]?: Installed };

/** HUMAN_CHECK trimmed and lower-cased, or null when unset (no check). */
export function humanCheckId(env: NodeJS.ProcessEnv = process.env): string | null {
  return env.HUMAN_CHECK?.trim().toLowerCase() || null;
}

function humanCheckTimeoutMs(env: NodeJS.ProcessEnv): number | null {
  const v = env.HUMAN_CHECK_TIMEOUT_MS?.trim();
  if (!v) return HUMAN_CHECK_TIMEOUT_DEFAULT_MS;
  const n = Number(v);
  return Number.isInteger(n) && n >= TIMEOUT_MIN_MS && n <= TIMEOUT_MAX_MS ? n : null;
}

/** A start-up refusal for the HUMAN_CHECK_* settings, or null. Names variables only — never a value. */
export function humanCheckConfigError(env: NodeJS.ProcessEnv = process.env): string | null {
  const id = humanCheckId(env);
  if (id !== null && !HUMAN_CHECK_ID_RE.test(id)) {
    return 'HUMAN_CHECK must be empty (no human check on /login) or the id of a module human check (2–16 lowercase letters and digits).';
  }
  if (humanCheckTimeoutMs(env) === null) {
    return `HUMAN_CHECK_TIMEOUT_MS must be milliseconds between ${TIMEOUT_MIN_MS} and ${TIMEOUT_MAX_MS} (default ${HUMAN_CHECK_TIMEOUT_DEFAULT_MS}).`;
  }
  return null;
}

/** The env vars of `secrets` and `publicEnv` that are unset or blank in `env` (names only). */
export function missingHumanCheckEnv(check: Pick<HumanCheck, 'secrets' | 'publicEnv'>, env: NodeJS.ProcessEnv = process.env): string[] {
  return [...(check.secrets ?? []), ...(check.publicEnv ?? [])].filter((name) => !env[name]?.trim());
}

const CLASS_RE = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const FIELD_RE = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const DATA_ATTR_RE = /^data-[a-z0-9-]{1,40}$/;

function widgetProblem(w: HumanCheckWidget): string | null {
  let url: URL;
  try {
    url = new URL(w.scriptSrc);
  } catch {
    return 'its widget scriptSrc is not a URL';
  }
  if (url.protocol !== 'https:') return 'its widget scriptSrc must be an https URL';
  if (!CLASS_RE.test(w.className)) return 'its widget className must be one CSS class name';
  if (!FIELD_RE.test(w.tokenField)) return 'its widget tokenField must be a plain form field name';
  for (const [k, v] of Object.entries(w.attributes ?? {})) {
    if (!DATA_ATTR_RE.test(k)) return `its widget attribute "${k}" is not a data-* attribute`;
    if (typeof v !== 'string' || v.length > 500) return `its widget attribute "${k}" must be a string of at most 500 characters`;
  }
  return null;
}

/**
 * Make `check` the human check of /login (null uninstalls). Reads its env
 * vars and the timeout now and builds the widget; throws when one is missing
 * or the widget is invalid.
 */
export function installHumanCheck(check: HumanCheck | null, env: NodeJS.ProcessEnv = process.env, log?: Logger): void {
  const g = globalThis as Holder;
  if (!check) {
    delete g[KEY];
    return;
  }
  const missing = missingHumanCheckEnv(check, env);
  if (missing.length > 0) throw new Error(`the human check "${check.id}" needs ${missing.join(', ')} in the server env`);
  const problem = humanCheckConfigError({ ...env, HUMAN_CHECK: undefined });
  if (problem) throw new Error(problem);
  const pick = (names: string[] | undefined) => Object.freeze(Object.fromEntries((names ?? []).map((n) => [n, env[n]!.trim()])));
  const widget = check.widget(pick(check.publicEnv));
  const bad = widgetProblem(widget);
  if (bad) throw new Error(`the human check "${check.id}": ${bad}`);
  g[KEY] = {
    check,
    log: log ?? createConsoleLogger('drobek-auth'),
    secrets: pick(check.secrets),
    widget: Object.freeze({ ...widget }),
    timeoutMs: humanCheckTimeoutMs(env)!,
  };
}

/** The id of the installed human check, or null. */
export function installedHumanCheckId(): string | null {
  return (globalThis as Holder)[KEY]?.check.id ?? null;
}

/** The widget /login renders, or null without a human check. */
export function humanCheckWidget(): HumanCheckWidget | null {
  return (globalThis as Holder)[KEY]?.widget ?? null;
}

/** The token the form posted in the widget's field ('' when absent), or null without a human check. */
export function humanCheckToken(form: FormData): string | null {
  const widget = humanCheckWidget();
  if (!widget) return null;
  const v = form.get(widget.tokenField);
  return typeof v === 'string' ? v : '';
}

/**
 * Does `token` pass the installed check? True without one. An empty or
 * oversized token, a false answer, a throw or a timeout → false.
 */
export async function verifyHumanCheck(token: string | null, ip: string | undefined): Promise<boolean> {
  const installed = (globalThis as Holder)[KEY];
  if (!installed) return true;
  const t = token?.trim() ?? '';
  if (!t || t.length > MAX_TOKEN) return false;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), installed.timeoutMs);
  try {
    const answer = await Promise.race([
      installed.check.verify({ token: t, ip }, { secrets: installed.secrets, signal: ac.signal }),
      new Promise<never>((_, reject) => ac.signal.addEventListener('abort', () => reject(new Error('timed out')), { once: true })),
    ]);
    return answer === true;
  } catch (err) {
    let message = err instanceof Error ? err.message : String(err);
    for (const v of Object.values(installed.secrets)) if (v) message = message.split(v).join('[redacted]');
    installed.log.warn('[human-check] verify failed — refusing the code', { check: installed.check.id, error: message.slice(0, 300) });
    return false;
  } finally {
    clearTimeout(timer);
  }
}
