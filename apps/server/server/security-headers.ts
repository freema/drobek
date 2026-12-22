import type { RequestHandler } from 'express';

/**
 * The default security headers of the dashboard host (dashboard, OAuth
 * authorization server, /mcp, health). App hosts are answered before this and
 * carry their own policy (@drobek/serving).
 *
 *  - no page of the dashboard host is ever shown in a frame: a framed consent,
 *    publish or delete page could be clicked through by another site;
 *  - the CSP carries only directives that cannot break a page: who may frame
 *    it, where `<base>` may point, no plugins. Scripts and styles are not
 *    restricted here (React Router's inline hydration script, a human check
 *    widget and an operator's error reporter load from origins this file
 *    cannot know); `form-action` is left out because the consent form's
 *    redirect to the client's `redirect_uri` would fall under it;
 *  - HSTS only when PUBLIC_APP_URL is https, and without `includeSubDomains`:
 *    the dashboard's domain may have hosts drobek does not serve.
 */
export function dashboardSecurityHeaders(publicAppUrl: string | undefined): Record<string, string> {
  const headers: Record<string, string> = {
    'X-Frame-Options': 'DENY',
    'Content-Security-Policy': "frame-ancestors 'none'; base-uri 'self'; object-src 'none'",
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
  };
  if (publicAppUrl?.trim().toLowerCase().startsWith('https://')) {
    headers['Strict-Transport-Security'] = 'max-age=31536000';
  }
  return headers;
}

/**
 * Adds each default header when the response starts, unless the handler set
 * that header itself: React Router appends a route's headers, so setting them
 * up front would send two values.
 */
export function createSecurityHeadersMiddleware(publicAppUrl: string | undefined = process.env.PUBLIC_APP_URL): RequestHandler {
  const defaults = Object.entries(dashboardSecurityHeaders(publicAppUrl));
  return (_req, res, next) => {
    const writeHead = res.writeHead;
    res.writeHead = function patchedWriteHead(this: typeof res, ...args: unknown[]) {
      for (const [name, value] of defaults) {
        if (!res.hasHeader(name)) res.setHeader(name, value);
      }
      return (writeHead as (...a: unknown[]) => typeof res).apply(this, args);
    } as typeof res.writeHead;
    next();
  };
}
