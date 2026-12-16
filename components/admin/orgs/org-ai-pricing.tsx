'use client';

/**
 * OrgAiPricing — an org's AI pricing terms, for platform staff (§144 t-1219,
 * design B1).
 *
 * A table of the org's four terms (price list, tier, markup override, fee on
 * its own AI keys): what is in force now, since when, the reason given, and
 * one action each, which opens the change form. Below, the history of every
 * term, collapsed with a count. A term is never edited: a change is a new,
 * dated row.
 *
 * The vendor's own tooling: it shows markups and rates, which an org never
 * sees. Given what it shows; its only requests are the forms' saves.
 */

import { useFormatter, useTranslations } from 'next-intl';

import { PricingTermDialog, type PricingTermKind } from '@/components/admin/orgs/org-balance-forms';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';

/** `GET /api/v1/admin/orgs/[id]/pricing-terms`, as JSON. */
export interface OrgPricingTermsView {
  orgId: string;
  terms: {
    id: string;
    kind: PricingTermKind;
    versionId: string | null;
    tierKey: string | null;
    bps: number | null;
    effectiveFrom: string;
    reason: string;
    createdAt: string;
  }[];
  current: {
    versionId: string;
    versionNumber: number;
    pinned: boolean;
    lateVersion: boolean;
    tierKey: string;
    missingTierKey: string | null;
    markupBps: number;
    markupOverridden: boolean;
    ownKeyFeeBps: number | null;
  } | null;
  mayChange: boolean;
}

export interface OrgAiPricingProps {
  orgId: string;
  pricing: OrgPricingTermsView;
  /** Published versions, for a pin; `null` when they could not be loaded. */
  versions: { id: string; number: number }[] | null;
  /** The tiers of the version the org is on; `null` when they could not be loaded. */
  tiers: { key: string; label: string; markupBps: number }[] | null;
  /** The time the page was rendered, so "in force" is the server's now. */
  now: string;
}

const KINDS: PricingTermKind[] = ['version_pin', 'tier', 'markup_override', 'own_key_fee'];

function percent(bps: number): string {
  return `${(bps / 100).toFixed(bps % 100 === 0 ? 0 : 2)}%`;
}

export function OrgAiPricing({ orgId, pricing, versions, tiers, now }: OrgAiPricingProps) {
  const t = useTranslations('englishOnly.staff.orgAi.pricing');
  const format = useFormatter();
  const date = (iso: string) => format.dateTime(new Date(iso), 'short');
  const current = pricing.current;
  const tierLabel = (key: string | null) =>
    key === null ? null : (tiers?.find((tier) => tier.key === key)?.label ?? key);
  const versionNumber = (id: string | null) =>
    id === null ? null : (versions?.find((v) => v.id === id)?.number ?? null);

  // The term of each kind in force now: the newest that has taken effect.
  const inForce = (kind: PricingTermKind) =>
    pricing.terms.find((term) => term.kind === kind && term.effectiveFrom <= now) ?? null;

  const nowText = (kind: PricingTermKind): string => {
    if (!current) return t('noVersion');
    switch (kind) {
      case 'version_pin':
        return current.pinned
          ? t('pinned', { number: current.versionNumber })
          : t('follows', { number: current.versionNumber });
      case 'tier':
        return t('tierNow', {
          tier: tierLabel(current.tierKey) ?? current.tierKey,
          markup: percent(current.markupBps),
        });
      case 'markup_override':
        return current.markupOverridden ? percent(current.markupBps) : t('noOverride');
      case 'own_key_fee':
        return current.ownKeyFeeBps === null ? t('noFee') : percent(current.ownKeyFeeBps);
    }
  };

  const setTo = (term: OrgPricingTermsView['terms'][number]): string => {
    switch (term.kind) {
      case 'version_pin': {
        if (term.versionId === null) return t('setTo.followCurrent');
        const number = versionNumber(term.versionId);
        return number === null ? term.versionId : t('pinned', { number });
      }
      case 'tier':
        return tierLabel(term.tierKey) ?? t('setTo.defaultTier');
      case 'markup_override':
      case 'own_key_fee':
        return term.bps === null ? t('setTo.default') : percent(term.bps);
    }
  };

  return (
    <div className="space-y-4" data-testid="org-ai-pricing">
      {current?.missingTierKey && (
        <p role="alert" className="text-destructive text-sm">
          {t('missingTier', { tier: current.missingTierKey })}
        </p>
      )}
      <div className="overflow-x-auto rounded-md border">
        <Table className="min-w-[640px]">
          <TableHeader>
            <TableRow>
              <TableHead>{t('term')}</TableHead>
              <TableHead>{t('now')}</TableHead>
              <TableHead>{t('since')}</TableHead>
              <TableHead>{t('reason')}</TableHead>
              {pricing.mayChange && <TableHead className="sr-only">{t('action')}</TableHead>}
            </TableRow>
          </TableHeader>
          <TableBody>
            {KINDS.map((kind) => {
              const term = inForce(kind);
              return (
                <TableRow key={kind} data-testid={`pricing-row-${kind}`}>
                  <TableCell className="font-medium">{t(`kind.${kind}`)}</TableCell>
                  <TableCell>{nowText(kind)}</TableCell>
                  <TableCell>{term ? date(term.effectiveFrom) : t('always')}</TableCell>
                  <TableCell className="max-w-xs">{term?.reason ?? '—'}</TableCell>
                  {pricing.mayChange && (
                    <TableCell className="text-right">
                      <PricingTermDialog
                        orgId={orgId}
                        kind={kind}
                        versions={versions ?? []}
                        tiers={tiers ?? []}
                        trigger={t(`act.${kind}`)}
                      />
                    </TableCell>
                  )}
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      </div>
      {!pricing.mayChange && <p className="text-muted-foreground text-sm">{t('readOnly')}</p>}

      <details className="text-sm">
        <summary className="cursor-pointer font-medium">
          {t('history', { count: pricing.terms.length })}
        </summary>
        <p className="text-muted-foreground mt-2">{t('historyNote')}</p>
        {pricing.terms.length > 0 && (
          <div className="mt-2 overflow-x-auto rounded-md border">
            <Table className="min-w-[560px]">
              <TableHeader>
                <TableRow>
                  <TableHead>{t('takesEffect')}</TableHead>
                  <TableHead>{t('term')}</TableHead>
                  <TableHead>{t('setToHeading')}</TableHead>
                  <TableHead>{t('reason')}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {pricing.terms.map((term) => (
                  <TableRow key={term.id}>
                    <TableCell className="whitespace-nowrap">
                      {format.dateTime(new Date(term.effectiveFrom), 'dateTime')}
                    </TableCell>
                    <TableCell>{t(`kind.${term.kind}`)}</TableCell>
                    <TableCell>{setTo(term)}</TableCell>
                    <TableCell className="max-w-xs">{term.reason}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}
      </details>
    </div>
  );
}
