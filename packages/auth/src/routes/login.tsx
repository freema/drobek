/**
 * /login — client half of the route module (component + meta). Server code
 * lives in ./login.server.ts; the loader/action types are imported type-only
 * so nothing server-side ever reaches the browser bundle.
 */
import { useEffect } from 'react';
import {
  Form,
  useActionData,
  useLoaderData,
  useNavigation,
} from 'react-router';
import type { action, loader } from './login.server.js';
import { PlatformPage } from '../platform-page.js';

export function meta() {
  return [{ title: 'Sign in — drobek' }];
}

/**
 * Loads the human check's script once the page has hydrated, so the element
 * it fills is already React's own and hydration never removes what the
 * script rendered. A fresh script element on every mount renders the check
 * again after a client-side navigation back to /login.
 */
function useHumanCheckScript(src: string | null): void {
  useEffect(() => {
    if (!src) return;
    const script = document.createElement('script');
    script.src = src;
    script.async = true;
    document.head.appendChild(script);
    return () => script.remove();
  }, [src]);
}

const divider = { display: 'flex', alignItems: 'center', gap: '0.75rem', margin: '1.25rem 0 0' } as const;
const dividerLine = { flex: 1, height: 1, background: 'var(--drobek-line)' } as const;

export default function LoginRoute() {
  const { googleEnabled, googleError, docsUrl, accountDeleted, humanCheck } = useLoaderData<typeof loader>();
  const actionData = useActionData<typeof action>();
  const nav = useNavigation();
  const submitting = nav.state !== 'idle';
  const error = actionData?.error ?? googleError;
  useHumanCheckScript(humanCheck?.scriptSrc ?? null);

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

      <Form method="post" reloadDocument={humanCheck !== null}>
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
        {humanCheck ? (
          <div
            className={humanCheck.className}
            {...humanCheck.attributes}
            style={{ margin: '0.75rem 0' }}
            data-testid="login-human-check"
            dangerouslySetInnerHTML={{ __html: '' }}
          />
        ) : null}
        <button type="submit" disabled={submitting} className="drobek-button drobek-button-block">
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
