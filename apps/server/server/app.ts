import { ASSET_UPLOAD_PATH_PREFIX, SCREENSHOT_UPLOAD_PATH_PREFIX } from '@drobek/apps';
import { createOriginCheckMiddleware } from '@drobek/auth';
import { coreVersion, dashboardMaxBodyBytes, reportError, withBodyLimit } from '@drobek/core';
import { hasOwnBodyLimit } from '@drobek/dashboard/body-limits';
import { mountMcpResource, type McpEndpoint } from '@drobek/oauth/resource';
import { TLS_ASK_PATH, createAppsHostMiddleware, createTlsAskHandler } from '@drobek/serving';
import { createSecurityHeadersMiddleware } from './security-headers.js';
import express, {
  type Express,
  type NextFunction,
  type Request,
  type RequestHandler,
  type Response,
} from 'express';

export interface ServerAppOptions {
  /**
   * The React Router request handler (dashboard, OAuth AS). In
   * dev it loads the build through Vite; in production from `build/server`.
   */
  rrHandler: RequestHandler;
  /** Extra middleware mounted before React Router (Vite dev middlewares). */
  before?: RequestHandler[];
  /** Absolute path of `build/client` — served statically in production. */
  clientDir?: string;
  /**
   * The app-host dispatcher. Default: a fresh one from APPS_DOMAIN +
   * PUBLIC_APP_URL; index.ts passes one whose cache is wired to the
   * app-changed events.
   */
  appsHost?: RequestHandler;
  /** Caddy's on-demand TLS `ask` handler. Default: from TLS_ASK_TOKEN. */
  tlsAsk?: RequestHandler;
  /**
   * The asset upload URL endpoint (`/api/assets/upload/<token>`,
   * @drobek/apps createAssetUploadHandler). Absent → not mounted.
   */
  assetUpload?: RequestHandler;
  /**
   * The screenshot answer endpoint (`/api/screenshots/<request_id>`,
   * @drobek/apps createScreenshotUploadHandler). Absent → not mounted.
   */
  screenshotUpload?: RequestHandler;
  /** The request body cap in front of React Router. Default: DASHBOARD_MAX_BODY_BYTES. */
  maxBodyBytes?: number;
}

/** The server's Express app plus the handle on its open MCP sessions (index.ts closes them on shutdown). */
export type ServerApp = Express & { mcp: McpEndpoint };

/**
 * The single drobek process: one Express app serves the dashboard +
 * OAuth 2.1 AS (React Router) and the OAuth-protected MCP resource at `/mcp`.
 *
 * Order matters:
 *  1. the app-host dispatcher runs FIRST: a request whose Host is an
 *     app host (`<slug>[--preview|--v<N>].<APPS_DOMAIN>`) is answered there and
 *     never reaches anything below — no dashboard route, no /mcp, no session
 *     code. The dashboard host never serves app files (there is no app route).
 *     Right after it, every response of the dashboard host gets the default
 *     security headers (security-headers.ts) unless the route set its own.
 *  2. the asset upload URLs (`/api/assets/upload/<token>`): the
 *     token in the path is the whole authorization (single use, no cookie is
 *     read), so they sit before the Origin check — `curl -T` sends no Origin;
 *     likewise the screenshot answers (`/api/screenshots/<request_id>`): the
 *     one-time token in the body is the credential, the preview's page posts
 *     cross-origin without cookies, and the handler checks the Origin itself
 *     (only the app's own hosts) and caps its body at SCREENSHOT_MAX_BYTES;
 *  3. the Origin check (CSRF) for every mutating dashboard request;
 *  4. health/version, Caddy's TLS `ask` endpoint (token-guarded,
 *     internal network only, blocked by Caddy on every public site), then `/mcp` (it parses its own
 *     JSON bodies; no parser runs app-wide, because React Router actions must read the raw body),
 *     then React Router behind the request body cap (DASHBOARD_MAX_BODY_BYTES → 413; the Data
 *     tab's collection page keeps its own, larger limit; /mcp, the asset uploads and the screenshot answers never get here).
 */
export function createServerApp(opts: ServerAppOptions): ServerApp {
  const app = express();
  app.disable('x-powered-by');

  app.use(opts.appsHost ?? (createAppsHostMiddleware() as RequestHandler));
  // Everything below is the dashboard host: no page of it is ever framed.
  app.use(createSecurityHeadersMiddleware());
  if (opts.assetUpload) app.all(`${ASSET_UPLOAD_PATH_PREFIX}:token`, opts.assetUpload);
  if (opts.screenshotUpload) app.all(`${SCREENSHOT_UPLOAD_PATH_PREFIX}:id`, opts.screenshotUpload);
  app.use(createOriginCheckMiddleware() as RequestHandler);

  // Static liveness (D3) — no dependency checks; `/healthz` (React Router)
  // is the real `{ok, db, redis}` probe.
  app.get('/health', (_req, res) => {
    res.json({ ok: true });
  });
  app.get('/version', (_req, res) => {
    res.json(coreVersion());
  });
  app.get(TLS_ASK_PATH, opts.tlsAsk ?? (createTlsAskHandler() as RequestHandler));

  // RFC 9728 discovery + the Bearer-gated Streamable HTTP endpoint.
  const mcp = mountMcpResource(app);

  for (const mw of opts.before ?? []) app.use(mw);

  if (opts.clientDir) {
    // Fingerprinted Vite assets are immutable; everything else short-lived.
    app.use(
      '/assets',
      express.static(`${opts.clientDir}/assets`, { immutable: true, maxAge: '1y' })
    );
    app.use(express.static(opts.clientDir, { maxAge: '1h' }));
  }

  app.all('*', withBodyLimit(opts.rrHandler, { maxBytes: opts.maxBodyBytes ?? dashboardMaxBodyBytes(), exempt: hasOwnBodyLimit }));

  // Clean JSON for body-parser failures (oversized / malformed) — never leak
  // express's default HTML error page (which discloses node_modules paths).
  // Anything else is a 500 and goes to the operator's error reporter.
  app.use((err: unknown, req: Request, res: Response, next: NextFunction): void => {
    const e = err as { type?: string };
    if (e && (e.type === 'entity.too.large' || e.type === 'entity.parse.failed')) {
      res
        .status(e.type === 'entity.too.large' ? 413 : 400)
        .json({ ok: false, error: e.type.replace(/\./g, '_') });
      return;
    }
    void reportError({ message: 'request failed', error: err, context: { kind: 'http', method: req.method, route: req.path, status: 500 } });
    if (res.headersSent) {
      next(err);
      return;
    }
    res.status(500).json({ ok: false, error: 'internal' });
  });

  return Object.assign(app, { mcp });
}
