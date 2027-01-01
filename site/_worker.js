// Zorva Pages advanced-mode worker.
// Purpose: 301 www.zorvahub.org -> zorvahub.org (zone Redirect Rules are
// not available to the deploy token, and _redirects cannot match hostnames).
// Advanced mode stops Pages applying _headers/_redirects directly, so this
// worker reproduces both files exactly. Keep in sync with _headers/_redirects.
const REDIRECTS = {
  "/login": "/#login",
  "/register": "/#register",
  "/terms": "/#terms",
  "/privacy": "/#privacy",
  "/refunds": "/#refunds",
  "/faq": "/#faq",
  "/support": "/#support",
  "/services": "/#services",
  "/dashboard": "/#dashboard/overview",
  "/how": "/#how",
  "/zpay": "/#zpay-business",
  "/zpay-terms": "/#zpay-terms",
};
const HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=()",
  "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
  "Content-Security-Policy":
    "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com data:; img-src 'self' data: blob:; connect-src 'self' https://api.zorvahub.org; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
};
const PATH_HEADERS = {
  "/robots.txt": {
    "Content-Type": "text/plain; charset=utf-8",
    "Cache-Control": "public, max-age=86400",
  },
  "/sitemap.xml": {
    "Content-Type": "application/xml; charset=utf-8",
    "Cache-Control": "public, max-age=86400",
  },
  "/og-image.png": { "Cache-Control": "public, max-age=604800, immutable" },
};

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.hostname === "www.zorvahub.org") {
      url.hostname = "zorvahub.org";
      return Response.redirect(url.toString(), 301);
    }
    const target = REDIRECTS[url.pathname];
    if (target) {
      return Response.redirect(new URL(target, url.origin).toString(), 302);
    }
    const res = await env.ASSETS.fetch(request);
    const headers = new Headers(res.headers);
    for (const [k, v] of Object.entries(HEADERS)) headers.set(k, v);
    const extra = PATH_HEADERS[url.pathname];
    if (extra) for (const [k, v] of Object.entries(extra)) headers.set(k, v);
    return new Response(res.body, {
      status: res.status,
      statusText: res.statusText,
      headers,
    });
  },
};
