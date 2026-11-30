/**
 * The routes exempt from the proxy's Origin check (`validateOrigin()` in
 * `proxy.ts`). Kept in a module of their own so a test can hold every route
 * they match to the property that makes the exemption safe: it reads no
 * session or cookie (§140 t-1139,
 * `tests/unit/lib/security/cross-origin-token-routes.test.ts`).
 *
 * Routes a partner site calls cross-origin by design, exempt from the Origin
 * check (#705, t-765): the embed widget's API (`/api/v1/embed/*`) and its
 * in-chat approval buttons (`/approvals/:id/approve/embed`, `/reject/embed`).
 * The widget runs on someone else's domain, so its every POST carries a foreign
 * Origin, and the check refused them all: a visitor on a partner site could
 * never send a message.
 *
 * The exemption is safe because the check defends against CSRF, which rides on
 * credentials the browser attaches by itself — cookies. None of these routes
 * reads a session or cookie: they authenticate with a token the caller must
 * hold (the `X-Embed-Token` header, or a signed approval token), and each
 * enforces its own origin allowlist (the embed token's `allowedOrigins`,
 * `embedAllowedOrigins` for approvals). A route added here must keep both
 * properties.
 */
export const CROSS_ORIGIN_TOKEN_ROUTES: readonly RegExp[] = [
  /^\/api\/v1\/embed\//,
  /^\/api\/v1\/orchestration\/approvals\/[^/]+\/(approve|reject)\/embed$/,
];
