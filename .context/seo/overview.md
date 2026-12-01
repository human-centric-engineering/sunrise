# SEO & Discovery

## Overview

Sunrise includes SEO configuration for search engine optimization, including dynamic sitemap generation, robots.txt configuration, and standardized metadata patterns for social sharing.

## Files

| File                 | Purpose                                         |
| -------------------- | ----------------------------------------------- |
| `app/robots.ts`      | Robots.txt configuration                        |
| `app/sitemap.ts`     | Dynamic sitemap generation                      |
| `lib/app/robots.ts`  | The app's own `Disallow` paths (ships empty)    |
| `lib/app/sitemap.ts` | The app's own sitemap pages, async (ships `[]`) |
| Page `metadata`      | Per-page title, description, OG images          |

## Robots.txt

`app/robots.ts` allows every crawler on `/`, disallows Sunrise's own paths (`CORE_DISALLOWED_PATHS` in `lib/seo/robots.ts`), then the app's, and points at the sitemap.

**Sunrise's blocked paths:**

- `/api/` - All API routes
- `/admin/` - Admin panel pages
- `/dashboard/`, `/settings/`, `/profile/` - Protected pages
- `/login`, `/signup` - Authentication pages

> **Note:** Transactional pages like `/verify-email` and `/accept-invite` fall under the `(auth)` route group. While not explicitly listed, they are effectively blocked as non-public pages that search engines shouldn't index.

### The app's own paths — `lib/app/robots.ts`

An app lists paths crawlers must not visit in `appDisallowedPaths` (ships `[]`), for example a private share link:

```typescript
// lib/app/robots.ts
export const appDisallowedPaths: string[] = ['/s/'];
```

They are added after Sunrise's by `appDisallowedPathsToUse()`, which drops an entry that is not a `/`-prefixed path, has whitespace, or is `/` alone (which would block the whole site), and one already listed. Trailing slashes are kept: robots.txt reads a path as a prefix, so `/s/` blocks `/s/abc` but not `/s`, while `/s` also blocks `/search`.

`Disallow` keeps a well-behaved crawler out. It does not hide or protect a page: anything private still needs its own auth.

## Sitemap

`app/sitemap.ts` is `async`. It lists Sunrise's public pages, then awaits the app's.

| Path       | Priority | Change frequency |
| ---------- | -------- | ---------------- |
| `/`        | 1.0      | weekly           |
| `/about`   | 0.8      | monthly          |
| `/contact` | 0.8      | monthly          |
| `/privacy` | 0.3      | yearly           |
| `/terms`   | 0.3      | yearly           |

### The app's own pages — `lib/app/sitemap.ts`

An app adds its public pages from `appSitemapEntries()` (ships returning `[]`). It is awaited, so it may read the database:

```typescript
// lib/app/sitemap.ts
export async function appSitemapEntries(): Promise<AppSitemapEntry[]> {
  const rooms = await prisma.labRoom.findMany({ where: { published: true } });
  return rooms.map((r) => ({ path: `/possibilities/${r.ref}`, lastModified: r.updatedAt }));
}
```

Each entry is `{ path, lastModified?, changeFrequency?, priority? }` (`AppSitemapEntry` in `lib/seo/sitemap-entry.ts`); the site's URL is prefixed. An entry whose `path` does not start with `/`, or whose URL is already listed, is dropped. **It fails soft**: if it throws or rejects, the error is logged and the sitemap still lists Sunrise's pages without the app's.

**Priority Guidelines:**

- `1.0` - Homepage
- `0.9` - Primary conversion pages (pricing, features)
- `0.8` - Secondary pages (about, contact)
- `0.5` - Tertiary pages (blog posts)
- `0.3` - Legal pages (privacy, terms)

**Change Frequency:**

- `daily` - Frequently updated content
- `weekly` - Regularly updated pages
- `monthly` - Stable content pages
- `yearly` - Legal/policy pages

## Page Metadata

Use Next.js Metadata API for per-page SEO.

> **Note:** Auth and protected pages have metadata even though they're blocked from search engines. This ensures proper browser tab titles and social sharing when users share direct links while authenticated.

```typescript
// app/(public)/about/page.tsx
import type { Metadata } from 'next';

export const metadata: Metadata = {
  title: 'About',
  description: 'Learn about Sunrise and our mission.',
  openGraph: {
    title: 'About - Sunrise',
    description: 'Learn about Sunrise and our mission.',
  },
  twitter: {
    card: 'summary_large_image',
    title: 'About - Sunrise',
    description: 'Learn about Sunrise and our mission.',
  },
};

export default function AboutPage() {
  return <div>...</div>;
}
```

### Root Layout Metadata

The root layout (`app/layout.tsx`) provides simple base metadata:

```typescript
// app/layout.tsx
export const metadata: Metadata = {
  title: 'Sunrise - Next.js Starter',
  description: 'A production-ready Next.js starter template...',
};
```

### Route Group Layouts

Title templates are defined in route group layouts, not the root layout. Each route group sets its own template:

```typescript
// app/(public)/layout.tsx, app/(protected)/layout.tsx, app/(auth)/layout.tsx
export const metadata: Metadata = {
  title: {
    template: '%s - Sunrise', // Page titles become "About - Sunrise"
    default: 'Sunrise',
  },
  description: '...',
};
```

This means page titles like `title: 'About'` become "About - Sunrise" in the browser tab.

### Metadata Inheritance

Metadata cascades from layouts to pages:

```
app/layout.tsx (root)
└── Basic title and description
    │
    ├── app/(public)/layout.tsx
    │   └── title.template: '%s - Sunrise'
    │
    ├── app/(protected)/layout.tsx
    │   └── title.template: '%s - Sunrise'
    │
    ├── app/(auth)/layout.tsx
    │   └── title.template: '%s - Sunrise'
    │
    └── app/admin/layout.tsx
        └── title.template: '%s - Admin - Sunrise'
```

**How it works:**

- Page sets `title: 'About'`
- Layout template transforms to "About - Sunrise"
- Admin pages become "Users - Admin - Sunrise"

### Twitter Cards

Each page must define its own Twitter card configuration:

```typescript
export const metadata: Metadata = {
  title: 'My Page',
  twitter: {
    card: 'summary_large_image',
    title: 'Custom Twitter Title',
    description: 'Custom Twitter description',
    images: ['/og/my-page.png'],
  },
};
```

### Dynamic Metadata

For dynamic routes that need params in metadata, use `generateMetadata()`:

```typescript
// app/admin/users/[id]/page.tsx
import type { Metadata } from 'next';

interface PageProps {
  params: Promise<{ id: string }>;
}

export async function generateMetadata({ params }: PageProps): Promise<Metadata> {
  const { id } = await params;
  return {
    title: `User ${id}`,
    description: 'View user profile',
  };
}
```

**When to use:**

- Static `export const metadata` - Pages with fixed titles
- `generateMetadata()` - Pages with dynamic params (user IDs, slugs, etc.)

**Note:** In Next.js 16, `params` is a Promise and must be awaited.

### OpenGraph Images

For custom OG images per page:

```typescript
export const metadata: Metadata = {
  openGraph: {
    images: [
      {
        url: '/og/about.png',
        width: 1200,
        height: 630,
        alt: 'About Sunrise',
      },
    ],
  },
};
```

## Environment Configuration

The `NEXT_PUBLIC_APP_URL` environment variable is used for absolute URLs in the
sitemap (`app/sitemap.ts`) and as the root metadata's `metadataBase`
(`app/layout.tsx`, via `resolveMetadataBase()` in `lib/seo/metadata-base.ts`).
Next resolves relative metadata URLs against it, so an `og:image` of
`/og.png`, or an `app/opengraph-image` file, unfurls against the live site
rather than localhost. Unset or blank, the metadata leaves `metadataBase` to
Next (the deployment's URL on Vercel, localhost elsewhere), and the sitemap
uses `http://localhost:3000`; a value that is set but is not a URL fails the
build. Because it is a `NEXT_PUBLIC_` variable it is fixed at build time, so a
Vercel preview built with production's URL shows production's image, and a
page served on an org's subdomain or custom domain (§140) resolves against the
install's URL, not its own. To use another base, set `metadataBase` in
`brandRootMetadata` (`app/brand-root.ts`): it is read first, so the app URL is
then not used at all.

```bash
# .env.local
NEXT_PUBLIC_APP_URL=http://localhost:3000

# Production
NEXT_PUBLIC_APP_URL=https://app.example.com
```

## Icons and Favicons

Sunrise ships two icons on the App Router file convention, and Next emits the
`<link rel="icon">` tags for them — the root `metadata` declares no `icons`:

- `app/favicon.ico` — raster fallback for older browsers, and what answers the
  browser's automatic `/favicon.ico` request
- `app/icon.svg` — vector icon; may use `@media (prefers-color-scheme: dark)`

To rebrand, replace the two files. The icon may be any static
`app/icon.{svg,png,ico,jpg,jpeg}`. Don't use a code-generated `app/icon.tsx`:
it is served at the extensionless `/icon`, which the `proxy.ts` matcher does
not skip, so every tab-icon fetch would run the proxy. Don't put icons in
`public/` either: `public/favicon.ico` beside `app/favicon.ico` is a dev-server
conflict, and `tests/unit/app/app-icons.test.ts` fails on a `favicon.*` there.

See [Next.js Icons documentation](https://nextjs.org/docs/app/api-reference/file-conventions/metadata/app-icons) for details.

## Adding New Public Pages Checklist

When adding a new public page:

1. **Create the page** in `app/(public)/[page-name]/page.tsx`
2. **Add metadata** with title, description, and OG tags
3. **Update sitemap** - Add to `publicPages` array in `app/sitemap.ts`
4. **Check robots.txt** - Ensure path isn't blocked
5. **Verify** - Check `/sitemap.xml` includes the new page

## Verification

Test your SEO configuration:

```bash
# View sitemap
curl http://localhost:3000/sitemap.xml

# View robots.txt
curl http://localhost:3000/robots.txt
```

## Related Documentation

- [Deployment Overview](../deployment/overview.md) - Production deployment
- [Environment Reference](../environment/reference.md) - Environment variables
