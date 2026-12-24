'use client';

/**
 * Route Error Boundary
 *
 * Shared body for every `app/**\/error.tsx` file. Next.js still requires the
 * per-segment file, but the body is a single delegating render — the logging,
 * Sentry reporting, the error's reference, optional session-expiry detection, and fallback UI all live
 * here, so a fork adding a route group writes a ~10-line wrapper instead of a
 * fourth near-identical boundary.
 *
 * @see https://nextjs.org/docs/app/api-reference/file-conventions/error
 */

import { useEffect, useState, type ReactNode } from 'react';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { LogIn } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card, CardHeader, CardTitle, CardDescription, CardContent } from '@/components/ui/card';
import { ErrorCard } from '@/components/ui/error-card';
import { logger } from '@/lib/logging';
import { authClient } from '@/lib/auth/client';
import { trackError, ErrorSeverity } from '@/lib/errors/sentry';
import { useErrorReference } from '@/lib/hooks/use-error-reference';

export interface RouteErrorFallbackAction {
  /** Button label, e.g. "Dashboard" */
  label: string;
  /** Destination path */
  href: string;
  /** Optional leading icon */
  icon?: ReactNode;
  /**
   * How to navigate (default: `'router'`).
   *
   * - `'router'` — client-side `router.push()`. Correct within a working shell.
   * - `'reload'` — full document load. Correct for root/public boundaries,
   *   where the shell itself may be what broke.
   */
  navigate?: 'router' | 'reload';
}

export interface RouteErrorBoundaryProps {
  /** The error Next.js handed the boundary */
  error: Error & { digest?: string };
  /**
   * The retry callback Next.js handed the boundary. Not `reset`: `reset` only
   * re-renders, so a page whose server data load failed would fail the same
   * way again. `retry` re-fetches the segment first.
   */
  retry: () => void;
  /** Identifies the boundary in logs, e.g. `"AdminError"` */
  boundaryName: string;
  /** Sentry `boundary` tag, e.g. `"admin"` */
  tag: string;
  /** Card title */
  title: string;
  /** Card description */
  description: string;
  /** Secondary action shown next to "Try again" */
  fallback: RouteErrorFallbackAction;
  /**
   * Check whether the session is still valid and, when it is not, show a
   * "Session Expired → Sign in" card instead of the generic error card.
   * Only meaningful behind authentication (default: `false`).
   */
  checkSession?: boolean;
  /** Extra Sentry context merged into `extra` alongside the digest */
  extra?: Record<string, string>;
  /** Container min-height class, forwarded to `ErrorCard` */
  containerClassName?: string;
  /** Optional footer content, forwarded to `ErrorCard` */
  footer?: ReactNode;
}

export function RouteErrorBoundary({
  error,
  retry,
  boundaryName,
  tag,
  title,
  description,
  fallback,
  checkSession = false,
  extra,
  containerClassName,
  footer,
}: RouteErrorBoundaryProps): React.ReactElement {
  const router = useRouter();
  const t = useTranslations('errors');
  const [isSessionExpired, setIsSessionExpired] = useState(false);
  const { reference, report } = useErrorReference(error);

  // Log and report exactly once per error. `isSessionExpired` is deliberately
  // NOT a dependency: this effect is what sets it, so tracking it would make
  // the effect self-triggering and every session-expiry error would produce two
  // log lines and two Sentry events.
  useEffect(() => {
    logger.error('Route error boundary triggered', error, {
      boundaryName,
      errorType: 'boundary',
      digest: error.digest,
    });

    const eventId = trackError(error, {
      tags: {
        boundary: tag,
        errorType: 'boundary',
      },
      extra: {
        digest: error.digest,
        ...extra,
      },
      level: ErrorSeverity.Error,
    });

    report('route', eventId);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- one report per error; see comment above
  }, [error]);

  useEffect(() => {
    if (!checkSession) return;

    const verifySession = async (): Promise<void> => {
      try {
        // better-auth always resolves to a `{ data, error }` envelope — the
        // session itself is `data`. Testing the envelope for truthiness would
        // never fire, so the expiry card would only ever appear on a thrown
        // request.
        //
        // A missing or expired session comes back as a 200 with null `data`,
        // and a failed refresh as a 401. Anything else is the lookup failing,
        // not the session: an auth outage should offer "try again", not tell a
        // signed-in user to sign in.
        //
        // Each new error re-checks, so a valid session clears an expiry card an
        // earlier error raised (signed in again in another tab, say).
        const { data: session, error: sessionError } = await authClient.getSession();
        if (session) {
          setIsSessionExpired(false);
        } else if (!sessionError || sessionError.status === 401) {
          setIsSessionExpired(true);
          logger.warn('Session expired in error boundary', { boundaryName });
        } else {
          logger.warn('Session check failed in error boundary', {
            boundaryName,
            status: sessionError.status,
          });
        }
      } catch (checkError) {
        // The request itself failed, so the session is unknown — keep the
        // normal error card and its retry.
        logger.warn('Session check failed in error boundary', {
          boundaryName,
          error: checkError instanceof Error ? checkError.message : String(checkError),
        });
      }
    };

    void verifySession();
  }, [checkSession, boundaryName, error]);

  // Session expired — a sign-in prompt is more useful than "try again"
  if (isSessionExpired) {
    return (
      <div className="flex min-h-[400px] items-center justify-center p-4">
        <Card className="w-full max-w-md">
          <CardHeader>
            <div className="flex items-center gap-2">
              <LogIn className="h-5 w-5 text-blue-500" />
              <CardTitle>{t('sessionExpired.title')}</CardTitle>
            </div>
            <CardDescription>{t('sessionExpired.description')}</CardDescription>
          </CardHeader>
          <CardContent>
            <Button onClick={() => router.push('/login')} className="w-full">
              {t('sessionExpired.signIn')}
            </Button>
          </CardContent>
        </Card>
      </div>
    );
  }

  return (
    <ErrorCard
      title={title}
      description={description}
      error={error}
      reference={reference}
      containerClassName={containerClassName}
      actions={[
        { label: t('generic.tryAgain'), onClick: retry },
        {
          label: fallback.label,
          onClick: () => {
            if (fallback.navigate === 'reload') {
              window.location.href = fallback.href;
              return;
            }
            router.push(fallback.href);
          },
          variant: 'outline',
          icon: fallback.icon,
        },
      ]}
      footer={footer}
    />
  );
}
