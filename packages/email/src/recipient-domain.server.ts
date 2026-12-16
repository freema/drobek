/**
 * Can an address get mail at all? Asked before a sign-in code is sent, so a
 * typo or a made-up domain costs no bounce (bounces are what gets a sending
 * account disabled). Only the domain is looked at, the same for an address
 * with an account and one without.
 *
 * EMAIL_DOMAIN_CHECK: `on` / `off`; unset = on in production, off elsewhere
 * (a dev stack delivers example.com to Mailpit). Turn it off on a network
 * whose mail domains its DNS does not know. A DNS server that fails or is slow
 * never refuses anybody.
 */
import { Resolver } from 'node:dns/promises';

/** Reserved by RFC 2606 / RFC 6761: no mail can ever arrive there. */
const RESERVED = ['test', 'example', 'invalid', 'localhost', 'example.com', 'example.net', 'example.org'];

type MxResolver = Pick<Resolver, 'resolveMx' | 'resolve4' | 'resolve6'>;

const DNS_TIMEOUT_MS = 2_000;
let resolver: MxResolver | null = null;

function checkOn(env: NodeJS.ProcessEnv): boolean {
  const raw = env.EMAIL_DOMAIN_CHECK?.trim().toLowerCase();
  if (raw === 'on' || raw === '1' || raw === 'true') return true;
  if (raw === 'off' || raw === '0' || raw === 'false') return false;
  return env.NODE_ENV === 'production';
}

/** The records, [] when DNS says there are none, null when it could not say. `gone` = the name does not exist. */
async function lookup<T>(query: Promise<T[]>): Promise<{ records: T[] | null; gone: boolean }> {
  try {
    return { records: await query, gone: false };
  } catch (err) {
    const code = (err as { code?: unknown } | null)?.code;
    if (code === 'ENOTFOUND') return { records: [], gone: true };
    return { records: code === 'ENODATA' ? [] : null, gone: false };
  }
}

/** True when `email`'s domain cannot receive mail: reserved, unknown to DNS, a null MX (RFC 7505), or neither MX nor address records. */
export async function undeliverableDomain(
  email: string,
  opts: { env?: NodeJS.ProcessEnv; resolver?: MxResolver } = {}
): Promise<boolean> {
  if (!checkOn(opts.env ?? process.env)) return false;
  const domain = email.slice(email.lastIndexOf('@') + 1).trim().toLowerCase().replace(/\.$/, '');
  if (RESERVED.some((r) => domain === r || domain.endsWith(`.${r}`))) return true;
  const dns = opts.resolver ?? (resolver ??= new Resolver({ timeout: DNS_TIMEOUT_MS, tries: 1 }));
  const mx = await lookup(dns.resolveMx(domain));
  if (mx.gone) return true;
  if (mx.records === null) return false;
  if (mx.records.length > 0) return mx.records.every((r) => r.exchange === '' || r.exchange === '.');
  // No MX: mail goes to the domain's own address, if it has one (RFC 5321).
  const [a, aaaa] = await Promise.all([lookup(dns.resolve4(domain)), lookup(dns.resolve6(domain))]);
  return a.records?.length === 0 && aaaa.records?.length === 0;
}
