# WP-534: Console security headers, and an Origin and content-type check on its GraphQL route
Phase: P5 · Packages: apps/web (`next.config.ts` or `src/proxy.ts`, `src/app/api/graphql/route.ts`, `src/server/env.ts`) · Depends on: WP-506
Requirements: REQ-WEB-001, REQ-WEB-002, REQ-SEC-004; section 15 role matrix; review finding R-06

## Goal
The console cannot be framed by another site, and its responses carry the usual browser security headers. The same-origin GraphQL route that client components use refuses a request from another origin and a body that is not JSON. The session cookie is `SameSite=Lax`, so the Origin check is defence in depth; the frame protection closes the real exposure, clickjacking of discard, resend, publish and role changes.

## Inputs
- `apps/web/next.config.ts` (only `poweredByHeader` and `reactStrictMode`), `apps/web/src/proxy.ts` (cookies only), `apps/web/src/app/api/graphql/route.ts` (session check, then `request.json()`).
- `apps/web/src/server/env.ts`: `APP_URL` (the public origin), `secureCookies` (false for `localhost`, `127.0.0.1`, `[::1]`).
- `apps/web/src/server/session.ts` (`SameSite=Lax`).

## Deliverables
1. **Headers on every response** of the console, pages and route handlers:
   - `Content-Security-Policy` with at least `frame-ancestors 'none'`, `object-src 'none'`, `base-uri 'self'` and `form-action 'self'`, plus `default-src 'self'` and script and style sources that let the Next.js app run (a per-request nonce from `proxy.ts` if the app needs inline scripts). Connections go to the same origin only: the browser never talks to the API or the identity provider directly, except by the sign-in redirect, which is navigation.
   - `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: strict-origin-when-cross-origin` (or stricter).
   - `Strict-Transport-Security: max-age=31536000; includeSubDomains` when `APP_URL` is not a localhost origin (the same rule as `secureCookies`), never on localhost.
2. **GraphQL route**: before reading the session or the body, it refuses with 403 a request whose `Origin` header is missing or is not the origin of `APP_URL`, and with 415 a request whose `Content-Type` is not `application/json` (parameters such as `charset` allowed). Both answers keep the route's GraphQL error shape, with no echo of the request's values.

## Acceptance criteria
Each security case is a test written first: it fails on main and passes after the change.
- [ ] AC1 A page response and a route handler response carry the CSP with `frame-ancestors 'none'`, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff` and a `Referrer-Policy` (R-06).
- [ ] AC2 With `APP_URL=https://console.example`, responses carry HSTS; with `APP_URL=http://localhost:3000`, they do not (R-06, REQ-SEC-004).
- [ ] AC3 A POST to `/api/graphql` with a valid session cookie and `Origin: https://evil.example` answers 403; with no `Origin` it answers 403; with `Content-Type: text/plain` it answers 415. None of them reaches the API (stub counts zero calls) (R-06).
- [ ] AC4 A same-origin POST with `Content-Type: application/json` works as before, and the existing web tests, the sign-in flow and the client-component GraphQL calls pass (WP-506 minimum: REQ-WEB-001 to 004, 007).
- [ ] AC5 The signed-in console renders its dashboard with the CSP in place and the browser reports no CSP violation (one test with a headless browser or a check of the rendered HTML's script tags against the policy).

## Test plan
- Route handler tests for AC3 and AC4; header tests through the Next.js test server or the proxy function for AC1 and AC2; one rendering check for AC5.
- Test names carry the ids, for example `R-06 the GraphQL route refuses a foreign Origin`.

## Out of scope
- CORS for the API itself, which the browser never calls.
- Changing the cookie's `SameSite` value.
- Rate limits and WAF rules (WP-603).

## Size
About 300 to 500 changed lines with tests.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
