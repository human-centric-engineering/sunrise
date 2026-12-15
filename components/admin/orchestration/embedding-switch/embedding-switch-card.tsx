'use client';

/**
 * The "Embedding model" card on the orchestration settings page (§132
 * t-1254), in the four states the agreed design's boards draw: choosing,
 * re-embedding, ready (some not finished), and after.
 *
 * Everything it shows comes from the one `GET .../embeddings/switch`
 * (`EmbeddingSwitchView`): the per-org table makes no call per row. It
 * re-reads that `GET` every {@link POLL_INTERVAL_MS} while the run is
 * `embedding` or `switching`, and stops on any other state and on unmount.
 *
 * Platform admins, at the install org at `multi`. Anywhere else the `GET`
 * answers 403 and the card shows the server's words in place of its body.
 *
 * @see .context/admin/orchestration-embedding-switch.md
 */

import * as React from 'react';
import { useFormatter, useTranslations } from 'next-intl';

import { useSharedSettingsReadOnly } from '@/components/admin/shared-settings-access';
import {
  ChoosingPanel,
  type EmbeddingModelOption,
} from '@/components/admin/orchestration/embedding-switch/choosing-panel';
import { useOrgName } from '@/components/admin/orchestration/embedding-switch/org-progress';
import { RunPanel } from '@/components/admin/orchestration/embedding-switch/run-panel';
import {
  POLL_INTERVAL_MS,
  isRunInProgress,
  shouldPoll,
  unfinished,
} from '@/components/admin/orchestration/embedding-switch/run-summary';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { APIClientError, apiClient } from '@/lib/api/client';
import { API } from '@/lib/api/endpoints';
import type {
  EmbeddingSwitchRun,
  EmbeddingSwitchView,
} from '@/lib/orchestration/knowledge/embedding-switch/types';

const T = 'englishOnly.orchestration.embeddingSwitch';

interface Props {
  /** The active embedding models from the matrix, by row id, for a change with nothing stored. */
  options: EmbeddingModelOption[];
}

type Load =
  | { status: 'loading' }
  | { status: 'failed'; message: string | null }
  | { status: 'ready'; view: EmbeddingSwitchView };

function readView(): Promise<EmbeddingSwitchView> {
  return apiClient.get<EmbeddingSwitchView>(API.ADMIN.ORCHESTRATION.EMBEDDING_SWITCH);
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-col gap-1 py-1 text-sm sm:flex-row sm:gap-3">
      <div className="text-muted-foreground sm:w-48 sm:flex-none">{label}</div>
      <div>{children}</div>
    </div>
  );
}

/** The "After" board's notice: when it switched, and what is still catching up. */
function AfterNotice({ run }: { run: EmbeddingSwitchRun }): React.ReactElement {
  const t = useTranslations(T);
  const format = useFormatter();
  const nameOf = useOrgName();
  const left = unfinished(run);
  const at = run.switchedAt ? new Date(run.switchedAt) : null;
  let where = '';
  if (left.orgs.length === 1) {
    const [only] = left.orgs;
    where = only.orgId === null ? t('whereNoOrg') : nameOf(only);
  } else {
    where = t('whereOrgs', { count: left.orgs.length });
  }
  return (
    <div
      role="status"
      className="rounded-md border border-green-200 bg-green-50 px-3 py-2 text-sm text-green-900 dark:border-green-800 dark:bg-green-950 dark:text-green-200"
    >
      {at
        ? t.rich('after', {
            strong: (chunks) => <strong>{chunks}</strong>,
            date: format.dateTime(at, 'short'),
            time: format.dateTime(at, 'time'),
            to: run.toModelId,
          })
        : t.rich('afterNoTime', {
            strong: (chunks) => <strong>{chunks}</strong>,
            to: run.toModelId,
          })}{' '}
      {left.count > 0 ? t('afterCatchingUp', { count: left.count, where }) : t('afterMessages')}
    </div>
  );
}

export function EmbeddingSwitchCard({ options }: Props): React.ReactElement {
  const t = useTranslations(T);
  const readOnly = useSharedSettingsReadOnly();
  const [load, setLoad] = React.useState<Load>({ status: 'loading' });
  const [pollFailed, setPollFailed] = React.useState(false);
  const [refreshFailed, setRefreshFailed] = React.useState(false);
  // Bumped after every poll, answered or not, so the effect schedules the next.
  const [polls, setPolls] = React.useState(0);
  const mounted = React.useRef(true);

  React.useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  // `keepOnError`: a read after a change that went through. A failure then
  // keeps what is shown and says so, rather than hiding the card.
  // Answers the view it read, or null when the read failed.
  const reload = React.useCallback(
    async (keepOnError = false): Promise<EmbeddingSwitchView | null> => {
      try {
        const view = await readView();
        if (!mounted.current) return null;
        setRefreshFailed(false);
        setPollFailed(false);
        setLoad({ status: 'ready', view });
        return view;
      } catch (err) {
        if (!mounted.current) return null;
        if (keepOnError) {
          setRefreshFailed(true);
          return null;
        }
        setLoad({
          status: 'failed',
          message: err instanceof APIClientError && err.status === 403 ? err.message : null,
        });
        return null;
      }
    },
    []
  );

  React.useEffect(() => {
    void reload();
  }, [reload]);

  const view = load.status === 'ready' ? load.view : null;
  const run = view?.run ?? null;
  const inProgress = run !== null && isRunInProgress(run) ? run : null;

  // Poll while progress moves on its own. Each poll bumps `polls`, which
  // re-runs this effect and schedules the next read; an answer in any other
  // state, or unmounting, clears the timer and stops.
  React.useEffect(() => {
    if (!shouldPoll(run)) return;
    let live = true;
    const timer = setTimeout(() => {
      readView().then(
        (next) => {
          if (!live) return;
          setPollFailed(false);
          setRefreshFailed(false);
          setLoad({ status: 'ready', view: next });
          setPolls((n) => n + 1);
        },
        () => {
          if (!live) return;
          setPollFailed(true);
          setPolls((n) => n + 1);
        }
      );
    }, POLL_INTERVAL_MS);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [run, polls]);

  const setRun = React.useCallback((next: EmbeddingSwitchRun) => {
    setPollFailed(false);
    setRefreshFailed(false);
    setLoad((prev) =>
      prev.status === 'ready' ? { status: 'ready', view: { ...prev.view, run: next } } : prev
    );
  }, []);

  const cancel = React.useCallback(async () => {
    const next = await apiClient.post<EmbeddingSwitchRun>(
      API.ADMIN.ORCHESTRATION.EMBEDDING_SWITCH_CANCEL
    );
    setRun(next);
  }, [setRun]);

  const cutover = React.useCallback(
    async (acceptUnfinished: boolean) => {
      let next: EmbeddingSwitchRun;
      try {
        next = await apiClient.post<EmbeddingSwitchRun>(
          API.ADMIN.ORCHESTRATION.EMBEDDING_SWITCH_CUTOVER,
          { body: { acceptUnfinished } }
        );
      } catch (err) {
        // A refusal (not ready, documents unfinished) means what the card
        // shows is out of date: read the run again, then show the refusal.
        await reload(true);
        throw err;
      }
      setRun(next);
      // The model in use changes at the switch: read it again.
      if (next.state === 'done') await reload(true);
    },
    [setRun, reload]
  );

  let body: React.ReactNode;
  if (load.status === 'loading') {
    body = <p className="text-muted-foreground text-sm">{t('loading')}</p>;
  } else if (load.status === 'failed') {
    body = (
      <div role="alert" className="flex flex-wrap items-center justify-between gap-3 text-sm">
        <p>{load.message ?? t('loadFailed')}</p>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => {
            setLoad({ status: 'loading' });
            void reload();
          }}
        >
          {t('tryAgain')}
        </Button>
      </div>
    );
  } else {
    const current = load.view.current;
    body = (
      <div className="space-y-3">
        {refreshFailed && <p className="text-muted-foreground text-xs">{t('refreshFailed')}</p>}
        <Row label={t('inUse')}>
          {current
            ? inProgress
              ? t('modelLineShort', { model: current.modelId, provider: current.provider })
              : t('modelLine', {
                  model: current.modelId,
                  provider: current.provider,
                  dimensions: String(current.dimensions),
                })
            : t('inUseNone')}
        </Row>
        {inProgress ? (
          <RunPanel
            run={inProgress}
            readOnly={readOnly}
            pollFailed={pollFailed}
            onCancel={cancel}
            onCutover={cutover}
            onRefresh={async () => (await reload(true))?.run ?? null}
          />
        ) : (
          <>
            {run?.state === 'done' && <AfterNotice run={run} />}
            <ChoosingPanel
              key={run?.id ?? 'none'}
              view={load.view}
              options={options}
              readOnly={readOnly}
              onStarted={setRun}
              onChangedDirectly={async () => {
                await reload(true);
              }}
            />
          </>
        )}
      </div>
    );
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">{t('title')}</CardTitle>
        <CardDescription className="max-w-2xl">{t('description')}</CardDescription>
      </CardHeader>
      <CardContent>{body}</CardContent>
    </Card>
  );
}
