/**
 * The browser half of the auth module: bundled into `/__drobek/sdk.js` as
 * `drobek.auth` by the drobek server at start. Runs in the app's page; holds
 * no token (the session is an HttpOnly cookie on the app host). Keeps the
 * last known user so `onChange` listeners (e.g. `<LoginGate>`) stay in sync
 * across `me` / `verify` / `logout`.
 *
 * `providers()` lists the sign-in methods that are on; `signIn(id)` starts a
 * provider sign-in: it asks the app host for the IdP URL and leaves
 * the page — the browser comes back signed in (see flow.ts).
 *
 * `sendCode` first does the server's automatic check (a small computation, no
 * puzzle); `providers()`, which a sign-in form calls when it appears, starts
 * it early so that the person does not wait for it.
 */
import type { SdkCore } from '@drobek/sdk';
import { solveProof } from '@drobek/sdk/proof';

export interface User {
  id: string;
  email: string;
  role: 'user' | 'admin';
}

export interface SentCode {
  sent: true;
  email: string;
  /** Seconds the code stays valid. */
  expires_in: number;
}

/** A sign-in method that is on: `emailCode` (the e-mail code) or a provider id for signIn(). */
export interface SignInMethod {
  id: string;
  label: string;
}

export interface AuthApi {
  me(): Promise<User | null>;
  sendCode(email: string): Promise<SentCode>;
  verify(email: string, code: string): Promise<User>;
  logout(): Promise<void>;
  onChange(listener: (user: User | null) => void): () => void;
  providers(): Promise<SignInMethod[]>;
  signIn(provider: string, options?: { returnTo?: string }): Promise<void>;
}

/** The current page as a same-host path (the default place to come back to). */
function herePath(): string {
  const l = globalThis.location;
  return l ? `${l.pathname}${l.search}${l.hash}` : '/';
}

function sameUser(a: User | null | undefined, b: User | null): boolean {
  if (a === undefined) return false;
  if (a === null || b === null) return a === b;
  return a.id === b.id && a.email === b.email && a.role === b.role;
}

/** The server wants a new check: the one it got was too old or already used. */
function isStaleProof(err: unknown): boolean {
  const e = err as { code?: unknown; details?: { reason?: unknown } } | null;
  return e?.code === 'proof_required' && e.details?.reason === 'stale';
}

/** An answer prepared longer ago than this is not used (the server takes one for 30 minutes). */
const PREPARED_MS = 20 * 60_000;

export default function auth(core: SdkCore): AuthApi {
  let prepared: { at: number; proof: Promise<string> } | null = null;

  const prepare = (): Promise<string> => {
    if (!prepared || Date.now() - prepared.at > PREPARED_MS) {
      const proof = core.request<{ challenge: string }>('GET', '/challenge').then((r) => solveProof(r.challenge));
      const mine = { at: Date.now(), proof };
      prepared = mine;
      proof.catch(() => {
        if (prepared === mine) prepared = null;
      });
    }
    return prepared.proof;
  };

  /** One answer works once. */
  const takeProof = (): Promise<string> => {
    const proof = prepare();
    prepared = null;
    return proof;
  };

  let current: User | null | undefined;
  const listeners = new Set<(user: User | null) => void>();

  const set = (user: User | null): void => {
    const changed = !sameUser(current, user);
    current = user;
    if (!changed) return;
    for (const listener of [...listeners]) {
      try {
        listener(user);
      } catch {
        /* a listener's error never breaks the SDK */
      }
    }
  };

  return {
    async me() {
      const r = await core.request<{ user: User | null }>('GET', '/me');
      set(r.user);
      return r.user;
    },
    async sendCode(email) {
      const send = async () => core.request<SentCode>('POST', '/send-code', { body: { email, proof: await takeProof() } });
      try {
        return await send();
      } catch (err) {
        if (!isStaleProof(err)) throw err;
        return send();
      }
    },
    async verify(email, code) {
      const r = await core.request<{ user: User }>('POST', '/verify', { body: { email, code } });
      set(r.user);
      return r.user;
    },
    async logout() {
      await core.request('POST', '/logout');
      set(null);
    },
    async providers() {
      const r = await core.request<{ providers: SignInMethod[] }>('GET', '/providers');
      if (r.providers.some((m) => m.id === 'emailCode')) void prepare().catch(() => undefined);
      return r.providers;
    },
    async signIn(provider, options) {
      const r = await core.request<{ url: string }>('POST', '/begin', {
        body: { provider, return_to: options?.returnTo ?? herePath() },
      });
      globalThis.location.assign(r.url);
    },
    onChange(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
