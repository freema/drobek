/**
 * The module runtime of ONE server process: the active modules, their
 * route tables, the composed SDK and the skill registry — plus the operations
 * the rest of drobek calls:
 *
 *  - `handle()` — every `/__drobek/*` request on an app host (after the app
 *    and its visibility gate were resolved by @drobek/serving): the SDK, the
 *    beacon script, and the module routes — each response of a matched route
 *    of an active module (not a 429) is counted for get_logs `requests`
 *    (Redis counters flushed lazily, @drobek/insights);
 *  - `skillList()` / `skillInfo()` — the `skill_info` tool, create_app, get_app;
 *  - `configure()` / `confirm()` / `reject()` — configure_module and the
 *    dashboard's pending-change API;
 *  - `appModules()` — get_app's `modules` (configured, pending, hasSecret, the
 *    module's secret-free `info`);
 *  - `compileHint()` — the skill an `unresolved_import` should point at;
 *  - `runHook()` — onAppCreate / onPublish / onAppDelete;
 *  - `contributions()` — the slot contributions of the active modules
 *    (`ModuleServices.contributions`; routes, `endUsers.current`, the
 *    end-user callback's `app()` and create / publish hooks get those of the
 *    workspace's enabled modules only); `errorCatalogue()` — the
 *    modules' own error codes (skill_info, /llms-full.txt);
 *  - `isEnabled()` / `enabledModules()` / `workspaceModules()` /
 *    `setWorkspaceModule()` — an `availability: 'opt-in'` module
 *    is active for a workspace when the limits provider's plan says
 *    `MODULE_ENABLED_<NAME>: 1` (0 = off, whatever else says), else when the
 *    env sets `MODULE_ENABLED_<NAME>=1` (every workspace), else when a
 *    super-admin enabled it in the dashboard (`workspace_modules`) — and
 *    only while every module it `requires` is active there too
 *    (transitively; the switch refuses to enable it before them). An
 *    inactive one answers `404 module_not_enabled` on its routes and in
 *    configure_module / confirm, is left out of an app's skills, runs no
 *    onAppCreate / onPublish hook and contributes to no other module's slot
 *    there. The SDK stays one per server.
 *  - `endUserCallback()` — the end-user sign-in providers' IdP callback on
 *    the dashboard host (the `endUsers` authority's `callback`);
 *  - `jobApps()` / `serverJobContext()` / `appJobContext()` — what the
 *    module-jobs scheduler (./jobs.ts) runs a module's `jobs` with
 *    (a per-app job also calls the app's upstreams and imports records
 *    through their authorities);
 *  - `sync()` — the scheduled-import module's owner view: the
 *    dashboard's sources and Run now, MCP `sync_now` and get_logs `sync`.
 *
 * `moduleRuntime()` is the process-wide instance, loaded once from
 * `DROBEK_MODULES` (memoised on globalThis, so the dev server's Vite-loaded
 * route modules share the instance the server entry created).
 */
import { appsOrigin, dashboardOrigin } from '@drobek/apps';
import { AUDIT_ACTIONS, AUDIT_SUBJECT_TYPES, actorKindForSurface, writeAudit } from '@drobek/audit';
import { renderPlatformEmail, renderTextEmailHtml, sendEmail, serverHost, trustedActionUrl, type EmailAction } from '@drobek/email';
import { scanForSecrets } from '@drobek/compile';
import { createConsoleLogger, getRedis, hitFixedWindow, reportError, type FixedWindowRedis, type Logger } from '@drobek/core';
import { apps, dbErrorForLog, getDb, isQueryTimeout, memberships, moduleConfigs, runJournalMigrations, users, workspaceModules, type DB } from '@drobek/db';
import { recordModuleRequest } from '@drobek/insights';
import { and, asc, eq, gt, inArray, isNull } from 'drizzle-orm';
import type { Readable } from 'node:stream';
import { z } from 'zod';
import { MODULE_CONTRACT_VERSION, normalizeConfirmItems } from './contract.js';
import type {
  AnyModule,
  AppJobContext,
  ConfirmRole,
  EmailMessage,
  EndUser,
  EndUserCallbackApp,
  EndUserCallbackInput,
  EndUserCallbackResult,
  EndUserListQuery,
  EndUserPage,
  EndUserRecord,
  HookApp,
  OwnerFile,
  OwnerFilesPage,
  OwnerView,
  SubmissionsPage,
  SubmissionsQuery,
  Limits,
  MailEnvelope,
  ModuleAvailability,
  ModuleContext,
  ModuleDashboardEditor,
  ModuleErrorDoc,
  ModuleAppView,
  ModuleSecretDoc,
  ModuleServices,
  Principal,
  RateLimitResult,
  RecordsCollection,
  RecordsPage,
  RecordsQuery,
  RecordsUpdateOptions,
  RecordsView,
  ServerJobContext,
  SyncRun,
  SyncSourceState,
  WebhookDelivery,
  WebhookEndpointState,
} from './contract.js';
import { asObject, asPending, readConfigRow, readConfigRows, withLockedConfig, type PendingChange } from './configs.server.js';
import { installModuleEmailTransport } from './email-transport-slot.js';
import { CORE_SLOTS, installModuleErrorReporter } from './error-reporter-slot.js';
import { installModuleHumanCheck } from './human-check-slot.js';
import { assertSignInSender, capEmailText, emailKind, redactAddresses, resolveRecipients, sanitizeSubject } from './email.js';
import {
  CORE_ERROR_CODES,
  ModuleError,
  ModuleLoadError,
  databaseTimeout,
  isModuleError,
  issuePaths,
  moduleNotEnabled,
  moduleRequiresNotEnabled,
  skillHint,
} from './errors.js';
import { CORE_LIMITS, createLimitsProvider, moduleEnabledLimit, moduleEnabledLimitName, type CatalogueLimit, type LimitsProvider } from './limits.js';
import { mailGuardConfigFromEnv, redisMailGuard, type MailGuard, type MailGuardRedis } from './mail-guard.js';
import { Lru, jsonKey } from './memo.js';
import { diffMergePatch, jsonEqual, mergePatch } from './merge-patch.js';
import { cookiePrincipalResolver, endUserCookiesSecure, type PrincipalResolver } from './principal.js';
import {
  checkModuleSet,
  collectContributions,
  endUserAuthorityOf,
  filesAuthorityOf,
  isAppFacing,
  loadModuleSet,
  mailAuthorityOf,
  recordsAuthorityOf,
  submissionsAuthorityOf,
  syncAuthorityOf,
  upstreamsAuthorityOf,
  webhooksAuthorityOf,
  type AppFacingModule,
  type ModuleOrigin,
  type ModuleSource,
  type ResolveOptions,
  type SlotContribution,
} from './registry.js';
import { collectRoutes, errorResult, isReadable, matchRoute, runRoute, type PipelineRequest, type PipelineResult, type Route } from './router.js';
import { decideAccess } from './rules.js';
import { moduleJobsSettingsFromEnv } from './jobs.js';
import { BEACON_SCRIPT_PATH, SDK_PATH, SDK_TYPES_PATH, buildSdk, moduleTypes, toPath, type SdkBundle } from './sdk-build.js';
import { PENDING_MAIL_WINDOW_MS, pendingMail, pendingMailKey } from './pending-mail.js';
import { SECRET_NAME_RE, getModuleSecret, secretsSet, secretsStatus, storedSecretNames } from './secrets.server.js';
import { generalSkillsDir, loadGeneralSkills, mergeSkills, moduleSkills, skillForImport, type SkillEntry } from './skills.js';

// ── deps ─────────────────────────────────────────────────────────────────────

export type RateLimiter = (key: string, max: number, windowMs: number) => Promise<RateLimitResult>;

/** One outgoing message to ONE address (recipients never see each other). */
export interface TransportMessage extends MailEnvelope {
  to: string;
  subject: string;
  text: string;
  /** Set only by the runtime's own mail (the pending-change e-mail), never from `ctx.email.send`. */
  platform?: PlatformMailParts;
}

/** What makes a module-path message a platform mail: buttons to this server and the server's footer. */
export interface PlatformMailParts {
  actions: EmailAction[];
  closing?: string;
  footNote: string;
}

export interface EmailTransport {
  send(message: TransportMessage): Promise<void>;
}

export interface RuntimeDeps {
  env: NodeJS.ProcessEnv;
  log: Logger;
  db: () => DB;
  limits: LimitsProvider;
  principal: PrincipalResolver;
  rateLimit: RateLimiter;
  email: EmailTransport;
  /** The operator-wide hourly cap on module e-mail (auto-pause). */
  mailGuard: MailGuard;
  /**
   * Count one response of a MATCHED route of an active module (get_logs
   * `requests`; never a 429, an unknown route or a wrong method). Best-effort:
   * never awaited by the response, errors dropped.
   */
  requestStats?: (appId: string, module: string, status: number) => Promise<void> | void;
}

/** Fixed-window counter in Redis (`hitFixedWindow` of @drobek/core, the one of `rateLimitRedis`), `drobek:rl:` keys. */
export function redisRateLimiter(redis: () => FixedWindowRedis): RateLimiter {
  return async (key, max, windowMs) => {
    const { count, ttlMs } = await hitFixedWindow(redis(), `drobek:rl:${key}`, windowMs);
    if (count <= max) return { ok: true, count, retryAfterSec: 0 };
    return { ok: false, count, retryAfterSec: Math.max(1, Math.ceil(ttlMs / 1000)) };
  };
}

/** In-process fixed-window counter (tests; `now` is the clock seam). */
export function memoryRateLimiter(now: () => number = Date.now): RateLimiter & { reset(): void } {
  const windows = new Map<string, { n: number; resetAt: number }>();
  const fn = (async (key: string, max: number, windowMs: number) => {
    const t = now();
    let w = windows.get(key);
    if (!w || w.resetAt <= t) {
      w = { n: 0, resetAt: t + windowMs };
      windows.set(key, w);
    }
    w.n += 1;
    return w.n <= max
      ? { ok: true, count: w.n, retryAfterSec: 0 }
      : { ok: false, count: w.n, retryAfterSec: Math.max(1, Math.ceil((w.resetAt - t) / 1000)) };
  }) as RateLimiter & { reset(): void };
  fn.reset = () => windows.clear();
  return fn;
}

/** Plain-text mail through the operator's transport (@drobek/email: SMTP, Resend or a module transport per EMAIL_TRANSPORT — the transport of the login codes too). */
export function smtpEmailTransport(log: Logger, env: NodeJS.ProcessEnv = process.env): EmailTransport {
  return {
    async send({ to, subject, text, fromName, replyTo, platform }) {
      if (platform) {
        const mail = renderPlatformEmail({ subject, text, ...platform }, env);
        const r = await sendEmail({ to, subject, text: mail.text, html: mail.html }, env);
        if (r === 'not_configured') log.info('platform e-mail not sent (SMTP not configured in dev)', { subject });
        return;
      }
      const html = renderTextEmailHtml({
        subject,
        text,
        footNote: 'Sent by an app hosted on drobek. You get it because this address is configured for the app, or you are signed in to it or own it.',
      });
      const r = await sendEmail({ to, subject, text, html, fromName, replyTo }, env);
      if (r === 'not_configured') log.info('module e-mail not sent (SMTP not configured in dev)', { subject });
    },
  };
}

/** The addresses of an app's owners: the editors and workspace-admins of its workspace. */
export async function appOwnerEmails(db: DB, workspaceId: string): Promise<string[]> {
  const rows = await db
    .select({ email: users.email })
    .from(memberships)
    .innerJoin(users, eq(users.id, memberships.userId))
    .where(and(eq(memberships.workspaceId, workspaceId), inArray(memberships.role, ['editor', 'workspace-admin'])));
  return rows.map((r) => r.email);
}

// ── shapes ───────────────────────────────────────────────────────────────────

/** What serving hands over for a `/__drobek/*` request. */
export interface PlatformRequest extends PipelineRequest {}

/** The app behind the host (resolved + visibility-gated by @drobek/serving). */
export interface PlatformApp {
  id: string;
  slug: string;
  workspaceId: string;
}

export interface SkillListItem {
  name: string;
  use_when: string;
  /** Only on an opt-in module's skill — it is active only for the workspaces it is enabled for. */
  availability?: 'opt-in';
  /** skill_info() with an app, on an opt-in module's skill: active for the app's workspace. */
  enabled_for_workspace?: boolean;
}

/** What decides that an opt-in module is on or off for a workspace. */
export type WorkspaceModuleSource = 'dashboard' | 'plan' | 'env';

/** One opt-in module for one workspace (the dashboard's Workspace → Modules). */
export interface WorkspaceModuleState {
  name: string;
  version: string;
  use_when: string;
  /** Active for the workspace now: its own state is on and so is every module it requires, transitively. */
  enabled: boolean;
  /**
   * What decides it: the limits provider's plan (`MODULE_ENABLED_<NAME>`, 1 or
   * 0), the operator's env (`MODULE_ENABLED_<NAME>=1`), or the super-admin's
   * switch; null = nothing enables it.
   */
  source: WorkspaceModuleSource | null;
  /** The opt-in modules it requires (directly or through another one) that are off for the workspace, in the order to enable them; while any is listed, it is off. */
  missing_requires: string[];
  /** The modules on for the workspace that require this one (directly or through another one): disabling it turns them off too. */
  required_by: string[];
  /** The super-admin's switch (a `workspace_modules` row) — a plan value overrides it. */
  dashboard: { enabled: boolean; enabled_by: string | null; enabled_at: string | null };
}

type OptInState = { enabled: boolean; source: WorkspaceModuleSource | null; row: { enabledBy: string | null; enabledAt: Date } | null };

export interface SkillInfo {
  name: string;
  kind: 'module' | 'general';
  use_when: string;
  content: string;
  sdk?: { import: string; types: string; inline?: { import: string; types: string } };
  config?: { schema: unknown; defaults: unknown; confirm_required: string };
  limits?: { name: string; value: number; meaning: string }[];
  secrets?: { name: string; description: string; required: boolean }[];
  /** A module's own error codes (the core ones are in the catalogue of /llms-full.txt); [] when it declares none. */
  errors?: ModuleErrorDoc[];
  /** Who the module is for: every workspace (`default`) or the workspaces it is enabled for (`opt-in`). */
  availability?: ModuleAvailability;
  /** A module's own semver, where it was loaded from, the contract range it declares (null: none) and the modules it requires. */
  version?: string;
  source?: ModuleSource;
  contract?: string | null;
  requires?: string[];
  /** The extension points the module offers (with who contributes) and its own contributions to other modules' slots. */
  slots?: ModuleFacts['slots'];
  contributes?: ModuleFacts['contributes'];
  /** skill_info with an app: whether this opt-in module is active for the app's workspace. */
  enabled_for_workspace?: boolean;
  /** The module's scheduled jobs (only when it declares any). */
  jobs?: SkillJob[];
}

/** One scheduled job of a module as skill_info shows it. */
export interface SkillJob {
  name: string;
  /** `server` (once per interval for the whole server) or `app` (per app that configured the module). */
  scope: 'server' | 'app';
  /** The fixed interval as declared (`'15m'`, or milliseconds), or `config` — each app's config sets it. */
  every: string | number;
  description: string | null;
}

/**
 * The operator-facing facts of one active module, app-independent:
 * the dashboard's workspace Modules page and the module page's "About", and
 * the same fields in `skill_info(name)`. Never a path on disk, never a
 * secret, never an app's config.
 */
export interface ModuleFacts {
  name: string;
  version: string;
  source: ModuleSource;
  /** The contract range the module declares (`contract`), null when it declares none. */
  contract: string | null;
  availability: ModuleAvailability;
  requires: string[];
  /** Its slots: name, what a contribution does, the unique key, and the active modules contributing (with their unique value; operator-only ones for operators only). */
  slots: { name: string; description: string; unique: string | null; contributions: { module: string; key: string | null }[] }[];
  /** Its contributions to other modules' slots: the slot, the host module and the contribution's unique value (null without one). */
  contributes: { slot: string; host: string; key: string | null }[];
  /** The limits it declares with the server's values (env or the module default; a workspace's plan may differ: workspaceLimits). */
  limits: { name: string; default: number; meaning: string }[];
  /** Its own error codes (beyond the core catalogue). */
  errors: ModuleErrorDoc[];
  /** The dedicated dashboard editor its config declares it fits (`dashboard.editor`), null for the generic form. */
  editor: ModuleDashboardEditor | null;
  /** Its name for people (`dashboard.title`), null without one. */
  title: string | null;
  /** Its one line for the app's owner (`dashboard.description`), null without one. */
  description: string | null;
  /** It has no skill: it serves the server only (operator slots, server jobs, hooks) — agents and app owners never see it. */
  operatorOnly: boolean;
}

/** A slot contribution's unique value as text (null when the slot has no unique key or the value is missing). */
function uniqueKeyOf(value: unknown, unique: string | undefined): string | null {
  if (unique === undefined || typeof value !== 'object' || value === null) return null;
  const k = (value as Record<string, unknown>)[unique];
  if (k === undefined || k === null) return null;
  return typeof k === 'string' ? k : JSON.stringify(k);
}

/** One module's own error codes (a section of the error catalogue). */
export interface ModuleErrorSection {
  module: string;
  errors: ModuleErrorDoc[];
}

export interface AppModuleState {
  /** Active for the app's workspace (always true for a default module). */
  enabled: boolean;
  configured: boolean;
  config: unknown;
  pending: boolean;
  pending_confirmation?: string[];
  /** Only a workspace admin can confirm the pending change (absent: any editor). */
  confirm_role?: 'admin';
  confirm_url?: string;
  secrets?: { name: string; hasSecret: boolean }[];
  /** The module's `appInfo` (secret-free), when it declares one. */
  info?: Record<string, unknown>;
}

export interface ConfigureInput {
  app: { id: string; slug: string; workspaceId: string; workspaceSlug: string };
  module: string;
  patch: unknown;
  /** The dashboard user whose agent calls (audit + pending.proposed_by). */
  actorUserId: string;
  /**
   * Who changes the config: `mcp` (default — configure_module, audit actor
   * `agent`, the owners get the pending-change e-mail) or `web` (the owner's
   * own dashboard form, audit actor `user`, no e-mail: they are looking at it).
   */
  surface?: 'mcp' | 'web';
}

export interface ConfigureResult {
  module: string;
  applied: boolean;
  /** The effective config now in force. */
  config: unknown;
  /** Changes waiting for the owner ([] when nothing waits). */
  pending_confirmation: string[];
  /** Only a workspace admin can confirm the pending change (absent: any editor). */
  confirm_role?: 'admin';
  confirm_url?: string;
  /**
   * The changes that already waited before this call: the new proposal joined
   * them, and `pending_confirmation` lists what the combined change needs.
   */
  merged_with_pending?: string[];
  secrets_missing?: string[];
  unchanged?: true;
  /** The module's `appInfo` for the config now in force (secret-free), when it declares one. */
  info?: Record<string, unknown>;
}

/** The records store of one app (the module that declares `records`, bound to the app's config). */
export interface BoundRecords {
  /** The module that stores the records (e.g. `data`). */
  module: string;
  collections(): Promise<RecordsCollection[]>;
  query(query: RecordsQuery): Promise<RecordsPage>;
  get(collection: string, id: string): Promise<Record<string, unknown> | null>;
  remove(collection: string, id: string): Promise<boolean>;
  csv(query: Omit<RecordsQuery, 'limit' | 'cursor'>): AsyncIterable<string>;
  /** Replace (or with `merge`, merge onto) a record's fields (owner edit); null when it does not exist. `unavailable` when the module cannot. */
  update(collection: string, id: string, fields: Record<string, unknown>, opts?: RecordsUpdateOptions): Promise<Record<string, unknown> | null>;
  /** All-or-nothing insert of new records (see RecordsAuthority.create). `unavailable` when the module cannot. */
  create(collection: string, records: Record<string, unknown>[]): Promise<Record<string, unknown>[]>;
  /** All-or-nothing CSV import (see RecordsAuthority.importCsv). */
  importCsv(collection: string, csv: string): Promise<{ imported: number }>;
  /**
   * Delete a collection: its records and its declaration in the module's
   * config, in ONE transaction under the config lock; audited
   * `data.collection_delete` (actor: the user, or their agent for `mcp`).
   */
  dropCollection(collection: string, actorUserId: string, surface?: 'mcp' | 'web'): Promise<{ records: number }>;
  /** Collections with records but no declaration (orphans); [] when the module cannot tell. */
  orphans(): Promise<{ name: string; records: number }[]>;
  /**
   * Purge the records of an orphan collection, under the config lock (so it
   * cannot be declared meanwhile); audited `data.collection.purge` (actor:
   * the user, or their agent for `mcp`).
   */
  purgeOrphan(collection: string, actorUserId: string, surface?: 'mcp' | 'web'): Promise<{ records: number }>;
}

/** The end users of one app (the module that declares `endUsers`, bound to the app's config). */
export interface BoundEndUsers {
  module: string;
  list(query: EndUserListQuery): Promise<EndUserPage>;
  /**
   * Change a role; a config change is applied under the config lock and
   * audited `end_users.role` (actor: the user, or their agent for `mcp`).
   */
  setRole(id: string, role: 'user' | 'admin', actorUserId: string, surface?: 'mcp' | 'web'): Promise<EndUserRecord>;
  setDisabled(id: string, disabled: boolean): Promise<EndUserRecord | null>;
}

/** The form submissions of one app (the module that declares `submissions`). */
export interface BoundSubmissions {
  module: string;
  forms(): Promise<{ name: string; submissions: number }[]>;
  list(query: SubmissionsQuery): Promise<SubmissionsPage>;
  csv(query: Omit<SubmissionsQuery, 'limit' | 'cursor'>): AsyncIterable<string>;
  remove(id: string): Promise<boolean>;
}

/** Who started a run by hand: the dashboard user, or the agent acting for them. */
export interface RunActor {
  userId: string;
  surface: 'mcp' | 'web';
}

/** The scheduled imports of one app (the module that declares `sync`, bound to the app's config). */
export interface BoundSync {
  module: string;
  sources(): Promise<SyncSourceState[]>;
  runs(query?: { source?: string; since?: Date; limit?: number }): Promise<SyncRun[]>;
  /** Run a source now; the run's audit names `actor`. Refused (404 module_not_enabled) when the module is off for the workspace. */
  runNow(source: string, actor: RunActor): Promise<SyncRun>;
  /** Clear a pause after failures; audited `<module>.resume` (actor: the person). */
  resume(source: string, actor: RunActor): Promise<boolean>;
}

/** The webhook endpoints and deliveries of one app (the module that declares `webhooks`, bound to the app's config). */
export interface BoundWebhooks {
  module: string;
  endpoints(): Promise<WebhookEndpointState[]>;
  deliveries(query?: { endpoint?: string; since?: Date; limit?: number }): Promise<WebhookDelivery[]>;
}

/** The end-user uploads of one app (the module that declares `files`). */
export interface BoundFiles {
  module: string;
  list(query: { limit?: number; cursor?: string | null }): Promise<OwnerFilesPage>;
  open(id: string): Promise<{ file: OwnerFile; stream: Readable } | null>;
  remove(id: string): Promise<boolean>;
}

/** A pending change as the dashboard shows it. */
export interface PendingView {
  /** What needs confirming, verbatim from the module's confirmRequired. */
  changes: string[];
  proposed_at: string;
  proposed_by: string | null;
  /** Who may confirm it: any editor, or only a workspace admin. */
  confirm_role: ConfirmRole;
  /** The effective config once confirmed (null when it no longer validates). */
  after: unknown;
  /** Why confirming would fail now (the pending change no longer fits the config). */
  invalid?: { path: string; message: string }[];
}

/** One module of one app, for the owner's dashboard (never a secret value). */
export interface ModuleDashboardView {
  name: string;
  version: string;
  use_when: string;
  /** The config's JSON Schema (zod → JSON Schema, input side), null when not representable. */
  schema: unknown;
  defaults: unknown;
  /** What was set (sparse merge patch over the defaults). */
  stored: Record<string, unknown>;
  /** The effective config in force. */
  config: unknown;
  pending: PendingView | null;
  /** Declared secrets: names, docs and whether/when they are set — never a value. */
  secrets: { name: string; description: string; required: boolean; hasSecret: boolean; updated_at: string | null }[];
  /** The operations the module's rules cover (module.rules.ops). */
  ops: Record<string, string>;
  /** Whether some changes of this module wait for the owner (it declares confirmRequired). */
  confirms: boolean;
  /** The module's secret-free appInfo. */
  info?: Record<string, unknown>;
  /** Who the module is for (`default`: every workspace; `opt-in`: the workspaces it is enabled for). */
  availability: ModuleAvailability;
  /** The dedicated config editor the module declares (`dashboard.editor`), or null for the generic form. */
  editor: ModuleDashboardEditor | null;
  /** Its name for people (`dashboard.title`) and its one line for the owner (`dashboard.description`), null without. */
  title: string | null;
  description: string | null;
  /** The module's facts for the page's "About this module": where it came from, its contract range, requires, slots, contributions and error codes. */
  source: ModuleSource;
  contract: string | null;
  requires: string[];
  slots: ModuleFacts['slots'];
  contributes: ModuleFacts['contributes'];
  errors: ModuleErrorDoc[];
  /** Active for the app's workspace (an opt-in module may not be — the page then shows no form). */
  enabled: boolean;
}

export interface DecisionInput {
  app: { id: string; slug: string; workspaceId: string };
  module: string;
  userId: string;
  /**
   * The decider's role in the app's workspace: `admin` = workspace admin or
   * super-admin. Default `editor` — a change that needs an admin is refused.
   */
  role?: ConfirmRole;
}

const IMMUTABLE_CACHE = 'public, max-age=31536000, immutable';
const REVALIDATE_CACHE = 'public, max-age=0, must-revalidate';
const V1_RE = /^\/__drobek\/v1\/([^/]+)(\/.*)?$/;

/** The dashboard page where the owner confirms a module change. */
export function confirmUrl(env: NodeJS.ProcessEnv, workspaceSlug: string, appSlug: string, module: string): string {
  return `${dashboardOrigin(env)}/workspaces/${encodeURIComponent(workspaceSlug)}/apps/${encodeURIComponent(appSlug)}/modules/${encodeURIComponent(module)}`;
}

/** The role that may confirm a change made of parts that each need `roles` (missing = editor). */
function stricterRole(...roles: (ConfirmRole | undefined)[]): ConfirmRole {
  return roles.includes('admin') ? 'admin' : 'editor';
}

/** An optional owner-facing authority method the active module does not implement. */
function unsupported(module: string, what: string): ModuleError {
  return new ModuleError('unavailable', `The ${module} module on this server does not support ${what}.`);
}

// ── the runtime ──────────────────────────────────────────────────────────────

/** Distinct (module, stored config) pairs kept parsed in memory. */
const EFFECTIVE_CONFIG_MEMO_ENTRIES = 2000;
/** Apps read per query when a module's jobs enumerate the apps they run for. */
const JOB_APPS_BATCH = 500;

/** One app a module's job runs for (see ModuleRuntime.jobApps). */
export interface JobAppRow {
  app: HookApp;
  config: unknown;
  pendingConfig: unknown;
}

/** What a job run gets besides its app: the abort signal and when the job last succeeded. */
export interface JobRunInput {
  job: string;
  signal: AbortSignal;
  lastSuccessAt: Date | null;
  /** A run a person started (the sync authority's runNow); absent for a scheduled run. */
  actor?: RunActor;
}

/** The longest a run started by hand may take: MODULE_JOBS_TIMEOUT_MS, at most a minute (the caller waits for it). */
const RUN_NOW_MAX_MS = 60_000;

function moduleRunTimeoutMs(env: NodeJS.ProcessEnv): number {
  return Math.min(moduleJobsSettingsFromEnv(env).settings.timeoutMs, RUN_NOW_MAX_MS);
}

/** `log` with `meta` added to every line. */
function taggedLogger(log: Logger, meta: Record<string, unknown>): Logger {
  return {
    debug: (message, m) => log.debug(message, { ...meta, ...m }),
    info: (message, m) => log.info(message, { ...meta, ...m }),
    warn: (message, m) => log.warn(message, { ...meta, ...m }),
    error: (message, m) => log.error(message, { ...meta, ...m }),
  };
}

/** One active module as /healthz, /api/version and the start log show it — never a path on disk. */
export interface ModuleSummary {
  name: string;
  version: string;
  source: ModuleSource;
  /** The contract range the module declares (null: none). */
  contract: string | null;
  /** Only on a module without a skill: it serves the server only, agents and app owners never see it. */
  operatorOnly?: true;
}

export class ModuleRuntime {
  /** Every active module, operator-only ones included, in DROBEK_MODULES order. */
  readonly modules: AnyModule[];
  /** The active modules with a skill — what agents and app owners see (the app's Modules tab, get_app, configure_module). */
  readonly appFacing: AppFacingModule[];
  readonly skills: SkillEntry[];
  readonly sdk: SdkBundle;
  readonly deps: RuntimeDeps;
  private readonly routes = new Map<string, Route[]>();
  private readonly byName = new Map<string, AnyModule>();
  /** Slot name → the contributions to it, in module order (checked at load). */
  private readonly slotContributions: Map<string, SlotContribution[]>;
  /** Module → the error codes its routes may answer (the core catalogue + its own `errors`). */
  private readonly errorCodes = new Map<string, ReadonlySet<string>>();
  /**
   * Effective configs by (module, content of the stored config), so a request
   * does not re-run configSchema.safeParse. Keyed on the stored JSON itself: a
   * configure / confirm (or a write by another process) is a new key and can
   * never serve a stale config.
   */
  private readonly configMemo = new Lru<{ value: unknown }>(EFFECTIVE_CONFIG_MEMO_ENTRIES);
  /** Module name → where it was loaded from (absent: builtin). */
  private readonly origins: Record<string, ModuleOrigin>;

  constructor(input: {
    modules: AnyModule[];
    skills: SkillEntry[];
    sdk: SdkBundle;
    deps: RuntimeDeps;
    origins?: Record<string, ModuleOrigin>;
  }) {
    this.modules = input.modules;
    this.appFacing = input.modules.filter(isAppFacing);
    this.origins = input.origins ?? {};
    this.skills = input.skills;
    this.sdk = input.sdk;
    this.deps = input.deps;
    this.slotContributions = collectContributions(input.modules);
    for (const m of input.modules) {
      this.byName.set(m.name, m);
      this.errorCodes.set(m.name, new Set([...CORE_ERROR_CODES, ...(m.errors ?? []).map((e) => e.code)]));
      try {
        this.routes.set(m.name, collectRoutes(m.routes?.bind(m) as never));
      } catch (err) {
        throw new ModuleLoadError(`module "${m.name}": ${(err as Error).message}`);
      }
    }
  }

  get(name: string): AnyModule | undefined {
    return this.byName.get(name);
  }

  /**
   * Where the active module `name` was loaded from — the single place that
   * answers it (summary, moduleFacts, skill_info): `dir` when the
   * DROBEK_MODULES_DIR loader found it in the operator's directory (its
   * ModuleOrigin), `builtin` otherwise. Never a path on disk.
   */
  sourceOf(name: string): ModuleSource {
    return this.origins[name]?.source ?? 'builtin';
  }

  /** The active modules (name, version, source, contract, operatorOnly) in DROBEK_MODULES order — for /healthz and /api/version. */
  summary(): ModuleSummary[] {
    return this.modules.map((m) => ({
      name: m.name,
      version: m.version,
      source: this.sourceOf(m.name),
      contract: m.contract ?? null,
      ...(isAppFacing(m) ? {} : { operatorOnly: true as const }),
    }));
  }

  // ── slots, services, error codes ──

  /**
   * The contributions of the active modules to `slot`, in DROBEK_MODULES
   * order, as the slot's schema parsed them ([] when nobody contributes or no
   * active module declares the slot). With `enabled` (a workspace's
   * enabledModules()) only those of the modules in it.
   */
  contributions<T = unknown>(slot: string, enabled?: ReadonlySet<string>): T[] {
    const all = this.slotContributions.get(slot) ?? [];
    return (enabled ? all.filter((c) => enabled.has(c.module)) : all).map((c) => c.value as T);
  }

  /** The services a hook (or a request context) gets; `enabled` scopes the contributions to a workspace's modules. */
  services(enabled?: ReadonlySet<string>): ModuleServices {
    return { db: this.deps.db(), log: this.deps.log, contributions: (slot) => this.contributions(slot, enabled) };
  }

  /** The default (not opt-in) active modules: what is on when no workspace is known. */
  private defaultModules(): ReadonlySet<string> {
    return new Set(this.modules.filter((m) => m.availability !== 'opt-in').map((m) => m.name));
  }

  /** The active modules' own error codes, one section per module that declares any (DROBEK_MODULES order). */
  errorCatalogue(): ModuleErrorSection[] {
    return this.modules
      .filter((m) => (m.errors ?? []).length > 0)
      .map((m) => ({ module: m.name, errors: m.errors!.map((e) => ({ code: e.code, meaning: e.meaning, fix: e.fix })) }));
  }

  /**
   * The facts of one active module (see ModuleFacts), or null when no such
   * module is active. Its slots list the operator-only contributors only
   * with `operatorOnly: true` (the super-admin's workspace Modules page):
   * skill_info, the module page and every other member never see them.
   */
  moduleFacts(name: string, opts: { operatorOnly?: boolean } = {}): ModuleFacts | null {
    const m = this.byName.get(name);
    if (!m) return null;
    const shown = (module: string): boolean => {
      const c = this.byName.get(module);
      return c !== undefined && (opts.operatorOnly === true || isAppFacing(c));
    };
    const hostOf = (slot: string) => this.modules.find((h) => h.slots && Object.prototype.hasOwnProperty.call(h.slots, slot));
    const contributes: ModuleFacts['contributes'] = [];
    for (const [slot, list] of this.slotContributions) {
      const host = hostOf(slot);
      for (const c of list) {
        const core = CORE_SLOTS[slot];
        if (c.module === m.name) contributes.push({ slot, host: host?.name ?? (core ? 'core' : ''), key: uniqueKeyOf(c.value, host?.slots?.[slot]?.unique ?? core?.unique) });
      }
    }
    return {
      name: m.name,
      version: m.version,
      source: this.sourceOf(m.name),
      contract: typeof m.contract === 'string' ? m.contract : null,
      availability: m.availability ?? 'default',
      requires: [...(m.requires ?? [])],
      slots: Object.entries(m.slots ?? {}).map(([slot, def]) => ({
        name: slot,
        description: def.description,
        unique: def.unique ?? null,
        contributions: (this.slotContributions.get(slot) ?? [])
          .filter((c) => shown(c.module))
          .map((c) => ({ module: c.module, key: uniqueKeyOf(c.value, def.unique) })),
      })),
      contributes,
      limits: (m.limits ?? []).map((l) => ({ name: l.env, default: this.deps.limits.defaults()[l.env] ?? l.default, meaning: l.meaning })),
      errors: (m.errors ?? []).map((e) => ({ code: e.code, meaning: e.meaning, fix: e.fix })),
      editor: m.dashboard?.editor ?? null,
      title: m.dashboard?.title ?? null,
      description: m.dashboard?.description ?? null,
      operatorOnly: !isAppFacing(m),
    };
  }

  /** The facts of every active module (operator-only ones included), in DROBEK_MODULES order; `opts` as moduleFacts. */
  moduleFactsList(opts: { operatorOnly?: boolean } = {}): ModuleFacts[] {
    return this.modules.map((m) => this.moduleFacts(m.name, opts)!);
  }

  // ── per-workspace availability ──

  /** The active modules declared `availability: 'opt-in'`. */
  private optInModules(): AnyModule[] {
    return this.modules.filter((m) => m.availability === 'opt-in');
  }

  /**
   * Whether and why each opt-in module is on for `workspaceId`: the plan
   * (limits provider, cached 60 s like every limit) wins in both directions,
   * then the env value 1, then the super-admin's `workspace_modules` row
   * (a primary-key read, so a toggle applies at once).
   */
  private async optInStates(workspaceId: string, modules: AnyModule[] = this.optInModules()): Promise<Map<string, OptInState>> {
    const out = new Map<string, OptInState>();
    if (modules.length === 0) return out;
    const plan = (await this.deps.limits.fromPlan?.(workspaceId)) ?? null;
    const env = this.deps.limits.defaults();
    const rows = workspaceId
      ? await this.deps
          .db()
          .select({ module: workspaceModules.module, enabledBy: workspaceModules.enabledBy, enabledAt: workspaceModules.enabledAt })
          .from(workspaceModules)
          .where(and(eq(workspaceModules.workspaceId, workspaceId), inArray(workspaceModules.module, modules.map((m) => m.name))))
      : [];
    const byModule = new Map(rows.map((r) => [r.module, { enabledBy: r.enabledBy, enabledAt: r.enabledAt }]));
    for (const m of modules) {
      const key = moduleEnabledLimitName(m.name);
      const row = byModule.get(m.name) ?? null;
      const planned = plan?.[key];
      if (typeof planned === 'number') out.set(m.name, { enabled: planned === 1, source: 'plan', row });
      else if (env[key] === 1) out.set(m.name, { enabled: true, source: 'env', row });
      else out.set(m.name, { enabled: row !== null, source: row ? 'dashboard' : null, row });
    }
    return out;
  }

  /** Every module `name` requires, directly or through another one, each once, a dependency before its dependents. */
  private requiresOf(name: string): string[] {
    const out: string[] = [];
    const walk = (n: string) => {
      for (const r of this.byName.get(n)?.requires ?? []) {
        if (out.includes(r)) continue;
        walk(r);
        out.push(r);
      }
    };
    walk(name);
    return out;
  }

  /** The opt-in modules that depend on `name`, directly or through another one. */
  private dependentsOf(name: string): string[] {
    return this.optInModules()
      .map((m) => m.name)
      .filter((n) => this.requiresOf(n).includes(name));
  }

  /**
   * The opt-in modules on for the workspace once `requires` applies: one whose
   * own state (plan, env or switch) is on stays on only while every module it
   * requires, transitively, is on too. A default module requires only
   * default ones (checkRequires), which are always on.
   */
  private effectiveOptIn(states: ReadonlyMap<string, OptInState>): Set<string> {
    const on = new Set([...states].filter(([, s]) => s.enabled).map(([n]) => n));
    const isOn = (r: string) => on.has(r) || this.byName.get(r)?.availability !== 'opt-in';
    for (let changed = true; changed; ) {
      changed = false;
      for (const n of on) {
        if ((this.byName.get(n)?.requires ?? []).some((r) => !isOn(r))) {
          on.delete(n);
          changed = true;
        }
      }
    }
    return on;
  }

  /** The opt-in modules `name` depends on whose own state is off for the workspace, in the order to enable them. */
  private missingRequires(name: string, states: ReadonlyMap<string, OptInState>): string[] {
    return this.requiresOf(name).filter((r) => this.byName.get(r)?.availability === 'opt-in' && states.get(r)?.enabled !== true);
  }

  /** Is module `name` active for `workspaceId`? A default module always is; an unknown one never; an opt-in one per enabledModules(). */
  async isEnabled(workspaceId: string, name: string): Promise<boolean> {
    const m = this.byName.get(name);
    if (!m) return false;
    if (m.availability !== 'opt-in') return true;
    return (await this.enabledModules(workspaceId)).has(m.name);
  }

  /**
   * The names of the active modules that are on for `workspaceId`
   * (every default module + the enabled opt-in ones whose required modules
   * are on too, transitively). No I/O when the server has no opt-in module.
   * Compute it once per request and pass it on.
   */
  async enabledModules(workspaceId: string): Promise<ReadonlySet<string>> {
    const optIn = this.optInModules();
    const out = new Set(this.defaultModules());
    if (optIn.length === 0) return out;
    for (const name of this.effectiveOptIn(await this.optInStates(workspaceId, optIn))) out.add(name);
    return out;
  }

  /** Every opt-in module with its state for `workspaceId` (the dashboard's Workspace → Modules). */
  async workspaceModules(workspaceId: string): Promise<WorkspaceModuleState[]> {
    const optIn = this.optInModules();
    const states = await this.optInStates(workspaceId, optIn);
    const on = this.effectiveOptIn(states);
    const userIds = [...new Set([...states.values()].map((s) => s.row?.enabledBy).filter((v): v is string => !!v))];
    const emails = new Map<string, string>();
    if (userIds.length > 0) {
      const rows = await this.deps.db().select({ id: users.id, email: users.email }).from(users).where(inArray(users.id, userIds));
      for (const r of rows) emails.set(r.id, r.email);
    }
    return optIn.map((m) => {
      const st = states.get(m.name)!;
      return {
        name: m.name,
        version: m.version,
        use_when: m.skill?.useWhen ?? '',
        enabled: on.has(m.name),
        source: st.source,
        missing_requires: this.missingRequires(m.name, states),
        required_by: this.dependentsOf(m.name).filter((n) => on.has(n)),
        dashboard: {
          enabled: st.row !== null,
          enabled_by: st.row?.enabledBy ? (emails.get(st.row.enabledBy) ?? null) : null,
          enabled_at: st.row ? st.row.enabledAt.toISOString() : null,
        },
      };
    });
  }

  /**
   * A super-admin turns an opt-in module on or off for a workspace
   * (the dashboard's switch, `surface: 'web'`, or their agent's
   * set_workspace_module, `'mcp'` — the caller has checked super-admin). Audited
   * `module.workspace_enable` / `module.workspace_disable` (meta: module) when
   * it changes anything. A plan value (`MODULE_ENABLED_<NAME>`) still wins.
   *
   * Enabling is refused (409 `module_requires_not_enabled`, `details.missing`)
   * while a module it requires, directly or through another one, is off for
   * the workspace. Disabling always applies; `dependentsOff` names the
   * modules that were on and are off now because they depend on this one.
   */
  async setWorkspaceModule(input: {
    workspaceId: string;
    module: string;
    enabled: boolean;
    actorUserId: string;
    surface?: 'mcp' | 'web';
  }): Promise<{ changed: boolean; dependentsOff: string[] }> {
    const m = this.byName.get(input.module);
    if (!m || m.availability !== 'opt-in') {
      throw new ModuleError('not_found', `No opt-in platform module "${String(input.module)}" is active on this server.`, {
        details: { available: this.optInModules().map((x) => x.name) },
      });
    }
    if (input.enabled) {
      const missing = this.missingRequires(m.name, await this.optInStates(input.workspaceId));
      if (missing.length > 0) throw moduleRequiresNotEnabled(m.name, missing);
    }
    const dependents = input.enabled ? [] : this.dependentsOf(m.name);
    const before = dependents.length > 0 ? await this.enabledModules(input.workspaceId) : null;
    const { changed } = await this.deps.db().transaction(async (tx) => {
      const changed = input.enabled
        ? (
            await tx
              .insert(workspaceModules)
              .values({ workspaceId: input.workspaceId, module: m.name, enabledBy: input.actorUserId })
              .onConflictDoNothing()
              .returning({ module: workspaceModules.module })
          ).length > 0
        : (
            await tx
              .delete(workspaceModules)
              .where(and(eq(workspaceModules.workspaceId, input.workspaceId), eq(workspaceModules.module, m.name)))
              .returning({ module: workspaceModules.module })
          ).length > 0;
      if (changed) {
        await writeAudit(
          {
            workspaceId: input.workspaceId,
            actorUserId: input.actorUserId,
            actorKind: actorKindForSurface(input.surface ?? 'web'),
            action: input.enabled ? AUDIT_ACTIONS.moduleWorkspaceEnable : AUDIT_ACTIONS.moduleWorkspaceDisable,
            subjectType: AUDIT_SUBJECT_TYPES.module,
            target: m.name,
            meta: { module: m.name },
          },
          tx as unknown as DB
        );
      }
      return { changed };
    });
    if (!before) return { changed, dependentsOff: [] };
    const after = await this.enabledModules(input.workspaceId);
    return { changed, dependentsOff: dependents.filter((n) => before.has(n) && !after.has(n)) };
  }

  // ── end users ──

  /**
   * Who the user of a live session of `app` is NOW, according to the module
   * that owns end-user sessions (its `endUsers.current` with this app's
   * effective config and the contributions of the modules on for its
   * workspace) — null when no active module owns sessions, it is off for the
   * workspace, or the user may not be signed in any more.
   */
  async currentEndUser(app: HookApp, user: EndUser): Promise<EndUser | null> {
    const m = endUserAuthorityOf(this.modules);
    if (!m?.endUsers) return null;
    const enabled = await this.enabledModules(app.workspaceId);
    if (!enabled.has(m.name)) return null;
    const db = this.deps.db();
    const row = await readConfigRow(app.id, m.name, db);
    const config = this.effectiveConfig(m, row.config);
    return m.endUsers.current({ app, user, config, db, log: this.deps.log, contributions: (slot) => this.contributions(slot, enabled) });
  }

  /**
   * The IdP callback of the end-user sign-in providers
   * (`/__drobek/auth/callback/:provider` on the dashboard host): hands the
   * request to the `endUsers` authority's `callback` with services that
   * know no app yet — a callback-scoped rate limiter, the server's default
   * limits, the default modules' contributions and `app(id)`, which the
   * authority calls once its own signed state named the app (it carries the
   * contributions of the app's workspace). No authority / no callback → 404
   * page; a throw → a generic 500 page (logged without the error's text).
   */
  async endUserCallback(input: Omit<EndUserCallbackInput, 'services'>): Promise<EndUserCallbackResult> {
    const m = endUserAuthorityOf(this.modules);
    const callback = m?.endUsers?.callback?.bind(m.endUsers);
    if (!m || !callback) {
      return { kind: 'page', status: 404, title: 'Not found', message: 'This server has no end-user sign-in providers.' };
    }
    const deps = this.deps;
    try {
      return await callback({
        ...input,
        services: {
          ...this.services(this.defaultModules()),
          rateLimit: (bucket, key, max, windowMs) => deps.rateLimit(`mod:${m.name}:callback:${bucket}:${key}`, max, windowMs),
          limits: () => deps.limits.defaults(),
          app: (appId) => this.callbackApp(m, appId),
        },
      });
    } catch (err) {
      deps.log.error('end-user sign-in callback failed', { module: m.name, error: dbErrorForLog(err) });
      return { kind: 'page', status: 500, title: 'Sign-in failed', message: 'drobek hit an internal error. Start the sign-in again from the app.' };
    }
  }

  /** A live app (not deleted, not taken down) as the end-user authority sees it in a callback, or null. */
  private async callbackApp(m: AnyModule, appId: string): Promise<EndUserCallbackApp | null> {
    if (typeof appId !== 'string' || appId.length === 0 || appId.length > 64) return null;
    const deps = this.deps;
    const db = deps.db();
    const [row] = await db
      .select({ id: apps.id, slug: apps.slug, workspaceId: apps.workspaceId, deletedAt: apps.deletedAt, lockedReason: apps.lockedReason })
      .from(apps)
      .where(eq(apps.id, appId))
      .limit(1);
    if (!row || row.deletedAt || row.lockedReason) return null;
    const app: HookApp = { id: row.id, slug: row.slug, workspaceId: row.workspaceId };
    const enabled = await this.enabledModules(app.workspaceId);
    if (!enabled.has(m.name)) return null;
    const config = this.effectiveConfig(m, (await readConfigRow(app.id, m.name, db)).config);
    const declared = new Set(this.secretDocs(m, config).map((s) => s.name));
    let limits: Promise<Limits> | null = null;
    return {
      app,
      config,
      limits: () => (limits ??= deps.limits.forWorkspace(app.workspaceId)),
      secrets: {
        get: async (name) => {
          if (!declared.has(name)) throw new Error(`module "${m.name}" reads undeclared secret "${name}"`);
          return getModuleSecret(app.id, m.name, name, deps.env);
        },
      },
      audit: async (action, meta = {}) => {
        await writeAudit({
          workspaceId: app.workspaceId,
          actorUserId: null,
          actorKind: actorKindForSurface('apps'),
          action: action.startsWith(`${m.name}.`) ? action : `${m.name}.${action}`,
          subjectType: 'app',
          target: app.slug,
          meta: { ...meta, module: m.name, end_user: 'anon' },
        });
      },
      contributions: (slot) => this.contributions(slot, enabled),
    };
  }

  // ── records ──

  /**
   * The app's records store (the module that declares `records`, e.g. data),
   * bound to the app's effective config — null when no active module stores
   * records. For the OWNER's view (query_data and the MCP data tools, the dashboard): the caller has
   * authorized a drobek account for the app already.
   */
  async records(app: HookApp): Promise<BoundRecords | null> {
    const m = recordsAuthorityOf(this.modules);
    if (!m?.records) return null;
    const db = this.deps.db();
    const row = await readConfigRow(app.id, m.name, db);
    const view: RecordsView = this.ownerView(app, this.effectiveConfig(m, row.config), db);
    const r = m.records;
    return {
      module: m.name,
      collections: () => r.collections(view),
      query: (q) => r.query(view, q),
      get: (collection, id) => r.get(view, collection, id),
      remove: (collection, id) => r.remove(view, collection, id),
      csv: (q) => r.csv(view, q),
      update: async (collection, id, fields, opts) => {
        if (!r.update) throw unsupported(m.name, 'editing records');
        return r.update(view, collection, id, fields, opts);
      },
      create: async (collection, records) => {
        if (!r.create) throw unsupported(m.name, 'adding records');
        return r.create(view, collection, records);
      },
      importCsv: async (collection, csv) => {
        if (!r.importCsv) throw unsupported(m.name, 'importing CSV');
        return r.importCsv(view, collection, csv);
      },
      dropCollection: async (collection, actorUserId, surface = 'web') => {
        const drop = r.dropCollection?.bind(r);
        if (!drop) throw unsupported(m.name, 'deleting collections');
        return this.ownerConfigChange(
          m,
          app,
          actorUserId,
          async (config, tx) => {
            const out = await drop(this.ownerView(app, config, tx), collection);
            return {
              patch: out.configPatch,
              result: { records: out.records },
              audit: { action: AUDIT_ACTIONS.dataCollectionDelete, meta: { module: m.name, collection, records: out.records } },
            };
          },
          surface
        );
      },
      orphans: async () => (r.orphans ? r.orphans(view) : []),
      purgeOrphan: async (collection, actorUserId, surface = 'web') => {
        const purge = r.purgeOrphan?.bind(r);
        if (!purge) throw unsupported(m.name, 'purging orphan collections');
        return this.ownerConfigChange(
          m,
          app,
          actorUserId,
          async (config, tx) => {
            const out = await purge(this.ownerView(app, config, tx), collection);
            return {
              patch: null,
              result: { records: out.records },
              audit: { action: AUDIT_ACTIONS.dataCollectionPurge, meta: { module: m.name, collection, records: out.records, orphan: true } },
            };
          },
          surface
        );
      },
    };
  }

  /**
   * The effective limits of one workspace: the env defaults, or the
   * limits provider's plan — CORE_LIMITS (APPS_MAX_PER_WORKSPACE,
   * DOMAINS_MAX_PER_APP, UPSTREAMS_MAX_PER_WORKSPACE, …) and every module
   * limit. For core callers: create_app, new versions, the source quota, custom domains and upstreams.
   */
  workspaceLimits(workspaceId: string): Promise<Limits> {
    return this.deps.limits.forWorkspace(workspaceId);
  }

  /**
   * Like workspaceLimits, but null while the configured limits provider does
   * not answer for the workspace — for a job that deletes by a limit (the
   * history retention, APP_VERSIONS_KEEP), which must not act on the env
   * fallback.
   */
  settledWorkspaceLimits(workspaceId: string): Promise<Limits | null> {
    const limits = this.deps.limits;
    return limits.settled ? limits.settled(workspaceId) : limits.forWorkspace(workspaceId);
  }

  /** The OwnerView of `app` for an owner-facing authority (limits of the app's workspace, loaded once). */
  private ownerView<C>(app: HookApp, config: C, db: DB): OwnerView<C> {
    let limits: Promise<Limits> | null = null;
    return { app, config, db, log: this.deps.log, limits: () => (limits ??= this.deps.limits.forWorkspace(app.workspaceId)) };
  }

  /**
   * An OWNER's change of module `m`'s config for `app` (the dashboard, or an
   * agent's call the user explicitly confirmed — `surface: 'mcp'`): under the
   * config lock, `fn` gets the effective config and the transaction, does its
   * own writes in it and returns a merge patch (or null); the patched config
   * must pass configSchema. No pending confirmation: the owner (or their
   * explicit yes) is the confirmation. A pending agent change stays pending.
   */
  private async ownerConfigChange<T>(
    m: AnyModule,
    app: HookApp,
    actorUserId: string,
    fn: (config: unknown, tx: DB) => Promise<{ patch: Record<string, unknown> | null; result: T; audit: { action: string; meta: Record<string, unknown> } }>,
    surface: 'mcp' | 'web' = 'web'
  ): Promise<T> {
    return withLockedConfig(app.id, m.name, async (row, write, tx) => {
      const db = tx as unknown as DB;
      const out = await fn(this.effectiveConfig(m, row.config), db);
      if (out.patch) {
        const nextStored = mergePatch(row.config, out.patch) as Record<string, unknown>;
        this.validateConfig(m, mergePatch(m.configDefaults, nextStored));
        if (!jsonEqual(nextStored, row.config)) await write({ config: nextStored });
      }
      await writeAudit(
        {
          workspaceId: app.workspaceId,
          actorUserId,
          actorKind: actorKindForSurface(surface),
          action: out.audit.action,
          subjectType: 'app',
          target: app.slug,
          meta: out.audit.meta,
        },
        tx
      );
      return out.result;
    });
  }

  // ── end users (the owner's view) ──

  /** The app's end users (the module that declares `endUsers`), or null. */
  async endUsers(app: HookApp): Promise<BoundEndUsers | null> {
    const m = endUserAuthorityOf(this.modules);
    if (!m?.endUsers) return null;
    const db = this.deps.db();
    const row = await readConfigRow(app.id, m.name, db);
    const view = this.ownerView(app, this.effectiveConfig(m, row.config), db);
    const a = m.endUsers;
    return {
      module: m.name,
      list: async (q) => {
        if (!a.list) throw unsupported(m.name, 'listing end users');
        return a.list(view, q);
      },
      setRole: async (id, role, actorUserId, surface = 'web') => {
        const setRole = a.setRole?.bind(a);
        if (!setRole) throw unsupported(m.name, 'changing roles');
        return this.ownerConfigChange(
          m,
          app,
          actorUserId,
          async (config, tx) => {
            const out = await setRole(this.ownerView(app, config, tx), id, role);
            return { patch: out.configPatch, result: out.user, audit: { action: AUDIT_ACTIONS.endUserRole, meta: { module: m.name, end_user: id, role } } };
          },
          surface
        );
      },
      setDisabled: async (id, disabled) => {
        if (!a.setDisabled) throw unsupported(m.name, 'blocking users');
        return a.setDisabled(view, id, disabled);
      },
    };
  }

  // ── submissions / files (the owner's view) ──

  /** The app's form submissions (the module that declares `submissions`), or null. */
  async submissions(app: HookApp): Promise<BoundSubmissions | null> {
    const m = submissionsAuthorityOf(this.modules);
    if (!m?.submissions) return null;
    const db = this.deps.db();
    const row = await readConfigRow(app.id, m.name, db);
    const view = this.ownerView(app, this.effectiveConfig(m, row.config), db);
    const a = m.submissions;
    return {
      module: m.name,
      forms: () => a.forms(view),
      list: (q) => a.list(view, q),
      csv: (q) => a.csv(view, q),
      remove: (id) => a.remove(view, id),
    };
  }

  /** The app's end-user uploads (the module that declares `files`), or null. */
  async files(app: HookApp): Promise<BoundFiles | null> {
    const m = filesAuthorityOf(this.modules);
    if (!m?.files) return null;
    const db = this.deps.db();
    const row = await readConfigRow(app.id, m.name, db);
    const view = this.ownerView(app, this.effectiveConfig(m, row.config), db);
    const a = m.files;
    return {
      module: m.name,
      list: (q) => a.list(view, q),
      open: (id) => a.open(view, id),
      remove: (id) => a.remove(view, id),
    };
  }

  // ── skills ──

  /**
   * The skills list (skill_info(), create_app, get_app). Without `enabled`:
   * every skill, an opt-in module's marked `availability: 'opt-in'`. With the
   * app workspace's `enabled` set (enabledModules): the opt-in modules that
   * are off for it are left out.
   */
  skillList(enabled?: ReadonlySet<string>): SkillListItem[] {
    const out: SkillListItem[] = [];
    for (const s of this.skills) {
      const optIn = s.module?.availability === 'opt-in';
      if (optIn && enabled && !enabled.has(s.module!.name)) continue;
      out.push(optIn ? { name: s.name, use_when: s.useWhen, availability: 'opt-in' } : { name: s.name, use_when: s.useWhen });
    }
    return out;
  }

  /** One skill's documentation, or null (the caller answers not_found + the list). */
  skillInfo(name: string): SkillInfo | null {
    const s = this.skills.find((x) => x.name === name);
    if (!s) return null;
    const out: SkillInfo = { name: s.name, kind: s.kind, use_when: s.useWhen, content: s.markdown };
    const m = s.module;
    if (!m) return out;
    const types = moduleTypes(m);
    if (types) {
      out.sdk = {
        import: "import { drobek } from 'drobek';",
        types: `${types}\n// drobek.${m.name}: ${m.name}.Api`,
      };
      if (m.sdk?.inline) {
        out.sdk.inline = { import: `import { … } from 'drobek/${m.name}';`, types: m.sdk.inline.types.trim() };
      }
    }
    let schema: unknown = null;
    try {
      schema = z.toJSONSchema(m.configSchema as z.ZodType, { unrepresentable: 'any' });
    } catch {
      schema = null;
    }
    out.config = {
      schema,
      defaults: m.configDefaults,
      confirm_required: m.confirmRequired
        ? 'Some changes need the app owner\'s confirmation in the dashboard: configure_module then answers applied:false with pending_confirmation and a confirm_url for the user.'
        : 'Every valid change applies immediately.',
    };
    if (m.limits?.length) {
      const d = this.deps.limits.defaults();
      out.limits = m.limits.map((l) => ({ name: l.env, value: d[l.env] ?? l.default, meaning: l.meaning }));
    }
    if (m.secrets?.length) {
      out.secrets = m.secrets.map((x) => ({ name: x.name, description: x.description, required: x.required === true }));
    }
    const facts = this.moduleFacts(m.name);
    out.errors = (m.errors ?? []).map((e) => ({ code: e.code, meaning: e.meaning, fix: e.fix }));
    out.availability = m.availability ?? 'default';
    if (facts) {
      out.version = facts.version;
      out.source = facts.source;
      out.contract = facts.contract;
      out.requires = facts.requires;
      out.slots = facts.slots;
      out.contributes = facts.contributes;
    }
    if (m.jobs?.length) {
      out.jobs = m.jobs.map((j) => ({
        name: j.name,
        scope: j.scope ?? 'server',
        every: typeof j.every === 'function' ? 'config' : j.every,
        description: j.description ?? null,
      }));
    }
    return out;
  }

  /**
   * The hint for a compile message: backend imports point at the skill that
   * replaces them — only when that skill is on the server and, given the app
   * workspace's `enabled` set, its module is active there.
   */
  compileHint(msg: { code?: string; specifier?: string }, enabled?: ReadonlySet<string>): string | undefined {
    if (msg.code !== 'unresolved_import' || !msg.specifier) return undefined;
    const skill = skillForImport(msg.specifier);
    if (!skill) return undefined;
    const entry = this.skills.find((s) => s.name === skill);
    if (!entry) return skillHint();
    if (entry.module?.availability === 'opt-in' && enabled && !enabled.has(entry.module.name)) return skillHint();
    return skillHint(skill);
  }

  // ── config ──

  /** The config's JSON Schema for forms (the INPUT side: defaulted keys are optional), or null. */
  configJsonSchema(m: AnyModule): unknown {
    try {
      return z.toJSONSchema(m.configSchema as z.ZodType, { unrepresentable: 'any', io: 'input' });
    } catch {
      return null;
    }
  }

  /** The modules of `appId` with a change waiting for the owner (active modules only). */
  async pendingSummary(appId: string): Promise<{ module: string; changes: string[] }[]> {
    const rows = await readConfigRows(appId, this.appFacing.map((m) => m.name));
    const out: { module: string; changes: string[] }[] = [];
    for (const m of this.appFacing) {
      const p = rows.get(m.name)?.pending;
      if (p) out.push({ module: m.name, changes: p.changes });
    }
    return out;
  }

  /**
   * One module of one app for the owner's dashboard: schema, defaults,
   * stored + effective config, the pending change with its effective result,
   * the declared secrets with hasSecret / updated_at (NEVER a value), the rule
   * operations and the module's secret-free appInfo.
   */
  async moduleView(app: HookApp, name: string): Promise<ModuleDashboardView> {
    const m = this.requireModule(name);
    const row = await readConfigRow(app.id, m.name, this.deps.db());
    const config = this.effectiveConfig(m, row.config);
    let pending: PendingView | null = null;
    if (row.pending) {
      const r = this.parsePending(m, row.config, row.pending);
      pending = {
        changes: row.pending.changes,
        proposed_at: row.pending.proposed_at,
        proposed_by: row.pending.proposed_by,
        confirm_role: row.pending.confirm_role ?? 'editor',
        after: r.success ? r.data : null,
      };
      if (!r.success) pending.invalid = issuePaths(r.error.issues);
    }
    const docs = await this.appSecretDocs(app.id, m, config, ...(pending?.after ? [pending.after] : []));
    const status = await secretsStatus(app.id, m.name, docs.map((s) => s.name));
    const facts = this.moduleFacts(m.name)!;
    const view: ModuleDashboardView = {
      name: m.name,
      version: m.version,
      use_when: m.skill.useWhen,
      schema: this.configJsonSchema(m),
      defaults: m.configDefaults,
      stored: row.config,
      config,
      pending,
      secrets: docs.map((s) => ({
        name: s.name,
        description: s.description,
        required: s.required === true,
        hasSecret: status.has(s.name),
        updated_at: status.get(s.name)?.toISOString() ?? null,
      })),
      ops: { ...(m.rules?.ops ?? {}) },
      confirms: Boolean(m.confirmRequired),
      availability: m.availability ?? 'default',
      editor: m.dashboard?.editor ?? null,
      title: m.dashboard?.title ?? null,
      description: m.dashboard?.description ?? null,
      source: facts.source,
      contract: facts.contract,
      requires: facts.requires,
      slots: facts.slots,
      contributes: facts.contributes,
      errors: facts.errors,
      enabled: await this.isEnabled(app.workspaceId, m.name),
    };
    const info = await this.appInfo(m, app, config);
    if (info) view.info = info;
    return view;
  }

  /**
   * The effective config of `module` for a stored (sparse) config. Memoized
   * by content (configMemo); every caller gets its own copy, so a handler that
   * mutates `ctx.config` cannot change what the next request sees. A stored
   * config that fails configSchema is served through the module's
   * `salvageConfig` when it has one, else as the defaults.
   */
  /** The config `stored` would become with `pending` confirmed, through configSchema. */
  private parsePending(m: AnyModule, stored: Record<string, unknown>, pending: PendingChange) {
    return m.configSchema.safeParse(mergePatch(m.configDefaults, mergePatch(stored, pending.patch)));
  }

  effectiveConfig(m: AnyModule, stored: Record<string, unknown>): unknown {
    const key = `${m.name}:${jsonKey(stored)}`;
    const hit = this.configMemo.get(key);
    if (hit) return structuredClone(hit.value);
    const merged = mergePatch(m.configDefaults, stored);
    const r = m.configSchema.safeParse(merged);
    let value: unknown;
    if (r.success) value = r.data;
    else {
      // Logged once per stored content: the result is memoized below.
      let salvaged: { config: unknown; issues: string[] } | null = null;
      try {
        salvaged = m.salvageConfig ? m.salvageConfig(merged) : null;
      } catch (err) {
        this.deps.log.error('module salvageConfig failed', { module: m.name, error: dbErrorForLog(err) });
      }
      if (salvaged) {
        this.deps.log.warn('stored module config no longer passes configSchema — serving its valid part', {
          module: m.name,
          issues: salvaged.issues.slice(0, 20),
          issue_count: salvaged.issues.length,
        });
        value = salvaged.config;
      } else {
        this.deps.log.warn('stored module config no longer passes configSchema — using the defaults', { module: m.name });
        value = m.configDefaults;
      }
    }
    try {
      const copy = structuredClone(value);
      this.configMemo.set(key, { value: copy });
      return structuredClone(copy);
    } catch {
      return value; // not cloneable (a module's transform made a function?): never memoized
    }
  }

  /**
   * The secret-free `appInfo` of module `m` for `app` (undefined when the
   * module has none, or it failed — logged, never fatal).
   */
  private async appInfo(m: AnyModule, app: HookApp, config: unknown): Promise<Record<string, unknown> | undefined> {
    if (!m.appInfo) return undefined;
    try {
      return await m.appInfo({ app, config, db: this.deps.db(), log: this.deps.log });
    } catch (err) {
      this.deps.log.error('module appInfo failed', { module: m.name, app_id: app.id, error: dbErrorForLog(err, { stack: true }) });
      return undefined;
    }
  }

  /**
   * get_app's `modules`. Pass the app (not only its id) to include each
   * module's `info` (it needs the app's workspace). `enabled` = the app
   * workspace's enabledModules() when the caller has it already.
   */
  async appModules(
    app: string | HookApp,
    confirmLink?: (module: string) => string,
    enabled?: ReadonlySet<string>
  ): Promise<Record<string, AppModuleState>> {
    const appId = typeof app === 'string' ? app : app.id;
    const rows = await readConfigRows(appId, this.appFacing.map((m) => m.name));
    const on = enabled ?? (await this.enabledModules(typeof app === 'string' ? await this.workspaceOf(app) : app.workspaceId));
    const out: Record<string, AppModuleState> = {};
    for (const m of this.appFacing) {
      const row = rows.get(m.name);
      const stored = row?.config ?? {};
      const state: AppModuleState = {
        enabled: on.has(m.name),
        configured: Object.keys(stored).length > 0,
        config: this.effectiveConfig(m, stored),
        pending: Boolean(row?.pending),
      };
      if (row?.pending) {
        state.pending_confirmation = row.pending.changes;
        if (row.pending.confirm_role === 'admin') state.confirm_role = 'admin';
        if (confirmLink) state.confirm_url = confirmLink(m.name);
      }
      const docs = await this.appSecretDocs(appId, m, state.config);
      if (docs.length > 0) {
        const set = await secretsSet(appId, m.name, docs.map((s) => s.name));
        state.secrets = docs.map((s) => ({ name: s.name, hasSecret: set.has(s.name) }));
      }
      if (typeof app !== 'string') {
        const info = await this.appInfo(m, app, state.config);
        if (info) state.info = info;
      }
      out[m.name] = state;
    }
    return out;
  }

  /** The workspace of an app id ('' when it does not exist: then only default modules are on). */
  private async workspaceOf(appId: string): Promise<string> {
    if (this.optInModules().length === 0) return '';
    const [row] = await this.deps.db().select({ workspaceId: apps.workspaceId }).from(apps).where(eq(apps.id, appId)).limit(1);
    return row?.workspaceId ?? '';
  }

  /** An active module with a skill; an operator-only one answers not_found like an unknown name. */
  private requireModule(name: string): AppFacingModule {
    const m = typeof name === 'string' ? this.byName.get(name) : undefined;
    if (!m || !isAppFacing(m)) {
      throw new ModuleError('not_found', `No platform module "${String(name)}" is active on this server.`, {
        details: { available: this.appFacing.map((x) => x.name) },
        hint: skillHint(),
      });
    }
    return m;
  }

  private validateConfig(m: AnyModule, candidate: unknown): unknown {
    const r = m.configSchema.safeParse(candidate);
    if (!r.success) {
      throw new ModuleError('invalid_params', `The ${m.name} config is invalid.`, {
        details: { issues: issuePaths(r.error.issues) },
        hint: skillHint(m.name),
      });
    }
    return r.data;
  }

  private async missingSecrets(appId: string, m: AnyModule, ...configs: unknown[]): Promise<string[]> {
    const required = this.secretDocs(m, ...configs)
      .filter((s) => s.required)
      .map((s) => s.name);
    if (required.length === 0) return [];
    const set = await secretsSet(appId, m.name, required);
    return required.filter((n) => !set.has(n));
  }

  /**
   * configure_module: validate a partial config; apply it, or hold it for
   * the owner — joined with the change that already waits, if any.
   */
  async configure(input: ConfigureInput): Promise<ConfigureResult> {
    const m = this.requireModule(input.module);
    if (!(await this.isEnabled(input.app.workspaceId, m.name))) throw moduleNotEnabled(m.name);
    const patch = input.patch;
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      throw new ModuleError('invalid_params', '`config` must be a JSON object (a partial config; null removes a key).', {
        hint: skillHint(m.name),
      });
    }
    if (scanForSecrets('config', JSON.stringify(patch)).length > 0) {
      throw new ModuleError(
        'invalid_params',
        'The config contains something that looks like a credential. Secrets are never set over MCP — the app owner enters them in the drobek dashboard.',
        { hint: skillHint(m.name) }
      );
    }
    const link = confirmUrl(this.deps.env, input.app.workspaceSlug, input.app.slug, m.name);
    const surface = input.surface ?? 'mcp';

    const result = await withLockedConfig(input.app.id, m.name, async (row, write, tx) => {
      const before = this.effectiveConfig(m, row.config);
      const nextStored = mergePatch(row.config, patch) as Record<string, unknown>;
      const after = this.validateConfig(m, mergePatch(m.configDefaults, nextStored));
      const waiting = row.pending?.changes ?? [];

      if (jsonEqual(nextStored, row.config)) {
        return { applied: true, config: before, pending: waiting, role: row.pending?.confirm_role, unchanged: true as const };
      }
      const hookApp: HookApp = { id: input.app.id, slug: input.app.slug, workspaceId: input.app.workspaceId };
      const confirmItems = async (target: unknown) => {
        const required = m.confirmRequired
          ? await m.confirmRequired(before, target, { app: hookApp, db: tx as unknown as DB, limits: () => this.deps.limits.forWorkspace(hookApp.workspaceId) })
          : [];
        return normalizeConfirmItems(Array.isArray(required) ? required : []);
      };
      const own = await confirmItems(after);
      if (own.changes.length === 0) {
        await write({ config: nextStored });
        await writeAudit(
          {
            workspaceId: input.app.workspaceId,
            actorUserId: input.actorUserId,
            actorKind: actorKindForSurface(surface),
            action: 'module.configure',
            subjectType: 'app',
            target: input.app.slug,
            meta: { module: m.name, keys: Object.keys(patch as object) },
          },
          tx
        );
        return { applied: true, config: after, pending: waiting, role: row.pending?.confirm_role };
      }

      // A change already waits: this proposal joins it, so the owner confirms
      // or rejects both as one change over the config in force.
      let pendingPatch = patch as Record<string, unknown>;
      let { changes, role } = own;
      let proposed: unknown = after;
      const earlier = row.pending;
      if (earlier) {
        const combined = mergePatch(mergePatch(row.config, earlier.patch), patch) as Record<string, unknown>;
        const parsed = m.configSchema.safeParse(mergePatch(m.configDefaults, combined));
        if (!parsed.success) {
          throw new ModuleError(
            'invalid_params',
            `The ${m.name} config is invalid together with the change that already waits for the owner's confirmation (pending_confirmation): send a change that fits it.`,
            { details: { issues: issuePaths(parsed.error.issues), pending_confirmation: earlier.changes }, hint: skillHint(m.name) }
          );
        }
        const all = await confirmItems(parsed.data);
        proposed = parsed.data;
        pendingPatch = diffMergePatch(row.config, combined);
        changes = all.changes.length > 0 ? all.changes : [...new Set([...earlier.changes, ...own.changes])];
        role = stricterRole(earlier.confirm_role, own.role, all.role);
      }
      const pending: PendingChange = {
        patch: pendingPatch,
        changes,
        proposed_at: new Date().toISOString(),
        proposed_by: input.actorUserId,
        confirm_role: role,
      };
      await write({ pending });
      await writeAudit(
        {
          workspaceId: input.app.workspaceId,
          actorUserId: input.actorUserId,
          actorKind: actorKindForSurface(surface),
          action: 'module.pending',
          subjectType: 'app',
          target: input.app.slug,
          meta: {
            module: m.name,
            changes,
            ...(role === 'admin' ? { confirm_role: role } : {}),
            ...(earlier ? { merged_with_pending: earlier.changes } : {}),
          },
        },
        tx
      );
      return { applied: false, config: before, pending: changes, role, merged: earlier?.changes, proposed };
    });

    const out: ConfigureResult = {
      module: m.name,
      applied: result.applied,
      config: result.config,
      pending_confirmation: result.pending,
    };
    if (result.pending.length > 0) {
      if (result.role === 'admin') out.confirm_role = 'admin';
      out.confirm_url = link;
    }
    if ('unchanged' in result && result.unchanged) out.unchanged = true;
    if ('merged' in result && result.merged) out.merged_with_pending = result.merged;
    const missing = await this.missingSecrets(input.app.id, m, result.config, ...('proposed' in result && result.proposed !== undefined ? [result.proposed] : []));
    if (missing.length > 0) out.secrets_missing = missing;
    const info = await this.appInfo(m, { id: input.app.id, slug: input.app.slug, workspaceId: input.app.workspaceId }, result.config);
    if (info) out.info = info;
    // A change an AGENT proposed now waits: tell the owners (best effort, 1/h per app).
    if (!result.applied && surface === 'mcp') await this.notifyPendingOwners(m, input.app);
    return out;
  }

  /**
   * E-mail the app's owners that changes wait for their confirmation:
   * through the module e-mail path (`{ appOwners: true }`, the mail authority
   * — the `email` module — and the operator-wide budgets), at most once per
   * app per hour (PENDING_MAIL_WINDOW_MS), listing every module that waits.
   * Never fails the configure call: without a mail authority nothing is sent
   * (the dashboard banner shows it), and any refusal is logged.
   */
  private async notifyPendingOwners(
    m: AnyModule,
    app: { id: string; slug: string; workspaceId: string; workspaceSlug: string }
  ): Promise<void> {
    const deps = this.deps;
    try {
      if (!mailAuthorityOf(this.modules)?.mail) return;
      const slot = await deps.rateLimit(pendingMailKey(app.id), 1, PENDING_MAIL_WINDOW_MS);
      if (!slot.ok) return;
      const waiting = await this.pendingSummary(app.id);
      if (waiting.length === 0) return;
      const [row] = await deps.db().select({ name: apps.name }).from(apps).where(eq(apps.id, app.id)).limit(1);
      const mail = pendingMail({
        appName: row?.name ?? app.slug,
        serverHost: serverHost(deps.env),
        modules: waiting.map((w) => ({ ...w, confirmUrl: confirmUrl(deps.env, app.workspaceSlug, app.slug, w.module) })),
      });
      const hookApp: HookApp = { id: app.id, slug: app.slug, workspaceId: app.workspaceId };
      const out = await this.sendEmail(
        m,
        hookApp,
        { kind: 'anon' },
        {},
        () => deps.limits.forWorkspace(app.workspaceId),
        { to: { appOwners: true }, subject: mail.subject, text: mail.text },
        { actions: mail.actions, closing: mail.closing, footNote: mail.footNote }
      );
      deps.log.info('pending-change e-mail sent', { app_id: app.id, module: m.name, recipients: out.sent });
    } catch (err) {
      deps.log.warn('pending-change e-mail not sent', {
        app_id: app.id,
        module: m.name,
        error: isModuleError(err) ? err.code : redactAddresses(dbErrorForLog(err)),
      });
    }
  }

  /** The owner confirms the pending change (dashboard): apply it on top of the current config. */
  async confirm(input: DecisionInput): Promise<{ module: string; config: unknown; confirmed: string[] }> {
    const m = this.requireModule(input.module);
    if (!(await this.isEnabled(input.app.workspaceId, m.name))) throw moduleNotEnabled(m.name);
    return withLockedConfig(input.app.id, m.name, async (row, write, tx) => {
      if (!row.pending) throw new ModuleError('conflict', `Nothing is waiting for confirmation in ${m.name}.`, { details: { reason: 'nothing_pending' } });
      const role: ConfirmRole = input.role === 'admin' ? 'admin' : 'editor';
      if (row.pending.confirm_role === 'admin' && role !== 'admin') {
        throw new ModuleError('forbidden', `Only a workspace admin can confirm this ${m.name} change (an editor may reject it).`, {
          details: { reason: 'admin_required', confirm_role: 'admin' },
        });
      }
      const nextStored = mergePatch(row.config, row.pending.patch) as Record<string, unknown>;
      const r = m.configSchema.safeParse(mergePatch(m.configDefaults, nextStored));
      if (!r.success) {
        throw new ModuleError('conflict', 'The pending change no longer fits the current config — reject it and ask the agent again.', {
          details: { reason: 'pending_invalid', issues: issuePaths(r.error.issues) },
        });
      }
      await write({ config: nextStored, pending: null });
      if (m.onConfirmed) {
        await m.onConfirmed(this.effectiveConfig(m, row.config), r.data, {
          app: { id: input.app.id, slug: input.app.slug, workspaceId: input.app.workspaceId },
          db: tx as unknown as DB,
          userId: input.userId,
          role,
          audit: async (action, meta = {}) => {
            await writeAudit(
              {
                workspaceId: input.app.workspaceId,
                actorUserId: input.userId,
                actorKind: actorKindForSurface('web'),
                action: action.startsWith(`${m.name}.`) ? action : `${m.name}.${action}`,
                subjectType: 'app',
                target: input.app.slug,
                meta: { ...meta, module: m.name },
              },
              tx
            );
          },
        });
      }
      await writeAudit(
        {
          workspaceId: input.app.workspaceId,
          actorUserId: input.userId,
          actorKind: actorKindForSurface('web'),
          action: 'module.confirm',
          subjectType: 'app',
          target: input.app.slug,
          meta: { module: m.name, changes: row.pending.changes },
        },
        tx
      );
      return { module: m.name, config: r.data, confirmed: row.pending.changes };
    });
  }

  /** The owner rejects the pending change (dashboard): drop it, config unchanged. */
  async reject(input: DecisionInput): Promise<{ module: string; config: unknown; rejected: string[] }> {
    const m = this.requireModule(input.module);
    return withLockedConfig(input.app.id, m.name, async (row, write, tx) => {
      if (!row.pending) throw new ModuleError('conflict', `Nothing is waiting for confirmation in ${m.name}.`, { details: { reason: 'nothing_pending' } });
      await write({ pending: null });
      await writeAudit(
        {
          workspaceId: input.app.workspaceId,
          actorUserId: input.userId,
          actorKind: actorKindForSurface('web'),
          action: 'module.reject',
          subjectType: 'app',
          target: input.app.slug,
          meta: { module: m.name, changes: row.pending.changes },
        },
        tx
      );
      return { module: m.name, config: this.effectiveConfig(m, row.config), rejected: row.pending.changes };
    });
  }

  // ── hooks ──

  async runHook(hook: 'onAppCreate' | 'onAppDelete', app: HookApp): Promise<void>;
  async runHook(hook: 'onPublish', app: HookApp & { version: number }): Promise<void>;
  async runHook(hook: 'onAppCreate' | 'onPublish' | 'onAppDelete', app: HookApp & { version?: number }): Promise<void> {
    // An opt-in module that is off for the workspace gets no create /
    // publish hook, and contributes nothing to the others';
    // onAppDelete always runs, with every contribution (it cleans up what a
    // module kept while it was on).
    let enabled: ReadonlySet<string> | undefined;
    if (hook !== 'onAppDelete') {
      try {
        enabled = await this.enabledModules(app.workspaceId);
      } catch (err) {
        this.deps.log.error('module availability check failed', { hook, app_id: app.id, error: dbErrorForLog(err) });
        enabled = this.defaultModules();
      }
    }
    for (const m of this.modules) {
      const fn = m.hooks?.[hook] as ((a: typeof app, s: ModuleServices) => unknown) | undefined;
      if (!fn) continue;
      if (enabled && !enabled.has(m.name)) continue;
      try {
        await fn(app, this.services(enabled));
      } catch (err) {
        this.deps.log.error('module hook failed', { module: m.name, hook, app_id: app.id, error: dbErrorForLog(err, { stack: true }) });
      }
    }
  }

  // ── scheduled jobs ──

  /**
   * The apps module `m`'s jobs run for: live (not deleted, not taken down),
   * with a stored config of `m` (a configure_module call, a dashboard save or
   * a pending change) and `m` on for their workspace — in app-id order, read
   * `batch` rows at a time, each with its effective config and the config its
   * pending change would give (null when none or it no longer validates).
   */
  async *jobApps(m: AnyModule, batch = JOB_APPS_BATCH): AsyncGenerator<JobAppRow> {
    const db = this.deps.db();
    const on = new Map<string, boolean>();
    let after = '';
    for (;;) {
      const rows = await db
        .select({ id: apps.id, slug: apps.slug, workspaceId: apps.workspaceId, config: moduleConfigs.config, pending: moduleConfigs.pending })
        .from(moduleConfigs)
        .innerJoin(apps, eq(apps.id, moduleConfigs.appId))
        .where(and(eq(moduleConfigs.module, m.name), gt(moduleConfigs.appId, after), isNull(apps.deletedAt), isNull(apps.lockedReason)))
        .orderBy(asc(moduleConfigs.appId))
        .limit(batch);
      for (const r of rows) {
        let enabled = on.get(r.workspaceId);
        if (enabled === undefined) {
          enabled = await this.isEnabled(r.workspaceId, m.name);
          on.set(r.workspaceId, enabled);
        }
        if (!enabled) continue;
        const stored = asObject(r.config);
        const pending = asPending(r.pending);
        const parsed = pending ? this.parsePending(m, stored, pending) : null;
        yield {
          app: { id: r.id, slug: r.slug, workspaceId: r.workspaceId },
          config: this.effectiveConfig(m, stored),
          pendingConfig: parsed?.success ? parsed.data : null,
        };
      }
      if (rows.length < batch) return;
      after = rows[rows.length - 1].id;
    }
  }

  /** The context of one run of a `scope: 'server'` job of `m`. */
  serverJobContext(m: AnyModule, input: JobRunInput): ServerJobContext<unknown> {
    const log = taggedLogger(this.deps.log, { module: m.name, job: input.job });
    const db = this.deps.db();
    const self = this;
    return {
      ...this.services(this.defaultModules()),
      log,
      module: m.name,
      job: input.job,
      signal: input.signal,
      lastSuccessAt: input.lastSuccessAt,
      limits: async () => this.deps.limits.defaults(),
      apps: async function* (): AsyncGenerator<ModuleAppView<unknown>> {
        for await (const row of self.jobApps(m)) yield { app: row.app, config: row.config, db, log };
      },
    };
  }

  /** The context of one run of a `scope: 'app'` job of `m` for one of its jobApps(). */
  async appJobContext(m: AnyModule, row: JobAppRow, input: JobRunInput): Promise<AppJobContext<unknown>> {
    const deps = this.deps;
    const { app } = row;
    const enabled = await this.enabledModules(app.workspaceId);
    const declared = new Set(this.secretDocs(m, row.config).map((s) => s.name));
    let limits: Promise<Limits> | null = null;
    return {
      ...this.services(enabled),
      log: taggedLogger(deps.log, { module: m.name, job: input.job, app_id: app.id }),
      module: m.name,
      job: input.job,
      signal: input.signal,
      lastSuccessAt: input.lastSuccessAt,
      app,
      config: row.config,
      pendingConfig: row.pendingConfig,
      limits: () => (limits ??= deps.limits.forWorkspace(app.workspaceId)),
      rateLimit: (bucket, key, max, windowMs) => deps.rateLimit(`mod:${m.name}:${app.id}:${bucket}:${key}`, max, windowMs),
      secrets: {
        get: async (name) => {
          if (!declared.has(name)) throw new Error(`module "${m.name}" reads undeclared secret "${name}"`);
          return getModuleSecret(app.id, m.name, name, deps.env);
        },
      },
      upstreams: {
        fetch: async (name, request = {}) => {
          const owner = upstreamsAuthorityOf(this.modules);
          if (!owner?.upstreams || !enabled.has(owner.name)) {
            throw new ModuleError('unavailable', 'No module that calls upstreams (proxy) is on for this app\'s workspace.');
          }
          const db = deps.db();
          const config = this.effectiveConfig(owner, (await readConfigRow(app.id, owner.name, db)).config);
          return owner.upstreams.fetch(this.ownerView(app, config, db), name, request);
        },
      },
      records: {
        import: async (collection, records, opts) => {
          const owner = recordsAuthorityOf(this.modules);
          const importRecords = owner?.records?.importRecords?.bind(owner.records);
          if (!owner || !importRecords || !enabled.has(owner.name)) {
            throw new ModuleError('unavailable', 'No module that stores records and imports them in batches (data) is on for this app\'s workspace.');
          }
          const db = deps.db();
          const config = this.effectiveConfig(owner, (await readConfigRow(app.id, owner.name, db)).config);
          return importRecords(this.ownerView(app, config, db), collection, records, opts);
        },
      },
      audit: async (action, meta = {}) => {
        const actor = input.actor;
        await writeAudit({
          workspaceId: app.workspaceId,
          actorUserId: actor?.userId ?? null,
          // A scheduled run has no person behind it: kind `user` without a user reads as "system" (like the DNS re-check).
          actorKind: actor ? actorKindForSurface(actor.surface) : 'user',
          action: action.startsWith(`${m.name}.`) ? action : `${m.name}.${action}`,
          subjectType: AUDIT_SUBJECT_TYPES.app,
          target: app.slug,
          meta: { ...meta, module: m.name, job: input.job, by: actor ? actor.surface : 'schedule' },
        });
      },
    };
  }

  // ── scheduled imports ──

  /**
   * The app's scheduled imports (the module that declares `sync`), bound to
   * the app's config — null when no active module declares it. For the
   * OWNER's view (the dashboard, sync_now, get_logs): the caller authorized
   * a drobek account for the app already.
   */
  async sync(app: HookApp): Promise<BoundSync | null> {
    const m = syncAuthorityOf(this.modules);
    if (!m?.sync) return null;
    const authority = m.sync;
    const db = this.deps.db();
    const row = await readConfigRow(app.id, m.name, db);
    const config = this.effectiveConfig(m, row.config);
    const view = this.ownerView(app, config, db);
    const runTimeoutMs = moduleRunTimeoutMs(this.deps.env);
    return {
      module: m.name,
      sources: () => authority.sources(view),
      runs: (q = {}) => authority.runs(view, q),
      runNow: async (source, actor) => {
        if (!(await this.isEnabled(app.workspaceId, m.name))) throw moduleNotEnabled(m.name);
        const pending = row.pending ? this.parsePending(m, row.config, row.pending) : null;
        const signal = AbortSignal.timeout(runTimeoutMs);
        const ctx = await this.appJobContext(
          m,
          { app, config, pendingConfig: pending?.success ? pending.data : null },
          { job: 'run_now', signal, lastSuccessAt: null, actor }
        );
        return authority.runNow(ctx as never, source);
      },
      resume: async (source, actor) => {
        const resumed = await authority.resume(view, source);
        if (resumed) {
          await writeAudit({
            workspaceId: app.workspaceId,
            actorUserId: actor.userId,
            actorKind: actorKindForSurface(actor.surface),
            action: `${m.name}.resume`,
            subjectType: AUDIT_SUBJECT_TYPES.app,
            target: app.slug,
            meta: { module: m.name, source },
          });
        }
        return resumed;
      },
    };
  }

  // ── webhooks ──

  /**
   * The app's webhook endpoints and deliveries (the module that declares
   * `webhooks`), bound to the app's config — null when no active module
   * declares it. For the OWNER's view (the dashboard, get_logs): the caller
   * authorized a drobek account for the app already.
   */
  async webhooks(app: HookApp): Promise<BoundWebhooks | null> {
    const m = webhooksAuthorityOf(this.modules);
    if (!m?.webhooks) return null;
    const authority = m.webhooks;
    const db = this.deps.db();
    const row = await readConfigRow(app.id, m.name, db);
    const view = this.ownerView(app, this.effectiveConfig(m, row.config), db);
    return {
      module: m.name,
      endpoints: () => authority.endpoints(view),
      deliveries: (q = {}) => authority.deliveries(view, q),
    };
  }

  // ── secrets ──

  /**
   * The secrets of `m` for an app whose config is one of `configs`: the
   * declared ones, then those the configs name (`secretsFor`), each name once.
   */
  secretDocs(m: AnyModule, ...configs: unknown[]): ModuleSecretDoc[] {
    const out = new Map<string, ModuleSecretDoc>();
    for (const s of m.secrets ?? []) out.set(s.name, { name: s.name, description: s.description, required: s.required === true });
    if (!m.secretsFor) return [...out.values()];
    for (const config of configs) {
      let extra: unknown;
      try {
        extra = m.secretsFor(config);
      } catch (err) {
        this.deps.log.warn('module secretsFor failed', { module: m.name, error: dbErrorForLog(err) });
        continue;
      }
      if (!Array.isArray(extra)) continue;
      for (const s of extra as Partial<ModuleSecretDoc>[]) {
        if (!s || typeof s.name !== 'string' || !SECRET_NAME_RE.test(s.name) || out.has(s.name)) continue;
        out.set(s.name, { name: s.name, description: typeof s.description === 'string' ? s.description : '', required: s.required === true });
      }
    }
    return [...out.values()];
  }

  /**
   * The secrets the owner sees and may remove for one app: {@link secretDocs},
   * plus — for a module whose secrets follow its config — values still stored
   * under a name the config no longer uses (so they can be removed).
   */
  async appSecretDocs(appId: string, m: AnyModule, ...configs: unknown[]): Promise<ModuleSecretDoc[]> {
    const docs = this.secretDocs(m, ...configs);
    if (!m.secretsFor) return docs;
    const known = new Set(docs.map((d) => d.name));
    const stale = (await storedSecretNames(appId, m.name)).filter((n) => !known.has(n));
    return [...docs, ...stale.map((name) => ({ name, description: 'No longer used by this app\'s config: remove it.', required: false }))];
  }

  // ── e-mail ──

  /**
   * `ctx.email.send` of module `m` for `app`: refuse `{ signInAddress }` from
   * any module but the sign-in provider (`endUsers`), resolve the allowed recipients,
   * refuse while module e-mail is paused, let the mail authority (the `email`
   * module) apply the app's policy and envelope, count against the
   * operator-wide hourly budget of the message's class (sign-in codes vs
   * notifications, plus the app's and its workspace's shares — mail-guard.ts),
   * send one message per address, audit. `platform` (the runtime's own mail
   * only — `ctx.email.send` has no way to pass it) adds buttons to this server
   * and the server's footer, and drops the app's sender name and Reply-To.
   */
  private async sendEmail(
    m: AnyModule,
    app: HookApp,
    principal: Principal,
    config: unknown,
    getLimits: () => Promise<Limits>,
    message: EmailMessage,
    platform?: PlatformMailParts
  ): Promise<{ sent: number }> {
    const deps = this.deps;
    for (const a of platform?.actions ?? []) trustedActionUrl(a.url, deps.env);
    const db = deps.db();
    const kind = emailKind(message.to);
    assertSignInSender(kind, m.name, endUserAuthorityOf(this.modules)?.name ?? null);
    const to = await resolveRecipients(message.to, { principal, config, owners: () => appOwnerEmails(db, app.workspaceId) });
    if (to.length === 0) return { sent: 0 };
    const subject = sanitizeSubject(message.subject);
    const text = capEmailText(message.text);
    const meta = { app_id: app.id, workspace_id: app.workspaceId, module: m.name, kind };

    await deps.mailGuard.assertOpen(meta);
    let envelope: MailEnvelope = {};
    const authority = mailAuthorityOf(this.modules);
    if (authority?.mail) {
      const row = await readConfigRow(app.id, authority.name, db);
      envelope = await authority.mail.prepare({
        app,
        module: m.name,
        kind,
        recipients: to.length,
        config: this.effectiveConfig(authority, row.config),
        limits: await getLimits(),
        rateLimit: (bucket, key, max, windowMs) =>
          deps.rateLimit(`mod:${authority.name}:${app.id}:${bucket}:${key}`, max, windowMs),
        log: deps.log,
      });
    } else if (kind !== 'sign_in') {
      throw new ModuleError('unavailable', 'This server sends no app e-mail: the platform module "email" is not active.', {
        hint: skillHint(),
      });
    }
    await deps.mailGuard.admit(to.length, meta);

    let sent = 0;
    try {
      for (const address of to) {
        try {
          await deps.email.send(
            platform
              ? { to: address, subject, text, platform }
              : {
                  to: address,
                  subject,
                  text,
                  ...(envelope.fromName ? { fromName: envelope.fromName } : {}),
                  ...(envelope.replyTo ? { replyTo: envelope.replyTo } : {}),
                }
          );
        } catch (err) {
          // SMTP errors can quote the recipient: log them without addresses, answer 503.
          deps.log.error('module e-mail failed', { ...meta, sent, error: redactAddresses(dbErrorForLog(err)) });
          throw new ModuleError('unavailable', 'The e-mail could not be sent. Try again later.');
        }
        sent += 1;
      }
    } finally {
      if (sent > 0) {
        await writeAudit({
          workspaceId: app.workspaceId,
          actorUserId: null,
          // The runtime's own mail has no person behind it: kind `user` without a user reads as "system".
          actorKind: platform ? 'user' : actorKindForSurface('apps'),
          action: 'email.send',
          subjectType: 'app',
          target: app.slug,
          meta: platform
            ? { module: m.name, kind, recipients: sent, by: 'platform' }
            : { module: m.name, kind, recipients: sent, end_user: principal.kind === 'user' ? principal.id : 'anon' },
        }).catch((err: unknown) => deps.log.error('audit email.send failed', { app_id: app.id, error: dbErrorForLog(err) }));
      }
    }
    return { sent };
  }

  // ── HTTP on the app hosts ──

  /** Answer one `/__drobek/*` request of `app` (never throws). */
  async handle(req: PlatformRequest, app: PlatformApp): Promise<PipelineResult> {
    const seen: { module?: string; route?: string } = {};
    const res = await this.dispatch(req, app, seen);
    // A 429 is not counted: a throttled flood must cost nothing past the limiter.
    if (seen.module && res.status !== 429) this.countRequest(app.id, seen.module, res.status);
    return res;
  }

  /**
   * Whether the `/__drobek/*` request `method path` matches a module route
   * that declares `passwordGate: 'skip'` (it authenticates the caller
   * itself): the app host's password gate lets it through to `handle`.
   * Never a GET or HEAD: a read always stays behind the gate.
   */
  skipsPasswordGate(method: string, path: string): boolean {
    if (method === 'GET' || method === 'HEAD') return false;
    const match = V1_RE.exec(path);
    if (!match) return false;
    const m = this.byName.get(match[1]);
    if (!m || !isAppFacing(m)) return false;
    const hit = matchRoute(this.routes.get(m.name) ?? [], method, match[2] ?? '/');
    return hit.kind === 'route' && hit.route.opts.passwordGate === 'skip';
  }

  /** get_logs `requests`: one response of a matched route of an active module (fire-and-forget). */
  private countRequest(appId: string, module: string, status: number): void {
    const count = this.deps.requestStats;
    if (!count) return;
    try {
      void Promise.resolve(count(appId, module, status)).catch(() => undefined);
    } catch {
      /* stats never affect the response */
    }
  }

  private async dispatch(req: PlatformRequest, app: PlatformApp, seen: { module?: string; route?: string }): Promise<PipelineResult> {
    try {
      if (req.path === SDK_PATH || req.path === SDK_TYPES_PATH) return this.serveSdk(req);
      if (req.path === BEACON_SCRIPT_PATH) return this.serveBeaconScript(req);
      const match = V1_RE.exec(req.path);
      if (!match) {
        return errorResult(new ModuleError('not_found', 'No such drobek endpoint.', { hint: skillHint() }));
      }
      const m = this.byName.get(match[1]);
      if (!m || !isAppFacing(m)) {
        return errorResult(
          new ModuleError('not_found', `No platform module "${match[1]}" is active on this server.`, {
            details: { available: this.appFacing.map((x) => x.name) },
            hint: skillHint(),
          })
        );
      }
      // An opt-in module off for the app's workspace answers nothing else (not counted)
      // and contributes nothing to the modules that are on.
      const enabled = await this.enabledModules(app.workspaceId);
      if (!enabled.has(m.name)) {
        return errorResult(moduleNotEnabled(m.name), m.name);
      }
      const hit = matchRoute(this.routes.get(m.name) ?? [], req.method, match[2] ?? '/');
      if (hit.kind === 'not_found') {
        return errorResult(new ModuleError('not_found', `${m.name} has no route ${req.method} ${match[2] ?? '/'}.`), m.name);
      }
      if (hit.kind === 'method_not_allowed') {
        return errorResult(
          new ModuleError('method_not_allowed', `Use ${hit.allow.join(' or ')} here.`, { headers: { Allow: hit.allow.join(', ') } }),
          m.name
        );
      }
      // Only a matched route is counted: a flood of unknown routes or methods costs no stats.
      seen.module = m.name;
      seen.route = `/__drobek/v1/${m.name}${hit.route.pattern}`;
      const host = req.header('host');
      const selfOrigin = host ? `${appsOrigin(this.deps.env).scheme}://${host.trim().toLowerCase()}` : null;
      let limits: Limits | null = null;
      const getLimits = async () => (limits ??= await this.deps.limits.forWorkspace(app.workspaceId));
      const resolvePrincipal = () =>
        this.deps.principal({
          app: { id: app.id, slug: app.slug, workspaceId: app.workspaceId },
          cookieHeader: req.header('cookie'),
        });
      const res = await runRoute({ ...req, path: match[2] ?? '/' }, hit.route, hit.params, {
        module: m.name,
        errorCodes: this.errorCodes.get(m.name),
        selfOrigin,
        principal: resolvePrincipal,
        context: (principal) => this.context(m, app, principal, getLimits, enabled, resolvePrincipal),
        limit: async (name) => {
          const l = await getLimits();
          const v = l[name];
          if (typeof v !== 'number') throw new Error(`module "${m.name}" rate-limits on unknown limit "${name}"`);
          return v;
        },
      });
      if (req.method.toUpperCase() === 'HEAD') {
        if (isReadable(res.body)) res.body.destroy();
        return { ...res, body: null };
      }
      return res;
    } catch (err) {
      if (isModuleError(err)) return errorResult(err);
      const timedOut = isQueryTimeout(err);
      this.deps.log.error('module request failed', { app_id: app.id, path: req.path, error: dbErrorForLog(err, { stack: true }) });
      void reportError({
        message: 'module request failed',
        error: err,
        context: {
          kind: 'module_route',
          ...(seen.module ? { module: seen.module } : {}),
          route: seen.route ?? req.path,
          method: req.method,
          status: timedOut ? 503 : 500,
          appId: app.id,
          workspaceId: app.workspaceId,
        },
      });
      if (timedOut) return errorResult(databaseTimeout());
      return errorResult(new ModuleError('internal_error', 'drobek hit an internal error.'));
    }
  }

  /**
   * The app-independent platform scripts (`/__drobek/sdk.js`, its `.d.ts`,
   * `/__drobek/beacon.js`) without an app: path routing serves them at the
   * root of the one apps host, where compiled bundles import them. null for
   * any other path.
   */
  sharedScript(req: PlatformRequest): PipelineResult | null {
    if (req.path === SDK_PATH || req.path === SDK_TYPES_PATH) return this.serveSdk(req);
    if (req.path === BEACON_SCRIPT_PATH) return this.serveBeaconScript(req);
    return null;
  }

  private serveSdk(req: PlatformRequest): PipelineResult {
    const js = req.path === SDK_PATH;
    return this.serveScript(req, {
      body: js ? this.sdk.js : Buffer.from(this.sdk.dts, 'utf8'),
      etag: `"${this.sdk.hash}${js ? '' : '-d'}"`,
      hash: this.sdk.hash,
      contentType: js ? 'text/javascript; charset=utf-8' : 'text/plain; charset=utf-8',
    });
  }

  private serveBeaconScript(req: PlatformRequest): PipelineResult {
    const b = this.sdk.beacon;
    return this.serveScript(req, { body: b.js, etag: `"${b.hash}-b"`, hash: b.hash, contentType: 'text/javascript; charset=utf-8' });
  }

  /** A platform script: `?v=<hash>` → immutable, otherwise revalidated by ETag. */
  private serveScript(req: PlatformRequest, s: { body: Buffer; etag: string; hash: string; contentType: string }): PipelineResult {
    const method = req.method.toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') {
      return errorResult(new ModuleError('method_not_allowed', 'Use GET here.', { headers: { Allow: 'GET, HEAD' } }));
    }
    const v = new URLSearchParams(req.query).get('v');
    const headers: Record<string, string> = {
      'Content-Type': s.contentType,
      ETag: s.etag,
      'Cache-Control': v === s.hash ? IMMUTABLE_CACHE : REVALIDATE_CACHE,
    };
    const inm = req.header('if-none-match');
    if (inm && inm.split(',').some((t) => t.trim() === s.etag || t.trim() === `W/${s.etag}`)) {
      return { status: 304, headers, body: null };
    }
    headers['Content-Length'] = String(s.body.length);
    return { status: 200, headers, body: method === 'HEAD' ? null : s.body };
  }

  private async context(
    m: AnyModule,
    app: PlatformApp,
    principal: Principal,
    getLimits: () => Promise<Limits>,
    enabled: ReadonlySet<string>,
    resolvePrincipal: () => Promise<Principal>
  ): Promise<ModuleContext<unknown>> {
    const deps = this.deps;
    const row = await readConfigRow(app.id, m.name, deps.db());
    const config = this.effectiveConfig(m, row.config);
    const pending = row.pending ? this.parsePending(m, row.config, row.pending) : null;
    const declared = new Set(this.secretDocs(m, config).map((s) => s.name));
    const hookApp: HookApp = { id: app.id, slug: app.slug, workspaceId: app.workspaceId };
    return {
      app: hookApp,
      module: m.name,
      principal,
      config,
      pendingConfig: pending?.success ? pending.data : null,
      currentConfig: async () => {
        const db = deps.db();
        const [state] = await db.select({ deletedAt: apps.deletedAt, lockedReason: apps.lockedReason }).from(apps).where(eq(apps.id, app.id)).limit(1);
        if (!state || state.deletedAt || state.lockedReason) throw new ModuleError('not_found', 'This app is no longer served.');
        return this.effectiveConfig(m, (await readConfigRow(app.id, m.name, db)).config);
      },
      currentPrincipal: resolvePrincipal,
      ...this.services(enabled),
      rules: { decide: (rule, ownerId) => decideAccess(rule, principal, ownerId) },
      limits: getLimits,
      rateLimit: (bucket, key, max, windowMs) => deps.rateLimit(`mod:${m.name}:${app.id}:${bucket}:${key}`, max, windowMs),
      secrets: {
        get: async (name) => {
          if (!declared.has(name)) throw new Error(`module "${m.name}" reads undeclared secret "${name}"`);
          return getModuleSecret(app.id, m.name, name, deps.env);
        },
      },
      audit: async (action, meta = {}) => {
        await writeAudit({
          workspaceId: app.workspaceId,
          actorUserId: null,
          actorKind: actorKindForSurface('apps'),
          action: action.startsWith(`${m.name}.`) ? action : `${m.name}.${action}`,
          subjectType: 'app',
          target: app.slug,
          meta: { ...meta, module: m.name, end_user: principal.kind === 'user' ? principal.id : 'anon' },
        });
      },
      records: {
        create: async (collection, records) => {
          const owner = recordsAuthorityOf(this.modules);
          const create = owner?.records?.create?.bind(owner.records);
          if (!owner || !create || !enabled.has(owner.name)) {
            throw new ModuleError('unavailable', 'No module that stores records (data) is on for this app\'s workspace.');
          }
          const db = deps.db();
          const ownerConfig = this.effectiveConfig(owner, (await readConfigRow(app.id, owner.name, db)).config);
          return create(this.ownerView(hookApp, ownerConfig, db), collection, records);
        },
      },
      email: {
        send: (message) => this.sendEmail(m, hookApp, principal, config, getLimits, message),
        signInShare: deps.mailGuard.budgets?.perAppSignIn,
      },
    };
  }
}

// ── loading ──────────────────────────────────────────────────────────────────

export interface LoadRuntimeOptions extends ResolveOptions {
  env?: NodeJS.ProcessEnv;
  log?: Logger;
  /** Use these modules instead of resolving DROBEK_MODULES (tests). */
  modules?: AnyModule[];
  /** Where the given `modules` came from (tests; absent: builtin). Ignored without `modules`. */
  origins?: Record<string, ModuleOrigin>;
  /** Directory of the general skills (default: generalSkillsDir()). null = none. */
  skillsDir?: string | null;
  /** Apply a module's migrations (default: runJournalMigrations against DATABASE_URL, under the migration lock). */
  migrate?: (folder: string, table: string) => Promise<void>;
  deps?: Partial<RuntimeDeps>;
}

/**
 * The limits catalogue of a module set: CORE_LIMITS, every module's `limits`
 * and, per opt-in module, its `MODULE_ENABLED_<NAME>` pseudo-limit.
 */
export function limitsCatalogue(modules: readonly AnyModule[]): CatalogueLimit[] {
  return [
    ...CORE_LIMITS,
    ...modules.flatMap((m) => m.limits ?? []),
    ...modules.filter((m) => m.availability === 'opt-in').map((m) => moduleEnabledLimit(m.name)),
  ];
}

export function moduleJournalTable(name: string): string {
  return `__drizzle_migrations_mod_${name}`;
}

/** Load the active modules, apply their migrations, compose the SDK, collect the skills. */
export async function loadModuleRuntime(opts: LoadRuntimeOptions = {}): Promise<ModuleRuntime> {
  const env = opts.env ?? process.env;
  const log = opts.log ?? opts.deps?.log ?? createConsoleLogger('modules');
  const { modules, origins } = opts.modules
    ? { modules: checkModuleSet(opts.modules, env, log), origins: opts.origins ?? {} }
    : await loadModuleSet(env, { ...opts, log });
  const authority = endUserAuthorityOf(modules);
  installModuleEmailTransport(modules, env, log);
  installModuleErrorReporter(modules, env, log);
  installModuleHumanCheck(modules, env, log);

  if (env.DROBEK_MIGRATE_ON_START !== '0') {
    for (const m of modules) {
      if (!m.migrations) continue;
      log.info('applying module migrations', { module: m.name });
      const folder = toPath(m.migrations.folder);
      const table = moduleJournalTable(m.name);
      if (opts.migrate) await opts.migrate(folder, table);
      else await runJournalMigrations({ migrationsFolder: folder, migrationsTable: table, module: { name: m.name, version: m.version }, log });
    }
  }

  const sdk = await buildSdk(modules);
  const skillsDir = opts.skillsDir === undefined ? generalSkillsDir(env) : opts.skillsDir;
  const skills = mergeSkills(moduleSkills(modules), loadGeneralSkills(skillsDir, log), log);
  // Bound below: the resolver asks the runtime (the session owner's
  // `endUsers.current` with the app's config) about every live session.
  let runtime: ModuleRuntime | null = null;
  const deps: RuntimeDeps = {
    env,
    log,
    db: getDb,
    limits: createLimitsProvider({ catalogue: limitsCatalogue(modules), env, redis: getRedis, log }),
    principal: cookiePrincipalResolver({
      redis: getRedis,
      secure: endUserCookiesSecure(env),
      current: authority ? (app, user) => (runtime ? runtime.currentEndUser(app, user) : Promise.resolve(null)) : null,
    }),
    rateLimit: redisRateLimiter(getRedis),
    email: smtpEmailTransport(log, env),
    mailGuard: redisMailGuard({
      redis: () => getRedis() as unknown as MailGuardRedis,
      config: mailGuardConfigFromEnv(env),
      log,
    }),
    requestStats: (appId, module, status) => recordModuleRequest(appId, module, status),
    ...opts.deps,
  };
  runtime = new ModuleRuntime({ modules, skills, sdk, deps, origins });
  log.info('platform modules ready', {
    modules: runtime.summary(),
    contract: MODULE_CONTRACT_VERSION,
    skills: skills.map((s) => s.name),
    sdk: sdk.url,
  });
  return runtime;
}

const GLOBAL_KEY = Symbol.for('drobek.modules.runtime');
type Holder = { [GLOBAL_KEY]?: Promise<ModuleRuntime> };

/**
 * The process-wide runtime: loaded once from the environment on first use
 * (the server entry awaits it at boot, so a bad DROBEK_MODULES stops the
 * start). Shared through globalThis with the dev server's Vite-loaded copy.
 */
export function moduleRuntime(opts?: LoadRuntimeOptions): Promise<ModuleRuntime> {
  const g = globalThis as Holder;
  if (!g[GLOBAL_KEY]) {
    const p = loadModuleRuntime(opts);
    g[GLOBAL_KEY] = p;
    p.catch(() => {
      if (g[GLOBAL_KEY] === p) delete g[GLOBAL_KEY];
    });
  }
  return g[GLOBAL_KEY];
}

/**
 * The active modules (name, version, source, contract, operatorOnly) for
 * `/healthz` and `/api/version` — never a path. The server entry loads the
 * runtime at boot, so this only misses in tooling: then [].
 */
export function activeModules(): Promise<ModuleSummary[]> {
  return moduleRuntime()
    .then((rt) => rt.summary())
    .catch(() => []);
}

/** Tests: install a runtime (or null to reset). */
export function setModuleRuntimeForTests(runtime: ModuleRuntime | null): void {
  const g = globalThis as Holder;
  if (runtime) g[GLOBAL_KEY] = Promise.resolve(runtime);
  else delete g[GLOBAL_KEY];
}
