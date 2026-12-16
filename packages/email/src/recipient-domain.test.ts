import { describe, expect, it, vi } from 'vitest';
import { undeliverableDomain } from './recipient-domain.server.js';

const no = (code: string) => async (): Promise<never> => {
  throw Object.assign(new Error(code), { code });
};
const on = { EMAIL_DOMAIN_CHECK: 'on' };
type Dns = NonNullable<NonNullable<Parameters<typeof undeliverableDomain>[1]>['resolver']>;

function dns(over: { mx?: Dns['resolveMx']; a?: () => Promise<string[]>; aaaa?: () => Promise<string[]> }): Dns {
  return { resolveMx: over.mx ?? no('ENODATA'), resolve4: over.a ?? no('ENODATA'), resolve6: over.aaaa ?? no('ENODATA') } as unknown as Dns;
}

describe('undeliverableDomain', () => {
  it.each([
    ['an MX', dns({ mx: async () => [{ exchange: 'mx.corp.cz', priority: 10 }] }), false],
    ['a null MX', dns({ mx: async () => [{ exchange: '', priority: 0 }] }), true],
    ['an unknown domain', dns({ mx: no('ENOTFOUND') }), true],
    ['no MX but an address', dns({ a: async () => ['192.0.2.1'] }), false],
    ['no MX but an IPv6 address', dns({ aaaa: async () => ['2001:db8::1'] }), false],
    ['neither MX nor address', dns({}), true],
    ['a failing DNS server', dns({ mx: no('ESERVFAIL') }), false],
    ['a DNS timeout on the fallback', dns({ a: no('ETIMEOUT') }), false],
  ])('%s', async (_name, resolver, expected) => {
    expect(await undeliverableDomain('ana@corp.cz', { env: on, resolver })).toBe(expected);
  });

  it('reserved domains are refused without a lookup', async () => {
    const mx = vi.fn();
    for (const d of ['example.com', 'mail.example.org', 'x.test', 'foo.invalid', 'localhost', 'Example.NET.']) {
      expect(await undeliverableDomain(`a@${d}`, { env: on, resolver: dns({ mx }) }), d).toBe(true);
    }
    expect(mx).not.toHaveBeenCalled();
  });

  it('unset: on in production, off elsewhere; `off` wins in production', async () => {
    expect(await undeliverableDomain('a@example.com', { env: { NODE_ENV: 'production' } })).toBe(true);
    expect(await undeliverableDomain('a@example.com', { env: {} })).toBe(false);
    expect(await undeliverableDomain('a@example.com', { env: { NODE_ENV: 'production', EMAIL_DOMAIN_CHECK: 'off' } })).toBe(false);
  });
});
