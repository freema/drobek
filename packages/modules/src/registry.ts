/**
 * Loading the active modules: `DROBEK_MODULES` is a comma-separated
 * list the operator sets. Each entry resolves to a package:
 *
 *   - a short name `x` → the npm package `drobek-module-x`;
 *   - a full package name (`drobek-module-x`, `@scope/pkg`, anything with a
 *     `/`) → exactly that package.
 *
 * Each entry is looked up in two places, in this order:
 *
 *   1. `DROBEK_MODULES_DIR` (default `/data/modules`): a module the operator
 *      installed into `<dir>/<name>/node_modules/<package>` — checked against
 *      `modules.lock.json` (integrity), given the host's own `@drobek/*`,
 *      `zod` and `drizzle-orm` (./peers.ts) and its migrations linted
 *      (./dir-modules.ts) — `source: 'dir'`;
 *   2. the SERVER's install (`<cwd>/package.json` — `/app` in the image,
 *      `apps/server` in the dev stack; override with `DROBEK_MODULES_ROOT`),
 *      so an operator can also add one as a plain dependency of the server
 *      (a derived image) — `source: 'builtin'`.
 *
 * The BUILT-IN modules of this repo (`modules/<name>`, e.g.
 * `modules/auth` = `drobek-module-auth`) are workspace packages the server
 * depends on, so they resolve exactly like a third-party module. The
 * package's default export (or its `module` export) must come from
 * `defineModule()`.
 *
 * A short name must load a module of that name (`auth` → a module named
 * `auth`); a full package name may export any name — that is how an operator
 * replaces a built-in module (`@acme/drobek-module-auth`).
 *
 * Anything off — unknown package, not a module, invalid name/schema/defaults,
 * a `contract` range this server does not satisfy, two modules with one name,
 * a missing sdk.entry, a module whose `requires` is not active (or is
 * opt-in while the module itself is not, or forms a cycle), a clashing
 * limit or error code, a contribution to an unknown slot or one that fails
 * the slot's schema, a slot host's `compose` that throws or returns an
 * invalid config, an invalid `DROBEK_MODULE_<NAME>_DEFAULTS`, a job without
 * a valid name, interval or `run`, a module without a skill that reaches apps
 * (appSurfaceOf, or a contribution to a slot that is not `operatorOnly`) —
 * stops the server at start with a message that names the module. Nothing is
 * skipped silently.
 */
import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import semver from 'semver';
import { z } from 'zod';
import { createConsoleLogger, type Logger } from '@drobek/core';
import {
  JOB_MAX_INTERVAL_MS,
  JOB_MIN_INTERVAL_MS,
  JOB_NAME_RE,
  MODULE_CONTRACT_VERSION,
  MODULE_ERROR_CODE_RE,
  MODULE_NAME_RE,
  SLOT_NAME_RE,
  isDefinedModule,
  parseJobInterval,
  type AnyModule,
  type DrobekModule,
  type ModuleSlot,
} from './contract.js';
import { checkDirModule, findDirModule, modulesDirState, packageEntryFile, verifyDirModule, type ModulesDirState } from './dir-modules.js';
import { CORE_SLOTS } from './error-reporter-slot.js';
import { CORE_ERROR_CODES, ModuleLoadError, issuePaths } from './errors.js';
import { CORE_LIMITS } from './limits.js';
import { mergePatch } from './merge-patch.js';
import { registerHostPeers } from './peers.js';
import { SECRET_NAME_RE } from './secrets.server.js';
import { toPath } from './sdk-build.js';

/** Names a module may not take (path segments of `/__drobek/…`, and `errors`, the prefix of a slot core hosts). */
export const RESERVED_MODULE_NAMES = new Set(['sdk', 'v1', 'drobek', 'internal', 'errors', 'login']);

const SEMVER_RE = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;
const ENV_NAME_RE = /^[A-Z][A-Z0-9_]*$/;
const CORE_CODES = new Set(CORE_ERROR_CODES);
const AVAILABILITY = new Set<string>(['default', 'opt-in']);
const DASHBOARD_EDITORS = new Set<string>(['collections', 'upstreams']);
const DASHBOARD_TITLE_MAX = 60;
const DASHBOARD_DESCRIPTION_MAX = 200;
const HOOKS = ['onAppCreate', 'onPublish', 'onAppDelete'] as const;
const OWNER_AUTHORITIES = ['endUsers', 'mail', 'records', 'submissions', 'files', 'upstreams', 'sync', 'webhooks'] as const;
const CONFIG_HOOKS = ['salvageConfig', 'confirmRequired', 'onConfirmed'] as const;
const DEFAULTS_ENV_RE = /^DROBEK_MODULE_([A-Z0-9]+)_DEFAULTS$/;

/** A non-empty, trimmed string of at most `max` characters without a line break or control character. */
function oneLine(value: unknown, max: number): boolean {
  return typeof value === 'string' && value.length > 0 && value.length <= max && value.trim() === value && !/[\u0000-\u001f\u007f\u2028\u2029]/.test(value);
}

/** `DROBEK_MODULES` → trimmed, de-duplicated entries (order kept). */
export function parseModuleList(raw: string | undefined): string[] {
  const out: string[] = [];
  for (const part of (raw ?? '').split(',')) {
    const name = part.trim();
    if (name && !out.includes(name)) out.push(name);
  }
  return out;
}

/** The package an entry of DROBEK_MODULES refers to (rules 2 + 3 above). */
export function packageNameFor(entry: string): string {
  if (entry.startsWith('@') || entry.includes('/') || entry.startsWith('drobek-module-')) return entry;
  return `drobek-module-${entry}`;
}

export interface ResolveOptions {
  /** Directory whose package.json the third-party modules are dependencies of. */
  root?: string;
  /** Test seam: import by specifier. */
  importer?: (specifier: string) => Promise<unknown>;
  /** Start-up warnings (a module without `contract`, an unused DROBEK_MODULE_<NAME>_DEFAULTS). */
  log?: Logger;
  /** The operator's modules directory (default: DROBEK_MODULES_DIR, else /data/modules). */
  modulesDir?: string;
}

/** Where a module was loaded from: the modules directory or the server's own dependencies. */
export type ModuleSource = 'builtin' | 'dir';

export interface ModuleOrigin {
  source: ModuleSource;
  /** The install prefix `<DROBEK_MODULES_DIR>/<name>` of a dir module (null: builtin). Logs only — never served. */
  path: string | null;
}

interface Resolved {
  module: AnyModule;
  origin: ModuleOrigin;
}

/** The module a package namespace exports (default, `module`, or the namespace itself), else null. */
export function exportedModule(ns: unknown): unknown {
  if (isDefinedModule(ns)) return ns;
  const o = ns as Record<string, unknown> | null;
  if (o && isDefinedModule(o.default)) return o.default;
  if (o && isDefinedModule(o.module)) return o.module;
  // A CJS/ESM interop double default.
  const d = o?.default as Record<string, unknown> | undefined;
  if (d && isDefinedModule(d.default)) return d.default;
  return null;
}

function serverRoot(opts: ResolveOptions): string {
  return resolve(opts.root ?? process.env.DROBEK_MODULES_ROOT ?? process.cwd());
}

const firstLine = (err: unknown) => String((err as Error)?.message ?? err).split('\n')[0];

/** Import one DROBEK_MODULES entry → its module (throws ModuleLoadError). */
export async function resolveModule(entry: string, opts: ResolveOptions = {}): Promise<AnyModule> {
  const log = opts.log ?? createConsoleLogger('modules');
  return (await resolveEntry(entry, opts, modulesDirState(process.env, opts.modulesDir, log))).module;
}

async function resolveEntry(entry: string, opts: ResolveOptions, dir: ModulesDirState): Promise<Resolved> {
  const pkg = packageNameFor(entry);
  const loc = findDirModule(entry, pkg, dir);
  if (loc) {
    const refuse = (err: unknown): never => {
      throw new ModuleLoadError(`DROBEK_MODULES names "${entry}" (from DROBEK_MODULES_DIR): ${firstLine(err)}`);
    };
    let file = '';
    try {
      verifyDirModule(loc, dir);
      file = packageEntryFile(loc.packageDir);
    } catch (err) {
      refuse(err);
    }
    // Before the first import from the directory: its @drobek/*, zod and
    // drizzle-orm imports resolve to the server's instances.
    registerHostPeers(dir.dir, serverRoot(opts));
    let ns: unknown;
    try {
      ns = await import(/* @vite-ignore */ pathToFileURL(file).href);
    } catch (err) {
      refuse(new Error(`${file} cannot be loaded (${firstLine(err)})`));
    }
    const mod = exportedModule(ns);
    if (!mod) throw new ModuleLoadError(`"${entry}" (${loc.prefix}) does not export a drobek module (default export from defineModule()).`);
    return { module: mod as AnyModule, origin: { source: 'dir', path: loc.prefix } };
  }
  let ns: unknown;
  try {
    if (opts.importer) {
      ns = await opts.importer(pkg);
    } else {
      const manifest = resolve(serverRoot(opts), 'package.json');
      let url: string | null = null;
      if (existsSync(manifest)) {
        try {
          url = pathToFileURL(createRequire(manifest).resolve(pkg)).href;
        } catch {
          url = null;
        }
      }
      ns = await import(/* @vite-ignore */ url ?? pkg);
    }
  } catch (err) {
    throw new ModuleLoadError(
      `DROBEK_MODULES names "${entry}", but the package "${pkg}" cannot be loaded (${firstLine(err)}). Install it into DROBEK_MODULES_DIR (task selfhost:module:add -- ${pkg}) or as a dependency of the server, or remove it from DROBEK_MODULES.`
    );
  }
  const mod = exportedModule(ns);
  if (!mod) {
    throw new ModuleLoadError(`"${entry}" does not export a drobek module (default export from defineModule()).`);
  }
  return { module: mod as AnyModule, origin: { source: 'builtin', path: null } };
}

/** Every structural rule of the contract (throws ModuleLoadError naming the module). */
export function validateModule(m: AnyModule): void {
  const who = `module "${String(m?.name)}"`;
  const fail = (msg: string): never => {
    throw new ModuleLoadError(`${who}: ${msg}`);
  };
  if (typeof m.name !== 'string' || !MODULE_NAME_RE.test(m.name)) {
    fail(`name must match ${MODULE_NAME_RE} (lowercase letters and digits)`);
  }
  if (RESERVED_MODULE_NAMES.has(m.name)) fail('this name is reserved');
  if (typeof m.version !== 'string' || !SEMVER_RE.test(m.version)) fail('version must be semver (e.g. 1.0.0)');
  if (m.contract !== undefined) {
    if (typeof m.contract !== 'string' || semver.validRange(m.contract) === null) {
      fail(`contract must be a semver range of module contract versions (e.g. '^1.1'), got ${JSON.stringify(m.contract)}`);
    }
    if (!semver.satisfies(MODULE_CONTRACT_VERSION, m.contract)) {
      fail(
        `it needs module contract ${m.contract}, but this server implements ${MODULE_CONTRACT_VERSION} — install a version of the module built for this drobek, or upgrade drobek`
      );
    }
  }
  if (isAppFacing(m)) {
    if (!isPlainObject(m.skill) || typeof m.skill.useWhen !== 'string' || !m.skill.useWhen.trim()) fail('skill.useWhen is required');
    if (typeof m.skill.markdown !== 'string' || !m.skill.markdown.trim()) fail('skill.markdown is required');
  }
  if (!m.configSchema || typeof (m.configSchema as { safeParse?: unknown }).safeParse !== 'function') {
    fail('configSchema must be a zod schema');
  }
  const defaults = m.configSchema.safeParse(m.configDefaults);
  if (!defaults.success) fail(`configDefaults do not pass configSchema: ${defaults.error.issues[0]?.message ?? ''}`);
  for (const s of m.secrets ?? []) {
    if (!SECRET_NAME_RE.test(s.name)) fail(`secret name "${s.name}" must be UPPER_SNAKE`);
  }
  if (m.secretsFor !== undefined && typeof m.secretsFor !== 'function') fail('secretsFor must be a function of the app config');
  for (const l of m.limits ?? []) {
    if (!ENV_NAME_RE.test(l.env)) fail(`limit "${l.env}" must be an UPPER_SNAKE env name`);
    if (!Number.isInteger(l.default) || l.default <= 0) fail(`limit "${l.env}" needs a positive integer default`);
    if (CORE_LIMITS.some((c) => c.env === l.env)) fail(`limit "${l.env}" is a core limit — pick another name`);
    if (l.env.startsWith('MODULE_ENABLED_')) fail(`limit "${l.env}": MODULE_ENABLED_* is reserved for the opt-in switch of a module`);
  }
  if (m.sdk) {
    if (typeof m.sdk.entry !== 'string' || !existsSync(toPath(m.sdk.entry))) fail(`sdk.entry does not exist: ${m.sdk.entry}`);
    if (typeof m.sdk.types !== 'string' || !/\binterface\s+Api\b/.test(m.sdk.types)) {
      fail('sdk.types must declare `interface Api`');
    }
    if (m.sdk.inline !== undefined) {
      const { entry, types } = m.sdk.inline;
      if (typeof entry !== 'string' || !/\.(tsx?|jsx?|mjs)$/.test(toPath(entry)) || !existsSync(toPath(entry))) {
        fail(`sdk.inline.entry must be an existing .ts/.tsx/.js/.jsx file: ${String(entry)}`);
      }
      if (typeof types !== 'string' || !types.trim()) fail('sdk.inline.types is required');
    }
  }
  if (m.migrations && !existsSync(toPath(m.migrations.folder))) fail(`migrations.folder does not exist: ${m.migrations.folder}`);
  if (m.routes !== undefined && typeof m.routes !== 'function') fail('routes must be a function');
  if (m.endUsers !== undefined && typeof m.endUsers?.current !== 'function') fail('endUsers.current must be a function');
  if (m.mail !== undefined && typeof m.mail?.prepare !== 'function') fail('mail.prepare must be a function');
  if (m.records !== undefined) {
    for (const fn of ['collections', 'query', 'get', 'remove', 'csv'] as const) {
      if (typeof m.records?.[fn] !== 'function') fail(`records.${fn} must be a function`);
    }
    for (const fn of ['update', 'importCsv', 'dropCollection', 'importRecords'] as const) {
      if (m.records?.[fn] !== undefined && typeof m.records[fn] !== 'function') fail(`records.${fn} must be a function`);
    }
  }
  if (m.endUsers !== undefined) {
    for (const fn of ['list', 'setRole', 'setDisabled'] as const) {
      if (m.endUsers?.[fn] !== undefined && typeof m.endUsers[fn] !== 'function') fail(`endUsers.${fn} must be a function`);
    }
  }
  if (m.submissions !== undefined) {
    for (const fn of ['forms', 'list', 'csv', 'remove'] as const) {
      if (typeof m.submissions?.[fn] !== 'function') fail(`submissions.${fn} must be a function`);
    }
  }
  if (m.files !== undefined) {
    for (const fn of ['list', 'open', 'remove'] as const) {
      if (typeof m.files?.[fn] !== 'function') fail(`files.${fn} must be a function`);
    }
  }
  if (m.upstreams !== undefined && typeof m.upstreams?.fetch !== 'function') fail('upstreams.fetch must be a function');
  if (m.sync !== undefined) {
    for (const fn of ['sources', 'runs', 'runNow', 'resume'] as const) {
      if (typeof m.sync?.[fn] !== 'function') fail(`sync.${fn} must be a function`);
    }
  }
  if (m.requires !== undefined) {
    if (!Array.isArray(m.requires) || m.requires.some((r) => typeof r !== 'string' || !MODULE_NAME_RE.test(r) || r === m.name)) {
      fail('requires must list the names of OTHER modules');
    }
  }
  if (m.hooks !== undefined) {
    for (const h of HOOKS) {
      if (m.hooks?.[h] !== undefined && typeof m.hooks[h] !== 'function') fail(`hooks.${h} must be a function`);
    }
  }
  if (m.errors !== undefined) {
    if (!Array.isArray(m.errors)) fail('errors must be an array of { code, meaning, fix }');
    const seen = new Set<string>();
    for (const e of m.errors ?? []) {
      const code = String(e?.code);
      if (typeof e?.code !== 'string' || !MODULE_ERROR_CODE_RE.test(e.code)) fail(`error code ${JSON.stringify(e?.code)} must match ${MODULE_ERROR_CODE_RE}`);
      if (typeof e.meaning !== 'string' || !e.meaning.trim()) fail(`error "${code}" needs a meaning`);
      if (typeof e.fix !== 'string' || !e.fix.trim()) fail(`error "${code}" needs a fix`);
      if (CORE_CODES.has(code)) fail(`error code "${code}" is a core code — answer it without declaring it, or pick another name`);
      if (seen.has(code)) fail(`error code "${code}" is declared twice`);
      seen.add(code);
    }
  }
  if (m.slots !== undefined) {
    if (!isPlainObject(m.slots)) fail('slots must be an object: slot name → { schema, unique?, description }');
    for (const [name, slot] of Object.entries(m.slots ?? {})) {
      if (!SLOT_NAME_RE.test(name)) fail(`slot "${name}" must be named <module>.<name> (${SLOT_NAME_RE})`);
      if (name.slice(0, name.indexOf('.')) !== m.name) fail(`slot "${name}" must start with the module's own name ("${m.name}.")`);
      if (typeof (slot?.schema as { safeParse?: unknown } | undefined)?.safeParse !== 'function') fail(`slot "${name}": schema must be a zod schema`);
      if (slot.unique !== undefined && (typeof slot.unique !== 'string' || !slot.unique)) fail(`slot "${name}": unique must name a key of the contribution`);
      if (typeof slot.description !== 'string' || !slot.description.trim()) fail(`slot "${name}" needs a description`);
      if (slot.operatorOnly !== undefined && typeof slot.operatorOnly !== 'boolean') fail(`slot "${name}": operatorOnly must be true or false`);
    }
  }
  if (m.compose !== undefined) {
    if (typeof m.compose !== 'function') fail('compose must be a function ({ contributions }) → module parts');
    if (!m.slots || Object.keys(m.slots).length === 0) fail('compose needs slots: only a slot host composes itself from contributions');
  }
  if (m.contributes !== undefined) {
    if (!isPlainObject(m.contributes)) fail('contributes must be an object: slot name → contribution');
    for (const name of Object.keys(m.contributes ?? {})) {
      if (!SLOT_NAME_RE.test(name)) fail(`contributes names "${name}", which is not a slot name (<module>.<name>)`);
    }
  }
  if (m.availability !== undefined && !AVAILABILITY.has(m.availability)) fail(`availability must be 'default' or 'opt-in'`);
  if (m.jobs !== undefined) validateJobs(m.jobs, fail);
  if (m.dashboard !== undefined) {
    if (!isPlainObject(m.dashboard)) fail('dashboard must be an object');
    const { editor, title, description } = m.dashboard as { editor?: unknown; title?: unknown; description?: unknown };
    if (editor !== undefined && !DASHBOARD_EDITORS.has(String(editor))) fail(`dashboard.editor must be one of ${[...DASHBOARD_EDITORS].join(', ')}`);
    if (title !== undefined && !oneLine(title, DASHBOARD_TITLE_MAX)) fail(`dashboard.title must be one line of 1–${DASHBOARD_TITLE_MAX} characters`);
    if (description !== undefined && !oneLine(description, DASHBOARD_DESCRIPTION_MAX)) {
      fail(`dashboard.description must be one line of 1–${DASHBOARD_DESCRIPTION_MAX} characters`);
    }
  }
  if (!isAppFacing(m)) {
    const surface = appSurfaceOf(m);
    if (surface.length > 0) {
      fail(
        `skill is required: the module reaches apps through ${surface.join(', ')} — add skill: { useWhen, markdown } (what skill_info serves agents). Only an operator-only module (contributions to operator slots such as errors.reporter or email.transport, server jobs, hooks, limits, migrations) goes without one`
      );
    }
  }
}

/** A module with a skill: what agents (skill_info, the briefing) and app owners (the app's Modules tab, configure_module) see. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AppFacingModule = DrobekModule<any>;

/** Does `m` declare a skill? Without one it is operator-only — validateModule allows that only for a module without an app surface. */
export function isAppFacing(m: AnyModule): m is AppFacingModule {
  return m.skill !== undefined && m.skill !== null;
}

/** Does `schema` describe nothing but an empty object (`z.object({})`)? */
function isEmptyConfigSchema(schema: unknown): boolean {
  let json: Record<string, unknown>;
  try {
    json = z.toJSONSchema(schema as z.ZodType, { unrepresentable: 'any' }) as Record<string, unknown>;
  } catch {
    return false;
  }
  const properties = json.properties;
  return (
    json.type === 'object' &&
    (properties === undefined || (isPlainObject(properties) && Object.keys(properties).length === 0)) &&
    json.additionalProperties === false &&
    json.patternProperties === undefined &&
    json.propertyNames === undefined
  );
}

/**
 * The parts of `m` that reach apps, their agents or their owners (field
 * names; [] when none) — each one needs a skill: routes, an SDK, an app
 * config (a configSchema with any field, salvageConfig, confirmRequired,
 * onConfirmed), per-app secrets, rules, its own error codes, an owner
 * authority, appInfo, opt-in availability, a dashboard editor, a
 * `scope: 'app'` job, a slot that is not `operatorOnly`, compose. Name,
 * version, contract, limits, migrations, hooks, requires, server jobs,
 * dashboard.title/description and operator slots do not. Contributions are
 * checked against their slots in collectContributions.
 */
export function appSurfaceOf(m: AnyModule): string[] {
  const out: string[] = [];
  if (m.routes !== undefined) out.push('routes');
  if (m.sdk !== undefined) out.push('sdk');
  if (!isEmptyConfigSchema(m.configSchema)) out.push('configSchema (an app config)');
  for (const k of CONFIG_HOOKS) if (m[k] !== undefined) out.push(k);
  if ((m.secrets ?? []).length > 0) out.push('secrets');
  if (m.secretsFor !== undefined) out.push('secretsFor');
  if (m.rules !== undefined) out.push('rules');
  if ((m.errors ?? []).length > 0) out.push('errors');
  for (const k of OWNER_AUTHORITIES) if (m[k] !== undefined) out.push(k);
  if (m.appInfo !== undefined) out.push('appInfo');
  if (m.availability === 'opt-in') out.push("availability 'opt-in'");
  if (m.dashboard?.editor !== undefined) out.push('dashboard.editor');
  if ((m.jobs ?? []).some((j) => j.scope === 'app')) out.push("a scope: 'app' job");
  for (const [name, slot] of Object.entries(m.slots ?? {})) {
    if (slot.operatorOnly !== true) out.push(`the slot "${name}"`);
  }
  if (m.compose !== undefined) out.push('compose');
  return out;
}

/** The rules of `jobs` (contract 1.2): unique names, a scope, a fixed interval in range or (per-app) a function, a `run`. */
function validateJobs(jobs: unknown, fail: (msg: string) => never): void {
  if (!Array.isArray(jobs)) fail('jobs must be an array of { name, every, run }');
  const seen = new Set<string>();
  const range = `between ${JOB_MIN_INTERVAL_MS / 60_000} minute and ${JOB_MAX_INTERVAL_MS / 86_400_000} days`;
  for (const j of jobs as Record<string, unknown>[]) {
    if (!isPlainObject(j)) fail('every job must be an object { name, every, run }');
    const name = j.name;
    if (typeof name !== 'string' || !JOB_NAME_RE.test(name)) fail(`job name ${JSON.stringify(name)} must match ${JOB_NAME_RE}`);
    const who = `job "${String(name)}"`;
    if (seen.has(String(name))) fail(`${who} is declared twice`);
    seen.add(String(name));
    if (j.scope !== undefined && j.scope !== 'server' && j.scope !== 'app') fail(`${who}: scope must be 'server' or 'app'`);
    if (typeof j.run !== 'function') fail(`${who}: run must be a function`);
    if (j.description !== undefined && (typeof j.description !== 'string' || !j.description.trim())) fail(`${who}: description must be a non-empty string`);
    if (typeof j.every === 'function') {
      if (j.scope !== 'app') fail(`${who}: only a scope: 'app' job may read its interval from the app's config (every as a function)`);
      continue;
    }
    const ms = parseJobInterval(j.every);
    if (ms === null) fail(`${who}: every must be milliseconds or a count with a unit ('30s', '5m', '1h', '1d'), got ${JSON.stringify(j.every)}`);
    if (ms! < JOB_MIN_INTERVAL_MS || ms! > JOB_MAX_INTERVAL_MS) fail(`${who}: every must be ${range}, got ${JSON.stringify(j.every)}`);
  }
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** One module's contribution to a slot, as the slot's schema parsed it. */
export interface SlotContribution {
  /** The contributing module. */
  module: string;
  value: unknown;
}

/**
 * Every `contributes` of the active modules, checked against the slots they
 * target and grouped by slot (each list in module order; every declared slot
 * and every slot core hosts present, [] without contributions). Refuses the
 * start on a contribution to a slot neither core nor an active module
 * declares, one that fails the slot's schema, and two
 * contributions with the same value of the slot's `unique` key.
 */
export function collectContributions(modules: AnyModule[]): Map<string, SlotContribution[]> {
  const hosts = new Map<string, { name: string | null; slot: ModuleSlot }>();
  const out = new Map<string, SlotContribution[]>();
  for (const [name, slot] of Object.entries(CORE_SLOTS)) {
    hosts.set(name, { name: null, slot });
    out.set(name, []);
  }
  for (const m of modules) {
    for (const [name, slot] of Object.entries(m.slots ?? {})) {
      hosts.set(name, { name: m.name, slot });
      out.set(name, []);
    }
  }
  const uniques = new Map<string, Map<string, string>>();
  for (const c of modules) {
    for (const [name, value] of Object.entries(c.contributes ?? {})) {
      const host = hosts.get(name);
      if (!host) {
        const owner = name.slice(0, name.indexOf('.'));
        const why = modules.some((m) => m.name === owner)
          ? `the module "${owner}" declares no such slot`
          : `the module "${owner}" is not in DROBEK_MODULES`;
        throw new ModuleLoadError(`module "${c.name}" contributes to the slot "${name}", but ${why}`);
      }
      const slot = host.slot;
      const where = host.name === null ? 'hosted by core' : `module "${host.name}"`;
      if (!isAppFacing(c) && slot.operatorOnly !== true) {
        throw new ModuleLoadError(
          `module "${c.name}" has no skill, but contributes to the slot "${name}" (${where}), which reaches apps — add skill: { useWhen, markdown }; only contributions to operator slots (errors.reporter, email.transport) go without one`
        );
      }
      const r = slot.schema.safeParse(value);
      if (!r.success) {
        const issues = issuePaths(r.error.issues).map((i) => `${i.path}: ${i.message}`).join('; ');
        throw new ModuleLoadError(
          `module "${c.name}": its contribution to the slot "${name}" (${where}) does not pass the slot's schema — ${issues}`
        );
      }
      if (slot.unique !== undefined) {
        const key = (r.data as Record<string, unknown> | null)?.[slot.unique];
        if (key === undefined || key === null) {
          throw new ModuleLoadError(`module "${c.name}": its contribution to the slot "${name}" has no "${slot.unique}" (the slot's unique key)`);
        }
        const seen = uniques.get(name) ?? new Map<string, string>();
        uniques.set(name, seen);
        const k = JSON.stringify(key);
        const other = seen.get(k);
        if (other !== undefined) {
          throw new ModuleLoadError(
            `modules "${other}" and "${c.name}" both contribute ${slot.unique} ${k} to the slot "${name}" — ${slot.unique} must be unique within the slot`
          );
        }
        seen.set(k, c.name);
      }
      out.get(name)!.push({ module: c.name, value: r.data });
    }
  }
  return out;
}

/**
 * A slot host's module as composed from the contributions (`compose`): the
 * parts it returns replace the declared ones (validated like a declared
 * module: a zod configSchema, defaults that pass it, UPPER_SNAKE unique
 * secret names). A module without `compose` is returned as is. Throws
 * ModuleLoadError naming the module.
 */
export function composeModule(m: AnyModule, contributions: <T = unknown>(slot: string) => T[]): AnyModule {
  if (typeof m.compose !== 'function') return m;
  const who = `module "${m.name}"`;
  let parts: ReturnType<NonNullable<AnyModule['compose']>>;
  try {
    parts = m.compose({ contributions });
  } catch (err) {
    throw new ModuleLoadError(`${who}: compose failed — ${(err as Error)?.message ?? String(err)}`);
  }
  if (!isPlainObject(parts)) throw new ModuleLoadError(`${who}: compose must return an object of module parts`);
  const allowed = new Set(['configSchema', 'configDefaults', 'salvageConfig', 'confirmRequired', 'secrets']);
  for (const k of Object.keys(parts)) {
    if (!allowed.has(k)) throw new ModuleLoadError(`${who}: compose may not replace "${k}"`);
  }
  const next = { ...m, ...parts } as AnyModule;
  if (typeof (next.configSchema as { safeParse?: unknown } | undefined)?.safeParse !== 'function') {
    throw new ModuleLoadError(`${who}: the composed configSchema must be a zod schema`);
  }
  const d = next.configSchema.safeParse(next.configDefaults);
  if (!d.success) {
    const issues = issuePaths(d.error.issues).map((i) => `${i.path}: ${i.message}`).join('; ');
    throw new ModuleLoadError(`${who}: the composed configDefaults do not pass the composed configSchema — ${issues}`);
  }
  const names = new Set<string>();
  for (const s of next.secrets ?? []) {
    if (!SECRET_NAME_RE.test(s?.name)) throw new ModuleLoadError(`${who}: composed secret name "${String(s?.name)}" must be UPPER_SNAKE`);
    if (names.has(s.name)) throw new ModuleLoadError(`${who}: secret "${s.name}" is declared twice`);
    names.add(s.name);
  }
  for (const fn of ['salvageConfig', 'confirmRequired'] as const) {
    if (next[fn] !== undefined && typeof next[fn] !== 'function') throw new ModuleLoadError(`${who}: the composed ${fn} must be a function`);
  }
  return Object.freeze(next) as AnyModule;
}

/** An error code may be declared by one active module only (a clash refuses the start). */
export function checkErrorCodes(modules: AnyModule[]): void {
  const owners = new Map<string, string>();
  for (const m of modules) {
    for (const e of m.errors ?? []) {
      const owner = owners.get(e.code);
      if (owner !== undefined && owner !== m.name) {
        throw new ModuleLoadError(`error code "${e.code}" is declared by both "${owner}" and "${m.name}"`);
      }
      owners.set(e.code, m.name);
    }
  }
}

/** The env var that overrides a module's config defaults: `DROBEK_MODULE_<NAME>_DEFAULTS`. */
export function moduleDefaultsEnvName(name: string): string {
  return `DROBEK_MODULE_${name.toUpperCase()}_DEFAULTS`;
}

/**
 * The config defaults of `m` on this server: its `configDefaults` with the
 * operator's `DROBEK_MODULE_<NAME>_DEFAULTS` (a JSON merge patch) applied —
 * validated by the module's configSchema (else ModuleLoadError with the issue
 * paths).
 */
export function effectiveConfigDefaults(m: AnyModule, env: NodeJS.ProcessEnv = process.env): unknown {
  const key = moduleDefaultsEnvName(m.name);
  const raw = env[key]?.trim();
  if (!raw) return m.configDefaults;
  let patch: unknown;
  try {
    patch = JSON.parse(raw);
  } catch (err) {
    throw new ModuleLoadError(`${key} is not valid JSON (${(err as Error).message})`);
  }
  if (!isPlainObject(patch)) {
    throw new ModuleLoadError(`${key} must be a JSON object: a merge patch over the defaults of the module "${m.name}"`);
  }
  const merged = mergePatch(m.configDefaults, patch);
  const r = m.configSchema.safeParse(merged);
  if (!r.success) {
    const issues = issuePaths(r.error.issues).map((i) => `${i.path}: ${i.message}`).join('; ');
    throw new ModuleLoadError(`${key}: the defaults of the module "${m.name}" do not pass its configSchema — ${issues}`);
  }
  return merged;
}

/**
 * Every rule ACROSS the active modules (one owner per authority, `requires`,
 * limit names, error codes, slots and contributions), the slot hosts'
 * `compose`, then the operator's config-defaults overrides. Returns the
 * modules composed and with their effective `configDefaults` (a module with
 * neither is returned as is), in the same order. Throws ModuleLoadError.
 */
export function checkModuleSet(modules: AnyModule[], env: NodeJS.ProcessEnv = process.env, log?: Logger): AnyModule[] {
  endUserAuthorityOf(modules);
  mailAuthorityOf(modules);
  recordsAuthorityOf(modules);
  submissionsAuthorityOf(modules);
  filesAuthorityOf(modules);
  upstreamsAuthorityOf(modules);
  syncAuthorityOf(modules);
  webhooksAuthorityOf(modules);
  checkRequires(modules);
  const limitNames = new Map<string, string>();
  for (const m of modules) {
    for (const l of m.limits ?? []) {
      const owner = limitNames.get(l.env);
      if (owner && owner !== m.name) {
        throw new ModuleLoadError(`limit "${l.env}" is declared by both "${owner}" and "${m.name}"`);
      }
      limitNames.set(l.env, m.name);
    }
  }
  checkErrorCodes(modules);
  const slots = collectContributions(modules);
  const contributions = <T,>(slot: string): T[] => (slots.get(slot) ?? []).map((c) => c.value as T);
  const composed = modules.map((m) => composeModule(m, contributions));
  const active = new Set(modules.map((m) => m.name.toUpperCase()));
  for (const key of Object.keys(env)) {
    const hit = DEFAULTS_ENV_RE.exec(key);
    if (hit && !active.has(hit[1]) && env[key]?.trim()) {
      log?.warn(`${key} is set, but no active module is named "${hit[1].toLowerCase()}" — it is ignored`, { env: key });
    }
  }
  return composed.map((m) => {
    const defaults = effectiveConfigDefaults(m, env);
    return defaults === m.configDefaults ? m : (Object.freeze({ ...m, configDefaults: defaults }) as AnyModule);
  });
}

/**
 * The one active module that owns app e-mail (`mail`), or null. Two would
 * apply two policies to one message: refused at start.
 */
export function mailAuthorityOf(modules: AnyModule[]): AnyModule | null {
  const owners = modules.filter((m) => m.mail !== undefined);
  if (owners.length > 1) {
    throw new ModuleLoadError(`only one module may own app e-mail (mail); active: ${owners.map((m) => m.name).join(', ')}`);
  }
  return owners[0] ?? null;
}

/**
 * The one active module that stores the app's records (`records`), or null.
 * query_data and the dashboard's data browser must read ONE store: two are
 * refused at start.
 */
export function recordsAuthorityOf(modules: AnyModule[]): AnyModule | null {
  const owners = modules.filter((m) => m.records !== undefined);
  if (owners.length > 1) {
    throw new ModuleLoadError(`only one module may store app records (records); active: ${owners.map((m) => m.name).join(', ')}`);
  }
  return owners[0] ?? null;
}

/** The one active module that stores form submissions (`submissions`), or null (two refuse the start). */
export function submissionsAuthorityOf(modules: AnyModule[]): AnyModule | null {
  const owners = modules.filter((m) => m.submissions !== undefined);
  if (owners.length > 1) {
    throw new ModuleLoadError(`only one module may store form submissions (submissions); active: ${owners.map((m) => m.name).join(', ')}`);
  }
  return owners[0] ?? null;
}

/** The one active module that stores end-user uploads (`files`), or null (two refuse the start). */
export function filesAuthorityOf(modules: AnyModule[]): AnyModule | null {
  const owners = modules.filter((m) => m.files !== undefined);
  if (owners.length > 1) {
    throw new ModuleLoadError(`only one module may store uploads (files); active: ${owners.map((m) => m.name).join(', ')}`);
  }
  return owners[0] ?? null;
}

/** The one active module that owns the app's upstream calls (`upstreams`), or null (two refuse the start). */
export function upstreamsAuthorityOf(modules: AnyModule[]): AnyModule | null {
  const owners = modules.filter((m) => m.upstreams !== undefined);
  if (owners.length > 1) {
    throw new ModuleLoadError(`only one module may own upstream calls (upstreams); active: ${owners.map((m) => m.name).join(', ')}`);
  }
  return owners[0] ?? null;
}

/** The one active module that imports data on a schedule (`sync`), or null (two refuse the start). */
export function syncAuthorityOf(modules: AnyModule[]): AnyModule | null {
  const owners = modules.filter((m) => m.sync !== undefined);
  if (owners.length > 1) {
    throw new ModuleLoadError(`only one module may run scheduled imports (sync); active: ${owners.map((m) => m.name).join(', ')}`);
  }
  return owners[0] ?? null;
}

/** The one active module that receives webhooks (`webhooks`), or null (two refuse the start). */
export function webhooksAuthorityOf(modules: AnyModule[]): AnyModule | null {
  const owners = modules.filter((m) => m.webhooks !== undefined);
  if (owners.length > 1) {
    throw new ModuleLoadError(`only one module may receive webhooks (webhooks); active: ${owners.map((m) => m.name).join(', ')}`);
  }
  return owners[0] ?? null;
}

/**
 * Every module's `requires` must be active too (a clear start error names
 * what to add). A default module may not require an opt-in one (it is on in
 * every workspace, its dependency is not), and `requires` may not form a
 * cycle (no module of it could be switched on first in a workspace).
 */
export function checkRequires(modules: AnyModule[]): void {
  const active = new Set(modules.map((m) => m.name));
  const byName = new Map(modules.map((m) => [m.name, m]));
  for (const m of modules) {
    const missing = (m.requires ?? []).filter((r) => !active.has(r));
    if (missing.length > 0) {
      throw new ModuleLoadError(
        `module "${m.name}" requires the module${missing.length > 1 ? 's' : ''} ${missing.map((x) => `"${x}"`).join(', ')}: add ${missing.length > 1 ? 'them' : 'it'} to DROBEK_MODULES (e.g. DROBEK_MODULES=${[...active, ...missing].join(',')})`
      );
    }
    if (m.availability !== 'opt-in') {
      const optIn = (m.requires ?? []).filter((r) => byName.get(r)?.availability === 'opt-in');
      if (optIn.length > 0) {
        throw new ModuleLoadError(
          `module "${m.name}" is on in every workspace but requires the opt-in module${optIn.length > 1 ? 's' : ''} ${optIn.map((x) => `"${x}"`).join(', ')}: declare "${m.name}" availability: 'opt-in' too, or drop the requirement`
        );
      }
    }
  }
  const done = new Set<string>();
  const visit = (name: string, path: string[]): void => {
    if (done.has(name)) return;
    const at = path.indexOf(name);
    if (at >= 0) throw new ModuleLoadError(`the modules' requires form a cycle: ${[...path.slice(at), name].join(' → ')}`);
    for (const r of byName.get(name)?.requires ?? []) visit(r, [...path, name]);
    done.add(name);
  };
  for (const m of modules) visit(m.name, []);
}

/**
 * The one active module that owns end-user sessions (`endUsers`), or null.
 * Two owners would disagree about who is signed in: refused at start.
 */
export function endUserAuthorityOf(modules: AnyModule[]): AnyModule | null {
  const owners = modules.filter((m) => m.endUsers !== undefined);
  if (owners.length > 1) {
    throw new ModuleLoadError(
      `only one module may own end-user sessions (endUsers); active: ${owners.map((m) => m.name).join(', ')}`
    );
  }
  return owners[0] ?? null;
}

/** The active modules and where each came from (by module name). */
export interface LoadedModules {
  modules: AnyModule[];
  origins: Record<string, ModuleOrigin>;
}

/**
 * Resolve + validate every DROBEK_MODULES entry (no duplicates, a short name
 * loads a module of that name; a dir module also passes checkDirModule), then
 * check the set (`checkModuleSet`). Returns the modules in DROBEK_MODULES
 * order, with their effective config defaults, and their origins.
 */
export async function loadModuleSet(env: NodeJS.ProcessEnv = process.env, opts: ResolveOptions = {}): Promise<LoadedModules> {
  const log = opts.log ?? createConsoleLogger('modules');
  const entries = parseModuleList(env.DROBEK_MODULES);
  const dir = modulesDirState(env, opts.modulesDir, log);
  const modules: AnyModule[] = [];
  const origins: Record<string, ModuleOrigin> = {};
  for (const entry of entries) {
    const { module: m, origin } = await resolveEntry(entry, opts, dir);
    validateModule(m);
    if (packageNameFor(entry) !== entry && m.name !== entry) {
      throw new ModuleLoadError(
        `DROBEK_MODULES names "${entry}", but the package "${packageNameFor(entry)}" exports the module "${m.name}" — a short name must match the module's name (list a replacement module by its full package name)`
      );
    }
    if (modules.some((x) => x.name === m.name)) {
      throw new ModuleLoadError(`two entries of DROBEK_MODULES load a module named "${m.name}"`);
    }
    if (origin.source === 'dir') {
      try {
        checkDirModule(m, findDirModule(entry, packageNameFor(entry), dir)!);
      } catch (err) {
        throw new ModuleLoadError(`DROBEK_MODULES names "${entry}" (from DROBEK_MODULES_DIR): ${(err as Error).message}`);
      }
    }
    if (m.contract === undefined) {
      const range = `^${semver.major(MODULE_CONTRACT_VERSION)}.${semver.minor(MODULE_CONTRACT_VERSION)}`;
      log.warn(`module "${m.name}" declares no contract range — add contract: '${range}' to its defineModule()`, {
        module: m.name,
        contract: MODULE_CONTRACT_VERSION,
      });
    }
    if ((m.jobs?.length ?? 0) > 0 && typeof m.contract === 'string' && semver.intersects(m.contract, '<1.2.0')) {
      log.warn(`module "${m.name}" declares jobs, which need module contract 1.2, but its contract range ${m.contract} also admits older servers that ignore them — declare contract: '^1.2'`, {
        module: m.name,
        contract: MODULE_CONTRACT_VERSION,
      });
    }
    if (origin.path !== null) log.info('module loaded from DROBEK_MODULES_DIR', { module: m.name, version: m.version, path: origin.path });
    modules.push(m);
    origins[m.name] = origin;
  }
  return { modules: checkModuleSet(modules, env, log), origins };
}

/** `loadModuleSet` without the origins: the active modules in DROBEK_MODULES order. */
export async function loadModules(env: NodeJS.ProcessEnv = process.env, opts: ResolveOptions = {}): Promise<AnyModule[]> {
  return (await loadModuleSet(env, opts)).modules;
}
