/**
 * The price book, and an org's pricing terms (§144 t-1215,
 * `.context/billing/prepaid-balances.md#the-price-book`).
 *
 * **Versions.** Everything an org is charged by is a version staff draft,
 * date and publish. One draft at a time, started as a copy of the latest
 * version; publishing gives it the next number, and from then on the
 * database refuses any change to it (`price_book_version_immutable`). The
 * version in force at a date is the published one with the latest
 * `effectiveFrom` at or before it.
 *
 * **Terms.** An org follows the current version unless staff pin it. Its
 * terms are dated rows, never edited; the term in force at a date is the
 * latest row of its kind at or before it. {@link resolveOrgPricing} answers
 * an org's version, tier, markup and own-key fee rate for any date, from
 * immutable versions and append-only terms.
 *
 * **Checked against the app as it is published**, not as it is drafted:
 * {@link checkPriceBookForPublish}. A draft is any well-formed document, so
 * staff can save half a change; what reaches an org has been checked against
 * the way, currencies, rule and plans the app registers.
 *
 * Versions are install-wide (global config) and need no org scope; terms are
 * org-owned and every read and write of them runs as the org (`runAsOrg`).
 *
 * Tenancy posture: global-config — the parsed-version cache holds published
 * `PriceBookVersion` rows (no `orgId`, never changed once published), so one
 * process-wide copy is the whole truth; an org's terms are never cached.
 *
 * @see lib/billing/pricing-rules.ts — what a cost row is charged under these
 * @see lib/validations/price-book.ts — the content's shape
 */

import { Prisma, type PricingTermKind } from '@prisma/client';
import { z } from 'zod';

import type { AiCharging } from '@/lib/billing/ai-charging';
import { aiCharging, registeredPlans } from '@/lib/billing/plans';
import { prisma } from '@/lib/db/client';
import { logger } from '@/lib/logging';
import { runAsOrg, runAsSystem } from '@/lib/tenancy/context';
import {
  UNIT_BALANCE_KEY,
  emptyPriceBookContent,
  priceBookContentSchema,
  serializePriceBookContent,
  type AddOrgPricingTermInput,
  type PriceBookContent,
  type PricingTermKindName,
} from '@/lib/validations/price-book';

/** Why a price book or terms operation was refused. */
export type PriceBookErrorCode =
  | 'AI_CHARGING_OFF'
  | 'NOT_FOUND'
  | 'ORG_NOT_FOUND'
  | 'DRAFT_EXISTS'
  | 'NOT_A_DRAFT'
  | 'CONFLICT'
  | 'INVALID';

/** One problem with a request, naming the field. */
export interface PriceBookIssue {
  path: string;
  message: string;
}

export class PriceBookError extends Error {
  constructor(
    readonly code: PriceBookErrorCode,
    message: string,
    readonly issues: readonly PriceBookIssue[] = []
  ) {
    super(message);
    this.name = 'PriceBookError';
  }
}

/** A published version, parsed. */
export interface PublishedPriceBookVersion {
  readonly id: string;
  readonly number: number;
  readonly effectiveFrom: Date;
  readonly content: PriceBookContent;
}

/** An org's pricing at a date. */
export interface OrgPricing {
  version: PublishedPriceBookVersion;
  /**
   * No version was in force at the date, so it is the earliest published one
   * (admitted work that ran before the first version applied).
   */
  lateVersion: boolean;
  /** Whether staff pinned the org to {@link version}. */
  pinned: boolean;
  /** The tier the org is charged at. */
  tierKey: string;
  /**
   * The tier key the org's term holds when its version has no such tier, so
   * it reads as the default tier; null otherwise. Config health lists these
   * (`orgsMissingTier()`).
   */
  missingTierKey: string | null;
  /** The org's markup: its override in force, else its tier's. */
  markupBps: number;
  /** Whether {@link markupBps} is the org's own override. */
  markupOverridden: boolean;
  /** The own-key fee rate: the org's override in force, else the version's; null for none. */
  ownKeyFeeBps: number | null;
}

const KIND_TO_DB: Record<PricingTermKindName, PricingTermKind> = {
  version_pin: 'VERSION_PIN',
  tier: 'TIER',
  markup_override: 'MARKUP_OVERRIDE',
  own_key_fee: 'OWN_KEY_FEE',
};

const KIND_FROM_DB: Record<PricingTermKind, PricingTermKindName> = {
  VERSION_PIN: 'version_pin',
  TIER: 'tier',
  MARKUP_OVERRIDE: 'markup_override',
  OWN_KEY_FEE: 'own_key_fee',
};

// ─── Reading versions ────────────────────────────────────────────────────────

/** Parsed content by version id: a published version never changes, so it is parsed once. */
const parsedVersions = new Map<string, PublishedPriceBookVersion>();
const PARSED_CACHE_LIMIT = 50;

function parseContent(id: string, content: Prisma.JsonValue): PriceBookContent {
  const parsed = priceBookContentSchema.safeParse(content);
  if (!parsed.success) {
    // Every write goes through the schema, so this is a row edited by hand
    // before it was published, or a schema change that left old content behind.
    throw new Error(
      `Price book version ${id} holds content that does not parse: ${parsed.error.issues
        .slice(0, 3)
        .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
        .join('; ')}`
    );
  }
  return parsed.data;
}

function toPublished(row: {
  id: string;
  number: number | null;
  effectiveFrom: Date | null;
  content: Prisma.JsonValue;
}): PublishedPriceBookVersion {
  const cached = parsedVersions.get(row.id);
  if (cached) return cached;
  if (row.number === null || row.effectiveFrom === null) {
    throw new Error(`Price book version ${row.id} is published with no number or date`);
  }
  // Deep-frozen: one parsed copy is shared by every org's pricing in this
  // process, and an app's pricing rule is handed it, so nothing may change it.
  const version = Object.freeze({
    id: row.id,
    number: row.number,
    effectiveFrom: row.effectiveFrom,
    content: deepFreeze(parseContent(row.id, row.content)),
  });
  if (parsedVersions.size >= PARSED_CACHE_LIMIT) {
    const oldest = parsedVersions.keys().next().value;
    if (oldest !== undefined) parsedVersions.delete(oldest);
  }
  parsedVersions.set(row.id, version);
  return version;
}

function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    for (const inner of Object.values(value)) deepFreeze(inner);
    Object.freeze(value);
  }
  return value;
}

/**
 * How far before the server's clock a date sent as "now" may be and still
 * count as now: the request's own transit and a client clock a little behind.
 */
export const EFFECTIVE_FROM_GRACE_MS = 60_000;

/**
 * When something sent with `effectiveFrom` takes effect: now when left out,
 * or when it is within {@link EFFECTIVE_FROM_GRACE_MS} before now; `null`
 * when it is earlier than that.
 */
function effectiveFromOf(sent: Date | undefined, now: Date): Date | null {
  if (sent === undefined) return now;
  if (sent.getTime() >= now.getTime()) return sent;
  return now.getTime() - sent.getTime() <= EFFECTIVE_FROM_GRACE_MS ? now : null;
}

const lookupKeysSchema = z.object({
  packs: z.array(z.object({ priceLookupKey: z.string() })).catch([]),
});

/** The pack lookup keys in stored content, whatever else it holds. */
function lookupKeysOf(content: Prisma.JsonValue): string[] {
  const parsed = lookupKeysSchema.safeParse(content);
  return parsed.success ? parsed.data.packs.map((pack) => pack.priceLookupKey) : [];
}

const PUBLISHED_SELECT = { id: true, number: true, effectiveFrom: true, content: true } as const;

/** The published version in force at `at`, or `null` when none is. */
export async function priceBookVersionAt(at: Date): Promise<PublishedPriceBookVersion | null> {
  const row = await prisma.priceBookVersion.findFirst({
    where: { status: 'PUBLISHED', effectiveFrom: { lte: at } },
    orderBy: { effectiveFrom: 'desc' },
    select: PUBLISHED_SELECT,
  });
  return row ? toPublished(row) : null;
}

/** A published version by id, or `null` when there is none (or it is a draft). */
export async function publishedPriceBookVersion(
  id: string
): Promise<PublishedPriceBookVersion | null> {
  const cached = parsedVersions.get(id);
  if (cached) return cached;
  const row = await prisma.priceBookVersion.findFirst({
    where: { id, status: 'PUBLISHED' },
    select: PUBLISHED_SELECT,
  });
  return row ? toPublished(row) : null;
}

/** Whether any version has been published. */
export async function hasPublishedPriceBook(): Promise<boolean> {
  const row = await prisma.priceBookVersion.findFirst({
    where: { status: 'PUBLISHED' },
    select: { id: true },
  });
  return row !== null;
}

// ─── Resolving an org's terms ────────────────────────────────────────────────

interface TermRow {
  kind: PricingTermKind;
  versionId: string | null;
  tierKey: string | null;
  bps: number | null;
}

/** The term of each kind in force at `at`: the latest row of its kind at or before it. */
async function termsInForce(orgId: string, at: Date): Promise<Map<PricingTermKind, TermRow>> {
  const rows = await runAsOrg(orgId, () =>
    prisma.orgPricingTerm.findMany({
      where: { orgId, effectiveFrom: { lte: at } },
      orderBy: [{ effectiveFrom: 'desc' }, { createdAt: 'desc' }, { id: 'desc' }],
      select: { kind: true, versionId: true, tierKey: true, bps: true },
    })
  );
  const inForce = new Map<PricingTermKind, TermRow>();
  for (const row of rows) if (!inForce.has(row.kind)) inForce.set(row.kind, row);
  return inForce;
}

/**
 * An org's pricing at `at`: its version (pinned, else current, else the
 * earliest published as a late version), tier, markup and own-key fee rate.
 * `null` when no version has been published.
 */
export async function resolveOrgPricing(orgId: string, at: Date): Promise<OrgPricing | null> {
  const terms = await termsInForce(orgId, at);

  let version: PublishedPriceBookVersion | null = null;
  let pinned = false;
  let lateVersion = false;
  const pinId = terms.get('VERSION_PIN')?.versionId ?? null;
  if (pinId !== null) {
    version = await publishedPriceBookVersion(pinId);
    pinned = version !== null;
  }
  if (version === null) version = await priceBookVersionAt(at);
  if (version === null) {
    const earliest = await prisma.priceBookVersion.findFirst({
      where: { status: 'PUBLISHED' },
      orderBy: { effectiveFrom: 'asc' },
      select: PUBLISHED_SELECT,
    });
    if (!earliest) return null;
    version = toPublished(earliest);
    lateVersion = true;
  }

  const { content } = version;
  const heldTier = terms.get('TIER')?.tierKey ?? null;
  const held = heldTier === null ? undefined : content.tiers.find((t) => t.key === heldTier);
  const tier = held ?? content.tiers.find((t) => t.key === content.defaultTier);
  if (!tier) {
    // Publishing refuses a version with no default tier in its tiers.
    throw new Error(`Price book version ${version.id} has no default tier`);
  }
  const override = terms.get('MARKUP_OVERRIDE')?.bps ?? null;
  const ownKeyOverride = terms.get('OWN_KEY_FEE')?.bps ?? null;
  return {
    version,
    lateVersion,
    pinned,
    tierKey: tier.key,
    missingTierKey: heldTier !== null && !held ? heldTier : null,
    markupBps: override ?? tier.markupBps,
    markupOverridden: override !== null,
    ownKeyFeeBps: ownKeyOverride ?? content.ownKeyFeeBps,
  };
}

/** What a balance is held in for an org: `unit`, or its billing currency. */
export function balanceKeyOf(charging: AiCharging, currency?: string | null): string {
  if (charging.way === 'prepaid_unit') return UNIT_BALANCE_KEY;
  return currency ?? charging.currencies[0];
}

// ─── Checking a version against the app ──────────────────────────────────────

/**
 * Every reason `content` cannot be published under the app's registration,
 * each naming its field; empty when it can. `otherLookupKeys` are the pack
 * lookup keys of every other version, since a superseded price is archived
 * at the provider, never edited.
 */
export function checkPriceBookForPublish(
  content: PriceBookContent,
  charging: AiCharging,
  planKeys: ReadonlySet<string>,
  otherLookupKeys: ReadonlySet<string>
): PriceBookIssue[] {
  const issues: PriceBookIssue[] = [];
  const add = (path: string, message: string) => issues.push({ path, message });
  const currencies = new Set(charging.currencies);
  const isUnit = charging.way === 'prepaid_unit';
  // What a balance can be held in, and so what rates and allowances are keyed by.
  const balanceKeys = isUnit ? new Set([UNIT_BALANCE_KEY]) : currencies;
  const conversionKeys = isUnit ? new Set([UNIT_BALANCE_KEY, ...currencies]) : currencies;
  const describe = (keys: ReadonlySet<string>) => [...keys].join(', ');

  if (content.tiers.length === 0) add('tiers', 'A version needs at least one tier');
  if (content.defaultTier === null) add('defaultTier', 'Name the tier an org with no term is on');

  for (const key of Object.keys(content.microsPerUsd)) {
    if (!conversionKeys.has(key)) {
      add(`microsPerUsd.${key}`, `"${key}" is not one of ${describe(conversionKeys)}`);
    }
  }
  for (const key of balanceKeys) {
    if (content.microsPerUsd[key] === undefined) {
      add(`microsPerUsd.${key}`, `Needs the rate for "${key}": what one US dollar of charge is`);
    }
  }

  if (charging.rule === 'cost_plus_markup') {
    if (Object.keys(content.tokenRates).length > 0) {
      add('tokenRates', 'The app prices by cost plus markup, which reads no token rates');
    }
    if (content.fallbackMarkupBps !== null) {
      add('fallbackMarkupBps', 'The app prices by cost plus markup, which has no fallback');
    }
  }
  for (const [model, byKey] of Object.entries(content.tokenRates)) {
    for (const key of Object.keys(byKey)) {
      if (!balanceKeys.has(key)) {
        add(`tokenRates.${model}.${key}`, `"${key}" is not one of ${describe(balanceKeys)}`);
      }
    }
  }

  if (charging.ownKeyFee && content.ownKeyFeeBps === null) {
    add('ownKeyFeeBps', 'The app charges an own-key fee; set its rate');
  }
  if (!charging.ownKeyFee && content.ownKeyFeeBps !== null) {
    add('ownKeyFeeBps', 'The app charges no own-key fee');
  }

  if (charging.way === 'postpaid') {
    if (content.packs.length > 0) add('packs', 'A postpaid app sells no packs');
    if (Object.keys(content.planAllowances).length > 0) {
      add('planAllowances', 'A postpaid app has no balance for a plan to include');
    }
  }
  content.packs.forEach((pack, index) => {
    for (const code of Object.keys(pack.prices)) {
      if (!currencies.has(code)) {
        add(`packs.${index}.prices.${code}`, `"${code}" is not one of ${describe(currencies)}`);
      }
    }
    if (otherLookupKeys.has(pack.priceLookupKey)) {
      add(
        `packs.${index}.priceLookupKey`,
        `"${pack.priceLookupKey}" belongs to another version; give each version's price its own lookup key`
      );
    }
  });
  for (const [planKey, byKey] of Object.entries(content.planAllowances)) {
    if (!planKeys.has(planKey)) add(`planAllowances.${planKey}`, `No plan has key "${planKey}"`);
    for (const key of Object.keys(byKey)) {
      if (!balanceKeys.has(key)) {
        add(`planAllowances.${planKey}.${key}`, `"${key}" is not one of ${describe(balanceKeys)}`);
      }
    }
  }

  if (!isUnit && Object.keys(content.unitValue).length > 0) {
    add('unitValue', 'Only a prepaid_unit app has a unit to value');
  }
  for (const code of Object.keys(content.unitValue)) {
    if (!currencies.has(code)) {
      add(`unitValue.${code}`, `"${code}" is not one of ${describe(currencies)}`);
    }
  }
  return issues;
}

// ─── Staff writes: drafts and publishing ─────────────────────────────────────

function requireCharging(): AiCharging {
  const charging = aiCharging();
  if (!charging) {
    throw new PriceBookError(
      'AI_CHARGING_OFF',
      'AI charging is off: the app has not chosen a way to charge (setAiCharging() in lib/app/billing.ts)'
    );
  }
  return charging;
}

const VERSION_SUMMARY_SELECT = {
  id: true,
  number: true,
  status: true,
  effectiveFrom: true,
  note: true,
  publishedAt: true,
  publishedById: true,
  createdAt: true,
  updatedAt: true,
} as const;

export type PriceBookVersionSummary = Prisma.PriceBookVersionGetPayload<{
  select: typeof VERSION_SUMMARY_SELECT;
}>;

export type PriceBookVersionDetail = PriceBookVersionSummary & { content: Prisma.JsonValue };

/** A version as publishing answers it: its number and date are set. */
export type PublishedVersionDetail = PriceBookVersionDetail & {
  number: number;
  effectiveFrom: Date;
};

/** Every version, the draft first, then newest first. */
export async function listPriceBookVersions(): Promise<PriceBookVersionSummary[]> {
  requireCharging();
  return prisma.priceBookVersion.findMany({
    orderBy: [{ status: 'asc' }, { number: 'desc' }],
    select: VERSION_SUMMARY_SELECT,
  });
}

/** One version, with its content as stored (amounts as decimal strings). */
export async function getPriceBookVersion(id: string): Promise<PriceBookVersionDetail> {
  requireCharging();
  const row = await prisma.priceBookVersion.findUnique({
    where: { id },
    select: { ...VERSION_SUMMARY_SELECT, content: true },
  });
  if (!row) throw new PriceBookError('NOT_FOUND', 'Price book version not found');
  return row;
}

function isUniqueViolation(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';
}

/**
 * Start the draft, as a copy of the latest version's content (or an empty
 * price list when none exists). One draft at a time.
 */
export async function createPriceBookDraft(): Promise<{
  draft: PriceBookVersionDetail;
  copiedFromId: string | null;
}> {
  requireCharging();
  const existing = await prisma.priceBookVersion.findFirst({
    where: { status: 'DRAFT' },
    select: { id: true },
  });
  if (existing) {
    throw new PriceBookError('DRAFT_EXISTS', 'A draft already exists; edit or delete it first');
  }
  const latest = await prisma.priceBookVersion.findFirst({
    where: { status: 'PUBLISHED' },
    orderBy: { number: 'desc' },
    select: PUBLISHED_SELECT,
  });
  // The latest version's content as stored: a version an older schema
  // accepted is still copied, and the draft's own save and publish check it.
  const content: Prisma.InputJsonValue =
    latest && latest.content !== null
      ? latest.content
      : serializePriceBookContent(emptyPriceBookContent());
  try {
    const draft = await prisma.priceBookVersion.create({
      data: { content },
      select: { ...VERSION_SUMMARY_SELECT, content: true },
    });
    return { draft, copiedFromId: latest?.id ?? null };
  } catch (error) {
    // Another admin's draft landed between the check and the insert: the
    // partial unique index allows one.
    if (isUniqueViolation(error)) {
      throw new PriceBookError('DRAFT_EXISTS', 'A draft already exists; edit or delete it first');
    }
    throw error;
  }
}

async function refuseUnlessDraft(id: string): Promise<never> {
  const row = await prisma.priceBookVersion.findUnique({ where: { id }, select: { id: true } });
  if (!row) throw new PriceBookError('NOT_FOUND', 'Price book version not found');
  throw new PriceBookError('NOT_A_DRAFT', 'This version is published and cannot be changed');
}

/** The top-level content fields that differ between two stored documents. */
function changedFields(before: Prisma.JsonValue, after: Prisma.JsonValue): string[] {
  const asRecord = (value: Prisma.JsonValue): Record<string, Prisma.JsonValue> =>
    typeof value === 'object' && value !== null && !Array.isArray(value)
      ? (value as Record<string, Prisma.JsonValue>)
      : {};
  const a = asRecord(before);
  const b = asRecord(after);
  return [...new Set([...Object.keys(a), ...Object.keys(b)])]
    .filter((key) => JSON.stringify(a[key]) !== JSON.stringify(b[key]))
    .sort();
}

/** Replace the draft's content, note, or both. */
export async function updatePriceBookDraft(
  id: string,
  input: { content?: PriceBookContent; note?: string | null }
): Promise<{ draft: PriceBookVersionDetail; changedFields: string[]; noteChanged: boolean }> {
  requireCharging();
  const before = await prisma.priceBookVersion.findFirst({
    where: { id, status: 'DRAFT' },
    select: { content: true, note: true },
  });
  if (!before) return refuseUnlessDraft(id);
  const content =
    input.content === undefined
      ? undefined
      : (serializePriceBookContent(input.content) as Prisma.InputJsonValue);
  const { count } = await prisma.priceBookVersion.updateMany({
    where: { id, status: 'DRAFT' },
    data: {
      ...(content !== undefined ? { content } : {}),
      ...(input.note !== undefined ? { note: input.note || null } : {}),
    },
  });
  // Published between the read and the write.
  if (count === 0) return refuseUnlessDraft(id);
  const draft = await getPriceBookVersion(id);
  return {
    draft,
    changedFields: content === undefined ? [] : changedFields(before.content, draft.content),
    noteChanged: input.note !== undefined && (input.note || null) !== before.note,
  };
}

/** Delete the draft. A published version cannot be deleted. */
export async function deletePriceBookDraft(id: string): Promise<void> {
  requireCharging();
  const { count } = await prisma.priceBookVersion.deleteMany({ where: { id, status: 'DRAFT' } });
  if (count === 0) await refuseUnlessDraft(id);
}

/**
 * Publish the draft: checked against the app's registration, given the next
 * number, dated, and from then on never changed. `effectiveFrom` defaults to
 * now; it may not be before now, nor at or before any published version's.
 */
export async function publishPriceBookDraft(
  id: string,
  input: { effectiveFrom?: Date; note: string },
  publishedById: string,
  now: Date = new Date()
): Promise<PublishedVersionDetail> {
  const charging = requireCharging();
  const draft = await prisma.priceBookVersion.findFirst({
    where: { id, status: 'DRAFT' },
    select: { id: true, content: true },
  });
  if (!draft) return refuseUnlessDraft(id);

  const parsed = priceBookContentSchema.safeParse(draft.content);
  if (!parsed.success) {
    throw new PriceBookError(
      'INVALID',
      'The draft does not parse; save it again',
      parsed.error.issues.map((issue) => ({ path: issue.path.join('.'), message: issue.message }))
    );
  }

  const others = await prisma.priceBookVersion.findMany({
    where: { status: 'PUBLISHED' },
    select: { ...PUBLISHED_SELECT },
  });
  // Read loosely, not through the full schema: an old version a later schema
  // would refuse can never be edited, and must not stop every publish after it.
  // A plan's price lookup key is taken too: one key names one price.
  const otherLookupKeys = new Set([
    ...others.flatMap((row) => lookupKeysOf(row.content)),
    ...registeredPlans().flatMap((plan) => (plan.priceLookupKey ? [plan.priceLookupKey] : [])),
  ]);
  const issues = checkPriceBookForPublish(
    parsed.data,
    charging,
    new Set(registeredPlans().map((plan) => plan.key)),
    otherLookupKeys
  );

  const effectiveFrom = effectiveFromOf(input.effectiveFrom, now) ?? now;
  if (effectiveFromOf(input.effectiveFrom, now) === null) {
    issues.push({ path: 'effectiveFrom', message: 'Must not be before now' });
  }
  const latestFrom = others.reduce<Date | null>(
    (latest, row) =>
      row.effectiveFrom && (!latest || row.effectiveFrom > latest) ? row.effectiveFrom : latest,
    null
  );
  if (latestFrom && effectiveFrom.getTime() <= latestFrom.getTime()) {
    issues.push({
      path: 'effectiveFrom',
      message: `Must be after ${latestFrom.toISOString()}, when the latest version applies`,
    });
  }
  if (issues.length > 0) {
    throw new PriceBookError('INVALID', 'The draft cannot be published as it is', issues);
  }

  const number = others.reduce((max, row) => Math.max(max, row.number ?? 0), 0) + 1;
  try {
    const { count } = await prisma.priceBookVersion.updateMany({
      where: { id, status: 'DRAFT' },
      data: {
        status: 'PUBLISHED',
        number,
        effectiveFrom,
        note: input.note,
        publishedAt: now,
        publishedById,
      },
    });
    if (count === 0) return refuseUnlessDraft(id);
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw new PriceBookError('CONFLICT', 'Another version was published at the same time');
    }
    throw error;
  }
  const version = await getPriceBookVersion(id);
  return { ...version, number, effectiveFrom };
}

// ─── Staff writes: an org's terms ────────────────────────────────────────────

export interface OrgPricingTermView {
  id: string;
  kind: PricingTermKindName;
  versionId: string | null;
  tierKey: string | null;
  bps: number | null;
  effectiveFrom: Date;
  reason: string;
  createdAt: Date;
}

function toTermView(row: {
  id: string;
  kind: PricingTermKind;
  versionId: string | null;
  tierKey: string | null;
  bps: number | null;
  effectiveFrom: Date;
  reason: string;
  createdAt: Date;
}): OrgPricingTermView {
  return { ...row, kind: KIND_FROM_DB[row.kind] };
}

const TERM_SELECT = {
  id: true,
  kind: true,
  versionId: true,
  tierKey: true,
  bps: true,
  effectiveFrom: true,
  reason: true,
  createdAt: true,
} as const;

async function requireOrg(orgId: string): Promise<void> {
  // `Org` is a system model, so this read needs no tenant scope.
  const org = await prisma.org.findUnique({ where: { id: orgId }, select: { id: true } });
  if (!org) throw new PriceBookError('ORG_NOT_FOUND', 'Organisation not found');
}

/** Every term the org has had, newest first. */
export async function listOrgPricingTerms(orgId: string): Promise<OrgPricingTermView[]> {
  requireCharging();
  await requireOrg(orgId);
  const rows = await runAsOrg(orgId, () =>
    prisma.orgPricingTerm.findMany({
      where: { orgId },
      orderBy: [{ effectiveFrom: 'desc' }, { createdAt: 'desc' }, { id: 'desc' }],
      select: TERM_SELECT,
    })
  );
  return rows.map(toTermView);
}

/**
 * Add a term. It takes effect at `effectiveFrom` (now when left out, never
 * before). A pin names a published version in force by then; a tier is one
 * the version the org will be on then has; an own-key fee needs the app to
 * charge one.
 */
export async function addOrgPricingTerm(
  orgId: string,
  input: AddOrgPricingTermInput,
  now: Date = new Date()
): Promise<OrgPricingTermView> {
  const charging = requireCharging();
  await requireOrg(orgId);
  const invalid = (path: string, message: string) =>
    new PriceBookError('INVALID', message, [{ path, message }]);
  const effectiveFrom = effectiveFromOf(input.effectiveFrom, now);
  if (effectiveFrom === null) {
    throw invalid('effectiveFrom', 'A term cannot take effect before now');
  }

  const data: Prisma.OrgPricingTermUncheckedCreateInput = {
    orgId,
    kind: KIND_TO_DB[input.kind],
    effectiveFrom,
    reason: input.reason,
  };
  switch (input.kind) {
    case 'version_pin': {
      if (input.versionId !== null) {
        const version = await publishedPriceBookVersion(input.versionId);
        if (!version) throw invalid('versionId', 'No published version has this id');
        if (version.effectiveFrom > effectiveFrom) {
          throw invalid(
            'versionId',
            `Version ${version.number} applies from ${version.effectiveFrom.toISOString()}, after this term would`
          );
        }
      }
      data.versionId = input.versionId;
      break;
    }
    case 'tier': {
      if (input.tierKey !== null) {
        const pricing = await resolveOrgPricing(orgId, effectiveFrom);
        if (!pricing) throw invalid('tierKey', 'No price book version is published yet');
        if (!pricing.version.content.tiers.some((tier) => tier.key === input.tierKey)) {
          throw invalid(
            'tierKey',
            `Version ${pricing.version.number}, which the org is on then, has no tier "${input.tierKey}"`
          );
        }
      }
      data.tierKey = input.tierKey;
      break;
    }
    case 'markup_override':
      data.bps = input.bps;
      break;
    case 'own_key_fee':
      if (!charging.ownKeyFee) throw invalid('kind', 'The app charges no own-key fee');
      data.bps = input.bps;
      break;
  }

  const row = await runAsOrg(orgId, () =>
    prisma.orgPricingTerm.create({ data, select: TERM_SELECT })
  );
  return toTermView(row);
}

// ─── Config health ───────────────────────────────────────────────────────────

/**
 * Every org's pin and tier terms in force at `at`, and a way to answer the
 * version an org is on then as resolveOrgPricing() answers it (its pin, else
 * the version in force, else the earliest published one). Read across every
 * org (`runAsSystem`), for the operator's health checks.
 */
async function termsAcrossOrgs(at: Date) {
  const rows = await runAsSystem('billing: every org’s price book pin and tier', () =>
    prisma.orgPricingTerm.findMany({
      where: { kind: { in: ['VERSION_PIN', 'TIER'] }, effectiveFrom: { lte: at } },
      orderBy: [{ effectiveFrom: 'desc' }, { createdAt: 'desc' }, { id: 'desc' }],
      select: { orgId: true, kind: true, versionId: true, tierKey: true },
    })
  );
  const pins = new Map<string, string | null>();
  const tiers = new Map<string, string | null>();
  for (const row of rows) {
    const into = row.kind === 'VERSION_PIN' ? pins : tiers;
    if (!into.has(row.orgId)) {
      into.set(row.orgId, row.kind === 'VERSION_PIN' ? row.versionId : row.tierKey);
    }
  }
  let unpinned = await priceBookVersionAt(at);
  if (!unpinned) {
    const earliest = await prisma.priceBookVersion.findFirst({
      where: { status: 'PUBLISHED' },
      orderBy: { effectiveFrom: 'asc' },
      select: PUBLISHED_SELECT,
    });
    unpinned = earliest ? toPublished(earliest) : null;
  }
  const versionOf = async (orgId: string): Promise<PublishedPriceBookVersion | null> => {
    const pinId = pins.get(orgId) ?? null;
    if (pinId === null) return unpinned;
    const pinned = await publishedPriceBookVersion(pinId);
    if (!pinned) {
      logger.warn('billing: an org is pinned to a price book version that is not published', {
        orgId,
        versionId: pinId,
      });
    }
    return pinned ?? unpinned;
  };
  return { tiers, versionOf };
}

/**
 * Orgs holding a tier, by a term in force at `at`, that the version they are
 * on then lacks, so they are charged at that version's default tier: each
 * org with its version and the tier it holds. Pinned or following the
 * current version alike: a new version that drops a tier strands every org
 * that held it.
 */
export async function orgsMissingTier(
  at: Date = new Date()
): Promise<{ orgId: string; versionId: string; tierKey: string }[]> {
  const { tiers, versionOf } = await termsAcrossOrgs(at);
  const missing: { orgId: string; versionId: string; tierKey: string }[] = [];
  for (const [orgId, tierKey] of tiers) {
    if (tierKey === null) continue;
    const version = await versionOf(orgId);
    if (version && !version.content.tiers.some((tier) => tier.key === tierKey)) {
      missing.push({ orgId, versionId: version.id, tierKey });
    }
  }
  return missing;
}

/**
 * Models a charged org used on the platform's key in the last 30 days that
 * the version it is on has no token rate for, in any balance key. Only asked
 * under `per_native_token`, where such a call is charged at the fallback
 * markup, or refused when the version has none. An own-key call is priced by
 * the own-key fee, never a token rate, so it is left out. Counted in the
 * database (`groupBy`), never by loading the cost rows.
 */
export async function modelsWithoutTokenRate(
  charging: AiCharging,
  at: Date = new Date()
): Promise<string[]> {
  const since = new Date(at.getTime() - 30 * 24 * 60 * 60 * 1000);
  const used = await runAsSystem('billing: models in use with no token rate', () =>
    prisma.aiCostLog.groupBy({
      by: ['model', 'orgId'],
      where: {
        createdAt: { gte: since, lte: at },
        isLocal: false,
        ownKey: false,
        orgId: { not: null },
      },
    })
  );
  if (used.length === 0) return [];
  const { versionOf } = await termsAcrossOrgs(at);
  const unrated = new Set<string>();
  for (const row of used) {
    if (row.orgId === null) continue;
    let exempt = false;
    try {
      exempt = charging.exempt({ orgId: row.orgId }) === true;
    } catch {
      // Charged, as priceAiCall() treats a throwing exempt().
    }
    if (exempt) continue;
    const version = await versionOf(row.orgId);
    if (version && version.content.tokenRates[row.model] === undefined) unrated.add(row.model);
  }
  return [...unrated].sort();
}

/** Test-only: forget the parsed versions. */
export function __resetPriceBookCacheForTests(): void {
  parsedVersions.clear();
}
