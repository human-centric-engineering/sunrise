# Building on Sunrise

The canonical guide for building your own application **on top of** Sunrise —
whether you forked the repository on GitHub or copied it as a project starter.

Audience: external forkers and app teams. If instead you want to contribute a
change **back to Sunrise itself**, see [`CONTRIBUTING.md`](./CONTRIBUTING.md).
For deep reference on any subsystem, see the [`.context/`](./.context/) docs.

---

## The app/platform model

Sunrise is two tiers of code living in one repository:

| Tier         | What it is                                                                                                                         | How you treat it                                            |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| **Platform** | Sunrise itself — auth, API conventions, `lib/` utilities, orchestration, the security/rate-limit middleware, the migration tooling | An upgradable dependency. Prefer to extend it, not edit it. |
| **Your app** | The product you build — your routes, components, models, capabilities, business logic                                              | Freely yours. Add it in new files alongside the platform.   |

Two principles keep an upgrade from upstream a clean merge instead of a fight:

1. **Extend through the seams, don't fork-and-edit.** Sunrise exposes
   designed extension points — add OAuth providers in `lib/auth/config.ts`, add
   models to the Prisma schema, drop new routes under `app/api/v1/` (they
   inherit rate limiting automatically), add pages to a route group, register
   capabilities/agents/workflows in the orchestration layer, declare your env
   vars in `lib/app/env.ts`, register app-scoped rate-limit tiers/rules, swap
   email/storage/analytics providers via their adapters ([§4](#4-configuration--environment--the-libapp-surface)).
   The fewer existing Sunrise files you modify, the smaller every future merge conflict,
   and each one you do modify gets a row in your [divergence ledger](#the-divergence-ledger).

2. **Depend on the public surface, not internals.** Build against Sunrise's
   stable helpers rather than reaching into their implementations:
   - `@/` import alias everywhere (never relative paths) — survives upstream file moves
   - API envelope: `successResponse()` / `errorResponse()` (`lib/api/responses.ts`)
   - Auth guards: `withAuth()` / `withAdminAuth()` (`lib/auth/guards.ts`)
   - The utilities in the **Key Utilities** table of [`CLAUDE.md`](./CLAUDE.md)
   - The documented contracts in [`.context/`](./.context/)

   These are the parts intended to stay stable across releases. Internals
   behind them can be refactored upstream; code that only touches the public
   surface rides those refactors for free.

**Where your code goes:**

| Your code                  | Put it in                                                                                                           |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| Pages                      | a route group under `app/` (`(public)`, `(protected)`)                                                              |
| API endpoints              | `app/api/v1/<resource>/`                                                                                            |
| React components           | `components/`                                                                                                       |
| Business logic / utilities | `lib/`                                                                                                              |
| Database models            | the Prisma schema + a migration                                                                                     |
| Agent tools                | a capability in the orchestration layer                                                                             |
| Environment variables      | `lib/app/env.ts` (`appEnvSchema`) — see [§4](#4-configuration--environment--the-libapp-surface)                     |
| App rate-limit tier / rule | `registerRateLimitTier()` / `registerRateLimitRule()` — see [§4](#4-configuration--environment--the-libapp-surface) |
| Dependencies & scripts     | `package.json` — see [§7](#7-adding-dependencies--scripts)                                                          |
| Your own documentation     | `.context/app/` — the fork-owned docs folder (see below)                                                            |

**Where your documentation goes — the `.context/app/` convention.** Sunrise's
platform docs live under `.context/<domain>/` (e.g. `.context/auth/`,
`.context/orchestration/`); those are Sunrise-owned and merge from upstream, so
don't edit them. Put **your fork's own documentation in `.context/app/`** —
Sunrise never creates or writes to that folder, so, like your other new files,
nothing you add there ever conflicts on an upstream merge. Treat `.context/app/`
as the fork-owned mirror of the platform substrate: add
`.context/app/<feature>.md` files and, if you like, a `.context/app/README.md`
index. (This convention is used across Sunrise forks; adopting it keeps app docs
findable in the same place in every fork.)

**Two reserved fork tiers — `/app` (leaf) and `/framework`.** The `/app` surface
above is the **leaf-fork** tier: fork Sunrise directly and build your product in
`lib/app/**`, `components/app/**`, `.context/app/`, and
`prisma/schema/app.prisma`. Some forks instead build a reusable
**framework layer** that sits _between_ Sunrise and their own leaf forks (e.g.
Daybreak). For those, Sunrise reserves a second tier one level up —
`lib/framework/`, `components/framework/`, `.context/framework/`,
`prisma/schema/framework-*.prisma`, and the `framework_` table prefix.
**Sunrise core never creates files or tables under either tier**, so both merge
cleanly on upgrade.

**`components/app/**` is where your React components go**, and it is reserved
for the same reason as `lib/app/**`: so an upgrade never lands a platform file
on top of one of yours. Note the difference in kind between the two. `lib/app/`
ships _scaffolds_ — files Sunrise creates once, exporting `null` or an empty
function, that you fill in. `components/app/` ships **nothing at all**: it is an
empty reservation, and you create whatever structure suits your product.

That matters because `lib/app/**` is required to stay framework-agnostic (no
runtime framework imports, no `react-dom`), which is why every seam there is
_data_ — a list of nav items, a boolean, a string. A component cannot live
there. `components/app/**` is the other half: it has no such restriction, and it
is where a fork's own frames, pages and widgets belong. A framework fork owns
`/framework` and re-exposes `/app` to _its_ leaf forks; boot both through the
`lib/app/bootstrap.ts` seam ([§4](#4-configuration--environment--the-libapp-surface)).

**Once you put files in a reserved tier, say so in `lib/app/reserved-tiers.ts`:**

```ts
// leaf fork with its own components and docs
export const occupiedTiers: readonly string[] = ['components/app', '.context/app'];

// framework-layer fork (e.g. Daybreak)
export const occupiedTiers: readonly string[] = ['lib/framework', '.context/framework'];
```

`tests/unit/reserved-fork-tiers.test.ts` enforces "Sunrise core creates nothing
here" by asserting those directories are empty. Upstream that is the promise
being kept; in your fork it is a property only vanilla Sunrise can satisfy, and
the failure blames core for files core never created. Declaring subtracts the
tiers you occupy so the rest keep guarding — which is why you list only what you
actually fill, and why the test fails if you declare a tier you have left empty.

The declaration is read in one other place: the brand-leak row in
`tests/unit/app/layout-metadata.test.ts` skips a route module that re-exports
from a tier you have declared, since metadata reached through your own tier is
your copy rather than a leak of ours. The starter-template row in the same file
has no exemption and runs everywhere — no fork means to advertise a starter
template.

**Then pin it**, exactly as for every other seam: `tests/unit/lib/app/defaults.test.ts`
asserts each one ships empty, so its `lib/app/reserved-tiers.ts` row fails the
moment you declare a tier. Change that row to your value rather than deleting it
— see the FORK NOTE at the top of that file and [§4](#4-configuration--environment--the-libapp-surface).
Declaring without pinning swaps one red always-run test for another, which is
not the trade this is offering.

**What you give up:** a declared tier is not checked at all in your checkout, so
if a future Sunrise release did add a file there you would meet it as a merge
conflict rather than a test failure. That is the right way round — a conflict is
visible and recoverable, whereas a permanently-red suite trains people to ignore
the test.

---

## 1. First steps

**Initial setup:**

- [ ] Fork or clone this repository
- [ ] Update `package.json`:
  - `name`: your-project-name
  - `description`: Your project description
  - `version`: 0.1.0 (or your initial version)
  - `author`: Your name/organization
  - `repository`: Your repository URL
- [ ] Update `README.md`:
  - Replace "Sunrise" with your project name
  - Update description and features list
  - Update repository URLs
- [ ] Copy `.env.example` to `.env.local`
- [ ] Configure required environment variables (see `.env.example`)
- [ ] Generate auth secret: `openssl rand -base64 32`
- [ ] Set `BETTER_AUTH_SECRET` and `BETTER_AUTH_URL` in `.env.local`
- [ ] **Change `PORT` in `.env.development`** — see below; Sunrise ships `3010`
      and your fork should not keep it
- [ ] Run: `npm install`
- [ ] Initialize database: `npm run db:migrate:dev`
- [ ] Start dev server: `npm run dev`
- [ ] Test at `http://localhost:<your port>`
- [ ] **If your fork is coordinated through the HCE Hub**, put its bootstrap
      (from the Hub's `get_project_bootstrap` tool) in your copy of
      `CLAUDE.md`, or in a gitignored `CLAUDE.local.md` per checkout. Sunrise
      ships no bootstrap of its own. If you replaced the block between the old
      `hce-hub:bootstrap` markers, the sync that removed Sunrise's copy
      conflicts once: keep your block

### Claiming your own dev port

Sunrise commits a `.env.development` holding one line:

```bash
PORT=3010
```

`npm run dev` reads it (via `scripts/dev-server.mjs`) and binds that port, so a
checkout needs no `-p` flag and no per-developer setup. **Your fork inherits
3010 on the first merge — change it.** Two apps derived from Sunrise that both
keep the default will fight over the port the moment they run together, and the
second one to start fails with `EADDRINUSE`.

```bash
# your-app/.env.development — committed, contains no secrets
PORT=3021
```

Pick a port per app and commit it. Every clone of your fork then agrees, and
nobody has to remember which app owns which number.

**This file is committed on purpose.** `.gitignore` blocks `.env`, `.env.local`
and every `.env*.local`, but deliberately leaves `.env.development` alone — it
is the one place for non-secret settings that should travel with the repo.
Never put a secret in it; those belong in `.env.local`, which is ignored.

**Serving it on a hostname.** The port is independent of the URL. Behind a local
reverse proxy (nginx, Caddy, Herd, Traefik) pointing `myapp.test` at the
loopback port, bind the port here and set the URLs in `.env.local`:

```bash
# .env.local — ignored, per-developer
BETTER_AUTH_URL="https://myapp.test"
NEXT_PUBLIC_APP_URL="https://myapp.test"
```

Both must change together (`lib/env.ts` expects them to match), and
`NEXT_PUBLIC_APP_URL` is inlined at compile time — **restart the dev server**
after editing, or the browser keeps calling the old origin. better-auth derives
its trusted origin from `BETTER_AUTH_URL`, so nothing else needs allow-listing.

Hot reload follows automatically: `next.config.js` derives `allowedDevOrigins`
from those two URLs, so the proxied hostname can reach Next's dev endpoints
without you editing the config. (Next allows only `localhost` by default —
without this you would get a page that renders but never hot-reloads, logging
_"Blocked cross-origin request to Next.js dev resource"_.) For hosts the URLs
don't cover — a LAN IP for testing on a phone, or `*.myapp.test` if you serve
tenants on subdomains — add them to `ALLOWED_DEV_ORIGINS` in `.env.local`.

**Deployment is unaffected**, by design:

| Target                       | What happens                                                                                                       |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| Docker (prod)                | The runtime image never receives `.env.development` — it copies only the standalone build. `ENV PORT=3000` stands. |
| Docker (dev / compose)       | `ENV PORT=3000` is a real environment variable, which outranks any env file.                                       |
| Vercel                       | Builds with `next build` (untouched) and never runs `npm start`. Port is the platform's.                           |
| Any PaaS running `npm start` | Production mode reads `.env.production*` / `.env` — never `.env.development`.                                      |

The rule underneath: a real environment variable always beats a file, and
`.env.development` is only ever read in development. See
[`environment/services-env.md`](./.context/environment/services-env.md#port).

---

## 2. Branding & theming

**App name, legal entity, meta description — edit `lib/app/brand.ts`:**

```ts
// lib/app/brand.ts — fork-owned scaffold, ships null upstream
export const appBrandName: string | null = 'ConQuest';
export const appBrandLegalName: string | null = 'All Too Human Ltd';
export const appBrandDescription: string | null = 'Everything your team needs, in one place';
```

That is the whole change — no other file moves.

- **`appBrandName`** renames the app across page-title metadata (all layouts +
  auth pages), the settings and knowledge-base **tab titles** (written straight
  to `document.title`, so they would otherwise override the layout template), the
  legal/contact pages' metadata (`privacy`, `terms`, `contact`), the
  **header/footer brand**, and the email templates. Defaults to `"Sunrise"`.
- **`appBrandLegalName`** is the copyright holder when it differs from the
  product — the public footer copyright (`© YEAR …`) attributes to this value.
  Defaults to the product name, so a fork that only renames the app keeps today's
  output. It is deliberately broader than "copyright holder" so it can later
  drive other legal surfaces (Terms/Privacy boilerplate, email footers). Example:
  product `"ConQuest"` with legal name `"All Too Human Ltd"` →
  `© 2026 All Too Human Ltd. All rights reserved.`
- **`appBrandDescription`** is the root `<meta name="description">` — what search
  results and social cards show for any page that does not set its own. Defaults
  to the product name rather than to a sentence, because a wrong sentence is
  worse than a short one. **It reaches fewer surfaces than you might expect**:
  every shipped page and route-group layout declares its own `description`, so
  the root fallback is what the 404 (`app/not-found.tsx`) and the root error
  pages serve, plus any page _you_ add that declares none. Set it anyway — those
  are exactly the pages nobody checks.

All three are consumed via `lib/brand.ts` (`BRAND.name`, `BRAND.legalName`,
`BRAND.description`); import that constant if you add new brand-bearing surfaces.
Marketing-page **body copy** (`app/(public)/*`, including `about/`'s description
of the template itself) is not driven by this seam — re-skin it with the
thin-shim pattern in [§6](#6-landing-page--routes) so your content stays
sync-safe.

> **Why code rather than `.env`, and why the env vars are gone.**
> `NEXT_PUBLIC_APP_NAME`, `NEXT_PUBLIC_LEGAL_NAME` and
> `NEXT_PUBLIC_APP_DESCRIPTION` were **removed** — setting them now does nothing.
> `NEXT_PUBLIC_*` is inlined by the compiler at **build time**, so the value has
> to be present in the environment running `next build`; `.dockerignore` excludes
> `.env*` and the Dockerfile forwarded only the four build args whose absence
> fails the build. A container build therefore saw none of them, and forks with
> the legal entity correctly configured still shipped `© <year> Sunrise` (#661).
> They were not a working mechanism with a gap — on the deployment path most
> forks use they did nothing at all, silently. Brand identity is also a
> **constant of the fork**: the same in every environment, not a secret, and
> better off visible in review. **Upgrading:** move your three `NEXT_PUBLIC_*`
> values into `lib/app/brand.ts` and delete them from `.env`.

**Header / footer brand — the `<BrandMark>` slot:**

- A header brand is a **render** concern (image vs. styled wordmark vs. text,
  sizing, `alt`, dark/light variants) that an env string can't express, so the
  seam is a component: **`components/brand/brand-mark.tsx`** — a fork-owned
  scaffold. Its default body renders `BRAND.name` as text; replace only that
  file's body to render a logo, e.g. `<Image src="/logo.svg" alt={BRAND.name} …/>`
  (with `dark:` classes for dark/light variants) or a styled wordmark. Keep
  `BRAND.name` as the `alt` / `aria-label` even when a logo renders. `AppHeader`
  renders `<BrandMark/>` automatically; the footer copyright uses `BRAND.legalName`
  (see above).
  (It lives in `components/`, not `lib/app/`, because the `lib/app/**` boundary
  bans runtime `next/*` imports and a logo commonly needs `next/image`.)

**Web fonts and root metadata — `app/brand-root.ts`:**

- Load your web fonts with `next/font` in **`app/brand-root.ts`**, a fork-owned
  scaffold, and export their `variable` classes as `brandFontClassName`. The
  root layout puts them on `<html>`, so you never edit `app/layout.tsx`; map
  the variables onto the font tokens per surface in `app/brand-theme.css`.
  `brandRootMetadata` adds root metadata such as `manifest`, merged over
  Sunrise's (`title`, `description`, and `metadataBase` from
  `NEXT_PUBLIC_APP_URL`, which a fork may replace there); leave `title` and
  `description` to `lib/app/brand.ts`, and change
  the tab icon by replacing `app/favicon.ico` and `app/icon.svg`, which take
  priority over `icons` in metadata. Both
  ship empty, and `tests/unit/app/brand-root.test.tsx` pins that: pin your
  values there rather than deleting the cases. See
  `.context/ui/surface-theming.md#web-fonts-appbrand-rootts`.

**Sign-in brand — the `<AuthBand>` and `<AuthBrand>` slots:**

- The auth pages (sign-in, sign-up, password reset, email verification,
  invitations) have no header, so `<BrandMark>` does not appear on them. They
  get two slots of their own in **`components/brand/auth-brand.tsx`**, a
  fork-owned scaffold like `brand-mark.tsx`: **`AuthBand`** renders full width
  across the top of the page, and **`AuthBrand`** renders inside the centred
  column directly above the form. Both ship rendering nothing. Fill one, both
  or neither; `app/(auth)/layout.tsx` renders them, so you do not edit the
  layout. To show your mark above the form, return
  `<BrandMark />` in a wrapper from `AuthBrand`. The theme toggle sits in the
  page's top-right corner, over the band, so leave room for it there.
- `tests/unit/components/brand/auth-brand.test.tsx` pins both slots as empty.
  Filling one fails its case: pin what it now renders rather than deleting the
  case, so the slot you have not filled keeps its guard.

**Admin band — the `<AdminBand>` slot:**

- **`components/brand/admin-band.tsx`** is a fork-owned scaffold for a band
  across the top of the admin console, full width above the sidebar and the
  page. **`AdminBand`** ships rendering nothing. The layout hands it `orgName`
  (the org being acted in, at `TENANCY_MODE=multi` only) and `orgTierPages`
  (the org-tier page patterns), the values the admin header gets.
- **`adminBandCarriesHeaderActions`** (off by default): set it to `true` when
  your band shows the user actions and the acting org. The admin header then
  leaves both out, so they are not shown twice; its `#admin-header-slot`,
  breadcrumbs and title stay. A band that sets it must render both, with the
  header's own components: `<HeaderActions />` (theme toggle and account menu)
  and `<ActingOrgLabel orgName={orgName} orgTierPages={orgTierPages} />`
  (`components/admin/acting-org-label.tsx`), which names the org on org-tier
  pages only, as the header does.
- **Keep `admin-band.tsx` a server module** (no `'use client'`): the server
  layout reads the switch from it. Put anything that needs hooks in a client
  component of your own and render that from the band. If the file does become
  a client module, the layout treats the switch as off and the header keeps
  its actions.
- The band's height comes out of the screen; the sidebar and page scroll in
  what is left. `tests/unit/components/brand/admin-band.test.tsx` pins the
  band as empty and the switch as off; pin your values rather than deleting
  the cases.

**Public nav & footer links — replace-with-fallback:**

- Forks **own** the marketing nav (remove/rename/reorder), so the model is
  _replacement_, not append. Edit only **`lib/app/public-nav.ts`** (a fork-owned
  scaffold): set `publicNavItems` (header nav), `footerNavItems` (footer links),
  and/or `footerLegalItems` (footer legal links) to a `PublicNavItem[]`. Each
  defaults to `null` = use the platform default; a non-null array **replaces**
  that default wholesale. Items are `{ href, label, icon?, exact? }` (string +
  `lucide-react`; set `exact` so a parent link like `/docs` doesn't highlight on
  `/docs/intro`); the `next/link` / active-state glue stays in the platform
  components (`components/layouts/public-nav.tsx`, `public-footer.tsx`).
- **The attribution line — `lib/app/footer.ts`.** `footerCopyright` is `null`
  (the platform's `© {year} {legalName}`), a string used verbatim, or `false`
  for no line. To link it, give a list of text and `{ label, href }` parts, and
  change the scaffold's annotation to `FooterCopyright` from
  `@/lib/footer/copyright` (the scaffold ships typed for the first three, so a
  fork that never links it keeps the file as shipped):

  ```ts
  import type { FooterCopyright } from '@/lib/footer/copyright';

  export const footerCopyright: FooterCopyright = [
    '© 2026 ',
    { label: 'Acme Ltd', href: 'https://acme.example' },
  ];
  ```

  Both footers draw the line with one component (`footer-attribution.tsx`), so
  they cannot disagree. An empty list draws nothing.

- **Replaceable content vs. non-negotiable platform control:** the footer's
  **Cookie Preferences** button is **always rendered** by the platform in the
  legal cluster, regardless of your `footerLegalItems` override. The override
  governs _links_; the consent control is not overridable (it's a legal
  requirement in many jurisdictions). This principle recurs for any surface that
  mixes fork copy with required platform behavior.
- **Search engines — `lib/app/robots.ts` and `lib/app/sitemap.ts`.** List
  paths crawlers must not visit, such as a private share link, in
  `appDisallowedPaths` (`['/s/']`): `app/robots.ts` adds them after Sunrise's
  own. A trailing slash matters as robots.txt reads it, and `/` alone or a
  non-path is dropped. `Disallow` keeps a polite crawler out; it does not
  protect a page. Your own public pages go in the sitemap from
  `appSitemapEntries()`, which `app/sitemap.ts` awaits, so it may read the
  database. Return `{ path, lastModified?, changeFrequency?, priority? }`;
  the site's URL is added. It fails soft: a throw is logged and the sitemap
  still lists Sunrise's pages. Both ship empty.

**Authenticated nav & where users land — the pair that makes an app reachable:**

- The nav a signed-in user sees is **`lib/app/protected-nav.ts`**: set
  `protectedNavItems` to a `ProtectedNavItem[]` and it **replaces**
  `DEFAULT_PROTECTED_NAV` wholesale, same replace-with-fallback model as the
  public nav. Items are `{ href, label, icon?, exact?, adminOnly? }`; the
  `next/link`, active-state and admin-filtering glue stays in
  `components/layouts/protected-nav.tsx`, so `adminOnly: true` works on your own
  items too. To add a link while keeping the platform ones, spread
  `DEFAULT_PROTECTED_NAV` — accepting that the spread pins that list as it stood
  at upgrade time.
- Where a user _lands_ is **`lib/app/auth-landing.ts`**: `appAuthLandingRoute`
  (default `/dashboard`) and `appAuthLandingLabel` (default `Dashboard`). One
  edit covers login, OAuth, signup, invite acceptance, email verification, the
  header brand link, the admin "Back to …" links, the error-page escape hatches
  and the proxy's redirect of a signed-in user off an auth page — all of which
  hardcoded `/dashboard` before. The label follows the route so the copy on those
  buttons doesn't keep saying "Dashboard" after you've moved.
- **Set both, or you build a dead end.** A landing route with no nav link leaves
  users somewhere the header never returns them to; a nav link with no landing
  change drops them on the stock dashboard first. If your route is outside
  `/dashboard`, `/settings` and `/profile`, also add its prefix to
  `lib/app/protected-routes.ts` so the proxy bounces signed-out visitors to
  login.
- The landing route must be **root-relative** (`/app`, not `https://…` or
  `//host`). It reaches `safeCallbackUrl()` as the _fallback_, and that helper
  only sanitises the untrusted URL — so a non-relative value throws at module
  load instead of quietly becoming an off-site redirect.
- A **welcome step for a new org** is **`lib/app/welcome.ts`**: set
  `appWelcomeRoute` (default `null`, nobody redirected) and a signed-in OWNER or
  ADMIN of an org whose onboarding is unfinished, reaching the landing route, is
  sent there instead, by the proxy. Every org created from this release on starts
  unfinished; the install org and orgs that already existed read as finished.
  When your welcome step is done, call `markOrgOnboarded(orgId)` from
  `lib/tenancy/onboarding.ts` in your own server code, after checking the caller
  may act for that org (it checks nothing itself), then
  `revalidatePath('/', 'layout')` and `redirect()` to the landing route so a
  cached prefetch does not bounce them back; `isOrgOnboarded(orgId)` reads it. Add the route's prefix to `lib/app/protected-routes.ts`. This is **per
  org**: a person's own first-run tour is yours to keep, and Sunrise records
  nothing per user for it.

**Closing the front door — `SIGNUP_MODE`:**

- If your product is invite-gated, closed-beta or B2B-provisioned, set
  `SIGNUP_MODE=invite_only`. It closes `POST /api/auth/sign-up/email`, every
  other un-invited account creation (OAuth included), and the `/signup` page —
  the invitation system Sunrise already ships becomes the only way in. `open` is
  the default.
- **Hiding the signup link is not enough**, which is why this is config rather
  than a copy edit: `POST /api/auth/sign-up/email` is reachable whatever your
  nav renders, so a fork that only drops the link still accumulates accounts.
- The first human on an empty database may still sign up and becomes ADMIN —
  otherwise there is no operator to send invitations. Sign up first, then
  invite. See [`.context/auth/signup-modes.md`](./.context/auth/signup-modes.md).

**Auth email copy — the email resolver:**

- Every auth email (`welcome`, `verifyEmail`, `resetPassword`, `invitation`, …)
  resolves through `lib/email/registry.ts`, so you override copy without editing
  platform call sites. Copy the platform default from `emails/<kind>.tsx` into
  `components/app/emails/<kind>.tsx`, adapt it, and register it in
  **`lib/app/emails.ts`** keyed by its `EmailKind`. Unset kinds keep the
  platform default (which Sunrise keeps improving for cross-client
  deliverability). Your override must accept that kind's props — the platform
  publishes a stable typed `EmailPropsMap` contract per kind in
  `lib/email/registry.ts`; changing a kind's props is a versioned public-surface
  change. Each template is also handed the recipient's `locale` and `timeZone`
  (§138): translate your copy with `emailTranslator()` from
  `lib/email/translate.ts`, or it goes out in English whatever the recipient
  reads. To change only the wording, including a subject, override the
  `emails.<kind>` strings with `overridePlatformMessages()` instead of
  copying the template. See [`.context/ui/i18n.md`](./.context/ui/i18n.md#emails).

**Other project metadata:**

- `package.json` → `name`, `description`
- `lib/app/brand.ts` → `appBrandDescription` for the meta description (see
  above); other root metadata such as `manifest` goes in `brandRootMetadata`
  in `app/brand-root.ts`, so you never edit `app/layout.tsx`
- `README.md` → main heading, description

**Colors & styling:**

- `app/brand-theme.css` → your primary, secondary and accent colours and your
  typography, per surface, so `/admin` keeps the platform's look (see
  [`.context/ui/surface-theming.md`](./.context/ui/surface-theming.md))
- Don't edit `app/globals.css`: it holds the platform's own light/dark
  variables (`:root`, `.dark`), and `app/brand-theme.css` overrides them
- Tailwind 4 reads its theme from CSS. The root `tailwind.config.ts` is not
  loaded, so editing it changes nothing

**Logo & favicon:**

- Replace `app/favicon.ico` and `app/icon.svg` — Next links both from
  `<head>` automatically, so no `app/layout.tsx` edit is needed. Keep the
  names; don't put icons back in `public/` (a `public/favicon.ico` next to
  `app/favicon.ico` is a dev-server error)
- Add logo images to `public/`
- Update the landing page hero via the thin-shim ([§6](#6-landing-page--routes)),
  not by editing `app/(public)/page.tsx` in place

**Fonts:**

- Load them with `next/font` in `app/brand-root.ts` and export their
  `variable` classes as `brandFontClassName` (see "Web fonts and root
  metadata" above)
- Map the variables onto the font tokens per surface in `app/brand-theme.css`

---

## 3. Authentication

**Remove OAuth providers:**

- Edit `lib/auth/config.ts` → delete provider from `socialProviders` object
- Remove corresponding env vars from `.env.local` and `.env.example`
- Update login UI if needed: `app/(auth)/login/page.tsx`

**Add OAuth providers:**

- Add provider to `lib/auth/config.ts` (follow Google OAuth pattern)
- Add credentials to `.env.local`:
  - `<PROVIDER>_CLIENT_ID`
  - `<PROVIDER>_CLIENT_SECRET`
- Update `.env.example` with placeholder values
- Add provider button to `app/(auth)/login/page.tsx`

**Email-only authentication:**

- Remove `socialProviders` section from `lib/auth/config.ts`
- Remove OAuth buttons from `app/(auth)/login/page.tsx`
- Remove OAuth env vars from `.env.example`

---

## 4. Configuration & environment — the `lib/app/` surface

`lib/app/` is the **auto-wired extension surface**. Each file is imported by the
Sunrise core consumer that lives in the right runtime, so your registrations
take effect with **zero wiring** — you fill in the file, you never hunt for a
startup hook to call it from.

**These files are fork-owned scaffold.** They ship as empty no-ops, and Sunrise
does **not** change them after shipping them, so the edits you make merge cleanly
when you pull an upstream release. (Contrast the marketing pages, which Sunrise
_does_ keep improving — those stay sync-safe via the thin-shim in
[§6](#6-landing-page--routes), not by editing the platform file in place.) The stable
contract the platform depends on is each file's _export_ — the symbol named in
the table below, which the core imports — **not** the body, which is yours. Keep
the export name and signature; everything inside is free to change. (Detailed
examples live here in this guide, not in the files, precisely so the files stay
small and conflict-free.)

| Edit this file                             | To register                                                                                            | Auto-wired by (runtime)                                                                                                       |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------- |
| `lib/app/env.ts`                           | server env vars (`appEnvSchema`)                                                                       | `lib/env.ts` startup parse (server)                                                                                           |
| `lib/app/rate-limit.ts`                    | rate-limit tiers / rules                                                                               | rate-limit middleware (middleware runtime)                                                                                    |
| `lib/app/protected-routes.ts`              | extra authed route prefixes (append)                                                                   | `proxy.ts` edge redirect-to-login (proxy runtime)                                                                             |
| `lib/app/robots.ts`                        | paths search engines must not crawl (`appDisallowedPaths`)                                             | `app/robots.ts` (server)                                                                                                      |
| `lib/app/sitemap.ts`                       | your own public pages in the sitemap (`appSitemapEntries`, async)                                      | `app/sitemap.ts` (server), fails soft                                                                                         |
| `lib/app/credential-paths.ts`              | route patterns whose segments are credentials (`[param]` in logs)                                      | `collapseDynamicSegments()` → proxy, guards, error reports, Sentry, analytics (every runtime)                                 |
| `lib/app/capabilities.ts`                  | agent capabilities (tools)                                                                             | the capability registry (server route-handler)                                                                                |
| `lib/app/context-contributors.ts`          | prompt-context loaders (`buildContext` types)                                                          | the chat context builder (server route-handler)                                                                               |
| `lib/app/admin-nav.ts`                     | admin sidebar sections                                                                                 | `admin-sidebar.tsx` (client)                                                                                                  |
| `lib/app/admin-banners.ts`                 | strips across the top of every admin page (`appAdminBanners`)                                          | `loadAdminBanners()` → the admin layout, under the header (server)                                                            |
| `lib/app/admin-breadcrumbs.ts`             | names for your admin URL segments in the breadcrumb and page title                                     | `admin-header.tsx` (client)                                                                                                   |
| `lib/app/config-health.ts`                 | settings your app needs that the env schema leaves optional                                            | `runConfigHealthChecks()` → the admin overview card and critical banner (server)                                              |
| `lib/app/admin-tier.ts`                    | the fork's admin pages an org admin may open                                                           | `orgTierAdminPages()` → the admin layout (server), which hands the list to `<AdminTierGate>`                                  |
| `lib/app/admin-tier-routes.ts`             | the fork's admin API routes an org admin may call (`path#NAME`)                                        | `tests/unit/scripts/ci/admin-tier-roster.test.ts` (CI / `/pre-pr`); the guard reads the call site                             |
| `lib/app/admin-landing.ts`                 | where an org admin lands at `/admin`                                                                   | `orgAdminLanding()` → `app/admin/page.tsx` (server)                                                                           |
| `lib/app/db-drift.ts`                      | Prisma-unmodelled DB objects                                                                           | `scripts/db/check-drift.ts` (CI / `/pre-pr`)                                                                                  |
| `lib/app/ci.ts`                            | coverage exclusions / always-run tests / ownerless-surface exceptions                                  | `vitest.config.ts` + `scripts/ci/scoped-tests.ts` + `lib/orchestration/access/ownerless-surfaces.ts` (CI / `/pre-pr`)         |
| `lib/app/llm-providers.ts`                 | which LLM providers may be used                                                                        | `resolveEligibleProviders` on first use (server)                                                                              |
| `lib/app/public-nav.ts`                    | public nav / footer link lists                                                                         | `public-nav.tsx`, `public-footer.tsx` (client)                                                                                |
| `lib/app/protected-nav.ts`                 | authenticated nav link list                                                                            | `protected-nav.tsx` (client)                                                                                                  |
| `lib/app/footer.ts`                        | the footer's attribution / copyright line, text or with links (`footerCopyright`)                      | `public-footer.tsx`, `protected-footer.tsx` (client)                                                                          |
| `lib/app/auth-landing.ts`                  | where a signed-in user lands, and its label                                                            | `lib/auth-landing/route.ts` → a dozen sites (proxy + server + client)                                                         |
| `lib/app/welcome.ts`                       | where an OWNER or ADMIN of an org with unfinished onboarding lands                                     | `lib/auth-landing/route.ts` → `welcomeRedirectFor()` in `proxy.ts` (proxy)                                                    |
| `lib/app/emails.ts`                        | auth email template overrides                                                                          | `lib/email/registry.ts` (server)                                                                                              |
| `lib/app/waitlist-config.ts`               | whether the app has a waitlist, and its fields, lists and screening                                    | `getWaitlistConfig()` → the waitlist routes, page and erasure step (server)                                                   |
| `lib/app/bootstrap.ts`                     | one-time server boot work (`initApp`)                                                                  | `instrumentation.ts` `register()` (server, all envs)                                                                          |
| `lib/app/user-created.ts`                  | react to a new account (`initAppUserCreatedHooks`)                                                     | better-auth `user.create.after` (server)                                                                                      |
| `lib/app/org-created.ts`                   | set up every new org (`initAppOrgCreatedHooks`)                                                        | `createOrg()`, then the `orgCreatedHooks` maintenance job until it succeeds (server)                                          |
| `lib/app/signup-org.ts`                    | where a self-serve signup lands (`initAppSignupOrgResolver`)                                           | `userCreateBeforeHook`, before the membership is written (server)                                                             |
| `lib/app/erasure.ts`                       | erasure cleanup for your data (`initAppErasureHooks`)                                                  | `eraseUser()` via `getErasureCleanupHooks()` (server)                                                                         |
| `lib/app/jobs.ts`                          | recurring background work (`initAppJobs`)                                                              | the maintenance tick (server)                                                                                                 |
| `lib/app/eslint.config.mjs`                | ESLint import-boundary blocks (fork tiers)                                                             | root `eslint.config.mjs` spread (lint)                                                                                        |
| `lib/app/knowledge-access-contributors.ts` | extra docs for a restricted agent                                                                      | `resolveAgentDocumentAccess()` (server route-handler)                                                                         |
| `lib/app/guard-floor-contributors.ts`      | per-turn minimum for inline chat guards                                                                | the chat handler's `collectGuardFloors()` (server route-handler)                                                              |
| `lib/app/guard-event-contributors.ts`      | observe an inline chat guard firing                                                                    | the chat handler's `emitGuardEvent()` (server route-handler)                                                                  |
| `lib/app/tool-narrowers.ts`                | which of an agent's tools each person is offered in chat (narrow-only)                                 | the chat handler's `narrowOfferedTools()` (server route-handler)                                                              |
| `lib/app/csp.ts`                           | extra CSP frame, script, connect and media origins                                                     | `lib/security/headers.ts` → `proxy.ts` (middleware runtime)                                                                   |
| `lib/app/frame-ancestors.ts`               | sites allowed to frame a page, per request                                                             | `proxy.ts` → `setSecurityHeaders()` (middleware runtime)                                                                      |
| `lib/app/frameable-paths.json`             | path prefixes left out of the static `DENY`                                                            | `next.config.js` `headers()` (build/config)                                                                                   |
| `lib/app/agent-fields.ts`                  | extra `AiAgent` config fields                                                                          | the agent field registry (server + agent form)                                                                                |
| `lib/app/surface.ts`                       | which URLs count as `admin` vs `consumer`                                                              | `proxy.ts` classification + `<SurfaceSync>` (proxy + client)                                                                  |
| `lib/app/data-export.ts`                   | subject-access export: tables + declarations                                                           | `exportUserData()` + the coverage guard (server + test)                                                                       |
| `lib/app/org-export.ts`                    | a fork's own `orgId` tables in the org export (`initAppOrgSources`)                                    | `exportOrgData()` + the org-manifest coverage guard (server + test)                                                           |
| `lib/app/owner-classification.ts`          | which of a fork's models are private to one person                                                     | `enforcedModels()` → the owner layer + the classification coverage guard (server + test)                                      |
| `lib/app/tenancy-classification.ts`        | a fork's models with no `orgId`: system, shared settings or user-owned                                 | `classifyModels()` → the chokepoint, the scanners + the coverage guard (server + test)                                        |
| `lib/app/mcp-resources.ts`                 | app-owned MCP resource types + URI scheme                                                              | the MCP resource registry (server route-handler)                                                                              |
| `lib/app/evaluations.ts`                   | app evaluation graders (`initAppGraders`)                                                              | the grader registry (server route-handler)                                                                                    |
| `lib/app/model-pins.ts`                    | models your app names, its check on a move and its mover (`initAppModelPins`)                          | a model's uses, its delete check, config health, and the model move (server)                                                  |
| `lib/app/account-sections.ts`              | extra sections on `/profile` + `/settings`                                                             | `<AccountSections/>` on both account pages (server)                                                                           |
| `lib/app/access-explainer.ts`              | words and grouping for the access explainer (`initAppAccessExplainer`)                                 | `GET /api/v1/admin/access` → the access explainer (server)                                                                    |
| `lib/app/access-explainer-view.ts`         | the app's own view of the access explainer (`appAccessExplainerView`)                                  | `/admin/access` draws the loaded response with it in place of `AccessExplainerView` (server)                                  |
| `lib/app/entitlements.ts`                  | the switches and meters an org can have (`initAppEntitlements`)                                        | the entitlements registry → `/admin/orgs/[id]`, `orgHasSwitch()` and `checkMeterQuota()` (server)                             |
| `lib/app/billing.ts`                       | plans as bundles of switches, limits and budget, and a payment provider of your own (`initAppBilling`) | the plan registry → `/admin/orgs/[id]`, `assignPlan()` and `applyPlan()`; the provider registry → `BILLING_PROVIDER` (server) |
| `lib/app/problem-log.ts`                   | areas, codes and messages in each org's problem log, and how long it is kept (`initAppProblemLog`)     | the problem log registry → `recordFailure()`, `GET /api/v1/orgs/[id]/problems` and the retention job (server)                 |
| `lib/app/subdomains.ts`                    | names no org may claim, and a check on each name an org claims (`initAppSubdomains`)                   | the name rules → `POST /api/v1/orgs/[id]/subdomains`, `registerSubdomainNameCheck()` (server)                                 |
| `lib/app/messages.ts`                      | an app's own strings, its languages, replaced platform strings                                         | the catalogue registry → every translated screen and email, and `supportedLocales()` (server only)                            |
| `lib/app/api-key-scopes.ts`                | extra API-key scopes (`APP_API_KEY_SCOPES`)                                                            | `lib/auth/api-key-scopes.ts` + `createApiKeySchema` (server + client)                                                         |
| `lib/app/brand.ts`                         | product name, legal entity, meta description                                                           | `lib/brand.ts` → metadata, footers, `<BrandMark>`, emails (server + client)                                                   |
| `lib/app/reserved-tiers.ts`                | which reserved tiers THIS checkout occupies                                                            | `tests/unit/reserved-fork-tiers.test.ts` + the metadata guard (test)                                                          |
| `lib/app/own-modules.ts`                   | a leaf fork's own `lib/app/` modules, which are not seams                                              | `tests/helpers/app-scaffolds.ts` → the seam-coverage guards (test)                                                            |
| `lib/app/capability-seed-pairs.ts`         | capability class per seeded slug; seeds the parity mock cannot run                                     | `tests/unit/prisma/seeds/capability-class-seed-parity.test.ts` (test)                                                         |
| `lib/app/authorization.ts`                 | who may administer, and over whose data                                                                | `withAuth` / `withAdminAuth` / the admin layout (server)                                                                      |
| `lib/app/tenant-resolver.ts`               | which org a request is acting in (`registerAppTenantResolver`)                                         | `proxy.ts` at module load → the `x-sunrise-org` header (proxy runtime)                                                        |
| `lib/app/platform-agents.ts`               | agents every org gets its own instance of (`initAppPlatformAgents`)                                    | the platform-agent registry → its reconcile (org creation, seed, maintenance tick)                                            |
| `lib/app/privacy-adapters.ts`              | how the LLM privacy layer finds and replaces personal data                                             | `getPrivacyAdapters()` → the privacy stage, before every protected provider call (server)                                     |
| `lib/app/provider-credentials.ts`          | where a provider's API key comes from (`initAppProviderCredentials`)                                   | the provider manager, every time a provider is fetched (server)                                                               |
| `lib/app/sealed-stores.ts`                 | where the app keeps sealed secrets (`initAppSealedStores`)                                             | `npm run secrets:reseal`, before it moves values onto a new master key (CLI)                                                  |

> **Connecting a privacy service** (`lib/app/privacy-adapters.ts`). Copy the
> adapter for Presidio, AWS Comprehend or Azure PII from
> [`.context/privacy/recipes/`](./.context/privacy/recipes/README.md) into
> `lib/app/privacy/`, or configure `createHttpPrivacyDetector()` for a service
> that speaks its contract, and run the conformance kit
> (`checkPrivacyDetector()` in `lib/privacy/adapters/conformance.ts`) against
> it from your own tests before real text goes through it. See
> [`llm-privacy-layer.md`](./.context/privacy/llm-privacy-layer.md#conformance-kit-and-recipes).

> **Reading attachments your own way** (`lib/app/privacy-adapters.ts`). Sunrise
> reads a chat's PDFs (text layer only), DOCX, text, CSV and markdown files
> itself and masks what they say. To read more (scanned PDFs, images in
> another language), register a media processor for those media types; it is
> asked before Sunrise's own, and only reads: Sunrise checks, masks and
> refuses what it returns. One that sends files to another company declares
> `egress: 'external'` and is used only for an org that approved it.
>
> ```ts
> import { registerMediaProcessor } from '@/lib/privacy/adapters/registry';
> import { scannedPdfReader } from '@/lib/app/privacy/scanned-pdf';
>
> export function initAppPrivacyAdapters(): void {
>   registerMediaProcessor(scannedPdfReader(), { timeoutMs: 30_000 });
> }
> ```
>
> See [`llm-privacy-layer.md`](./.context/privacy/llm-privacy-layer.md#images-and-documents).

> **Filling a seam is expected to fail one row of a core test.**
> `tests/unit/lib/app/defaults.test.ts` asserts every seam ships empty — that
> contract is what stops a stray default from applying to every install. When you
> fill a seam, **pin the new value** in that file's `SEAM_DEFAULTS` table rather
> than deleting the row (`expect(appEslintConfig).toEqual(myTierConfig)`, not a
> deletion). Pinning keeps the protection for the seams you have _not_ filled.
> One row per seam, so your diff stays a line — see the FORK NOTE at the top of
> that file.
>
> **A `SEAM_DEFAULTS` pin is the only _unavoidable_ cost.** Where a core
> assertion measured something a seam contributes to and had no business doing
> so, it was a bug and has been fixed: the subject-access coverage guard now
> reads your declarations (`registerAppSubjectSources()`), the capability
> idempotency count stubs the seam, the post-auth landing assertions import
> `AUTH_LANDING_ROUTE` instead of writing `/dashboard`, and `smoke:export`
> asserts your sections arrived rather than that you have none (#480, #525,
> #530, #533). Filling `lib/app/auth-landing.ts` now costs exactly one failing
> row in the whole suite — measured, not assumed.
>
> A few core tests read a seam **deliberately**, and those still move when you
> fill it: `drift-probes.test.ts` asserts your drift-probe seam is empty,
> `surface.test.ts` pins the shipped surface classifier, and
> `reserved-fork-tiers.test.ts` asserts `prisma/schema/app.prisma` declares no
> models. Every one of them carries a `FORK NOTE` saying what to expect and what
> to pin — `tests/unit/fork-seam-coupling.test.ts` enforces that a core artifact
> reading a seam unmocked has one, and its docblock is honest about the shapes a
> grep cannot catch. If you hit a core test that moves when you fill a seam and
> it has **no** note, that is a bug worth filing.

**Your own modules in `lib/app/` — `lib/app/own-modules.ts`.** Three core
checks treat every entry in `lib/app/` as a seam owed a row: VERSIONING.md's
Covered list, the table above, and `SEAM_DEFAULTS`. If you are a **leaf fork**
(nobody forks you) and keep modules of your own there, list them instead of
adding those rows:

```ts
export const appOwnModules: readonly string[] = ['lib/app/questionnaire/', 'lib/app/pricing.ts'];
```

A directory takes a trailing slash, a file none. All three checks skip what you
list. An entry that names nothing, or that still has a row in VERSIONING.md,
this table or `SEAM_DEFAULTS` (which every Sunrise seam has), fails the
seam-coverage tests, so delete the rows you added for those modules before this
file existed. Unlike other seams, filling this one needs no `SEAM_DEFAULTS`
pin: its row checks your entries rather than asserting the file is empty. **A fork others build on should not declare**: its `lib/app/`
modules are its own forks' public surface, and the VERSIONING.md rows are how
they hear about a breaking change.

**Why one file per concern and not one bootstrap call?** Next.js bundles middleware,
server route-handlers, and the client as three separate module realms — a
registration only takes effect in the realm where it runs. So each concern lives
in its own file, imported by the consumer in the matching realm. (It also keeps
the lean middleware bundle free of capability/Prisma code.) An ESLint boundary
keeps `lib/app/` portable: no runtime `next/*` imports (type-only is fine), `@/`
alias only; framework glue goes in `app/` or `lib/app/<name>/server/`. See
[`.context/architecture/lint-toolchain.md`](./.context/architecture/lint-toolchain.md#app-boundary--libapp).

**Server boot work — `lib/app/bootstrap.ts`.** For one-time startup work (warm a
cache, register a background worker, boot a framework tier), fill the empty
`initApp()`. `instrumentation.ts` `register()` calls it once per server process
in **every** environment (it sits above the dev-only maintenance-ticker guards),
isolated in a try/catch so a boot error is logged but never crashes
instrumentation. **Import your framework tier _dynamically_** from here
(`await import('@/lib/framework')`) — a _static_ framework specifier is resolved
at `next build` and breaks the build in vanilla Sunrise or any fork without that
folder, which is exactly why core references only `@/lib/app/bootstrap` and
carries zero framework vocabulary. A **framework-layer fork** (see the two-tier
model below) boots its tier in `bootstrap.ts` and then delegates to a fresh
reserved leaf hook (e.g. `lib/app/leaf-bootstrap.ts`), so a leaf-on-framework
fork can still hook boot without colliding on `bootstrap.ts`.

**Reacting to a new account — `lib/app/user-created.ts`.** To provision a
profile row, start an onboarding sequence or push to a CRM when someone signs
up, fill the empty `initAppUserCreatedHooks()`:

```typescript
// lib/app/user-created.ts — yours to edit
import { registerUserCreatedHook } from '@/lib/auth/user-created-hooks';

export function initAppUserCreatedHooks(): void {
  registerUserCreatedHook('app:profile', async ({ userId }) => {
    await prisma.appProfile.upsert({ where: { userId }, update: {}, create: { userId } });
  });
}
```

This is not the place to choose or set up the org a new person works in. At
`multi` a self-serve signup already has an org of their own when this runs;
to send them somewhere else, use `lib/app/signup-org.ts` (below), and to set
every new org up (a default workspace, a starting package), use
`lib/app/org-created.ts`.

better-auth's `user.create.after` hook calls the initializer once, then
dispatches every registered hook. The context is
`{ userId, email, name, signupMethod, viaInvitation, invitation }` —
`signupMethod` distinguishes OAuth (address already verified) from
email/password (not yet), `viaInvitation` tells you the address was already
proven, and `invitation` says which invitation was redeemed:
`{ invitedAt, invitedBy, orgId }`, where `orgId` is the install org when the
invitation named none, or `null` when none was. Match your own rows on it
rather than on the address: on the Google path the invitation token is
consumed before the account exists, so this is the only record of it (#1136).

Hooks run **after** the user row exists, so one **cannot reject a signup**: a
throw is logged and ignored rather than failing account creation, because the
account is already there. Pre-creation rejection happens in `userCreateBeforeHook`
(`lib/auth/config.ts`, better-auth's `databaseHooks.user.create.before`), which
throws an `APIError` — that is where the reserved-address and
OAuth-invitation-mismatch refusals live. There is no fork seam for it today; a
fork that needs one edits that hook. Hooks are dispatched together, so a slow one delays the
others — hand long work to a queue rather than awaiting it here. The `key` is
for logging and for replacing a registration; register the same key twice and
the second wins.

**Setting up every new org — `lib/app/org-created.ts`.** To grant a new org an
AI provider, record how it is served or set its starting entitlement switches,
fill the empty `initAppOrgCreatedHooks()`:

```typescript
// lib/app/org-created.ts — yours to edit
import { registerOrgCreatedHook } from '@/lib/tenancy/org-created-hooks';
import { setOrgSwitches } from '@/lib/tenancy/entitlements';
import { loadOrgEntitlements } from '@/lib/tenancy/org-settings';

export function initAppOrgCreatedHooks(): void {
  // A retry must not undo switches staff have set since: fill only an empty set.
  registerOrgCreatedHook('app:starting-package', async ({ orgId }) => {
    const current = await loadOrgEntitlements(orgId);
    if (!current || current.unreadable) throw new Error('switches unreadable');
    if (current.on.length + current.off.length > 0) return;
    await setOrgSwitches(orgId, { on: ['free_tier'], off: [] });
  });
}
```

Every org is made in `lib/tenancy/lifecycle.ts`, whether from Admin →
Organisations, your own code or a self-serve signup, so the hooks run for all
of them. The context is `{ orgId, slug, name, source, ownerUserId, retry,
signal }`: `source` is `admin`, `app` (your own call to `createOrg()`, the
default) or `signup` (the org of their own a self-serve signup founds at
`multi`), and `ownerUserId` is the founding OWNER or `null`. A `signup` org's
hooks run once its founder's membership exists, so `ownerUserId` names them. Each hook runs inside the new org's tenant scope, and
before the platform agents are placed in it, so a provider you grant is the one
their bindings are picked from.

Hooks run **one at a time, in the order you register them**, so a later hook
can rely on an earlier one's setup, and two writes to the org's settings never
collide. Each has 10 seconds (`ORG_CREATED_HOOK_TIMEOUT_MS`), and all of them
together 30 (`ORG_CREATED_RUN_BUDGET_MS`): the create waits for them, so a hung
vendor call must not hold it open. A hook past its time stays owed, its `signal`
aborts (pass it to your vendor call), and the run stops there, since the hook
may still be running; the hooks after it stay owed too. A run takes a short
lease on the org first, so the create and the retry job (on any instance) never
run your hooks side by side. A hook that keeps failing is retried, and logged, every 15
minutes until it succeeds: there is no give-up, because an org without the
app's setup is the failure this seam exists to prevent.

Hooks run **after** the org is created, so one **cannot refuse an org**. A throw
is logged and the hook stays owed: the org records which hooks it is owed in
`Org.settings.orgCreated`, and the `orgCreatedHooks` maintenance job runs them
again every 15 minutes until they succeed. So **write each hook to be
idempotent**: it can run more than once for one org (`retry` says which run
this is). Only orgs created after a hook is registered are owed it, so filling
the seam does not run it for the orgs you already have. Keep the `key` stable:
an owed key no hook is registered under is left owed rather than dropped (during
a rolling deploy another instance may have it), so a key you rename is never
run for the orgs that still owe the old one. The retry runs over active orgs, so
an org suspended while it still owes a hook gets it once reinstated.

**Where a self-serve signup lands — `lib/app/signup-org.ts`.** At
`TENANCY_MODE=multi` the install org is yours (the vendor's) and holds the
control plane, so someone who signs up on their own gets **an org of their own,
as its OWNER**, and their first session starts in it. That covers a signup with
no invitation and one let in from the install org's own waitlist. To choose
otherwise, fill the empty `initAppSignupOrgResolver()`:

```typescript
// lib/app/signup-org.ts — yours to edit
import { prisma } from '@/lib/db/client';
import { registerSignupOrgResolver } from '@/lib/tenancy/signup-org';

export function initAppSignupOrgResolver(): void {
  // People from a customer's domain join that customer's org.
  registerSignupOrgResolver(async ({ email }) => {
    const domain = email.split('@')[1]?.toLowerCase();
    const slug = domain ? ORG_SLUG_BY_DOMAIN[domain] : undefined;
    const org = slug ? await prisma.org.findUnique({ where: { slug } }) : null;
    return org ? { kind: 'join', orgId: org.id } : { kind: 'own' };
  });
}
```

The resolver is told `{ email, emailVerified, name, signupMethod,
waitlistEntryId }` and answers one of:

| Answer                           | The person lands as                                                       |
| -------------------------------- | ------------------------------------------------------------------------- |
| `{ kind: 'own', name? }`         | OWNER of a new org (`name` is its display name; else "My organisation")   |
| `{ kind: 'join', orgId, role? }` | `role` (default MEMBER) in an org that exists; the role is taken as given |
| `{ kind: 'install' }`            | the install org, as before this seam existed                              |

It is asked **before the user row exists**, while the membership is decided, so
the membership, the record on the row and the first session all agree; asking
from `lib/app/user-created.ts` instead would leave a window, and a failure, in
which the person stays in your org. A fault never refuses a signup: a resolver
that throws, runs past 5 seconds (`SIGNUP_ORG_RESOLVER_TIMEOUT_MS`), answers
nothing usable, or names an org that does not exist, is suspended, is at its
seats limit, or is another signup's still awaiting its founder, puts the person in the install
org, logged at `error`. On an email signup the address is not proven yet
(`emailVerified: false`), so matching on it is safe only where sign-in requires
verification (`REQUIRE_EMAIL_VERIFICATION`, the production default). An OAuth
signup's flag is the provider's, and can be false too.

An org of their own is set up (your org-created hooks, the platform agents)
after the signup responds, and only once its founder can act there: where
verification is required, when they verify their address or sign in. So a form submitted
with an address nobody proves runs none of your hooks.

Never asked: an invited signup (an org's own waitlist invitation names that
org), platform staff (the first person on a fresh database), and anyone at
`single`, where nothing changes. An org made this way runs your org-created
hooks with its founder as `ownerUserId`. If the signup fails after its org was
made, the org is left with no member; the `abandonedSignupOrgs` maintenance job
deletes such an org after an hour ([identity guide](.context/tenancy/identity.md#self-serve-signup-an-org-of-their-own)).

**Recurring background work — `lib/app/jobs.ts`.** To run periodic work on the
existing maintenance tick instead of standing up a second scheduler, fill the
empty `initAppJobs()`:

```typescript
// lib/app/jobs.ts — yours to edit
import { registerAppJob } from '@/lib/orchestration/maintenance/app-jobs';

export function initAppJobs(): void {
  registerAppJob({
    name: 'app:prune-draft-invoices',
    intervalMs: 6 * 60 * 60 * 1000, // 6 hours
    run: async () => {
      const { count } = await prisma.appInvoice.deleteMany({/* … */});
      return { pruned: count }; // folded into the tick's log line
    },
    // Optional — `'per-org'` is the default. See "Whose rows" below.
    scope: 'per-org',
  });
}
```

`intervalMs` is a **minimum gap, not a guarantee**, and last-run times live in
process memory. So a multi-instance deployment runs each job roughly once per
instance per interval, and a restart re-arms everything. **Write jobs to be
idempotent.** If a job must run exactly once cluster-wide it needs its own
lease — see `execution-reaper` for that pattern.

Four behaviours worth knowing:

- **Whose rows a job acts on is declared, and defaults to per-org.** A job runs
  inside a tenant scope. With `scope` omitted (or `'per-org'`) the tick runs it
  once per active org, inside that org's context — your Prisma calls see and
  stamp that org's rows only, and at `TENANCY_MODE=multi` the row-level
  policies enforce it. On a single-tenant install that is the install org, so a
  job written before the field existed behaves exactly as before. Declare
  `scope: { system: 'why' }` only for work on a table with **no** `orgId`: that
  scope is the audited platform bypass, the reason is logged on every entry,
  and a tenant-owned row created inside it lands with no org
  ([`scheduling.md` → App jobs](./.context/orchestration/scheduling.md#app-jobs--the-fork-seam-on-the-tick)).
- **A slow job never stacks up.** A job still running from an earlier tick is
  skipped, however long ago it became due — so a 5-minute job on a 1-minute
  interval does not accumulate concurrent runs.
- **A non-positive or `NaN` `intervalMs` is refused at registration**, loudly,
  rather than defaulted. A job silently running every tick is worse than a
  visible refusal.
- **Failures are contained.** Jobs run in parallel; one throwing is logged, its
  error folded into the tick's summary, and the others are unaffected. Whatever
  `run()` returns is folded into the tick's log line, so return a small count
  object rather than logging yourself.

**ESLint boundary rules + CI checks — `lib/app/eslint.config.mjs`.** To enforce
your tier's own import boundary (e.g. a `framework ↔ core` rule), add flat-config
blocks to `lib/app/eslint.config.mjs` (ships `export default []`) instead of
editing the root config. The root `eslint.config.mjs` spreads your array **last**
— after every Sunrise block — so a block of yours **wins for its own `files`**.
Two things to know: (1) a framework-tier fork spreads its
`lib/framework/eslint.config.mjs` first and keeps this leaf seam last; (2)
flat-config **`no-restricted-imports` replaces, it does not merge** — a block
that restricts imports for a glob must **restate the base `@/`-alias ban** for
that glob or relative-import enforcement silently drops there (see
[`.context/architecture/lint-toolchain.md`](./.context/architecture/lint-toolchain.md#app-boundary--libapp)
for the worked example). For **CI**, add an `app:ci-checks` script to
`package.json` (a boundary check, migration-hygiene lint, etc.) — Sunrise's
`lint` job already runs `npm run app:ci-checks --if-present`, so it executes with
**no `ci.yml` edit** (and no-ops in vanilla Sunrise, which ships no such script).

**Environment variables — `lib/app/env.ts`.** Declare your own server-side env
vars in `appEnvSchema`; the core validator merges them into the **same fail-fast
startup parse** as the platform vars, and exposes them typed on `env`:

```typescript
// lib/app/env.ts — yours to edit (don't touch the closed schema in lib/env.ts)
import { z } from 'zod';

export const appEnvSchema = z.object({
  STRIPE_SECRET_KEY: z.string().min(1),
});
```

A missing/invalid app var aborts boot like a missing `DATABASE_URL` would. Scope is
server-side only — for client values use a `NEXT_PUBLIC_*` var read via `process.env`.
Full guide: [`.context/environment/overview.md`](./.context/environment/overview.md#app-defined-variables-forks).

**Rate-limit tiers & rules — `lib/app/rate-limit.ts`.** Give your own `/api/v1/**`
paths a custom section cap. Fill in the auto-wired `registerAppRateLimits()`:

```typescript
// lib/app/rate-limit.ts — called once by the rate-limit middleware at load
import { createRateLimiter, registerRateLimitTier } from '@/lib/security/rate-limit';
import { registerRateLimitRule } from '@/lib/security/rate-limit-policy';
import { SECURITY_CONSTANTS } from '@/lib/security/constants';

export function registerAppRateLimits(): void {
  registerRateLimitTier(
    'billing',
    createRateLimiter({
      interval: SECURITY_CONSTANTS.RATE_LIMIT.DEFAULT_INTERVAL,
      maxRequests: 40,
      uniqueTokenPerInterval: SECURITY_CONSTANTS.RATE_LIMIT.MAX_UNIQUE_TOKENS,
    })
  );
  registerRateLimitRule({ match: /^\/api\/v1\/billing\//, tier: 'billing', key: 'session-user' });
}
```

App rules are spliced in after every built-in Sunrise rule and before the
`/api/v1/` catch-all, so they govern your namespace only. Registration **throws**
if a rule could match a Sunrise-protected surface (`/api/v1/admin/**`,
`/api/auth/**`, `/api/v1/auth/**`, `/api/v1/mcp/**`) or if a tier name collides with
a built-in — you can't accidentally loosen the auth/admin caps, and the failure
aborts boot rather than passing silently. The section tiers and per-flow caps are
also env-tunable via `RATE_LIMIT_*` overrides. Full reference:
[`.context/security/rate-limiting.md`](./.context/security/rate-limiting.md#app--fork-extension).

> Most apps never need a custom tier — every new `/api/v1/**` route already inherits
> the 100/min `api` cap automatically. Reach for this only when a route needs a
> genuinely different cap or keying.

**Protected route prefixes — `lib/app/protected-routes.ts`.** When your fork adds
a new authenticated top-level section (its own route group under a fresh path,
e.g. `/projects`), list the prefix here to get the cheap edge redirect-to-login
for signed-out visitors — without editing `proxy.ts`:

```typescript
// lib/app/protected-routes.ts — yours to edit (ships empty)
export const appProtectedRoutes: string[] = ['/projects'];
```

The proxy **merges** these with the core prefixes (`/dashboard`, `/settings`,
`/profile`) — the model is _append_, not replacement. This is only the
"is-logged-in-at-all" edge gate; per-resource ownership/membership checks stay in
the `withAuth` / `withAdminAuth` guards. Malformed entries (anything not starting
with `/`, including an empty string that would otherwise match every path) are
dropped, so a typo can't lock the whole app behind the login redirect. Matching
is by whole path segment: `/projects` covers `/projects` and `/projects/…`, not
a public `/projectsroadmap` beside it.

**Credential path segments — `lib/app/credential-paths.ts`.** When a route
puts a credential in its path (a share, invite, join or room code, where holding
the URL is the access), declare its pattern here so the code never reaches a log
line, an error report or your analytics provider:

```typescript
// lib/app/credential-paths.ts — yours to edit (ships empty)
export const appCredentialPaths: readonly string[] = ['/possibilities/[publicRef]', '/m/[joinRef]'];
```

Every logged, reported or analytics path goes through `collapseDynamicSegments()`
(`lib/logging/redact-path.ts`). On its own it guesses from shape and leaves
anything under 20 characters, so an 8-character room code would be logged on
every request. A declared segment becomes `[param]` whatever its length. Write
the pattern the way the route's folders are named: `[name]` for one segment,
`[...name]` or `[[...name]]` for every segment from there on, with a literal
first segment, leaving out route groups `(name)` and slots `@name`, which are
not in the URL. A pattern covers the paths below it and matches further into a
path (behind a `basePath` or a locale prefix). A malformed entry is skipped and
`tests/unit/lib/logging/redact-path.test.ts` fails, naming it.

**Agent capabilities — `lib/app/capabilities.ts`.** Fill in the auto-wired
`initAppCapabilities()` with `registerAppCapability(new YourTool())` calls (your
tools extend `BaseCapability`). The capability registry runs it once before the
first agent dispatch. See
[`.context/orchestration/capabilities.md`](./.context/orchestration/capabilities.md).

**Prompt-context loaders — `lib/app/context-contributors.ts`.** Fill in the
auto-wired `initAppContextContributors()` with
`registerContextContributor(type, loader)` calls to inject your own
`LOCKED CONTEXT` block per chat turn for a given `contextType`, without editing
the core `buildContext` switch. The chat context builder runs it once before its
first lookup; built-in types (e.g. `pattern`) take precedence. See
[`.context/orchestration/chat.md`](./.context/orchestration/chat.md).

**Knowledge access contributors — `lib/app/knowledge-access-contributors.ts`.**
To widen a **restricted** agent's searchable document set from a relationship
your layer owns (module membership, team ACL, per-tenant grant), fill in the
auto-wired `initAppKnowledgeAccessContributors()` with
`registerAgentAccessContributor(key, contributor)` calls. Your contributor
`(agentId) => Promise<{ documentIds?, tagIds? }>` is composed **live** at resolve
time and its docs/tags are **unioned** into the agent's set (contributed `tagIds`
expand to their documents like a tag grant) — so you never materialise derived
grants onto the per-agent pivot (which has no provenance column, making any
copy-down scheme clobber-or-leak). Rules: it runs **only** for `restricted`
agents (a `full` agent is untouched) and can only **widen** access; a contributor
that throws is logged and ignored; and when the data it reads changes you must
call `invalidateAgentAccess(agentId)` for the affected agents (the same contract
direct grants follow) so the cached decision re-composes. See
[`.context/orchestration/knowledge.md`](./.context/orchestration/knowledge.md).

**Admin sidebar sections — `lib/app/admin-nav.ts`.** Fill in the auto-wired
`initAppNav()` with `registerNavSection({ … })` calls; the admin sidebar renders
your sections after the core ones. Keep this file client-safe (registrar + icon
imports only — no server code). Use a `title` distinct from the core sections.
To render your own brand lockup as the section header instead of the default
uppercase label, pass `titleNode` (any `ReactNode`); `title` stays required and
remains the React key, the registry's dedupe key, and the heading's accessible
name, so a wordmark image can't cost you the label. An item is shown to platform admins
only unless it carries `tier: 'org'`, which also shows it to an org OWNER/ADMIN
at `multi`, or one of your named tiers, which also shows it to that tier's
holders (see named tiers below). Mark it only when the page and the routes behind it are org-tier
too (see [Authorization → Admin tiers](./.context/auth/authorization.md#admin-tiers)).

**Regrouping the sidebar — `registerNavArrangement()`.** Sections only add
after core's four. To group the sidebar by job instead, core's pages included,
set one arrangement from the same `initAppNav()`:

```ts
// lib/app/admin-nav.ts
import { registerNavArrangement } from '@/lib/admin-nav/registry';

export function initAppNav(): void {
  registerNavArrangement({
    groups: [
      {
        title: 'Your organisation',
        hrefs: ['/admin/members', '/admin/team', '/admin/support-access'],
      },
      {
        title: 'AI settings',
        subgroups: [{ label: 'Agents', hrefs: ['/admin/orchestration/agents'] }],
      },
      { title: 'Platform', audience: 'staff', hrefs: ['/admin/users', '/admin/orgs'] },
    ],
  });
}
```

Each group names its pages by `href`, core's or your own, in the order drawn;
`subgroups` fold as core's do, and `titleNode` works as on a section. The
groups are drawn first, in order, after any `pinned` pages (below). The
arrangement **moves pages; it never decides who sees them**: the sidebar's
viewer, mode, capability and lock rules run first, and the arrangement places
only what they left. So:

- a page the viewer may not open is skipped, and a group left empty is not drawn;
- `audience: 'staff'` draws a group for a platform viewer only. For anyone else
  the pages in it that they may open still show, in their own sections;
- **nothing is dropped unless you name it**: every page you neither place nor
  omit stays in its own section, after your groups. A page a later Sunrise
  release adds still shows after the sync that brings it, and you place it
  when you choose;
- a page named twice is drawn where it is first named.

**Leaving a core page out — `omit`.** When your app replaces a core page with
its own (an Organisation page that does the job of Options, AI keys and
Support access, say), name the core page's `href` in `omit` beside `groups`:

```ts
registerNavArrangement({
  groups: [{ title: 'Your organisation', hrefs: ['/admin/organisation', '/admin/people'] }],
  omit: ['/admin/members', '/admin/support-access'],
});
```

An omitted page is drawn nowhere in the sidebar, even where a group names it,
and Go to does not offer it. Only the nav item goes: the page and its routes
still open from a bookmark or a link, for whoever could open them before. To
close a page, use the access seams, not this. Omitting is by name only, so a
page a later release adds still shows until you place or omit it.

`omit` takes any item's `href`, yours or a framework's as well as core's.
Hrefs match exactly: an entry with a typo or a trailing slash, or naming a page
a later release renamed, hides nothing, and the page reappears beside your
replacement. Check after each sync. An omitted page with a count badge
(Approvals, Executions, Subdomains) loses that badge too, so give your
replacement page its own.

**A page above every group — `pinned`.** To put a page on its own at the very
top of the sidebar, with no heading over it (your app's Home, say), name it in
`pinned`:

```ts
registerNavArrangement({
  pinned: ['/admin/home'],
  groups: [{ title: 'Your team', hrefs: ['/admin/members', '/admin/people'] }],
});
```

Pinned pages are drawn before your first group, in the order you list them,
in the collapsed rail, the phone menu and Go to as well. They follow the same
rules as a page a group places: one the viewer may not open is skipped, one
also in `omit` is drawn nowhere, and a pinned page is not drawn again by a
group or left in its own section.

Setting it again replaces it. With nothing set the sidebar is as it was. A
group titled like a section that still has pages (one of core's four, or one
you registered) takes those pages after its own, so each title is drawn once.
Subgroups remember being opened by label, so give each a label of its own.

**The way back — `registerNavBackLabel()`.** The foot of the admin sidebar
links back to the auth landing, as "Back to Dashboard" or your landing's own
label. To say something else for some viewers, or to leave the link out where
your app's home is inside the admin, set one label from `initAppNav()`:

```ts
import { registerNavBackLabel } from '@/lib/admin-nav/registry';

registerNavBackLabel(({ platform, multiTenant }) => (multiTenant && !platform ? false : null));
```

The function gets the viewer (`platform`: a platform admin; `multiTenant`: the
install runs `TENANCY_MODE=multi`) and returns a string to name the
destination ("Back to {destination}"), `null` for the platform's own name, or
`false` for no link at all, expanded, collapsed and on a phone. It never
changes where the link goes. Setting it again replaces it; with none set the
link is as it was.

A string is drawn as you return it, inside the translated "Back to …", so
return it in the viewer's language. The label covers the sidebar's foot only:
the Home crumb at the start of the admin header and the button on the admin
error page still lead to the auth landing under its own name.

**Admin breadcrumb labels — `lib/app/admin-breadcrumbs.ts`.** The admin
breadcrumb is built from the URL. Name your own segments in `appSegmentLabels`;
an entry also renames a core segment. A segment nobody names is title-cased
(`some-section` → `Some Section`); one with a digit in it, almost always a
record id, is left as typed. Either way the page title then falls back to
"Admin" rather than show a guess. A page names a record id in its own URL with
`<BreadcrumbLabel>` from `components/admin/breadcrumb-context.tsx`:

```tsx
// lib/app/admin-breadcrumbs.ts — yours to edit (ships empty)
export const appSegmentLabels: Readonly<Record<string, string>> = {
  'settings-profiles': 'Settings library',
};

// app/admin/widgets/[id]/page.tsx — a client child of the page
<BreadcrumbLabel segment={widget.id} label={widget.name} />;
```

The order is: what the page registered, then this map, then core's labels, then
the title-cased segment. The header also has an empty `#admin-header-slot`
beside the user actions; a page can render into it with `createPortal`, for a
brand mark or page actions. Look the node up after mount (in an effect), not
during render: it does not exist on the server or before the header commits.
Use one `<BreadcrumbLabel>` per segment where you can: with two (a layout's
and a page's), the most recently registered wins, and on first mount that is
the layout's, since React runs a child's effects first.

**Config health — `lib/app/config-health.ts`.** A platform admin sees a card on
the admin overview listing settings that are missing, and a banner on every
admin page while a critical one is. Sunrise checks the LLM provider key, email
and a pooled database on serverless. Add the settings your own app needs to
`appConfigHealthChecks`; each check's `detect()` returns whether the setting is
present, never its value. Fields and an example:
[`.context/admin/config-health.md`](./.context/admin/config-health.md).

**Org-tier admin pages — `lib/app/admin-tier.ts`.** Every admin page is the
platform admins' alone unless it is listed as org-tier. Core lists its own in
`ORG_TIER_ADMIN_PAGES`; list yours in the auto-wired
`initAppOrgTierAdminPages()`:

```ts
// lib/app/admin-tier.ts — yours to edit (ships empty)
import { registerOrgTierAdminPage } from '@/lib/auth/admin-tier';

export function initAppOrgTierAdminPages(): void {
  registerOrgTierAdminPage('/admin/reports');
  registerOrgTierAdminPage('/admin/reports/[id]');
}
```

A pattern is the page's path under `app/`: literal segments and `[x]` dynamic
ones, nothing else (no route group, catch-all or trailing slash). It covers
that one page, not the pages below it. Your pages go in a section of your own:
the registrar throws on a pattern whose first segment is dynamic
(`/admin/[slug]` would name every admin page) or is one of core's sections
(`CORE_ADMIN_SECTIONS` — `orchestration`, `users` and the rest), so your list
can never open a core page. Opening a page takes three declarations, each in
your own files: the page here, its routes with
`withAdminAuth(handler, { tier: 'org', ownership })`, and its nav item with
`tier: 'org'` in `lib/app/admin-nav.ts`.
`tests/unit/scripts/ci/admin-tier-roster.test.ts` fails if a listed page does
not exist, if a listed `[x]` pattern also names a literal page beside it that
is not listed, if an org-tier nav item points at an unlisted page, or if this
function threw. It runs on the server only — the admin layout runs it and
hands the list to the browser-side tier gate — and if it throws, none of its
pages open.

**Keeping core's orchestration platform-only.** Core opens its orchestration
sections (agents, workflows, knowledge, conversations, the dashboard, costs and
the rest) to an org OWNER/ADMIN at `multi`. If your customers are clients of a
finished product and the orchestration layer is yours, not theirs, close it in
the same init:

```ts
// lib/app/admin-tier.ts
import { closeCoreOrgTierSection, registerOrgTierAdminPage } from '@/lib/auth/admin-tier';

export function initAppOrgTierAdminPages(): void {
  registerOrgTierAdminPage('/admin/leads');
  closeCoreOrgTierSection('orchestration');
}
```

The section's pages, nav items and admin API routes then admit platform admins
only, as an undeclared surface does. Members and Support access stay open to
org admins. A platform admin's console is unchanged. With no
`appOrgAdminLandingRoute`, `/admin` sends an org admin to Members. If the init
throws, nothing is closed.

**A narrower audience: named tiers.** Org roles stop at OWNER / ADMIN /
MEMBER. When people who are not the org's admins need a few of its pages, such
as an agency's designers working in a client's org, register a named tier in
the same init. Say who holds it, then declare it on those pages:

```ts
// lib/app/admin-tier.ts
import { registerAdminTier, registerOrgTierAdminPage } from '@/lib/auth/admin-tier';

export function initAppOrgTierAdminPages(): void {
  registerAdminTier('page_designs', {
    // Answer for viewer.orgId, from your own rows. Import the lookup inside
    // holds(): the policy imports this file, so a static import that reaches
    // the guards or the policy is an import cycle.
    holds: async (viewer) => {
      const { agencyHoldsArea } = await import('@/lib/app/agency-access');
      return agencyHoldsArea(viewer.orgId, viewer.userId, 'page_designs');
    },
    // Optional: where /admin sends a holder. Defaults to the tier's first
    // page with no [x] segment.
    landing: '/admin/designs',
  });
  registerOrgTierAdminPage('/admin/designs', { tier: 'page_designs' });
  registerOrgTierAdminPage('/admin/designs/[id]', { tier: 'page_designs' });
}
```

Declare the same tier on the routes those pages call,
`withAdminAuth(handler, { tier: 'page_designs', ownership })`, listed in
`lib/app/admin-tier-routes.ts` like any other. Declare it on their nav items
too, with `tier: 'page_designs'`. The org's OWNER/ADMIN open a named-tier page
as they open an `'org'` one, so moving a page from `'org'` to a named tier
only adds people. A holder opens their tier's pages and routes and nothing
else: no `'org'` surface, no platform surface, no other tier's. Register the
tier before its pages. The registrar throws on `'org'`, on `'platform'`, on a
page whose tier is not registered, and on a page already listed for another
tier. A tier nobody registered admits nobody. See
[Authorization → Admin tiers](./.context/auth/authorization.md#admin-tiers).

**A page every admin viewer opens.** Some pages belong to everyone who can
open the admin at all: a Home inside the admin, say, that a platform admin, an
org's OWNER/ADMIN and every named-tier holder all start from. An `'org'` page
is closed to a named-tier holder and a named-tier page belongs to one tier, so
list such a page in the same init instead:

```ts
// lib/app/admin-tier.ts
import { registerEveryViewerAdminPage } from '@/lib/auth/admin-tier';

export function initAppOrgTierAdminPages(): void {
  registerEveryViewerAdminPage('/admin/home');
}
```

It joins core's `/admin/access` in that class. **Only a page whose read answers
each viewer for themselves belongs here**: every tier holder opens it, so it
may show nothing one tier may see and another may not, unless the routes behind
it narrow that to the caller. It opens the page only; each route it calls still
declares its own tier. The registrar refuses what `registerOrgTierAdminPage()`
refuses, and a pattern already listed for a tier (a page is in one class). An
org MEMBER with no tier is still turned away. The roster test fails on a listed
page with no file behind it. An org admin may land on it
(`appOrgAdminLandingRoute`, below), and so may a named tier's holders (its
`landing`). Its nav item needs no `tier`: the sidebar shows it to everyone
admitted to some tier, as it does Roles and access. With nothing listed the
console is unchanged.

**Org-tier admin routes — `lib/app/admin-tier-routes.ts`.** A route opens to
an org admin at its call site, `withAdminAuth(handler, { tier: 'org',
ownership })`, and the roster test fails until it is listed. List yours here,
not in core's `ORG_TIER_ADMIN_ROUTES`:

```ts
// lib/app/admin-tier-routes.ts — yours to edit (ships empty)
export const APP_ORG_TIER_ADMIN_ROUTES: readonly string[] = [
  'app/api/v1/app/reports/route.ts#GET',
  'app/api/v1/app/reports/_lib/read-route.ts#withReportsRead',
];
```

Each entry is the file's path from the repo root, `#`, then the HTTP method,
or the name of a wrapper that bakes the tier in (list the wrapper, not each
route that uses it). Nothing reads the list at runtime; it is how the opening
shows in your diff. The roster test fails if a listed entry does not declare
`tier: 'org'` or a registered named tier, if one that declares it is listed
nowhere, or if it has no `ownership`.

**Where an org admin lands — `lib/app/admin-landing.ts`.** `/admin` sends an
org OWNER/ADMIN to the orchestration dashboard. Point it elsewhere with
`appOrgAdminLandingRoute = '/admin/reports'`. The page must be one they may
open: a literal path under `/admin/` that core or `lib/app/admin-tier.ts`
lists as org-tier or open to every admin viewer, word for word (not one row of
an `[x]` page). Otherwise `/admin` logs an error and uses the default, and
the roster test fails. A platform admin still lands on the overview.

**API-key scopes — `lib/app/api-key-scopes.ts`.** `AiApiKey.scopes` is a
`String[]` in the schema, but the two places that decided what may go in it were
closed lists in platform files. A fork could _check_ a scope of its own; no user
could ever _create_ one to check — so least privilege was unavailable
downstream, and the workaround was always a credential wider than the job:

```ts
// lib/app/api-key-scopes.ts — yours to edit (ships empty)
export const APP_API_KEY_SCOPES: readonly string[] = ['capture'];

// app/api/v1/app/capture/route.ts — the other half
export const POST = withAuth(handler, { scope: 'capture' });
```

**Both halves, or neither.** A key holding only your scopes is refused by every
`withAuth` route that declares no `scope`, Sunrise's and yours, so it reaches
nothing until a route names its scope. Mint it with your scope alone: a key that
also holds a core scope such as `chat` still reaches every route that declares
none, as its owner. The `scope` option applies **only** to API-key callers — a
browser session is the full user, and gating it on a scope would lock a person
out of their own page. `admin` satisfies every scope, and still requires an
ADMIN user to mint.

`scope` is opt-in per route, and no core route sets it yet: adding a requirement
to a shipped endpoint would revoke access from keys that work today. Set it on
your own routes.

Names are lower snake_case, must not collide with a core scope (`chat`,
`analytics`, `knowledge`, `webhook`, `admin`), and a malformed or colliding
entry is dropped with a logged error rather than widening what can be minted —
this list is the allowlist `POST /api/v1/user/api-keys` issues against. That
endpoint's `GET` returns `availableScopes`, so your key UI does not have to
restate the list. See
[`.context/orchestration/api-keys.md`](./.context/orchestration/api-keys.md).

**Your own strings and languages — `lib/app/messages.ts`.** Write your
screens' text through the catalogue from the first screen (`.context/ui/i18n.md`).
Sunrise ships `en` and the pseudo-locale `en-XA`; a real language comes from you.
Fill the auto-wired `initAppMessages()`:

```typescript
// lib/app/messages.ts — yours to edit
import appEn from '@/lib/app/messages/en.json'; // { "app": { "client": { "title": "Clients" } } }
import appFr from '@/lib/app/messages/fr.json'; // { "app": { "client": { "title": "Clients" } } }
import platformFr from '@/lib/app/messages/platform-fr.json'; // { "common": { "save": "Enregistrer", … } }
import {
  overridePlatformMessages,
  registerAppLocale,
  registerAppMessages,
} from '@/lib/i18n/registry';

export type AppMessages = typeof appEn; // makes t('app.client.title') type-check

export function initAppMessages(): void {
  registerAppMessages('en', appEn); // your strings, under "app"
  registerAppLocale('fr', platformFr); // a new language, with the platform's strings in it
  registerAppMessages('fr', appFr); // your strings in it
  overridePlatformMessages('en', { common: { save: 'Save changes' } }); // replace one
}
```

The JSON files can live anywhere you keep your own modules; a folder under
`lib/app/`, as here, must be added to `appOwnModules` in `lib/app/own-modules.ts`
(`'lib/app/messages/'`), or the seam-coverage guards fail on it.
Your strings go under the `app` namespace (`framework` for a framework tier),
which Sunrise never ships, so an upgrade cannot collide with them. A registered
locale is choosable at once, by a user, an org or a visitor. A key a locale
lacks shows in English and the log lists it once; a platform key that no
longer exists is dropped with a warning, so an upgrade that retires a string
does not break your translation. If the init throws, none of it applies and
every screen shows the platform catalogue.

**Account sections — `lib/app/account-sections.ts`.** The authenticated account
surface (`/profile`, `/settings`) is the one place a fork commonly needs to add
something of its own — an account connection, a billing panel, an integrations
list — and it had no extension point, so the only way in was editing a
Sunrise-owned page and taking a conflict on every sync. Fill in the auto-wired
`initAppAccountSections()` with `registerAccountSection({ … })` calls:

```ts
// lib/app/account-sections.ts — yours to edit (ships empty)
import { registerAccountSection } from '@/lib/account-sections/registry';
import { GitHubConnectSection } from '@/components/app/account/github-connect';

export function initAppAccountSections(): void {
  registerAccountSection({
    id: 'github-connect', // dedupe + React key
    surfaces: ['profile', 'settings'], // the default; narrow it if you need to
    order: 10, // ascending; equal values keep registration order
    Component: GitHubConnectSection, // receives { userId }
  });
}
```

Your component lives in `components/app/**`, not in `lib/app/` — the `lib/app/**`
boundary forbids runtime framework imports, so this file holds the registration
and the import, never the JSX. The section renders at the **foot of the page**,
below the profile cards or below the settings tabs; it is deliberately not a
fifth tab, because the tab list is a fixed four-column grid and a fork's section
is not always tab-shaped. If you want the account surface in your own shell
entirely, take a route group instead — see
[§ When a surface needs a different frame](#when-a-surface-needs-a-different-frame--give-it-a-route-group).

Empty registry renders nothing, so vanilla Sunrise is visually unchanged, and a
throwing _registration_ degrades to no sections — including any made before the
throw, which are rolled back, so "no sections" is literally true rather than
approximately. **Render is a different
matter**: a section that throws while rendering fails the page, which falls to
`app/(protected)/error.tsx` — the user is still off the page they came to change
a password on. There is no per-section boundary, because a React error boundary
is a client component and cannot catch a throw inside an async server section,
so it would guard some and not others. Handle failure inside your section.

**Admin banners — `lib/app/admin-banners.ts`.** A strip across the top of
every admin page, for something everyone in the console needs to see: a trial
ending, a payment overdue, an org that is read-only during a migration. List
yours in `appAdminBanners`, which ships empty:

```ts
// lib/app/admin-banners.ts — yours to edit (ships empty)
import type { AdminBanner } from '@/lib/admin-banners/types';
import { renderTrialBanner } from '@/components/app/admin/trial-banner';

export const appAdminBanners: readonly AdminBanner[] = [
  { id: 'trial', render: renderTrialBanner }, // id: React key, and named in the log
];
```

```tsx
// components/app/admin/trial-banner.tsx
export async function renderTrialBanner() {
  const trial = await loadTrialForActingOrg(); // your read; may throw
  if (!trial) return null; // nothing to say: no strip
  return <TrialStrip endsAt={trial.endsAt} />; // only draws what it is given
}
```

The banners draw under the admin header, above Sunrise's config-health and
in-flight strips, in list order. The admin layout calls every `render()` at
once on each full page load, after it has decided the viewer may see the page,
so a slow banner costs the page its own time rather than the sum. `render()`
takes no arguments: read the session or the acting org yourself, and return
`null` when this viewer should see nothing.

**A `render()` that throws or rejects is caught**, logged with its `id`, and
left out; the page and the other banners still render. Only that call is
caught. An async component you return from it that throws while rendering is
outside the catch and fails the page, the same limit account sections have
above, so do the reads in `render()` and return elements that only draw. Like
Sunrise's own strips, a banner is as fresh as the last full load: Next.js does
not re-render a layout on in-app navigation.

**Evaluation graders — `lib/app/evaluations.ts`.** Fill in the auto-wired
`initAppGraders()` with `registerGrader(yourGrader)` calls; the grader registry
runs it once before its first lookup, which covers the batch worker, the
run-creation validator and the metric picker alike. Import `registerGrader` from
`@/lib/orchestration/evaluations/graders/registry` rather than the barrel — the
barrel's job is to side-effect-import every core grader.

Reach for this when the metric is **deterministic**. `judge_agent` is the right
answer for a model grader (a new metric is a new agent, no code), but an LLM
judging set equality adds its own variance to the number you are reading a
regression out of, and costs money per case for arithmetic.

Re-registering a slug replaces the previous entry, so an app grader _can_
replace a built-in. That is deliberate — it is how a mock gets swapped in — but
it is logged at warn, because a silently replaced `exact_match` changes every
score an admin reads without changing anything they can see. See
[`.context/orchestration/evaluations.md`](./.context/orchestration/evaluations.md).

**Models your app names itself — `lib/app/model-pins.ts`.** When a vendor
retires a model, a platform admin moves everything that uses it to a
replacement on the same provider (§136). Sunrise finds its own agents,
workflows and settings, but not a model your app names in its own code or
tables. Fill the empty `initAppModelPins()` to report those, to stop a move
your app is not ready for if it must vet a replacement first, and to move your
pins with the move:

```typescript
// lib/app/model-pins.ts — yours to edit
import {
  registerModelMoveCheck,
  registerModelPinMover,
  registerModelPinReporter,
} from '@/lib/orchestration/model-lifecycle/app-pins';

export function initAppModelPins(): void {
  // Asked once per org, inside that org's scope: read your tables as usual.
  registerModelPinReporter(async ({ model }) => {
    const panels = await panelsJudgedBy(model.providerSlug, model.modelId);
    return panels.map((p) => ({ label: `Panel: ${p.name}`, where: 'Panels › Judge' }));
  });
  // Asked at each preview and again before the move; a refusal writes
  // nothing. Look up work done ahead of time rather than run it here.
  registerModelMoveCheck(async ({ replacement, pins }) =>
    pins.length === 0 || (await panelsPassedOn(replacement))
      ? { allow: true }
      : { allow: false, reason: `${replacement.name} has not passed the panel evaluations` }
  );
  // Asked once per org the move enters, in that org's transaction: write
  // through `tx`, so your pins move with its agents and workflows or not at all.
  // At `multi` scope every query by `orgId` (row isolation may not be on
  // yet); at `single` the one org holds every row, `NULL`-org ones included.
  registerModelPinMover(async ({ model, replacement, orgId, tx }) => {
    const panels = await repointPanelJudges(tx, orgId, model, replacement);
    return { moved: panels.map((p) => ({ label: `Panel: ${p.name}`, where: 'Panels › Judge' })) };
  });
}
```

Your pins appear on the model's page (yours named, other orgs' counted), block
its delete, count towards config health's retiring-model warnings, and show per
org in the move's preview. Sunrise never writes them itself. Register a mover
to move them inside the move, or move them yourself once the move is done.
Report a pin set in code, the same for every org, from the
install org only (`orgId === INSTALL_ORG_ID`), or it is counted once per org.

The check is asked at each preview (`phase: 'preview'`, every time the admin
picks a replacement) and again at the move (`phase: 'move'`), before any org's
own key is tested or anything is written, and its reason is shown to the admin.
So answer from what your app already knows: run slow or billed evaluations
ahead of time, and look their result up here. The move's request has 300
seconds in all, the check included. It
**fails closed**: a check that throws, runs past two minutes
(`APP_MODEL_MOVE_CHECK_TIMEOUT_MS`) or answers anything else refuses the move,
and so does this init throwing (rolled back, so nothing it registered is kept),
or a reporter failing while a check is registered. A reporter failing on its own
marks the app's uses as unreadable, refuses the model's delete (which cannot
be undone), and leaves config health's retiring-model checks unable to run
rather than guess. Honour the reporter's `signal`: one that runs on after its
timeout holds a database connection. Every org is asked, suspended ones too.
Each org's report has 10 seconds
(`APP_MODEL_PIN_REPORT_TIMEOUT_MS`), and one report over every org 20 seconds
in all (`APP_MODEL_PIN_REPORT_BUDGET_MS`): orgs not asked by then count as
failed.

The mover (t-1088) is asked `{ model, replacement, orgId, tx, signal }` in each
org the move enters, one with none of Sunrise's uses included, after the move
has taken erasure's locks and before it writes any row. It answers
`{ moved, left? }` (`left` items carry a `reason`). Write through `tx`, and if
your rows name a person, take their lock with `lockSubjects()`
(`lib/privacy/erased-subjects.ts`) before your first write. It also **fails
closed**: a mover that throws, runs past 30 seconds
(`APP_MODEL_PIN_MOVE_TIMEOUT_MS`) or answers anything else rolls its org back,
Sunrise's writes there included, and the move reports that org failed and goes
on. An org skipped because its own key cannot reach the replacement is not
offered to the mover, and nor is a suspended org. An org with none of
Sunrise's uses is entered only when your reporter counted pins there, or
there is no reporter to ask, so register one. At `multi` scope your queries by
`orgId` yourself; at `single` match every row, `NULL`-org ones included. Answer
the rows you actually changed. A mover does not stand in for the check: if your check
refuses while pins remain, let it allow the pins your mover will move. See
[`.context/orchestration/llm-providers.md`](./.context/orchestration/llm-providers.md#an-apps-own-model-pins-136-t-1067).

**App-owned MCP resources — `lib/app/mcp-resources.ts`.** MCP _tools_ already had
a seam (`lib/app/capabilities.ts`); _resources_ did not, so a read path a host
could preload had to ship as a tool call instead. Fill in the auto-wired
`initAppMcpResources()` with `registerMcpResourceHandler({ resourceType,
uriScheme, handler })` calls:

```ts
// lib/app/mcp-resources.ts — yours to edit (ships empty)
import { registerMcpResourceHandler } from '@/lib/orchestration/mcp/resource-registry';
import { handleProjectPlan } from '@/lib/app/mcp/project-plan';

export function initAppMcpResources(): void {
  registerMcpResourceHandler({
    resourceType: 'project_plan',
    uriScheme: 'hub', // → hub://projects/{id}/plan
    handler: handleProjectPlan,
  });
}
```

Then create the `McpExposedResource` row (a seed, or
`POST /api/v1/admin/orchestration/mcp/resources`). Four rules worth knowing
before you do:

- **`uriScheme` is required, not defaulted.** A fork resource that silently
  inherited `sunrise://` would advertise the starter's identity to every MCP
  client that lists it. Pass `'sunrise'` deliberately if that is what you want.
- **The `uriScheme` binds to the `resourceType`, and the pair is enforced.**
  Creating `sunrise://projects/x/plan` under a `project_plan` registered as
  `hub` is a 400, and so is the inverse. Checking "is this scheme allowed" and
  "does this type dispatch" independently would let a fork's resource list
  itself to every MCP client under the platform's own scheme, which is the whole
  reason `uriScheme` is required.
- **You cannot shadow a built-in `resourceType`.** Sunrise seeds rows for its own
  types and `resourceType` is the only thing tying a row to its handler, so an
  override would change what `sunrise://agents` returns to an external client.
  The registration is refused and logged.
- **The row is validated against what can actually dispatch.** Creating a
  resource whose type has no registered handler is a 400, rather than a row that
  returns `null` and logs "no handler for type" the first time a client reads it.

The admin create form's type dropdown still lists core types only — an app type
goes in through a seed or the API. See
[`.context/orchestration/mcp.md`](./.context/orchestration/mcp.md).

**Third-party hosts — `lib/app/csp.ts`.** `frame-src`, `script-src`,
`connect-src` and `media-src` are fixed in the platform CSP. If your app embeds a
third-party iframe (an onboarding video), loads a vendor's script (a bot check),
calls a service from the browser, or plays externally hosted audio or video, list
the hosts in `appFrameSrc`, `appScriptSrc`, `appConnectSrc` or `appMediaSrc`
rather than editing `lib/security/headers.ts`; the platform folds them into the
global CSP and into `getCSPConfig()`. Only exact `https://` origins are accepted
(a left-most wildcard and a port are fine) — anything else is dropped and logged
at warn, because these values are spliced into a response header, and
`appScriptSrc` takes no wildcard. Keep each list exactly as broad as the feature: build iframe `src`s only on listed hosts from a
**validated id**, never from an admin's raw input, and name a vendor's exact
script host, since a listed script host runs code with your app's privileges.
See
[`.context/security/overview.md`](./.context/security/overview.md#third-party-hosts--the-libappcspts-seam).

**Pages other sites may frame — `lib/app/frameable-paths.json` and
`lib/app/frame-ancestors.ts`.** Every response refuses framing. To let a
customer's own site embed one family of your pages (an embeddable form, a
booking widget), list those pages' path prefixes (`"/embed/"`) in
`frameable-paths.json`, and return the sites allowed to frame each request from
`resolveAppFrameAncestors(request)`. The proxy asks the resolver only for paths
under a listed prefix, and `next.config.js` leaves those prefixes out of its
static `DENY`; a listed prefix frames nothing until the resolver names a site.
Return exact `https://` origins (no wildcard, no path) and cache any lookup — it
runs on every request under a listed prefix. A framed page on another site gets
no session cookie, so frame pages that work signed out. To answer per org, add a
second parameter, `context: ResolvedRequestOrg` (`{ orgId, hostKind }`, from
`lib/tenancy/host-routing.ts`), and read the org from it, never from the request's
headers. See
[`.context/security/overview.md`](./.context/security/overview.md#letting-named-sites-frame-a-page--the-frame-ancestors-seam).

**Database drift probes — `lib/app/db-drift.ts`.** Register the Prisma-_unmodelled_
DB objects your app adds — hand-written FK constraints, custom indexes (GIN/HNSW),
CHECK constraints — so `npm run db:drift-check` (run in CI and by `/pre-pr`) probes
them alongside Sunrise's own. Prisma can't see these objects, so without a probe a
future `migrate dev` can silently `DROP` one and nothing notices. Fill in the
auto-wired `registerAppDriftProbes()` with `registerAppDriftProbe({ … })` calls
using the probe factories from `@/lib/db/drift-probes` (`indexExists`,
`tableConstraintExists`, `columnExists`). A model related to `User` or `Org` with a
Prisma `@relation` needs none, since Prisma models its FK. The usual case is a
model built before the zones with the plain-FK pattern in §5. Full reference:
[`.context/database/prisma-unmodelled-objects.md`](./.context/database/prisma-unmodelled-objects.md#forks-registering-your-own-unmodelled-objects).

**Per-user scheduled runs — ownership lives in `scope`, not `userId`.** A
schedule-triggered run is **system-owned**: `processDueSchedules` writes
`userId: null` on the `AiWorkflowExecution` and passes `null` into the engine, so
`CapabilityContext.userId` is `null` for every scheduled run. That is deliberate
and should not be worked around — `AiWorkflowExecution.userId` is
`onDelete: Cascade`, so naming the operator meant erasing one person destroyed
the organisation's whole scheduled-run history, and a subject-access export
handed them rows that were never theirs.

But `AiWorkflowSchedule` is also the natural home for **one row per user** — a
per-person briefing or digest at that person's local time — and for those,
`createdBy` was not attribution, it was ownership. **`scope` is where that
ownership now lives.** Set `AiWorkflowSchedule.scope` (a `Json?` carrier,
e.g. `{ userId }` or `{ projectId }`) and the scheduler stamps it onto the
execution, from where it reaches `CapabilityContext.scope`:

```ts
await prisma.aiWorkflowSchedule.create({
  data: {
    workflowId,
    name: `Morning briefing — ${user.email}`,
    cronExpression: '15 3 * * *',
    scope: { userId: user.id },
  },
});

// …and in your capability, read ownership from scope, never from context.userId:
const ownerId = capabilityContext.scope?.userId;
```

**Why this is called out rather than left to be discovered.** The change that
made runs system-owned is silent in every way that normally catches something:
`CapabilityContext.userId` is typed `string | null`, so a tier reading it still
type-checks; unit tests mock the capability boundary, so they stay green on both
sides; and the failure is nocturnal — a scheduled briefing simply stops
arriving. One framework-tier fork had all four of its background workflows fail
at their first `tool_call` step after an upgrade, with a fully green suite. Forks
with per-user schedules inherit this for rows **already in the database**, so
audit existing `AiWorkflowSchedule` rows for a missing `scope` as part of the
upgrade rather than only new ones.

---

## 5. Database schema

**Modifying the schema:**

- Edit the schema in `prisma/schema/` — Sunrise's models are split into domain
  files there; **put your own app models in `prisma/schema/app.prisma`**, which
  Sunrise ships **empty** and never adds models to (the platform's own
  app-domain models live in `platform.prisma`). It is fork-reserved in the same
  way `lib/app/**` and `.context/app/` are, so your models there merge cleanly
  on every upstream sync
- Add/modify models as needed
- Create + apply a migration: `npm run db:migrate:dev` (dev) /
  `npm run db:migrate:deploy` (prod / CI)
- Update seed data under `prisma/seeds/` (see
  [`.context/database/seeding.md`](./.context/database/seeding.md))
- Regenerate the Prisma client: `npm run db:generate`

> `prisma db push` is intentionally not available as a script — it skips
> migration history and lets dev/prod diverge silently. Every schema change is
> a versioned, reviewable migration. See
> [`.context/database/migrations.md`](./.context/database/migrations.md).

### Relating your models to `Org` and `User`

Prisma relations are two-sided: a model of yours with an `org` relation (every
tenant-owned model needs one) or a `user` relation needs a back-relation line
on `Org` or `User`, which are core models. Both end with two zones for those
lines (#859):

```prisma
model Org {
  // …core's fields and back-relations…

  // ── Framework zone: back-relations to framework-tier models. Sunrise never edits below here. ──
  modules FrameworkModule[]        // a framework fork (e.g. Daybreak) writes here

  // ── App zone: back-relations to app-tier models. Sunrise never edits below here. ──
  widgets AppWidget[]              // a leaf app writes here

  @@map("org")
}
```

- **Write below your own tier's marker.** A leaf app writes in the app zone.
  `prisma format` does that for you, since it appends a missing back-relation at
  the end of the model. A framework fork writes in the framework zone by hand.
- **It is not a divergence.** Sunrise never edits below the first marker, so
  your lines and core's never touch, and a sync merges cleanly. Filling the zone
  needs no [ledger](#the-divergence-ledger) row.
- **Don't reword or move the markers.** They are the unchanged lines the
  merge relies on. `tests/unit/prisma/back-relation-zones.test.ts` fails on a
  core field or block attribute below a marker, a fork line outside its zone,
  a marker that changed, or a missing blank line before the `@@` attributes. The tier comes
  from the file the model is in, by the rule every schema guard shares
  (`scripts/ci/schema-files.ts`): Sunrise's own files are core; a file or
  folder directly in `prisma/schema` named `framework` or `framework-*` is
  the framework tier, with everything under it; any other file, at any depth,
  is the app tier. So `billing.prisma`, `app/widgets.prisma` and
  `app/framework-adapters/sync.prisma` are all your app's.
- **Adopting the zones** (a fork that carried a block in `Org` or `User` before
  them): the sync that brings them in conflicts once where your block sits. Keep
  both markers and move your block below your tier's marker. Then retire your
  ledger row for it. The test above names every line still in core's list.

**Adding user-related data — use a satellite table, don't edit `User`:**

Resist adding columns to the core `User` model. It's the most central, most
merge-prone platform model (better-auth and Sunrise both evolve it) — editing it
is exactly the fork-and-edit trap that turns every upstream merge into a fight.
Keep app-specific user data in **its own satellite table** in
`prisma/schema/app.prisma`, related to `User` with a Prisma `@relation`. Its
back-relation goes in `User`'s app zone, as above:

```prisma
// prisma/schema/app.prisma
model AppUserProfile {
  id     String @id @default(cuid())
  userId String @unique
  user   User   @relation(fields: [userId], references: [id], onDelete: Cascade) // personal data; SetNull (nullable FK) for retained config/audit
  // …your app fields…
}
```

The `onDelete` is checked by `tests/unit/prisma/user-relation-on-delete.test.ts`, which fails on a
`User` relation without `Cascade` (or `SetNull` on an optional one). Prisma writes and
keeps the foreign key, so there is nothing to add to the migration by hand.

**The plain-FK pattern still works.** Before the zones, adding a relation
meant editing `User`, so forks were told to use a plain `String` FK with no
`@relation` instead. Models already built that way need no change. A new one
should use the relation above. For an existing one, the plain FK and its
drift probe look like this:

```prisma
// prisma/schema/app.prisma
model AppUserProfile {
  id     String @id @default(cuid())
  userId String @unique // FK to User.id — no @relation
  // …your app fields…

  @@index([userId])
}
```

Because there is no Prisma `@relation`, you **must** add the foreign key — with
an explicit `ON DELETE` — by hand in the generated migration:

```sql
ALTER TABLE "AppUserProfile"
  ADD CONSTRAINT "AppUserProfile_userId_fkey"
  FOREIGN KEY ("userId") REFERENCES "user"("id") -- User is @@map("user")
  ON DELETE CASCADE; -- personal data; SET NULL (nullable FK) for retained config/audit
```

> ⚠️ **The `onDelete` guard (`tests/unit/prisma/user-relation-on-delete.test.ts`) does not catch a
> plain-scalar FK** — it only reads `@relation onDelete`, and your table has none. Skip the migration
> FK and `prisma.user.delete()` either orphans your rows (a silent GDPR retention
> violation) or throws `P2003` (erasure breaks for every user). For residual-PII
> scrub or external cleanup the cascade can't reach, register a hook from
> `initAppErasureHooks()` in `lib/app/erasure.ts`. Full pattern:
> [`.context/privacy/data-erasure.md`](./.context/privacy/data-erasure.md#app--fork-tables-relating-to-user).

That hand-written FK is a **Prisma-unmodelled object**: Prisma computes desired
state from the schema (which has no `@relation` for it), so a future `migrate dev`
will emit a `DROP` for it. **Register a drift probe so CI catches that** — and so
the FK's `ON DELETE` policy, which otherwise lives only in un-reviewed SQL, gets
asserted on every run:

```typescript
// lib/app/db-drift.ts — the auto-wired §4 seam
import { registerAppDriftProbe, tableConstraintExists } from '@/lib/db/drift-probes';

export function registerAppDriftProbes(): void {
  registerAppDriftProbe({
    name: 'AppUserProfile_userId_fkey (hand-written FK → User)',
    kind: 'FK constraint',
    table: 'AppUserProfile',
    probe: tableConstraintExists('AppUserProfile', 'AppUserProfile_userId_fkey', {
      contains: 'ON DELETE CASCADE',
    }),
  });
}
```

`npm run db:drift-check` (CI + `/pre-pr`) now fails if the FK is dropped **or** if
its `ON DELETE` action drifts from `CASCADE`. See
[`.context/database/prisma-unmodelled-objects.md`](./.context/database/prisma-unmodelled-objects.md#forks-registering-your-own-unmodelled-objects).

**Moving a plain-FK model to the relation** is optional, and done once per model:

1. Add the `user User @relation(fields: [userId], references: [id], onDelete: …)`
   field, with the same `onDelete` as your hand-written `ON DELETE`, and its
   back-relation in `User`'s zone.
2. Run `npm run db:migrate:dev -- --create-only` and read the migration
   before applying it. If your FK has Prisma's default name, `AppUserProfile_userId_fkey`
   as in the recipe above, the migration should drop and re-create it. If it has
   another name, the migration may add Prisma's beside it, and you add a
   `DROP CONSTRAINT` for yours to the same migration.
3. After applying it, confirm exactly one FK is left on the column, with the
   `ON DELETE` you meant:

   ```sql
   SELECT conname, pg_get_constraintdef(oid) FROM pg_constraint
   WHERE conrelid = '"AppUserProfile"'::regclass AND contype = 'f';
   ```

   Two FKs with different actions is the failure to catch: a `RESTRICT` one
   blocks erasure whatever the other says.

4. Only then remove the model's probe from `lib/app/db-drift.ts`. Prisma now owns the FK,
   and `tests/unit/prisma/user-relation-on-delete.test.ts` fails if its `onDelete` is missing or
   blocks erasure.

Then surface the table through its own API endpoint (`app/api/v1/<resource>/`)
and types — don't widen `User`'s public shape for app-only fields.

---

## 6. Landing page & routes

### Marketing pages — the thin-shim pattern

The marketing pages ship with Sunrise's own copy:

- **Landing page:** `app/(public)/page.tsx`
- **About page:** `app/(public)/about/page.tsx`
- **Contact page:** `app/(public)/contact/page.tsx`

Editing these files in place is the worst case for upstream sync: they're large,
Sunrise keeps improving them, and your rewrite collides with every upstream
change — a full-file, line-by-line conflict each release.

**The fix is the thin-shim: reduce each platform route file to a one-line
re-export, and keep all your real content in new, app-owned files.** New files
never conflict on sync, and the route file shrinks to a single line that
conflicts trivially ("keep mine").

```tsx
// app/(public)/page.tsx — Sunrise-tracked; reduce to a re-export of YOUR content
// app:shim — replaced by app-owned content; keep this line on upstream merges
export { default, metadata } from '@/components/app/marketing/home-page';
```

```
components/app/marketing/   ← all NEW files; upstream never touches them
├── home-page.tsx           ← your landing page (default export + `metadata`)
├── about-page.tsx
└── contact-page.tsx        ← renders Sunrise's <ContactForm>; behavior unchanged
```

Each content module just exports what the route needs — a `default` component
and a `const metadata` (the exact names the route file re-exports). Move the
body of the original page into it and rewrite the copy freely.

**The honest constraint:** the App Router resolves a URL from the file at its
canonical path, and won't let a second file own `/` — so the route file at
`app/(public)/page.tsx` (etc.) **must** be touched either way. The shim doesn't
make the conflict disappear; it shrinks it from a whole-file merge to a
one-line, deterministic "keep mine". Label the shim with an `app:shim` region
comment (as above) so the intent is obvious at merge time.

The platform's own test of these pages (`tests/unit/app/(public)/static-pages.test.tsx`)
skips a page you have shimmed this way, or deleted, since its copy is now yours
(#1317). It does so once `lib/app/reserved-tiers.ts` declares any fork tier
(`components/app` here, which the reserved-tier test already asks of you), and
only for the one-line re-export of `default` shown above: a route file that
imports your page and exports it in two statements is still treated as the
platform's. Test your content modules in your own test files; you do not need to
edit that one.

**Contact page — behavior is untouched.** Only the displayed copy moves. Your
`contact-page.tsx` keeps rendering Sunrise's `<ContactForm>`
(`@/components/forms/contact-form.tsx`), which posts to `/api/v1/contact` — Zod
validation, honeypot, rate limit, DB write, and the admin email notification all
stay exactly as the platform ships them. You're re-skinning the page, not
re-implementing the form.

> **Deferred:** a full upstream _content seam_ (a `lib/app/marketing.ts` override
> resolving against a typed default-content module) is intentionally **not**
> shipped — it's only worth maintaining once multiple forks sync these pages
> often. The thin-shim needs no platform abstraction and composes forward into
> that seam later if it's ever justified.

### Other pages

Functional app pages have no platform copy to conflict with — edit them directly:

- **Dashboard:** `app/(protected)/dashboard/page.tsx`
- **Settings:** `app/(protected)/settings/page.tsx`
- **Profile:** `app/(protected)/profile/page.tsx`

**Adding new pages:**

- **Public page:** Create `app/(public)/pricing/page.tsx` (uses public layout)
- **Protected page:** Create `app/(protected)/analytics/page.tsx` (uses protected
  layout) **and** register its prefix in `lib/app/protected-routes.ts`
  (`appProtectedRoutes`) so the proxy edge-redirects signed-out visitors — see
  [§4](#4-configuration--environment--the-libapp-surface). The `(protected)`
  folder supplies the chrome; the registered prefix supplies the auth gate. (Route
  groups like `(protected)` are invisible to the URL and to the proxy, so the
  folder alone does not gate auth.)
- **Different layout:** Create a new route group, e.g. `app/(marketing)/layout.tsx`

**Navigation:**

- Update layouts in route groups: `app/(public)/layout.tsx`, `app/(protected)/layout.tsx`
- Update navigation components as needed

### Removing default public pages

Sunrise ships public pages a given fork may not want: `/about`, `/contact`,
`/privacy`, `/terms` (alongside the `/` landing). Because the App Router derives
routes from the folder tree, you remove one by **deleting its folder** under
`app/(public)/` and dropping its link from the fork-owned nav lists in
`lib/app/public-nav.ts` (`footerNavItems` / `footerLegalItems` — see
[§4](#4-configuration--environment--the-libapp-surface)). Adding a public page is
the same in reverse — create `app/(public)/pricing/page.tsx`. Deleting a leaf page
folder is a clean, Next-native operation; the only upstream-sync cost is the same
as for any removed core file — if Sunrise later edits that exact page you get a
routine delete/modify conflict, resolved with "keep mine (deleted)".

**Legal-page caveat.** Two of these pages are linked from surfaces that always
render, beyond the footer: the cookie-consent banner links `/privacy`, and the
error pages (`app/error.tsx`, `app/global-error.tsx`) link `/contact`. The
footer's legal links are overridable via `public-nav.ts`'s `footerLegalItems`, but
if you remove `/privacy` or `/contact` outright, repoint (or keep) the banner /
error link so it doesn't 404 — point it at your own equivalent, or leave the page
in place.

### When a surface needs a different frame — give it a route group

`(public)` ships one frame: `AppHeader` + `PublicFooter`, sized for a scrolling
marketing document. That is the right default and the wrong fit for a **no-login
app surface** — a questionnaire a respondent sits in for twenty minutes, an
embedded widget, a kiosk view — where the chrome is competing for the same
vertical space as the thing the page is for.

**The answer is a sibling route group, not an edit to the platform component.**
Route groups are the Next-native unit of "these pages share a frame", and each
one gets its own `layout.tsx`:

```
app/
├── (public)/          # marketing: header + full footer
│   ├── layout.tsx
│   ├── about/
│   └── pricing/
└── (programme)/       # your app surface: its own frame entirely
    ├── layout.tsx     # renders YOUR header/footer from components/app/
    └── q/[id]/
```

Your layout imports from `components/app/**` ([the reserved tier](#the-appplatform-model))
and touches no Sunrise file, so an upgrade merges around it rather than through
it. You are free to render a minimal footer, a different one per group, or none
at all.

**Two rules if you take your own frame.** First, **Cookie Preferences has to
appear somewhere** — consent is a legal requirement in many jurisdictions, and
it is the one control the platform footer renders unconditionally. A frame that
opts out of the platform footer has to supply a real one of its own; import
`useConsent` from `@/lib/consent` and render an `openPreferences` control.
Second, register any authenticated prefixes in `lib/app/protected-routes.ts` as
usual — a new route group does not change proxy behaviour.

**Why this section exists.** Two forks hit exactly this and answered it
differently. One created a `(programme)` group with its own `SiteFooter` in
`components/app/public/` — three swapped components, no platform file touched.
The other put its respondent surfaces _inside_ `(public)`, so a single layout had
to serve both a marketing page and a full-height chat, and the only lever left
was deleting the copyright row from `components/layouts/public-footer.tsx` — a
deletion held against a platform file, with a comment reminding them to re-apply
it after every sync. Same requirement, and the difference was entirely whether
they knew a route group was the tool. (#561 also gave the attribution line its
own seam, so that specific deletion is no longer needed either — see
`lib/app/footer.ts`.)

### Making it an auth-only app

For an internal tool where **every** route requires a login, you don't need a
proxy change or a config flag — it's folder placement plus the existing seams:

- **New authenticated sections** go under `app/(protected)/` (for the shared
  chrome) **and** get their prefix registered in `lib/app/protected-routes.ts`, as
  above. Protected pages also self-guard server-side with `getServerSession()` (as
  `app/(protected)/dashboard/page.tsx` does) for defense-in-depth.
- **The homepage `/`** is the one route the proxy can't prefix-protect (a `/`
  prefix would match every path, including `/login`). Two clean options:
  - **Redirect it to the app** — reduce `app/(public)/page.tsx` to
    `export default function Page() { redirect('/dashboard'); }`. `/dashboard` is
    already proxy-protected, so a signed-out visitor to `/` bounces root →
    dashboard → login. Simplest when there's no distinct public homepage.
  - **Move it into the protected side** — `git mv app/(public)/page.tsx
app/(protected)/page.tsx` and self-guard it (`getServerSession()` →
    `redirect('/login')` when there's no session), when you want `/` to be an
    authenticated landing with the protected chrome. The move is a delete-plus-add,
    so its upstream-sync cost is the same as removing any core page.

Either way there's no core proxy edit: the built-in `protectedRoutes` list stays
as Sunrise ships it, and you extend behaviour through `lib/app/protected-routes.ts`
and folder placement.

---

## 7. Adding dependencies & scripts

`package.json` is shared between the platform and your app, and an upstream
upgrade is a three-way merge. Keep your additions in regions Sunrise never
touches so that merge stays clean.

**Dependencies:**

- ✅ **Add your own freely** — `npm install <your-package>`. New entries don't
  collide with Sunrise's.
- ❌ **Don't change the version of a dependency Sunrise already declares.**
  Bumping or pinning a Sunrise-owned dependency yourself creates merge
  conflicts on every upgrade and can break platform code that relies on a
  specific version. Dependency versions are the platform's to manage — you
  receive them through upstream merges.
- If you genuinely need a newer version of a Sunrise-owned dependency, raise it
  upstream rather than overriding it locally.

**Scripts:**

- Sunrise owns the **unprefixed** script names (`dev`, `build`, `test`,
  `validate`, `db:*`, `smoke:*`, `email:*`, …).
- ✅ **Add your app's scripts under an `app:*` namespace** — e.g.
  `app:import`, `app:report`, `app:backfill`. Namespacing guarantees they never
  collide with a script a future Sunrise release adds.
- ✅ **A framework-tier fork uses `framework:*`** — if you sit _between_ Sunrise
  and your own leaf forks (see the two reserved tiers in
  [The app/platform model](#the-appplatform-model)), take `framework:*` and leave
  `app:*` free for the forks downstream of you. Same rule, one tier up.
- ❌ **Never edit or remove an existing Sunrise script.** Wrap it from an
  `app:*` (or `framework:*`) script if you need to extend its behavior.

```jsonc
{
  "scripts": {
    "dev": "next dev", // ← Sunrise-owned: leave untouched
    "app:import": "tsx scripts/app/import.ts", // ← leaf fork: app:* namespace
    "app:report": "tsx scripts/app/report.ts",
    "framework:sync": "tsx scripts/framework/sync.ts", // ← framework tier
  },
}
```

The same split applies to the `scripts/` directory itself: `scripts/app/` is
leaf-fork-owned, `scripts/framework/` is framework-tier-owned, and everything
else under `scripts/` is Sunrise's. Neither subdirectory exists upstream — that
is what lets a fork create one without a merge conflict.

Two script names are **called by CI if they exist** and are otherwise a no-op:
`app:ci-checks` and `framework:ci-checks` (see the `lint` job in
`.github/workflows/ci.yml`). Define one to run your own boundary checks or
migration-hygiene lint on every PR without editing the workflow.

Following this convention means `package.json` merges cleanly on every upgrade:
your dependencies and namespaced scripts sit in regions upstream never edits.

---

## 8. Tracking your Sunrise version

Your fork has **two versions**, deliberately separate. Understanding the split
costs five minutes and saves the recurring "which Sunrise is this app on?"
question forever.

### The two-version model

| Version           | Source of truth                                      | Typed import (server-side)            | Yours or Sunrise's?                                                     |
| ----------------- | ---------------------------------------------------- | ------------------------------------- | ----------------------------------------------------------------------- |
| `version`         | [`package.json`](./package.json)                     | [`APP_VERSION`](./lib/app-version.ts) | **Yours** — your app's version. Bump on your own release cadence.       |
| `SUNRISE_VERSION` | [`lib/sunrise-version.ts`](./lib/sunrise-version.ts) | (the file itself)                     | **Sunrise's** — which release of the upstream platform you're built on. |

You already set the first one in [§1 First steps](#1-first-steps) by editing
`package.json.version`. Server-side code reads it through the typed
[`APP_VERSION`](./lib/app-version.ts) constant — a thin file that imports
`package.json` directly at module load (deliberately not via
`process.env.npm_package_version`, which is unset under common production
launchers like `node`-direct Docker entrypoints and Next.js standalone
builds). The second version is set for you by whichever Sunrise release you
forked from, and updates automatically when you merge in a new upstream
release.

### Why not just use `package.json.version`?

Because **you** edit `package.json.version` to track your own app. If
Sunrise's version were derived from it, the upstream version number would
silently follow your fork's — and nobody could ask a running deployment
_"which Sunrise are you on?"_ without you also publishing a mapping table.

The two version files are deliberate siblings in `lib/`:

- `lib/app-version.ts` re-exports your `package.json.version` as a typed
  `APP_VERSION` string. This file is **part of the platform** — Sunrise ships
  it, forks don't edit it (the indirection through `package.json` is the
  whole point — you edit `package.json`, not this file).
- `lib/sunrise-version.ts` exports `SUNRISE_VERSION` directly. **Sunrise**
  maintainers bump the constant on each upstream release; you don't touch
  the file. The header comments in both files restate this so anyone
  scanning the source spots it immediately.

> **Don't:** edit `lib/sunrise-version.ts` in your fork. The only way you'd
> hit a merge conflict on this file is if you've edited it; resolving the
> conflict in your favour permanently desyncs your reported version from
> reality.
>
> **Do:** let upstream merges update it. Treat the file as read-only from
> the fork's perspective.

### Where Sunrise surfaces it

**In the admin UI**, on `/admin/overview` — a System Information card showing
your app version beside the Sunrise platform release it's built on. This is the
answer to "which Sunrise is this box on?", and you inherit it for free. It reads
`GET /api/v1/admin/stats`, whose `system` block carries both:

```json
{
  "system": {
    "appVersion": "1.2.3", // your app
    "sunriseVersion": "0.5.0", // the platform release you're on
    "nodeVersion": "v24.1.0",
    "environment": "production"
  }
}
```

That route is behind `withAdminAuth`. Other admin surfaces show the version too
— the MCP settings route returns it, and the MCP dashboard renders it in the
server's description line — and the MCP `initialize` handshake returns it to a
bearer-key holder.

Do not reason about how many surfaces there are; the count has been wrong every
time anyone has written it down in this repo. **The property to preserve is that
no _unauthenticated_ surface carries it**, which is what
`tests/unit/sunrise-version-disclosure.test.ts` checks.

**`/api/health` carries `version` (your app's) and not `sunrise`.** The platform
version used to be there too, but that endpoint is unauthenticated — so it told
any anonymous caller which upstream release, and therefore which published
issues, a deployment was running, and it did that for every Sunrise-derived
deployment rather than just one. Your own app version stays: it's your number to
disclose, it means nothing outside your fork, and health checks read it (#531).

If you re-add `sunrise` to your fork's health payload, understand you're making
that disclosure decision deliberately.

### Where you might surface it in your fork

Optional, not required — surface it wherever else it's useful for your
operators. Import the constants from their canonical locations:

```ts
import { APP_VERSION } from '@/lib/app-version';
import { SUNRISE_VERSION } from '@/lib/sunrise-version';
```

Common surfaces:

- **A sidebar footer or "About" dialog**, if the overview card isn't where your
  operators look. `components/admin/system-info.tsx` is a server component
  taking the stats payload as a prop — copy it or render it elsewhere.
- **Your structured-logger base context** — include both in every log
  line so support tickets carry the version pair implicitly. Note this puts the
  platform version in your logs; that's a different audience from an
  unauthenticated HTTP response, but worth a moment's thought if you ship logs
  to a third party.
- **Your own health endpoint**, if you replaced Sunrise's — with the disclosure
  trade-off above in mind.

### What to do when you upgrade

When you pull a new Sunrise release into your fork:

1. **Read [`CHANGELOG.md`](./CHANGELOG.md)** for the range of versions you're
   crossing — start at your previous `SUNRISE_VERSION` and read forward.
2. **Pay particular attention to MAJOR bumps** — breaking changes to the
   public surface (see [`VERSIONING.md` → SemVer rules](./VERSIONING.md#semver-rules-at-10)).
   They're rare during `0.x` and don't force a MAJOR bump even when they
   occur, but a real `1.x → 2.x` MAJOR is a deliberate signal that real merge
   work is coming.
3. **During `0.x`, expect real merge work between any two releases** — the
   surface is still settling. See
   [`VERSIONING.md` → `0.x` semantics](./VERSIONING.md#0x-alpha-semantics--loose-by-design).

The mechanical merge steps (migrations, schema, `package.json`) are in the
next section.

For the full version contract and how Sunrise releases are produced, see
[`VERSIONING.md`](./VERSIONING.md) and
[`CONTRIBUTING.md` → "Cutting a release"](./CONTRIBUTING.md#cutting-a-release).

---

## 9. Staying in sync with upstream Sunrise

### Pulling a release

In this order. Retiring rows comes **before** resolving conflicts: resolve
first and a row's "keep mine" puts your edit back over the upstream fix that
made it unnecessary.

1. **Read your [divergence ledger](#the-divergence-ledger) first.** It lists
   every upstream file you have edited and what to keep when it conflicts, so
   you know which conflicts are yours before git shows them to you. Read the
   release's CHANGELOG range too ([§8](#what-to-do-when-you-upgrade)).
2. **Merge the release tag** from the tier you sync from — Sunrise for a
   direct fork (`git fetch upstream --tags && git merge vX.Y.Z`), your
   framework for a fork built on one.
3. **Retire the rows the release made unnecessary.** For every row, ask
   whether its **Delete when** has happened. For a row carried for an issue,
   check the issue, not just the CHANGELOG, which lists only what shipped —
   and ask the repo the issue was filed in, which for a `<framework>#N` row is
   not Sunrise: `gh issue view N --repo <owner>/<repo> --json state,stateReason`.
   - **Closed as completed:** retire the row only if the release you are taking
     carries the fix in the shape you carry. An approved ask can be reshaped,
     and retiring on the issue number alone can drop an edit the release does
     not replace. On a leaf built on a framework, the release you are taking
     is the framework's, so a `sunrise#N` fix is there only once the
     framework has taken the Sunrise release that carries it — check the
     `lib/sunrise-version.ts` it brings, not the date the issue closed.
   - **Closed as not planned:** the trigger will never fire. Rewrite the row as
     permanent, or plan the move to the alternative the decline named.
   - **Closed as a duplicate:** check the original issue instead.
   - **Still open:** keep the row, and keep its edit applied.

   **Retiring a row means taking upstream's change in place of that row's
   edit** (any other row's edit to the same file stays), then deleting the
   row, all in the sync PR.

4. **Resolve the remaining conflicts by each row's merge action.** A conflict
   in an upstream file that no row names, other than the
   [routine ones](#the-divergence-ledger) the ledger leaves out, is an edit
   nobody recorded: resolve it, then add its row.
5. **Apply the release's migrations** ([below](#migrations)).
6. **Merge the sync PR with a merge commit** ([next](#merge-the-sync-pr--never-squash-it)).

### The divergence ledger

Every edit your fork carries to a file an upstream tier owns (Sunrise, or the
framework you build on) can conflict at the next sync. Record each one in a
**divergence ledger, in the same PR as the edit**. An edit nobody recorded is rediscovered at the next merge, and possibly
resolved the wrong way.

**Where it lives — one path per tier:**

| You are                                       | Your ledger                                  |
| --------------------------------------------- | -------------------------------------------- |
| a leaf fork (including a leaf on a framework) | `.context/app/platform-divergences.md`       |
| a framework-tier fork (e.g. Daybreak)         | `.context/framework/platform-divergences.md` |

Both paths sit inside the [reserved tiers](#the-appplatform-model), so the
ledger itself never conflicts. **Sunrise ships neither file**: create yours on
your first divergence, and add its tier to `lib/app/reserved-tiers.ts` if it is
the first file you have put there. A leaf on a framework keeps its own
app-tier ledger for the edits it carries to both upstreams' files; the
framework's ledger belongs to the framework, and arrives in your tree with it.

**What goes in it:** edits to files an upstream tier owns and keeps evolving —
core `lib/`, `app/api/v1/`, core `components/`, `proxy.ts`, platform tests,
root config, Sunrise's docs, a deleted platform page. **What does not:**
filling a `lib/app/*` scaffold your upstream shipped empty, adding a model to
`prisma/schema/app.prisma`, a back-relation line in your tier's zone at the
end of `Org` or `User` ([§5](#relating-your-models-to-org-and-user)), or any
new file of your own. Those ship empty to be filled, and merge cleanly. **On a leaf built on a framework, a scaffold the
framework has filled is the framework's file**: fill the hook it gives you
(Daybreak's are the `lib/app/leaf-*` files), and an edit to the framework's
copy is a row. Also left out are the edits every fork makes that this guide
already tells you how to merge: branding ([§2](#2-branding--theming)), the
marketing-page shims ([§6](#6-landing-page--routes)), your name, version and
dependencies in `package.json` ([§7](#7-adding-dependencies--scripts)), and a
Hub bootstrap committed to `CLAUDE.md` ([§1](#1-first-steps)).

**One row per carried edit**, numbered. Retiring a row deletes it, so keep a
`Next row: N` line under the table and take numbers from it; a number another
PR or note cited then never comes to mean a different edit:

```markdown
| #   | File                     | Change                    | Why no seam could carry it      | Merge action                | Upstream       | Delete when                     |
| --- | ------------------------ | ------------------------- | ------------------------------- | --------------------------- | -------------- | ------------------------------- |
| 1   | `lib/example/feature.ts` | Pass `orgId` to `build()` | `build()` has no context option | Keep mine, re-apply the arg | `sunrise#1234` | `build()` accepts a context arg |
```

- **Change** — what you did, kept minimal. A one-line edit is a cheap merge;
  a rewritten platform file is not.
- **Merge action** — what to do when the file conflicts: keep mine, take
  theirs and re-apply, keep mine (deleted).
- **Upstream** — the issue the row is carried for, as `sunrise#N` (or
  `<framework>#N` for a file your framework owns). `none` is allowed only for
  an edit no upstream change should remove, such as deleting a platform page
  you do not want — say why in **Why**. An edit an upstream ought to make
  possible through a seam is an issue to file with the tier that owns the
  file, and filing it is part of the same PR.
  There is no "landed" state: once a release carries the fix, the row is
  retired (step 3 above), not kept.
- **Delete when** — the specific event that makes the row removable, checked
  at every sync whether or not the row cites an issue. Without one, the ledger
  only grows.

The rows that cite an issue are also the list of places your fork was forced
off the seams — which is exactly what Sunrise needs to hear about.

### Merge the sync PR — never squash it

**"Squash and merge" on a sync PR keeps every file and silently breaks your next
sync.** Squashing discards the second parent, so git no longer knows the release
tag is in your history and the merge base against upstream reverts to the
**previous** release. Nothing looks wrong at the time. The next
`git merge vNEXT` then replays the entire preceding range and re-conflicts every
file you already resolved by hand.

This is not hypothetical — it happened to one of our own forks on the v0.8.0
sync. The content was perfect (byte-identical trees); only the ancestry was
gone.

Use **"Create a merge commit"** for the sync PR. Squash is fine, and remains the
sensible default, for your own feature work.

If it happens anyway, the [`Fork Sync Integrity`](./.github/workflows/fork-sync-integrity.yml)
workflow catches it on the next push to `main` and prints the repair, which
changes no files:

```bash
git fetch upstream --tags
git checkout main
git merge -s ours v0.8.0 -m "chore: record Sunrise 0.8.0 as merged (ancestry repair)"
git push origin main
```

`-s ours` is only safe once you have confirmed the content is already there —
`git diff --stat <tip-of-the-squashed-PR-branch> main` must be empty.

**Leave `SUNRISE_UPSTREAM_URL` unset unless you have to set it.** The tag the
guard looks for is `v<SUNRISE_VERSION>` — Sunrise's namespace — but it is
resolved against whatever that URL points at. Point it at a framework-tier fork
that versions itself independently and you may fetch _its_ `v0.8.1`, an
unrelated release of a different project. The guard usually detects that and
skips — it compares the fetched tag's own `lib/sunrise-version.ts` against your
claim — so it normally fails safe, but it stops checking anything, which is not
what you want. And the comparison is on the version _string_, so it does not
help in the one case where the numbers coincide: an intermediate fork cutting
its own `v0.8.1` while sitting on Sunrise 0.8.1. A tag name is not a globally
unique identifier and no check makes it one.

Sunrise's public URL is reachable from a leaf fork anyway, so only override this
when Sunrise's tags genuinely are not.

If you must — a private upstream, or a mirror — set it as a repository
**variable** named `SUNRISE_UPSTREAM_URL`.

If that upstream is **private** and the URL has to carry a token, put it in a
**secret** of the same name instead — the workflow prefers the secret. Secrets
are masked in logs and are write-only; repository variables are neither, and are
readable back through the API by anyone with write access.

Without either, the check skips rather than failing — it cannot tell "ancestry
lost" from "cannot look" — and says so with a warning annotation on the run,
quoting git's own error, so a permanently-skipping guard is visible and
diagnosable rather than a silent green tick.

**If your default branch is not `main`,** edit the `branches:` filter in
`.github/workflows/fork-sync-integrity.yml`. The workflow triggers on pushes to
`main` only, so on a fork that uses something else it never runs at all — no
check, no annotation, not even a skip.

### Migrations

When you pull a new Sunrise release into your fork, the biggest moving part is
the database migration history — your app's migrations and Sunrise's share one
directory.

**What does _not_ conflict.** Your own new files (routes, components, `lib/`
modules, and your docs under `.context/app/`) are invisible to upstream, so they
never conflict. `prisma/schema/app.prisma` is fork-reserved the same way —
Sunrise ships it empty and adds no models to it, so the models you put there
survive every sync untouched. The `lib/app/` bootstrap files ([§4](#4-configuration--environment--the-libapp-surface))
are **fork-owned scaffold**: Sunrise ships them empty and doesn't re-edit them,
so the registrations you add there merge cleanly too — no special handling. The
files that _can_ conflict are the ones both you and upstream edit (the migration
directory above, the marketing-page route shims ([§6](#6-landing-page--routes)) —
a one-line "keep mine" when your content lives in app-owned files — branding, and
`package.json` — see [§7](#7-adding-dependencies--scripts)); resolve those keeping
your version rather than rewriting Sunrise's. Any other edit to a Sunrise file
that you carry from sync to sync is a row in your
[divergence ledger](#the-divergence-ledger).

- **One shared history.** App and Sunrise migrations both live in
  `prisma/migrations/` and are applied in timestamp order. On an upstream
  merge, new Sunrise migration folders **interleave with yours by timestamp**.
- **Name your migrations distinctly.** Prefix app migrations so you can tell at
  a glance which are yours when they interleave — e.g.
  `db:migrate:dev -- --name app_add_orders`. Prisma applies migrations by
  folder name in lexicographic (timestamp) order regardless of the label, so
  the prefix is purely for human triage.
- **After merging a release:** run `npm run db:migrate:status` to see what's
  pending, then `npm run db:migrate:dev` (dev) / `npm run db:migrate:deploy`
  (prod / CI) to apply the newly-merged Sunrise migrations.
- **Never edit Sunrise's migration SQL.** If you need to adjust the result, add
  your own follow-up migration. Editing an applied migration desyncs every
  environment.
- **Reading a release's migration set:** the migrations a release added are the
  new folders under `prisma/migrations/` — diff against your last-synced point
  with `git diff <last-sync>..<release> -- prisma/migrations/`.
- **Your tenant-owned models need a policy.** A model of yours that carries
  `orgId` is tenant-owned, and
  `tests/unit/lib/tenancy/policy-coverage.test.ts` fails naming its table until
  a migration of yours carries its `org_isolation` policy — append
  `orgIsolationPolicySql('<table>')` from `lib/tenancy/isolation.ts` to a new
  migration. The policy is dormant at `TENANCY_MODE=single`; the switch, the
  role split and the `MIGRATE_DATABASE_URL` variable it introduces are in
  [`.context/tenancy/isolation.md`](./.context/tenancy/isolation.md), and the
  operator's walkthrough — plus the other tests that name a fork's model
  until it is classified, exported and slug-scoped, and the two checks a
  release merge still does by hand — is the
  [multi-tenancy playbook](./.context/architecture/multi-tenancy.md).

The full reconciliation recipe — including `prisma migrate resolve --applied` /
`--rolled-back` for baselining or recovering a migration, the pgvector
extension requirement, and zero-downtime patterns — lives in
[`.context/database/migrations.md`](./.context/database/migrations.md).

---

## 10. Removing features

**Testing framework:**

- [ ] Delete `tests/` directory
- [ ] Delete `vitest.config.ts`
- [ ] Delete `scripts/ci/scoped-tests.ts` and `scripts/ci/run-scoped-tests.ts`
- [ ] Remove test scripts from `package.json` (`test`, `test:watch`, `test:coverage`, `test:changed`, `test:changed:coverage`)
- [ ] Uninstall: `npm uninstall vitest @vitest/ui happy-dom @testing-library/react @testing-library/user-event`

**Docker:**

- [ ] Delete `Dockerfile`, `Dockerfile.dev`
- [ ] Delete `docker-compose.yml`, `docker-compose.prod.yml`
- [ ] Delete `.dockerignore`
- [ ] Delete `DOCKER-TESTING.md`
- [ ] Remove Docker references from `README.md`

**OAuth providers:**

- [ ] Remove provider configs from `lib/auth/config.ts`
- [ ] Remove env vars from `.env.local` and `.env.example`
- [ ] Remove provider buttons from login page

**Specific pages/features:**

- [ ] Delete route folders you don't need (e.g., `app/(protected)/profile/`)
- [ ] Remove corresponding API endpoints: `app/api/v1/[resource]/`
- [ ] Clean up navigation references
- [ ] For the default **public** pages (marketing / legal) and making an
      **auth-only** app, see [§6](#6-landing-page--routes) — it covers the
      cookie-banner/error legal-link caveat and protecting the homepage.

---

## 11. Reference documentation

**Detailed guides:**

- [Architecture Overview](./.context/architecture/overview.md) — System design, component structure
- [Authentication](./.context/auth/overview.md) — better-auth integration, OAuth flows
- [API Endpoints](./.context/api/endpoints.md) — REST API reference, request/response formats
- [Database Schema](./.context/database/schema.md) — Prisma models, relationships
- [Database Migrations](./.context/database/migrations.md) — Migration workflow, upstream sync
- [Environment Variables](./.context/environment/reference.md) — Complete variable reference, app env extension
- [Rate Limiting](./.context/security/rate-limiting.md) — Tiers, policy table, app-scoped tiers/rules
- [Lint Toolchain](./.context/architecture/lint-toolchain.md) — ESLint config, the `lib/app/**` boundary

**Quick references:**

- Commands: [`.context/commands.md`](./.context/commands.md)
- Substrate (full docs index): [`.context/substrate.md`](./.context/substrate.md)
- Testing: [`.context/testing/overview.md`](./.context/testing/overview.md)
- Deployment: [`.context/deployment/overview.md`](./.context/deployment/overview.md)
  </content>
