'use client';

import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { useRouter, useSearchParams } from 'next/navigation';
import { useMemo, useState } from 'react';
import { useTranslations } from 'next-intl';
import { authClient } from '@/lib/auth/client';
import { createSignInSchema, type SignInInput } from '@/lib/validations/auth';
import { useAnalytics, EVENTS } from '@/lib/analytics';
import { isRecord } from '@/lib/utils';
import { safeCallbackUrl } from '@/lib/security';
import { Button } from '@/components/ui/button';
import { Loader2, CheckCircle2 } from 'lucide-react';
import { Input } from '@/components/ui/input';
import { PasswordInput } from '@/components/ui/password-input';
import { Label } from '@/components/ui/label';
import { FormError, SaveError } from '@/components/forms/form-error';
import { NoScriptNotice } from '@/components/forms/no-script-notice';
import { OAuthButtons } from '@/components/forms/oauth-buttons';
import { AUTH_LANDING_ROUTE } from '@/lib/auth-landing/route';
import { useSaveFailure } from '@/lib/hooks/use-save-failure';

interface LoginFormProps {
  /**
   * Origins an absolute `callbackUrl` may name: the install host and a live
   * org subdomain, decided by the login page on the server (§140 t-1139).
   * Empty, the default, follows root-relative paths only.
   */
  returnOrigins?: readonly string[];
}

/**
 * Login Form Component
 *
 * Handles user authentication with email/password and OAuth providers.
 * Uses react-hook-form with Zod validation and better-auth for authentication.
 *
 * Features:
 * - OAuth authentication (Google)
 * - Email/password authentication
 * - Form validation with Zod schema
 * - Loading states during submission
 * - Error handling and display (including OAuth errors from URL)
 * - Callback URL preservation for post-login redirect
 */
export function LoginForm({ returnOrigins = [] }: LoginFormProps = {}) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const callbackUrl = safeCallbackUrl(
    searchParams.get('callbackUrl'),
    AUTH_LANDING_ROUTE,
    returnOrigins
  );
  const { track, identify } = useAnalytics();
  const t = useTranslations('auth');
  const tv = useTranslations('validation');
  const signInSchema = useMemo(() => createSignInSchema(tv), [tv]);

  const [isLoading, setIsLoading] = useState(false);
  const {
    register,
    handleSubmit,
    formState: { errors, isSubmitted },
  } = useForm<SignInInput>({
    resolver: zodResolver(signInSchema),
    mode: 'onTouched',
    defaultValues: {
      email: '',
      password: '',
    },
  });

  const save = useSaveFailure({
    fallback: t('shared.unexpectedError'),
    errors,
  });
  const [attemptedEmail, setAttemptedEmail] = useState<string | null>(null);
  const [notVerified, setNotVerified] = useState(false);
  const [isSendingVerification, setIsSendingVerification] = useState(false);
  const [verificationSent, setVerificationSent] = useState(false);
  const verification = useSaveFailure({
    fallback: t('shared.sendVerificationFailed'),
  });

  // An OAuth sign-in that failed comes back in the URL: it is shown where a
  // failed sign-in is, until the form's own Save is pressed
  // (`isSubmitted`), even if that press was blocked: a blocked save's summary
  // clears itself as fields are fixed (t-1013).
  const oauthError = searchParams.get('error');
  const oauthErrorDescription = searchParams.get('error_description');
  const oauthMessage = oauthError ? oauthErrorDescription || t('shared.oauthFailed') : null;
  // From better-auth's code, not its wording: a fork may reword the message.
  const unverified = notVerified && !!attemptedEmail && !!save.failure;

  // Handle sending verification email directly from login form
  const handleSendVerification = async () => {
    if (!attemptedEmail) return;

    setIsSendingVerification(true);
    verification.clear();

    try {
      const response = await fetch('/api/auth/send-verification-email', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: attemptedEmail }),
      });

      if (!response.ok) {
        const raw: unknown = await response.json().catch(() => ({}));
        verification.show(
          isRecord(raw) && typeof raw.message === 'string'
            ? raw.message
            : t('login.form.sendVerificationFailed')
        );
        return;
      }

      setVerificationSent(true);
    } catch (err) {
      // A network failure: the browser's own text says nothing useful.
      verification.report(err);
    } finally {
      setIsSendingVerification(false);
    }
  };

  const onSubmit = async (data: SignInInput) => {
    try {
      setIsLoading(true);
      setAttemptedEmail(data.email);
      setNotVerified(false);
      // Reset verification states for new login attempt
      setVerificationSent(false);
      verification.clear();

      await authClient.signIn.email(
        {
          email: data.email,
          password: data.password,
        },
        {
          onRequest: () => {
            // Request started
          },
          onSuccess: async () => {
            // Get session to identify user before tracking
            const { data: session } = await authClient.getSession();
            if (session?.user?.id) {
              await identify(session.user.id);
            }
            await track(EVENTS.USER_LOGGED_IN, { method: 'email' });
            // Redirect to callback URL or dashboard. An absolute one is an org
            // host (§140 t-1139): another origin, so a full navigation.
            if (callbackUrl.startsWith('/')) {
              router.push(callbackUrl);
              router.refresh();
            } else {
              window.location.assign(callbackUrl);
            }
          },
          onError: (ctx) => {
            if (ctx.response?.status === 429) {
              save.show(t('login.form.tooManyAttempts'));
            } else {
              setNotVerified(ctx.error.code === 'EMAIL_NOT_VERIFIED');
              save.show(ctx.error.message || t('login.form.invalidCredentials'));
            }
            setIsLoading(false);
          },
        }
      );
    } catch (err) {
      save.report(err);
      setIsLoading(false);
    }
  };

  return (
    <div className="space-y-4">
      {/* Above the OAuth buttons, which need JavaScript too */}
      <NoScriptNotice />

      {/* OAuth Buttons */}
      <OAuthButtons callbackUrl={callbackUrl} returnOrigins={returnOrigins} />

      {/* Email/Password Form */}
      <form
        method="post"
        noValidate
        onSubmit={save.submit(handleSubmit(onSubmit, save.invalid))}
        className="space-y-4"
      >
        {/* Email Field */}
        <div className="space-y-2">
          <Label htmlFor="email">{t('fields.email')}</Label>
          <Input
            id="email"
            type="email"
            placeholder="you@example.com"
            autoComplete="email"
            disabled={isLoading}
            {...register('email')}
          />
          <FormError message={errors.email?.message} />
        </div>

        {/* Password Field */}
        <div className="space-y-2">
          <Label htmlFor="password">{t('fields.password')}</Label>
          <PasswordInput
            id="password"
            placeholder="••••••••"
            autoComplete="current-password"
            disabled={isLoading}
            {...register('password')}
          />
          <FormError message={errors.password?.message} />
        </div>

        {/* A failed sign-in, beside Sign In */}
        <SaveError failure={save.failure} />
        {!isSubmitted && !save.failure && oauthMessage && <FormError message={oauthMessage} />}
        {/* Show send verification email button for unverified email errors */}
        {unverified && (
          <div className="space-y-3">
            {verificationSent ? (
              <div className="flex items-center gap-2 rounded-md bg-green-50 p-3 text-sm text-green-800 dark:bg-green-900/20 dark:text-green-400">
                <CheckCircle2 className="h-4 w-4 shrink-0" />
                <span>{t('login.form.verificationSent')}</span>
              </div>
            ) : (
              <>
                <Button
                  type="button"
                  variant="outline"
                  className="w-full"
                  disabled={isSendingVerification}
                  onClick={() => void handleSendVerification()}
                >
                  {isSendingVerification ? (
                    <>
                      <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                      {t('shared.sending')}
                    </>
                  ) : (
                    t('shared.sendVerificationEmail')
                  )}
                </Button>
                <SaveError failure={verification.failure} />
              </>
            )}
          </div>
        )}

        {/* Submit Button */}
        <Button type="submit" className="w-full" disabled={isLoading}>
          {isLoading ? t('login.form.signingIn') : t('login.form.submit')}
        </Button>
      </form>
    </div>
  );
}
