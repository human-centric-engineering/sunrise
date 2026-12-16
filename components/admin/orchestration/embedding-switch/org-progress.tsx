'use client';

/**
 * The per-org table and the list of unfinished documents on the embedding
 * switch card (§132 t-1254). Both are drawn from the `Run` the one
 * `GET .../embeddings/switch` answered: no row asks the server for anything.
 *
 * Problems first, then orgs under way, then orgs done; orgs not started fold
 * into one "N more organisations" row. Past {@link ROW_CAP} rows the rest wait
 * behind "Show all".
 */

import * as React from 'react';
import { useFormatter, useTranslations } from 'next-intl';

import { Button } from '@/components/ui/button';
import {
  ROW_CAP,
  orgRowState,
  tableRows,
  unfinishedIn,
} from '@/components/admin/orchestration/embedding-switch/run-summary';
import type {
  EmbeddingSwitchRun,
  EmbeddingSwitchRunOrg,
} from '@/lib/orchestration/knowledge/embedding-switch/types';

/** The id the "See which" link jumps to. */
export const UNFINISHED_LIST_ID = 'embedding-switch-unfinished';

const T = 'englishOnly.orchestration.embeddingSwitch';

export function useOrgName(): (org: EmbeddingSwitchRunOrg) => string {
  const t = useTranslations(T);
  return React.useCallback(
    (org: EmbeddingSwitchRunOrg) => (org.orgId === null ? t('noOrg') : (org.name ?? org.orgId)),
    [t]
  );
}

function ShowAllRow({
  hidden,
  colSpan,
  showAll,
  onToggle,
}: {
  hidden: number;
  colSpan: number;
  showAll: boolean;
  onToggle: () => void;
}): React.ReactElement | null {
  const t = useTranslations(T);
  if (hidden <= 0 && !showAll) return null;
  return (
    <tr>
      <td colSpan={colSpan} className="px-3 py-2">
        <Button type="button" variant="link" size="sm" className="h-auto p-0" onClick={onToggle}>
          {showAll ? t('showFewer') : t('showAll', { count: hidden + ROW_CAP })}
        </Button>
        {!showAll && (
          <span className="text-muted-foreground ml-2 text-xs">
            {t('moreRows', { count: hidden })}
          </span>
        )}
      </td>
    </tr>
  );
}

export function OrgProgressTable({ run }: { run: EmbeddingSwitchRun }): React.ReactElement {
  const t = useTranslations(T);
  const format = useFormatter();
  const nameOf = useOrgName();
  const [showAll, setShowAll] = React.useState(false);
  const { listed, waiting } = tableRows(run);
  const shown = showAll ? listed : listed.slice(0, ROW_CAP);
  const money = (n: number) => format.number(n, { style: 'currency', currency: 'USD' });

  return (
    <div className="overflow-x-auto">
      <table className="w-full border-collapse text-sm">
        <thead>
          <tr className="text-muted-foreground border-b text-left">
            <th className="px-3 py-2 font-medium whitespace-nowrap">{t('colOrg')}</th>
            <th className="px-3 py-2 font-medium whitespace-nowrap">{t('colDocuments')}</th>
            <th className="px-3 py-2 font-medium whitespace-nowrap">{t('colState')}</th>
            <th className="px-3 py-2 font-medium whitespace-nowrap">{t('colCost')}</th>
          </tr>
        </thead>
        <tbody>
          {shown.map((org) => {
            const state = orgRowState(org);
            return (
              <tr key={org.orgId ?? '__none__'} className="border-b align-top last:border-0">
                <td className="px-3 py-2">{nameOf(org)}</td>
                <td className="px-3 py-2">
                  {t('ofTotal', { done: org.documentsDone, total: org.documentsTotal })}
                </td>
                <td className="px-3 py-2">
                  {state === 'done' && (
                    <span className="text-green-700 dark:text-green-400">{t('stateDone')}</span>
                  )}
                  {state === 'embedding' && t('stateEmbedding')}
                  {state === 'failed' && (
                    <>
                      <span className="text-red-700 dark:text-red-400">
                        {t('stateFailed', { count: org.failed.length })}
                      </span>
                      <div className="text-muted-foreground text-xs">
                        {t('triedAgain')}{' '}
                        <a href={`#${UNFINISHED_LIST_ID}`} className="underline">
                          {t('seeWhich')}
                        </a>
                      </div>
                    </>
                  )}
                </td>
                <td className="px-3 py-2">{money(org.costUsd)}</td>
              </tr>
            );
          })}
          <ShowAllRow
            hidden={listed.length - shown.length}
            colSpan={4}
            showAll={showAll}
            onToggle={() => setShowAll((v) => !v)}
          />
          {waiting > 0 && (
            <tr>
              <td className="text-muted-foreground px-3 py-2">
                {t('moreWaiting', { count: waiting })}
              </td>
              <td className="px-3 py-2">–</td>
              <td className="text-muted-foreground px-3 py-2">{t('stateWaiting')}</td>
              <td className="px-3 py-2">–</td>
            </tr>
          )}
        </tbody>
      </table>
    </div>
  );
}

interface UnfinishedRow {
  key: string;
  org: EmbeddingSwitchRunOrg;
  document: string;
  why: string;
}

/**
 * Documents not re-embedded yet: each failed one by name with the reason
 * recorded and, once the run is ready, per org a count of any still under way
 * (the `Run` names only failed documents; while re-embedding, the table
 * already shows what is under way). `withOrg` is false with one group to show.
 */
export function UnfinishedList({
  run,
  withOrg,
}: {
  run: EmbeddingSwitchRun;
  withOrg: boolean;
}): React.ReactElement | null {
  const withPending = run.state !== 'embedding';
  const t = useTranslations(T);
  const nameOf = useOrgName();
  const [showAll, setShowAll] = React.useState(false);

  const rows: UnfinishedRow[] = [];
  for (const org of run.orgs) {
    for (const doc of org.failed) {
      rows.push({ key: doc.documentId, org, document: doc.name, why: doc.reason });
    }
    const { pending } = unfinishedIn(org);
    if (withPending && pending > 0) {
      rows.push({
        key: `pending:${org.orgId ?? '__none__'}`,
        org,
        document: t('documentCount', { count: pending }),
        why: t('stillEmbedding'),
      });
    }
  }
  if (rows.length === 0) return null;
  const shown = showAll ? rows : rows.slice(0, ROW_CAP);
  const columns = withOrg ? 3 : 2;

  return (
    <div id={UNFINISHED_LIST_ID} className="mt-3 overflow-x-auto">
      <table className="w-full border-collapse text-sm">
        <thead>
          <tr className="text-muted-foreground border-b text-left">
            {withOrg && <th className="px-3 py-2 font-medium whitespace-nowrap">{t('colOrg')}</th>}
            <th className="px-3 py-2 font-medium whitespace-nowrap">{t('colDocument')}</th>
            <th className="px-3 py-2 font-medium whitespace-nowrap">{t('colWhy')}</th>
          </tr>
        </thead>
        <tbody>
          {shown.map((row) => (
            <tr key={row.key} className="border-b align-top last:border-0">
              {withOrg && <td className="px-3 py-2">{nameOf(row.org)}</td>}
              <td className="px-3 py-2">{row.document}</td>
              <td className="px-3 py-2">{row.why}</td>
            </tr>
          ))}
          <ShowAllRow
            hidden={rows.length - shown.length}
            colSpan={columns}
            showAll={showAll}
            onToggle={() => setShowAll((v) => !v)}
          />
        </tbody>
      </table>
    </div>
  );
}
