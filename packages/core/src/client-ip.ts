/**
 * Per-client-IP rate-limit keys. One implementation for
 * every per-IP bucket in drobek: the dashboard sign-in guards, DCR, the app
 * password gate, the module router's `per: 'ip'`, the proxy's `public-ip`, the
 * error beacon and the abuse report form.
 *
 * A request whose client IP could not be resolved (no trusted proxy header —
 * the plain-HTTP dev stack, a request that bypassed the proxy, a misconfigured
 * `TRUST_PROXY`) gets NO per-IP bucket: the caller skips that check and keeps
 * its other protections (per app, per principal, per code). The former
 * `ip ?? 'unknown'` key put every such client into ONE shared bucket, so a
 * handful of requests locked everybody out. Skipping loses nothing a spoofer
 * could not already get by rotating forged headers.
 *
 * The first skip of each bucket logs one warning per process so a
 * misconfigured proxy is visible without flooding the log.
 */
import { isIPv4, isIPv6 } from 'node:net';
import { createConsoleLogger, type Logger } from './logger.js';

const defaultLog: Logger = createConsoleLogger('rate-limit');
const warnedBuckets = new Set<string>();

/**
 * The key of the per-IP bucket `bucket` for this client: the resolved IP, or
 * `null` when there is none — the caller must then skip the per-IP check
 * (never substitute a shared placeholder). `bucket` only labels the warning.
 */
export function perIpLimitKey(ip: string | null | undefined, bucket: string, log: Logger = defaultLog): string | null {
  const key = ip?.trim();
  if (key) return key;
  if (!warnedBuckets.has(bucket)) {
    warnedBuckets.add(bucket);
    log.warn(
      `[rate-limit] no client IP resolved — per-IP limit "${bucket}" skipped (check TRUST_PROXY and the proxy X-Real-IP header)`,
      { event: 'rate_limit_no_client_ip', bucket }
    );
  }
  return null;
}

/**
 * The network a client IP belongs to, for limits that a sender rotating
 * addresses inside one range must not escape: an IPv4 /24 (`198.51.100.0/24`)
 * or an IPv6 /64 (`2001:db8:1:2::/64`). An IPv4 address written as IPv6
 * (`::ffff:198.51.100.7`) counts as IPv4; anything that is not an IP is null.
 */
export function ipNetwork(ip: string | null | undefined): string | null {
  const raw = ip?.trim().toLowerCase().split('%', 1)[0] ?? '';
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(raw);
  const v4 = mapped ? mapped[1] : raw;
  if (isIPv4(v4)) return `${v4.split('.').slice(0, 3).join('.')}.0/24`;
  if (!isIPv6(raw)) return null;
  const [left, right] = raw.split('::');
  const head = left ? left.split(':') : [];
  // Only the first four groups matter; what `::` stands for is zeros.
  const tail = right ? right.split(':').length + (right.includes('.') ? 1 : 0) : 0;
  const groups = right === undefined ? head : [...head, ...Array<string>(Math.max(0, 8 - head.length - tail)).fill('0'), ...(right ? right.split(':') : [])];
  return `${groups.slice(0, 4).map((g) => parseInt(g, 16).toString(16)).join(':')}::/64`;
}
