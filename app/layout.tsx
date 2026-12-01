import type { Metadata } from 'next';
import { Suspense } from 'react';
import { headers } from 'next/headers';
import { NextIntlClientProvider } from 'next-intl';
import { getLocale } from 'next-intl/server';
import '@/app/globals.css';
import '@/app/brand-theme.css'; // fork-owned per-surface palette; must cascade after globals
import { brandFontClassName, brandRootMetadata } from '@/app/brand-root';
import { ThemeProvider } from '@/hooks/use-theme';
import { NO_FLASH_THEME_SCRIPT } from '@/lib/theme';
import { ErrorHandlingProvider } from '@/app/error-handling-provider';
import { ConsentProvider } from '@/lib/consent';
import { CookieBanner } from '@/components/cookie-consent';
import { AnalyticsProvider } from '@/lib/analytics';
import { AnalyticsScripts, UserIdentifier, PageTracker } from '@/components/analytics';
import { SurfaceSync } from '@/components/surface-sync';
import { DEFAULT_SURFACE } from '@/lib/app/surface';
import { BRAND } from '@/lib/brand';
import { resolveMetadataBase } from '@/lib/seo/metadata-base';

// Root metadata, driven entirely by the BRAND seam (#519). The `template`
// gives every page that sets only a plain string title consistent branding;
// a route group declaring its own `title.template` still wins, so there is no
// double-branding. Previously this hardcoded "- Next.js Starter" and the
// starter blurb, which every fork inherited on any un-templated page. The
// fork's own root metadata (app/brand-root.ts, empty in vanilla Sunrise) is
// merged over it, so a fork adds a manifest without editing this file.
// `metadataBase` resolves relative metadata URLs (an og:image) against the
// configured app URL rather than localhost (#1205). A fork's own, set there,
// is read first, so the app URL is not even parsed when the fork chose another.
export const metadata: Metadata = {
  metadataBase:
    brandRootMetadata.metadataBase ?? resolveMetadataBase(process.env.NEXT_PUBLIC_APP_URL),
  title: {
    default: BRAND.name,
    template: `%s - ${BRAND.name}`,
  },
  description: BRAND.description,
  ...brandRootMetadata,
};

export default async function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  const headersList = await headers();
  const nonce = headersList.get('x-nonce') ?? undefined;
  // Rendering surface, classified per-request in proxy.ts. Drives the fork-owned
  // app/brand-theme.css (empty in vanilla Sunrise). On <html> so body-portaled
  // overlays inherit it; kept current across client nav by <SurfaceSync> below.
  const surface = headersList.get('x-surface') ?? DEFAULT_SURFACE;
  // The interface language (§138 t-1071), resolved in lib/i18n/request.ts.
  const locale = await getLocale();

  return (
    // The fork's font classes (app/brand-root.ts) go on <html> beside the
    // surface, so body-portaled overlays inherit them. None in vanilla Sunrise,
    // and then the server renders no class attribute; the no-flash script and
    // useTheme add `light`/`dark` in the browser through classList. The value
    // is a constant, so React never re-commits it over that theme class in
    // production; only a dev hot reload of app/brand-root.ts can, until the
    // theme hook next runs.
    <html
      lang={locale}
      data-surface={surface}
      className={brandFontClassName || undefined}
      suppressHydrationWarning
    >
      <head>
        <script
          nonce={nonce}
          suppressHydrationWarning
          dangerouslySetInnerHTML={{
            __html: NO_FLASH_THEME_SCRIPT,
          }}
        />
      </head>
      <body suppressHydrationWarning>
        <SurfaceSync />
        {/* Locale, messages, time zone and formats for Client Components,
            inherited from the request config. */}
        <NextIntlClientProvider>
          <ErrorHandlingProvider>
            <ConsentProvider>
              <AnalyticsProvider>
                <ThemeProvider>
                  {children}
                  <CookieBanner />
                </ThemeProvider>
                <Suspense fallback={null}>
                  <UserIdentifier />
                  <PageTracker skipInitial />
                </Suspense>
                <AnalyticsScripts nonce={nonce} />
              </AnalyticsProvider>
            </ConsentProvider>
          </ErrorHandlingProvider>
        </NextIntlClientProvider>
      </body>
    </html>
  );
}
