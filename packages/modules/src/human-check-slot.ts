/**
 * The `login.check` slot: a human check (a CAPTCHA-style challenge) on the
 * dashboard's /login as a module. Core hosts the slot (no module named
 * `login` exists: the name is reserved), so a check module needs nothing
 * else in DROBEK_MODULES. Core selects the contribution whose id HUMAN_CHECK
 * names and installs it into @drobek/core: /login renders its widget and the
 * sign-in code goes out only after `verify` accepts the token.
 *
 *   export default defineModule({
 *     name: 'robotcheck', …,
 *     contributes: {
 *       'login.check': defineHumanCheck({
 *         apiVersion: 1, id: 'robotcheck', label: 'Robot check',
 *         secrets: ['ROBOTCHECK_SECRET'], publicEnv: ['ROBOTCHECK_SITE_KEY'],
 *         widget: (env) => ({ scriptSrc: 'https://…/api.js', className: 'robot-check',
 *           attributes: { 'data-sitekey': env.ROBOTCHECK_SITE_KEY }, tokenField: 'robot-token' }),
 *         async verify({ token, ip }, { secrets, signal }) { … },
 *       }),
 *     },
 *   });
 *
 * Secrets and public values are operator env vars only. The slot is
 * `operatorOnly`: a check module needs no skill.
 */
import {
  HUMAN_CHECK_API_VERSION,
  HUMAN_CHECK_ID_RE,
  humanCheckId,
  installHumanCheck,
  missingHumanCheckEnv,
  type HumanCheck,
  type Logger,
} from '@drobek/core';
import { z, type ZodType } from 'zod';
import type { AnyModule, ModuleSlot } from './contract.js';
import { ModuleLoadError } from './errors.js';

export const HUMAN_CHECK_SLOT = 'login.check';

/** Type a human check contribution (identity at run time). */
export function defineHumanCheck(check: HumanCheck): HumanCheck {
  return check;
}

const ENV_NAME = /^[A-Z][A-Z0-9_]{1,63}$/;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f\u2028\u2029]/;
const envNames = z
  .array(z.string().regex(ENV_NAME, 'an env var name is UPPER_SNAKE'))
  .max(20)
  .refine((names) => new Set(names).size === names.length, 'an env var is named twice')
  .optional();

/** The `login.check` slot's schema (unknown keys kept). */
export const humanCheckSchema = z
  .looseObject({
    apiVersion: z
      .custom<typeof HUMAN_CHECK_API_VERSION>((v) => v === HUMAN_CHECK_API_VERSION, {
        error: (iss) => `${JSON.stringify(iss.input) ?? typeof iss.input} is not a human check API this server implements (${HUMAN_CHECK_API_VERSION})`,
      })
      .optional(),
    id: z.string().regex(HUMAN_CHECK_ID_RE, 'id must be 2–16 lowercase letters and digits, starting with a letter'),
    label: z.string().min(1).max(40).refine((l) => !CONTROL.test(l) && l.trim() === l, 'label must be one trimmed line'),
    secrets: envNames,
    publicEnv: envNames,
    widget: z.custom<HumanCheck['widget']>((v) => typeof v === 'function', 'widget must be a function'),
    verify: z.custom<HumanCheck['verify']>((v) => typeof v === 'function', 'verify must be a function'),
  }) as unknown as ZodType<HumanCheck>;

export const HUMAN_CHECK_CORE_SLOT: ModuleSlot = {
  schema: humanCheckSchema,
  unique: 'id',
  description:
    'A human check on the dashboard sign-in form, chosen with HUMAN_CHECK=<id>: widget(publicEnv) describes the script and element /login renders, verify({ token, ip }, { secrets, signal }) accepts the token before a sign-in code is sent.',
  operatorOnly: true,
};

function contributedChecks(modules: AnyModule[]): { module: string; check: HumanCheck }[] {
  return modules.flatMap((m) => {
    const value = m.contributes?.[HUMAN_CHECK_SLOT];
    return value === undefined ? [] : [{ module: m.name, check: value as HumanCheck }];
  });
}

/**
 * The check HUMAN_CHECK selects, or null when it is unset. Refuses the start
 * (ModuleLoadError) when no active module contributes that id or the server
 * env lacks one of its env vars. The env value itself is never echoed.
 */
export function selectHumanCheck(modules: AnyModule[], env: NodeJS.ProcessEnv = process.env): { module: string; check: HumanCheck } | null {
  const id = humanCheckId(env);
  if (id === null) return null;
  const all = contributedChecks(modules);
  const hit = all.find((c) => c.check.id === id);
  if (!hit) {
    const ids = all.map((c) => c.check.id);
    throw new ModuleLoadError(
      `HUMAN_CHECK names no human check of the active modules (available: ${ids.length > 0 ? ids.join(', ') : 'none'}) — add the module that contributes it to DROBEK_MODULES, or unset HUMAN_CHECK`
    );
  }
  const missing = missingHumanCheckEnv(hit.check, env);
  if (missing.length > 0) {
    throw new ModuleLoadError(
      `the human check "${hit.check.id}" (module "${hit.module}") needs ${missing.join(', ')} in the server env — set ${missing.length > 1 ? 'them' : 'it'}, or unset HUMAN_CHECK`
    );
  }
  return hit;
}

/** Select the check (see `selectHumanCheck`) and install it into @drobek/core — or uninstall when HUMAN_CHECK is unset. */
export function installModuleHumanCheck(modules: AnyModule[], env: NodeJS.ProcessEnv = process.env, log?: Logger): HumanCheck | null {
  const hit = selectHumanCheck(modules, env);
  try {
    installHumanCheck(hit?.check ?? null, env, log);
  } catch (err) {
    throw new ModuleLoadError((err as Error).message);
  }
  if (hit) log?.info('the sign-in form runs a module human check', { check: hit.check.id, module: hit.module });
  return hit?.check ?? null;
}
