'use client';

/**
 * The embedding switch card with no switch running (§132 t-1254): the model
 * in use, the picker, and "What switching will do" from the estimate. The
 * words are the "Main" board's. After a switch the "After" notice sits above
 * it (`AfterNotice`).
 *
 * Picking a model asks for the estimate once. While no document is stored
 * (`current` is null, or the estimate counts no chunk) there is nothing for a
 * switch to re-embed, so the model is set on the settings directly; stored
 * message vectors do not stop it (t-1256). If the settings still refuse (a
 * document was embedded since the estimate, say), the refusal shows and the
 * card offers the switch instead.
 */

import * as React from 'react';
import { useFormatter, useTranslations } from 'next-intl';

import { SharedSettingsSaveHint } from '@/components/admin/shared-settings-access';
import { candidateKey } from '@/components/admin/orchestration/embedding-switch/run-summary';
import { SaveError } from '@/components/forms/form-error';
import { Button } from '@/components/ui/button';
import { FieldHelp } from '@/components/ui/field-help';
import { Label } from '@/components/ui/label';
import { APIClientError, apiClient } from '@/lib/api/client';
import { API } from '@/lib/api/endpoints';
import { NO_SERVER_FIELDS, useSaveFailure } from '@/lib/hooks/use-save-failure';
import type {
  EmbeddingSwitchEstimate,
  EmbeddingSwitchRun,
  EmbeddingSwitchView,
} from '@/lib/orchestration/knowledge/embedding-switch/types';

const T = 'englishOnly.orchestration.embeddingSwitch';
const SELECT_ID = 'embedding-switch-model';

/** A matrix row the settings take by id, for the direct change. */
export interface EmbeddingModelOption {
  id: string;
  providerSlug: string;
  modelId: string;
}

interface Props {
  view: EmbeddingSwitchView;
  options: EmbeddingModelOption[];
  readOnly: boolean;
  onStarted: (run: EmbeddingSwitchRun) => void;
  onChangedDirectly: () => Promise<void>;
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-col gap-1 py-1 text-sm sm:flex-row sm:gap-3">
      <div className="text-muted-foreground sm:w-48 sm:flex-none">{label}</div>
      <div>{children}</div>
    </div>
  );
}

export function ChoosingPanel({
  view,
  options,
  readOnly,
  onStarted,
  onChangedDirectly,
}: Props): React.ReactElement {
  const t = useTranslations(T);
  const format = useFormatter();
  const save = useSaveFailure({ fallback: t('saveFailed'), fields: NO_SERVER_FIELDS });
  const [picked, setPicked] = React.useState('');
  const [estimate, setEstimate] = React.useState<EmbeddingSwitchEstimate | null>(null);
  const [estimating, setEstimating] = React.useState(false);
  const [submitting, setSubmitting] = React.useState(false);
  // The settings refused a direct change: something is stored after all.
  const [mustSwitch, setMustSwitch] = React.useState(false);
  // The estimate a stale pick answered is dropped: only the latest pick counts.
  const latestPick = React.useRef('');

  const candidate = view.candidates.find((c) => candidateKey(c) === picked) ?? null;
  const directOption =
    candidate &&
    options.find((o) => o.modelId === candidate.modelId && o.providerSlug === candidate.provider);
  const direct =
    !mustSwitch && estimate !== null && (view.current === null || estimate.chunks === 0);

  async function pick(key: string): Promise<void> {
    setPicked(key);
    latestPick.current = key;
    setEstimate(null);
    setMustSwitch(false);
    save.clear();
    const chosen = view.candidates.find((c) => candidateKey(c) === key);
    if (!chosen) {
      setEstimating(false);
      return;
    }
    setEstimating(true);
    try {
      const answer = await apiClient.post<EmbeddingSwitchEstimate>(
        API.ADMIN.ORCHESTRATION.EMBEDDING_SWITCH_ESTIMATE,
        { body: { modelId: chosen.modelId, provider: chosen.provider } }
      );
      if (latestPick.current === key) setEstimate(answer);
    } catch (err) {
      if (latestPick.current === key) save.report(err);
    } finally {
      if (latestPick.current === key) setEstimating(false);
    }
  }

  async function start(): Promise<void> {
    if (!candidate) return;
    save.clear();
    setSubmitting(true);
    try {
      const run = await apiClient.post<EmbeddingSwitchRun>(
        API.ADMIN.ORCHESTRATION.EMBEDDING_SWITCH,
        { body: { modelId: candidate.modelId, provider: candidate.provider } }
      );
      onStarted(run);
    } catch (err) {
      save.report(err);
    } finally {
      setSubmitting(false);
    }
  }

  async function changeDirectly(): Promise<void> {
    save.clear();
    if (!directOption) {
      // The page's matrix list lacks this model: the settings take a row id.
      save.show(t('noRowForModel'));
      return;
    }
    setSubmitting(true);
    try {
      await apiClient.patch(API.ADMIN.ORCHESTRATION.SETTINGS, {
        body: { activeEmbeddingModelId: directOption.id },
      });
      setPicked('');
      setEstimate(null);
      await onChangedDirectly();
    } catch (err) {
      save.report(err);
      if (err instanceof APIClientError && err.code === 'EMBEDDING_SWITCH_REQUIRED') {
        setMustSwitch(true);
      }
    } finally {
      setSubmitting(false);
    }
  }

  const money = (n: number) => format.number(n, { style: 'currency', currency: 'USD' });
  let cost: string | null = null;
  if (estimate) {
    if (estimate.local) cost = t('costLocal');
    else if (estimate.estimatedCostUsd === null) cost = t('costUnknown');
    else cost = t('costAbout', { cost: money(estimate.estimatedCostUsd) });
  }

  return (
    <div className="space-y-3">
      <div className="max-w-md space-y-2">
        <Label htmlFor={SELECT_ID} className="flex items-center gap-1">
          {t('changeTo')}
          <FieldHelp title={t('helpTitle')} contentClassName="w-96">
            <p>{t('helpSwitch')}</p>
            <p className="mt-2">{t('helpDisabled')}</p>
            <p className="mt-2">{t('helpFresh')}</p>
          </FieldHelp>
        </Label>
        <select
          id={SELECT_ID}
          value={picked}
          disabled={readOnly || submitting}
          onChange={(e) => void pick(e.target.value)}
          className="border-input bg-background focus-visible:ring-ring block min-h-10 w-full rounded-md border px-3 text-sm focus-visible:ring-2 focus-visible:outline-none disabled:opacity-50"
        >
          <option value="">{t('chooseModel')}</option>
          {view.candidates.map((c) => (
            <option key={candidateKey(c)} value={candidateKey(c)} disabled={!c.selectable}>
              {c.selectable
                ? t('modelLine', {
                    model: c.modelId,
                    provider: c.provider,
                    dimensions: String(c.dimensions),
                  })
                : t('notSelectable', {
                    model: c.modelId,
                    provider: c.provider,
                    dimensions: String(c.dimensions),
                    why: c.whyNot ?? '',
                  })}
            </option>
          ))}
        </select>
        {view.candidates.length === 0 && (
          <p className="text-muted-foreground text-xs">{t('noModels')}</p>
        )}
      </div>

      {estimating && <p className="text-muted-foreground text-sm">{t('estimating')}</p>}

      {estimate && direct && (
        <div className="rounded-md border p-3">
          <h3 className="mb-1 text-sm font-semibold">{t('directTitle')}</h3>
          <p className="text-muted-foreground text-sm">{t('directBody')}</p>
        </div>
      )}

      {estimate && !direct && (
        <div className="rounded-md border p-3">
          <h3 className="mb-1 text-sm font-semibold">{t('whatTitle')}</h3>
          <Row label={t('toReembed')}>
            {t('toReembedValue', { chunks: estimate.chunks, orgs: estimate.orgs })}
          </Row>
          <Row label={t('estimatedCost')}>{cost}</Row>
          <Row label={t('storage')}>{t('storageValue')}</Row>
          <Row label={t('searchMeanwhile')}>{t('searchMeanwhileValue')}</Row>
          <Row label={t('messages')}>{t('messagesValue')}</Row>
          <p className="text-muted-foreground mt-2 text-xs">{t('nothingDeleted')}</p>
        </div>
      )}

      <div className="space-y-2">
        <SaveError failure={save.failure} />
        <div className="flex items-center justify-end gap-2">
          <SharedSettingsSaveHint />
          {direct ? (
            <Button
              type="button"
              disabled={readOnly || submitting}
              onClick={() => void changeDirectly()}
            >
              {submitting ? t('saving') : t('useModel')}
            </Button>
          ) : view.current === null ? null : (
            // With no model in use there is nothing to switch from: the
            // server refuses a start (NO_CURRENT_MODEL), so none is offered.
            <Button
              type="button"
              disabled={readOnly || submitting || estimate === null}
              onClick={() => void start()}
            >
              {submitting ? t('starting') : t('start')}
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}
