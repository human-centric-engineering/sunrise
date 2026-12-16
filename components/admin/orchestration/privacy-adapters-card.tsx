'use client';

/**
 * PrivacyAdaptersCard — every privacy adapter this install runs (§128 t-1248)
 *
 * Read-only. Lists each registered detector and sensitivity classifier from
 * `GET /api/v1/admin/orchestration/privacy/adapters`: where it sends the text
 * it reads, its country, what its failure does, its health and, for an
 * outside service at `multi`, how many orgs the privacy layer would call it
 * for. A core adapter the app replaced stays in the list, greyed, as not
 * running, and a notice names it and what runs in its place.
 *
 * One request when the card mounts and one per press of "Check again", never
 * on a timer: the request runs every adapter's health check, and the page's
 * requests count against the admin rate cap.
 *
 * When the app's init (or a core adapter's install) failed, the registry is
 * not what the app meant to run, so the card says so in place of the table.
 *
 * Nothing is added or configured here: adapters are registered in the app's
 * code (`lib/app/privacy-adapters.ts`), and an org's approvals are set on the
 * org's own page.
 */

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslations } from 'next-intl';
import { Loader2, RefreshCw } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { FieldHelp } from '@/components/ui/field-help';
import { apiClient } from '@/lib/api/client';
import { API } from '@/lib/api/endpoints';
import { cn } from '@/lib/utils';

export type PrivacyAdapterHealthView =
  | { status: 'no_check' }
  | { status: 'responding' }
  | {
      status: 'not_responding';
      reason: 'reported' | 'threw' | 'timeout' | 'unreadable';
      detail: string | null;
    };

export interface PrivacyAdapterRowView {
  id: string;
  kind: 'detector' | 'classifier' | 'processor';
  source: 'sunrise' | 'app';
  egress: 'in_process' | 'self_hosted' | 'external';
  jurisdiction: string | null;
  required: boolean | null;
  timeoutMs: number;
  replaces: string | null;
  /** The media types a processor reads; `null` for the other kinds. */
  mediaTypes: string[] | null;
  health: PrivacyAdapterHealthView;
  approvals: { approved: number; of: number } | null;
}

export interface PrivacyAdaptersView {
  tenancy: 'single' | 'multi';
  appInitFailure: { message: string; remedy: string } | null;
  coreFailure: { message: string; remedy: string } | null;
  adapters: PrivacyAdapterRowView[];
  replaced: { id: string; kind: 'detector' | 'classifier'; replacedBy: string }[];
  checkedAt: string;
}

const EGRESS_TINT: Record<PrivacyAdapterRowView['egress'], string> = {
  in_process: 'bg-muted text-muted-foreground',
  self_hosted: 'bg-sky-100 text-sky-800 dark:bg-sky-900/40 dark:text-sky-200',
  external: 'bg-orange-100 text-orange-800 dark:bg-orange-900/40 dark:text-orange-200',
};

const code = (chunks: ReactNode) => <code className="font-mono text-xs">{chunks}</code>;

export function PrivacyAdaptersCard() {
  // English-only (#1450): the orchestration console stays English, catalogued
  // so an app can reword it.
  const t = useTranslations('englishOnly.orchestration.privacyAdapters');
  const [view, setView] = useState<PrivacyAdaptersView | null>(null);
  const [failed, setFailed] = useState(false);
  const [loading, setLoading] = useState(true);
  // A press while a check runs starts no second one, and an answer that
  // arrives after the card unmounted is dropped.
  const inFlight = useRef(false);
  const mounted = useRef(true);

  const load = useCallback(async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    setLoading(true);
    setFailed(false);
    try {
      const data = await apiClient.get<PrivacyAdaptersView>(
        API.ADMIN.ORCHESTRATION.PRIVACY_ADAPTERS
      );
      if (!mounted.current) return;
      setView(data);
      setFailed(false);
    } catch {
      if (!mounted.current) return;
      // An earlier answer is not shown under the failure: its health is stale.
      setView(null);
      setFailed(true);
    } finally {
      inFlight.current = false;
      if (mounted.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    mounted.current = true;
    void load();
    return () => {
      mounted.current = false;
    };
  }, [load]);

  const timeout = (state: string, ms: number) =>
    ms < 1000 ? t('withTimeoutMs', { state, ms }) : t('withTimeoutS', { state, s: ms / 1000 });

  const ifItFails = (row: PrivacyAdapterRowView) => {
    if (row.kind === 'processor') {
      // A file it fails on goes to the next processor; the timeout is the app's to set.
      return row.source === 'app' ? timeout(t('nextReads'), row.timeoutMs) : t('nextReads');
    }
    if (row.required === null) return t('byPolicy');
    const state = row.required ? t('required') : t('optional');
    // The timeout is shown for the app's adapters: core's are Sunrise's to tune.
    return row.source === 'app' ? timeout(state, row.timeoutMs) : state;
  };

  const health = (h: PrivacyAdapterHealthView) => {
    if (h.status === 'no_check') {
      return <span className="text-muted-foreground">{t('healthNoCheck')}</span>;
    }
    if (h.status === 'responding') {
      return <span className="text-green-700 dark:text-green-400">● {t('healthResponding')}</span>;
    }
    const why =
      h.reason === 'timeout'
        ? t('healthTimeout')
        : h.reason === 'threw'
          ? t('healthThrew')
          : h.reason === 'unreadable'
            ? t('healthUnreadable')
            : h.detail;
    return (
      <>
        <span className="text-red-700 dark:text-red-400">● {t('healthNotResponding')}</span>
        {/* Text, never markup: an adapter's detail is its own words. */}
        {why && <div className="text-muted-foreground text-xs break-words">{why}</div>}
      </>
    );
  };

  // Both can be set at once, and neither may hide the other: each has its own fix.
  const failures = [
    ...(view?.coreFailure ? [{ heading: t('coreFailed'), ...view.coreFailure }] : []),
    ...(view?.appInitFailure ? [{ heading: t('appInitFailed'), ...view.appInitFailure }] : []),
  ];
  const setupFailed = failures.length > 0;

  const appAdapters = view ? view.adapters.filter((a) => a.source === 'app').length : 0;
  // A replaced core adapter's row sits just before the one that runs in its place.
  const replacedFor = (row: PrivacyAdapterRowView) =>
    view?.replaced.find((r) => r.kind === row.kind && r.replacedBy === row.id) ?? null;

  return (
    <Card className="min-w-0">
      <CardHeader>
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 flex-1">
            <CardTitle className="text-base">
              {t('title')}{' '}
              <FieldHelp title={t('helpTitle')}>
                <p>{t('help')}</p>
                <p className="mt-2">{t('helpOrgs')}</p>
              </FieldHelp>
            </CardTitle>
            <p className="text-muted-foreground text-xs">{t('description')}</p>
          </div>
          <div className="flex items-center gap-1">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void load()}
              disabled={loading}
            >
              {loading ? (
                <Loader2 className="mr-1 h-4 w-4 animate-spin" aria-hidden />
              ) : (
                <RefreshCw className="mr-1 h-4 w-4" aria-hidden />
              )}
              {loading ? t('checking') : t('checkAgain')}
            </Button>
            <FieldHelp title={t('checkAgainHelpTitle')}>
              <p>{t('checkAgainHelp')}</p>
            </FieldHelp>
          </div>
        </div>
      </CardHeader>
      <CardContent className="space-y-3">
        {!view && loading && <p className="text-muted-foreground text-sm">{t('loading')}</p>}
        {failed && <p className="text-destructive text-sm">{t('loadFailed')}</p>}

        {view &&
          failures.map((failure) => (
            <div
              key={failure.heading}
              role="alert"
              className="border-destructive/50 bg-destructive/5 space-y-2 rounded-md border p-3 text-sm"
            >
              <p className="font-medium">{failure.heading}</p>
              <p>
                <span className="font-medium">{t('failureWhat')}</span>{' '}
                <span className="break-words">{failure.message}</span>
              </p>
              <p>
                <span className="font-medium">{t('failureRemedy')}</span>{' '}
                <span className="break-words">{failure.remedy}</span>
              </p>
            </div>
          ))}

        {view && !setupFailed && (
          <>
            {view.replaced.length > 0 && (
              <div
                role="status"
                className="rounded-md border border-amber-500/50 bg-amber-500/10 p-3 text-sm"
              >
                <p className="font-medium">
                  {t('replacedHeading', { count: view.replaced.length })}
                </p>
                {view.replaced.map((r) => (
                  <p key={`${r.kind}:${r.id}`}>
                    {t.rich('replacedItem', { replaced: r.id, by: r.replacedBy, code })}
                  </p>
                ))}
              </div>
            )}

            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="text-muted-foreground border-b text-left">
                    <th className="px-2 py-2 font-medium whitespace-nowrap">
                      {t('columnAdapter')}
                    </th>
                    <th className="px-2 py-2 font-medium whitespace-nowrap">{t('columnFrom')}</th>
                    <th className="px-2 py-2 font-medium whitespace-nowrap">
                      {t('columnSendsTo')}
                    </th>
                    <th className="px-2 py-2 font-medium whitespace-nowrap">
                      {t('columnCountry')}
                    </th>
                    <th className="px-2 py-2 font-medium whitespace-nowrap">
                      {t('columnIfItFails')}
                    </th>
                    <th className="px-2 py-2 font-medium whitespace-nowrap">{t('columnHealth')}</th>
                  </tr>
                </thead>
                <tbody>
                  {view.adapters.flatMap((row) => {
                    const replaced = replacedFor(row);
                    const rows = [];
                    if (replaced) {
                      rows.push(
                        <tr
                          key={`replaced:${replaced.kind}:${replaced.id}`}
                          className="text-muted-foreground border-b align-top"
                        >
                          <td className="px-2 py-2">
                            <code className="font-mono text-xs">{replaced.id}</code>
                          </td>
                          <td className="px-2 py-2">{t('fromSunrise')}</td>
                          <td className="px-2 py-2">
                            {t.rich('replacedBy', { id: replaced.replacedBy, code })}
                          </td>
                          <td className="px-2 py-2">{t('noCountry')}</td>
                          <td className="px-2 py-2">{t('noCountry')}</td>
                          <td className="px-2 py-2">{t('notRunning')}</td>
                        </tr>
                      );
                    }
                    rows.push(
                      <tr key={`${row.kind}:${row.id}`} className="border-b align-top">
                        <td className="px-2 py-2">
                          <code className="font-mono text-xs">{row.id}</code>
                          {row.kind === 'classifier' && (
                            <div className="text-muted-foreground text-xs">{t('classifier')}</div>
                          )}
                          {row.kind === 'processor' && (
                            <div className="text-muted-foreground text-xs">{t('processor')}</div>
                          )}
                        </td>
                        <td className="px-2 py-2 whitespace-nowrap">
                          {row.source === 'sunrise' ? t('fromSunrise') : t('fromApp')}
                        </td>
                        <td className="px-2 py-2">
                          <span
                            className={cn(
                              'inline-block rounded-full px-2 py-0.5 text-xs whitespace-nowrap',
                              EGRESS_TINT[row.egress]
                            )}
                          >
                            {row.egress === 'in_process'
                              ? t('egressInProcess')
                              : row.egress === 'self_hosted'
                                ? t('egressSelfHosted')
                                : t('egressExternal')}
                          </span>
                          {row.approvals && (
                            <div className="text-muted-foreground mt-1 text-xs">
                              {t('approvals', row.approvals)}
                            </div>
                          )}
                        </td>
                        <td className="px-2 py-2">{row.jurisdiction ?? t('noCountry')}</td>
                        <td className="px-2 py-2 whitespace-nowrap">{ifItFails(row)}</td>
                        <td className="px-2 py-2">{health(row.health)}</td>
                      </tr>
                    );
                    return rows;
                  })}
                </tbody>
              </table>
            </div>

            {appAdapters === 0 && <p className="text-sm">{t('noAppAdapters')}</p>}
          </>
        )}

        <p className="text-muted-foreground text-xs">
          {t('footer')}{' '}
          <FieldHelp title={t('footerHelpTitle')}>
            <p>{t.rich('footerHelp', { code })}</p>
          </FieldHelp>
        </p>
      </CardContent>
    </Card>
  );
}
