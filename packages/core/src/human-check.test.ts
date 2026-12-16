import { afterEach, describe, expect, it, vi } from 'vitest';

const warn = vi.fn();
const log = { debug: vi.fn(), info: vi.fn(), warn, error: vi.fn() };

import {
  humanCheckConfigError,
  humanCheckToken,
  humanCheckWidget,
  installHumanCheck,
  installedHumanCheckId,
  verifyHumanCheck,
  type HumanCheck,
} from './human-check.js';

const SECRET = 'hc_secret_value_0123456789';
const ENV = { HC_SECRET: SECRET, HC_SITE: 'site-key-1' };

function check(over: Partial<HumanCheck> = {}): HumanCheck {
  return {
    id: 'probe',
    label: 'Probe',
    secrets: ['HC_SECRET'],
    publicEnv: ['HC_SITE'],
    widget: (env) => ({ scriptSrc: 'https://check.example.com/api.js', className: 'probe-check', attributes: { 'data-sitekey': env.HC_SITE! }, tokenField: 'probe-token' }),
    verify: async ({ token }, { secrets }) => token === 'good' && secrets.HC_SECRET === SECRET,
    ...over,
  };
}

afterEach(() => {
  installHumanCheck(null);
  warn.mockReset();
});

describe('human check', () => {
  it('without a check: no widget, no token, every token passes', async () => {
    expect(humanCheckWidget()).toBeNull();
    expect(humanCheckToken(new FormData())).toBeNull();
    expect(await verifyHumanCheck(null, '10.0.0.1')).toBe(true);
  });

  it('installs the widget with its public values and reads the token field', () => {
    installHumanCheck(check(), ENV);
    expect(installedHumanCheckId()).toBe('probe');
    expect(humanCheckWidget()).toEqual({
      scriptSrc: 'https://check.example.com/api.js',
      className: 'probe-check',
      attributes: { 'data-sitekey': 'site-key-1' },
      tokenField: 'probe-token',
    });
    const form = new FormData();
    expect(humanCheckToken(form)).toBe('');
    form.set('probe-token', 'abc');
    expect(humanCheckToken(form)).toBe('abc');
  });

  it('verifies with the secrets; empty, wrong and oversized tokens fail', async () => {
    installHumanCheck(check(), ENV);
    expect(await verifyHumanCheck('good', undefined)).toBe(true);
    expect(await verifyHumanCheck('bad', undefined)).toBe(false);
    expect(await verifyHumanCheck('', undefined)).toBe(false);
    expect(await verifyHumanCheck(null, undefined)).toBe(false);
    expect(await verifyHumanCheck('x'.repeat(5000), undefined)).toBe(false);
  });

  it('a throw fails closed and the secret is redacted from the log', async () => {
    installHumanCheck(check({ verify: async () => { throw new Error(`upstream rejected ${SECRET}`); } }), ENV, log);
    expect(await verifyHumanCheck('good', undefined)).toBe(false);
    const logged = JSON.stringify(warn.mock.calls);
    expect(logged).not.toContain(SECRET);
    expect(logged).toContain('[redacted]');
  });

  it('a check past HUMAN_CHECK_TIMEOUT_MS fails closed and sees its signal abort', async () => {
    let aborted = false;
    installHumanCheck(
      check({
        verify: (_i, { signal }) =>
          new Promise<boolean>(() => {
            signal.addEventListener('abort', () => (aborted = true));
          }),
      }),
      { ...ENV, HUMAN_CHECK_TIMEOUT_MS: '500' }
    );
    expect(await verifyHumanCheck('good', undefined)).toBe(false);
    expect(aborted).toBe(true);
  });

  it('refuses a missing env var and an invalid widget', () => {
    expect(() => installHumanCheck(check(), { HC_SECRET: SECRET })).toThrow(/needs HC_SITE/);
    expect(() => installHumanCheck(check({ widget: () => ({ scriptSrc: 'http://x.example/a.js', className: 'c', tokenField: 't' }) }), ENV)).toThrow(/https/);
    expect(() => installHumanCheck(check({ widget: () => ({ scriptSrc: 'https://x.example/a.js', className: 'c', tokenField: 't', attributes: { onload: 'x' } }) }), ENV)).toThrow(/data-\*/);
    expect(() => installHumanCheck(check({ widget: () => ({ scriptSrc: 'https://x.example/a.js', className: 'a b', tokenField: 't' }) }), ENV)).toThrow(/className/);
    expect(installedHumanCheckId()).toBeNull();
  });

  it('humanCheckConfigError names bad settings', () => {
    expect(humanCheckConfigError({})).toBeNull();
    expect(humanCheckConfigError({ HUMAN_CHECK: 'probe', HUMAN_CHECK_TIMEOUT_MS: '2000' })).toBeNull();
    expect(humanCheckConfigError({ HUMAN_CHECK: 'Not valid!' })).toMatch(/HUMAN_CHECK must be/);
    expect(humanCheckConfigError({ HUMAN_CHECK_TIMEOUT_MS: '10' })).toMatch(/HUMAN_CHECK_TIMEOUT_MS/);
  });
});
