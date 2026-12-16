/**
 * /login — client half of the route module (component + meta). Server code
 * lives in ./login.server.ts; the loader/action types are imported type-only
 * so nothing server-side ever reaches the browser bundle.
 */
import { useEffect, useRef, useState, type FormEvent } from 'react';
import {
  Form,
  useActionData,
  useLoaderData,
  useNavigation,
  useSubmit,
} from 'react-router';
import { solveProof } from '@drobek/sdk/proof';
import type { action, loader } from './login.server.js';
import { PlatformPage } from '../platform-page.js';

export function meta() {
  return [{ title: 'Sign in — drobek' }];
}

const divider = { display: 'flex', alignItems: 'center', gap: '0.75rem', margin: '1.25rem 0 0' } as const;
const dividerLine = { flex: 1, height: 1, background: 'var(--drobek-line)' } as const;

/**
 * The automatic check in front of the form: its answer is worked out in the
 * background as soon as the page opens, so it is usually ready before the
 * address is typed; a faster visitor waits on "Sending…". A challenge that
 * went stale (a page left open, the Back button) comes back from the server
 * with a new one and is sent again once, without a word to the person.
 */
function useCheckedSubmit(loaded: string, answer: { retry: boolean; proof: string } | undefined) {
  const challenge = answer?.proof ?? loaded;
  const form = useRef<HTMLFormElement>(null);
  const solved = useRef<Promise<string> | null>(null);
  const retried = useRef(false);
  const submit = useSubmit();
  // False until the script runs: the button is off in the server's HTML, where a click could only fail.
  const [ready, setReady] = useState(false);
  const [waiting, setWaiting] = useState(false);

  const send = async () => {
    if (!form.current || !solved.current) return;
    setWaiting(true);
    const fields = new FormData(form.current);
    try {
      fields.set('proof', await solved.current);
    } catch {
      // Sent without an answer: the server says what to do.
    }
    setWaiting(false);
    await submit(fields, { method: 'post' });
  };

  useEffect(() => {
    const stop = new AbortController();
    const work = solveProof(challenge, stop.signal);
    work.catch(() => undefined);
    solved.current = work;
    setReady(true);
    return () => stop.abort();
  }, [challenge]);

  // After the effect above: the new challenge is being solved already.
  useEffect(() => {
    if (!answer?.retry || retried.current) return;
    retried.current = true;
    void send();
  }, [answer]);

  return {
    form,
    ready,
    waiting,
    /** A stale answer that is being sent again: not shown as an error. */
    retrying: Boolean(answer?.retry) && !retried.current,
    onSubmit: (e: FormEvent) => {
      e.preventDefault();
      retried.current = false;
      void send();
    },
  };
}

export default function LoginRoute() {
  const { googleEnabled, googleError, docsUrl, accountDeleted, proof, mailDown } = useLoaderData<typeof loader>();
  const actionData = useActionData<typeof action>();
  const nav = useNavigation();
  const check = useCheckedSubmit(proof, actionData);
  const submitting = nav.state !== 'idle' || check.waiting || check.retrying;
  const error = submitting && actionData?.retry ? null : (actionData?.error ?? googleError ?? mailDown);

  return (
    <PlatformPage page="login">
      <h1>Sign in</h1>
      <p className="drobek-hint">
        Enter your email and we&apos;ll send you a one-time 6-digit code. No
        password needed. A new email gets a new account.
      </p>

      {accountDeleted && !error ? (
        <div className="drobek-ok" role="status" data-testid="login-account-deleted">
          Your account was deleted, with your personal workspace and its apps. Signing in with the same address starts
          a new, empty account.
        </div>
      ) : null}

      {error ? (
        <div className="drobek-error" role="alert">
          {error}
        </div>
      ) : null}

      <noscript>
        <p className="drobek-error">
          Signing in with an email code needs JavaScript: an automatic check keeps others from sending codes to your
          address.{googleEnabled ? ' You can continue with Google below without it.' : ' Turn it on and reload this page.'}
        </p>
      </noscript>

      <Form method="post" ref={check.form} onSubmit={check.onSubmit} data-proof={proof}>
        <label htmlFor="email" className="drobek-label">
          Email
        </label>
        <input
          id="email"
          name="email"
          type="email"
          required
          autoComplete="email"
          autoFocus
          placeholder="you@example.com"
          className="drobek-input"
        />
        <button type="submit" disabled={submitting || !check.ready} className="drobek-button drobek-button-block">
          {submitting ? 'Sending…' : 'Send code'}
        </button>
      </Form>

      {googleEnabled ? (
        <>
          <div style={divider} className="drobek-small" aria-hidden="true">
            <span style={dividerLine} />
            <span>or</span>
            <span style={dividerLine} />
          </div>
          <a href="/auth/google" className="drobek-button drobek-button-secondary drobek-button-block">
            Continue with Google
          </a>
        </>
      ) : null}

      <p className="drobek-hint" style={{ marginTop: '2rem' }}>
        drobek hosts the web apps your agent builds: connect it over MCP and
        it creates, previews and publishes them in your workspace.{' '}
        <a href={docsUrl} style={{ fontWeight: 600 }} data-testid="login-docs-link">
          Read the docs
        </a>
      </p>
    </PlatformPage>
  );
}
