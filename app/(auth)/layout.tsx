import type { Metadata } from 'next';
import { getTranslations } from 'next-intl/server';
import { ThemeToggle } from '@/components/theme-toggle';
import { AuthBand, AuthBrand } from '@/components/brand/auth-brand';
import { BRAND } from '@/lib/brand';

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations('auth.layout.meta');
  return {
    title: {
      // No words to translate, and `%s` must reach Next intact.
      template: `%s - ${BRAND.name}`,
      default: t('defaultTitle', { brand: BRAND.name }),
    },
    description: t('description'),
  };
}

/**
 * Auth Layout
 *
 * Minimal centered layout for authentication pages (login, signup, etc.)
 * No navigation or footer - just centered content on a clean background.
 *
 * Two fork-owned brand slots from `components/brand/auth-brand.tsx`, both
 * empty by default: `AuthBand` full width across the top, and `AuthBrand`
 * above the form inside the centred column. With both empty the page looks
 * as it did before the slots existed.
 */
export default function AuthLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <div className="bg-background relative flex min-h-screen flex-col">
      <AuthBand />
      <div className="absolute top-4 right-4 z-10">
        <ThemeToggle />
      </div>
      <div className="flex flex-1 items-center justify-center p-4">
        <div className="w-full max-w-md">
          <AuthBrand />
          {children}
        </div>
      </div>
    </div>
  );
}
