import { runHealthChecks } from '@drobek/core';
import { mailTransportDown } from '@drobek/email';
import { activeModules } from '@drobek/modules';

/**
 * Real dependency health — `{ok, db, redis}`, HTTP 503 when
 * any dependency is down. `no-store` so proxies/browsers never cache a
 * stale verdict. Plus the active platform modules
 * (`modules: [{ name, version, source, contract, operatorOnly? }]`, no
 * paths; `operatorOnly: true` marks a module without a skill).
 *
 * `mail: "down"` = the mail transport refused every message when last tried
 * (a disabled account, a rejected password); "up" otherwise; absent
 * while Redis, which knows, is down. It does not touch `ok` or the status: a
 * container restart would not repair it.
 */
export async function loader(): Promise<Response> {
  const [body, modules] = await Promise.all([runHealthChecks(), activeModules()]);
  const mail = body.redis === 'up' ? { mail: (await mailTransportDown()) ? 'down' : 'up' } : {};
  return Response.json(
    { ...body, ...mail, modules },
    {
      status: body.ok ? 200 : 503,
      headers: { 'Cache-Control': 'no-store' },
    }
  );
}
