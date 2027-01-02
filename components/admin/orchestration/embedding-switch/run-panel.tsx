'use client';

/**
 * The embedding switch card while a switch holds the install (§132 t-1254):
 * re-embedding, ready (with or without unfinished documents) and switching.
 * The words are the boards' ("Running", "Ready") in the agreed design.
 *
 * Cancel and Switch now each ask once before acting. Switch now sends
 * `acceptUnfinished: true` only when documents are unfinished, and only from
 * the dialog that says what that costs them.
 */

import * as React from 'react';
import { useFormatter, useTranslations } from 'next-intl';

import { SharedSettingsSaveHint } from '@/components/admin/shared-settings-access';
import { ConfirmAction } from '@/components/admin/orchestration/embedding-switch/confirm-action';
import {
  OrgProgressTable,
  UnfinishedList,
  useOrgName,
} from '@/components/admin/orchestration/embedding-switch/org-progress';
import {
  progressOf,
  unfinished,
} from '@/components/admin/orchestration/embedding-switch/run-summary';
import { Button } from '@/components/ui/button';
import { NO_SERVER_FIELDS, useSaveFailure } from '@/lib/hooks/use-save-failure';
import type {
  EmbeddingSwitchRun,
  EmbeddingSwitchRunOrg,
} from '@/lib/orchestration/knowledge/embedding-switch/types';

const T = 'englishOnly.orchestration.embeddingSwitch';

const WARNING = 'border-tone-warning-foreground/30 bg-tone-warning text-tone-warning-foreground';

interface Props {
  run: EmbeddingSwitchRun;
  readOnly: boolean;
  /** The last poll failed; the next one is already scheduled. */
  pollFailed: boolean;
  onCancel: () => Promise<void>;
  onCutover: (acceptUnfinished: boolean) => Promise<void>;
  /** Re-read the `GET`. The card stops polling at `ready`, so Switch now reads it before asking. */
  onRefresh: () => Promise<EmbeddingSwitchRun | null>;
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-col gap-1 py-1 text-sm sm:flex-row sm:gap-3">
      <div className="text-muted-foreground sm:w-48 sm:flex-none">{label}</div>
      <div>{children}</div>
    </div>
  );
}

/** Where unfinished documents are, in words: one org by name, else how many. */
function useWhere(): (orgs: EmbeddingSwitchRunOrg[]) => string {
  const t = useTranslations(T);
  const nameOf = useOrgName();
  return (orgs) => {
    if (orgs.length === 1) {
      const [only] = orgs;
      return only.orgId === null ? t('whereNoOrg') : nameOf(only);
    }
    return t('whereOrgs', { count: orgs.length });
  };
}

export function RunPanel({
  run,
  readOnly,
  pollFailed,
  onCancel,
  onCutover,
  onRefresh,
}: Props): React.ReactElement {
  const t = useTranslations(T);
  const format = useFormatter();
  const where = useWhere();
  const cancelSave = useSaveFailure({ fallback: t('saveFailed'), fields: NO_SERVER_FIELDS });
  const switchSave = useSaveFailure({ fallback: t('saveFailed'), fields: NO_SERVER_FIELDS });
  const [asking, setAsking] = React.useState<'cancel' | 'switch' | null>(null);
  const [pending, setPending] = React.useState(false);

  const progress = progressOf(run);
  const percent = format.number(progress, 'percent');
  const left = unfinished(run);
  const showTable = run.orgs.length > 1;
  const strong = (chunks: React.ReactNode) => <strong>{chunks}</strong>;

  /** The time alone for today, else with its date. */
  const when = (iso: string): string => {
    const at = new Date(iso);
    const sameDay = format.dateTime(at, 'short') === format.dateTime(new Date(), 'short');
    return format.dateTime(at, sameDay ? 'time' : 'dateTime');
  };
  const time = when(run.startedAt);

  async function act(
    save: { clear: () => void; report: (err: unknown) => unknown },
    action: () => Promise<void>
  ): Promise<void> {
    save.clear();
    setPending(true);
    try {
      await action();
      setAsking(null);
    } catch (err) {
      save.report(err);
    } finally {
      setPending(false);
    }
  }

  let notice: React.ReactNode;
  let noticeClass = 'border-border bg-muted text-foreground';
  if (run.state === 'switching') {
    notice = t.rich('switching', { strong, to: run.toModelId });
  } else if (run.state === 'ready' && left.count > 0) {
    noticeClass = WARNING;
    notice = t.rich('readyUnfinished', { strong, count: left.count, where: where(left.orgs) });
  } else if (run.state === 'ready') {
    notice = t.rich('readyAll', { strong, to: run.toModelId });
  } else {
    notice = run.startedBy
      ? t.rich('running', {
          strong,
          percent,
          from: run.fromModelId,
          time,
          name: run.startedBy.name,
        })
      : t.rich('runningNoName', { strong, percent, from: run.fromModelId, time });
  }

  const canAct = !readOnly && run.state !== 'switching';

  return (
    <div className="space-y-3">
      <Row label={t('changingTo')}>{run.toModelId}</Row>
      <div role="status" className={`rounded-md border px-3 py-2 text-sm ${noticeClass}`}>
        {notice}
      </div>
      {run.providerUnreachableSince !== null && (
        <div role="status" className={`rounded-md border px-3 py-2 text-sm ${WARNING}`}>
          {t.rich('providerUnreachable', {
            strong,
            to: run.toModelId,
            from: run.fromModelId,
            time: when(run.providerUnreachableSince),
          })}
        </div>
      )}
      <div
        role="img"
        aria-label={t('progressLabel', { percent })}
        className="bg-muted h-2 overflow-hidden rounded-full"
      >
        <div className="bg-foreground h-2" style={{ width: `${progress * 100}%` }} />
      </div>
      <div className="flex flex-wrap gap-x-6 gap-y-1 text-sm">
        <div>
          <span className="text-muted-foreground">{t('chunks')}</span>{' '}
          {t('ofTotal', { done: run.chunksDone, total: run.chunksTotal })}
        </div>
        <div>
          <span className="text-muted-foreground">{t('costSoFar')}</span>{' '}
          {format.number(run.costUsd, { style: 'currency', currency: 'USD' })}
        </div>
        <div>
          <span className="text-muted-foreground">{t('failed')}</span>{' '}
          {t('documentCount', { count: run.failedDocuments })}
        </div>
      </div>
      {(run.state === 'embedding' || run.state === 'switching') && (
        <p className="text-muted-foreground text-xs">{t('pace')}</p>
      )}
      {pollFailed && <p className="text-muted-foreground text-xs">{t('pollFailed')}</p>}

      {showTable && <OrgProgressTable run={run} />}
      <UnfinishedList run={run} withOrg={showTable} />

      {run.state !== 'switching' && (
        <>
          <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
            <Button
              type="button"
              variant="outline"
              className="border-tone-danger-foreground/30 text-tone-danger-foreground hover:bg-tone-danger"
              disabled={!canAct}
              onClick={() => setAsking('cancel')}
            >
              {t('cancel')}
            </Button>
            <div className="flex items-center gap-2">
              <SharedSettingsSaveHint />
              <Button
                type="button"
                disabled={!canAct || run.state !== 'ready'}
                onClick={() => {
                  // A ready run can still move (a document added, a retry
                  // that worked): ask with what is true now.
                  // Asked only when the read worked and the run is still
                  // ready; otherwise the card now shows what changed.
                  void onRefresh().then((latest) => {
                    if (latest?.state === 'ready') setAsking('switch');
                  });
                }}
              >
                {t('switchNow')}
              </Button>
            </div>
          </div>
          {run.state === 'embedding' && (
            <p className="text-muted-foreground text-xs">{t('cancelNote')}</p>
          )}
        </>
      )}

      <ConfirmAction
        open={asking === 'cancel'}
        onOpenChange={(open) => setAsking(open ? 'cancel' : null)}
        pending={pending}
        title={t('cancelConfirmTitle')}
        body={<p>{t('cancelConfirmBody', { from: run.fromModelId })}</p>}
        keepLabel={t('keepGoing')}
        actionLabel={t('cancel')}
        pendingLabel={t('cancelling')}
        failure={cancelSave.failure}
        clearFailure={cancelSave.clear}
        onConfirm={() => act(cancelSave, onCancel)}
        destructive
      />
      <ConfirmAction
        open={asking === 'switch'}
        onOpenChange={(open) => setAsking(open ? 'switch' : null)}
        pending={pending}
        title={t('switchConfirmTitle')}
        body={
          <>
            <p>{t('switchConfirmBody', { to: run.toModelId })}</p>
            {left.count > 0 && (
              <p className="font-medium">
                {t('switchConfirmUnfinished', { count: left.count, where: where(left.orgs) })}
              </p>
            )}
          </>
        }
        keepLabel={t('notYet')}
        actionLabel={t('switchNow')}
        pendingLabel={t('switchingButton')}
        failure={switchSave.failure}
        clearFailure={switchSave.clear}
        onConfirm={() => act(switchSave, () => onCutover(left.count > 0))}
      />
    </div>
  );
}
