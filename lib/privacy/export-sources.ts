/**
 * Subject-data source manifest (GDPR Art. 15).
 *
 * The single place that answers "which tables count as this person's data?".
 * Every Prisma model with an FK to `User` appears here exactly once, with an
 * explicit disposition — there is no implicit "and everything else". A model
 * that is missing fails `tests/unit/lib/privacy/export-sources.test.ts`, which
 * parses `prisma/schema/*.prisma` and diffs it against this file.
 *
 * That guard is the point of the manifest. An export that omits a table looks
 * like a complete answer, which is worse than having no export at all: the
 * subject has no way to tell. So adding a `User` relation without deciding what
 * the subject receives breaks the build, exactly as omitting an `onDelete`
 * breaks erasure (see `.context/privacy/data-erasure.md`).
 *
 * Two dispositions, plus a documented exclusion list:
 *
 *   • `export`      — the subject's own data. Returned in full, minus the
 *                     secrets named in `omit` (see below).
 *   • `attribution` — org config they created. `createdBy` is attribution, not
 *                     ownership (the erasure model keeps these rows and nulls
 *                     the link), so the personal data here is the *fact of
 *                     authorship*, not the config. Returns id + label + date —
 *                     not the agent's prompt or the provider's settings.
 *   • {@link EXCLUDED_SOURCES} — carries a written reason, surfaced in the
 *                     export's own `meta` so the subject sees what was withheld
 *                     and why.
 *
 * **Secrets are named, not the fields to include.** Every `export` fetch uses
 * Prisma's `omit` rather than `select`, so a column added to one of these
 * tables tomorrow is exported by default and only a deliberate `omit` keeps it
 * out. The inverse (an allowlist `select`) silently narrows the export every
 * time someone adds a column — the same quiet-omission failure the coverage
 * guard exists to prevent. What gets omitted is credential material only:
 * session tokens, password hashes, OAuth tokens, API-key hashes, HMAC secrets.
 *
 * @see lib/privacy/export-user.ts — the service that assembles these
 * @see lib/app/data-export.ts — the fork seam for app-owned tables
 * @see .context/privacy/data-export.md — the guide
 */

import { toWire } from '@/lib/billing/balance/wire';
import { prisma } from '@/lib/db/client';
import { contactSubmissionsOf } from '@/lib/privacy/contact-submissions';
import { waitlistEntriesOf } from '@/lib/waitlist/subject';
import {
  normaliseAddress,
  webhookDeliveriesAddressedTo,
} from '@/lib/orchestration/webhooks/destination';
import {
  byCreatedAtThenId,
  deliveriesNamingSubject,
  subjectViewOfPayload,
} from '@/lib/privacy/delivery-payloads';
import { ORG_OWNER_ROLE } from '@/lib/tenancy/roles';

/** How a `User`-linked model is represented in a subject export. */
export type SourceDisposition = 'export' | 'attribution';

/** Identity of the subject being exported. */
export interface SubjectQuery {
  /** Id of the data subject. */
  userId: string;
  /** The subject's email — needed by sources that have no FK (see `ContactSubmission`). */
  email: string;
  /** Whether the account has proven it owns `email` — a by-address source trusts it only then. */
  emailVerified: boolean;
}

/** One row of "you created this", with none of the created thing's content. */
export interface AttributionRow {
  id: string;
  /** Human-readable handle — a name, a label, or a version number. May be null. */
  label: string | null;
  createdAt: Date;
}

/** A `User`-linked model and how it is exported. */
export interface SubjectDataSource {
  /** Prisma model name, exactly as written in `prisma/schema/*.prisma`. The coverage guard matches on this. */
  model: string;
  /** Key this source lands under in the export bundle. */
  section: string;
  disposition: SourceDisposition;
  /** One line on why this is the subject's data — surfaced in the export's `meta`. */
  description: string;
  /**
   * Set when this source deliberately returns only SOME of the rows matching the
   * subject, saying which rows it withholds and why. Surfaced in the export's
   * `meta` alongside the row count.
   *
   * A source that narrows without one is the silent-omission failure this whole
   * manifest exists to prevent, just at row granularity instead of table
   * granularity — the count looks like an answer either way.
   */
  scopeNote?: string;
  fetch: (subject: SubjectQuery) => Promise<unknown[]>;
}

/** A model deliberately left out of the export, with the reason the subject is shown. */
export interface ExcludedSource {
  model: string;
  reason: string;
}

/** Narrow `{ id, name, createdAt }` rows to the attribution shape. */
function toAttribution(rows: { id: string; name: string; createdAt: Date }[]): AttributionRow[] {
  return rows.map((row) => ({ id: row.id, label: row.name, createdAt: row.createdAt }));
}

const byCreatedAt = { createdAt: 'asc' } as const;
const namedSelect = { id: true, name: true, createdAt: true } as const;

/**
 * Every `User`-linked model, with its disposition. Ordered personal-data first,
 * then attribution — the order the export bundle presents them in.
 */
export const SUBJECT_DATA_SOURCES: SubjectDataSource[] = [
  // ---------------------------------------------------------------------
  // Personal data — the subject's own records.
  // ---------------------------------------------------------------------
  {
    model: 'Session',
    section: 'sessions',
    disposition: 'export',
    description: 'Sign-in sessions, including the IP address and user agent recorded for each.',
    // `token` is a live credential — exporting it would hand a reader the account.
    fetch: ({ userId }) =>
      prisma.session.findMany({
        where: { userId },
        omit: { token: true },
        orderBy: byCreatedAt,
      }),
  },
  {
    model: 'Account',
    section: 'authProviders',
    disposition: 'export',
    description: 'Linked sign-in methods (email/password, OAuth providers).',
    // Password hash and OAuth tokens are credential material, not a copy of
    // the subject's data — an export is not an authorised place for either.
    fetch: ({ userId }) =>
      prisma.account.findMany({
        where: { userId },
        omit: { password: true, accessToken: true, refreshToken: true, idToken: true },
        orderBy: byCreatedAt,
      }),
  },
  {
    model: 'OrgMembership',
    section: 'orgMemberships',
    disposition: 'export',
    description:
      'The organisations the subject belongs to, their role in each, and any parts of the console they were granted there. The org itself is not personal data; the membership is.',
    // The org's name rides along so the row reads as "member of X" rather than
    // an opaque id — one column of a row the subject is entitled to anyway,
    // not the org's settings. The membership's named-tier grant
    // (`OrgMembershipGrant`, t-1123) is part of it, so it rides along too: it
    // has no `userId` of its own, and is reached only through the membership.
    fetch: ({ userId }) =>
      prisma.orgMembership.findMany({
        where: { userId },
        include: {
          org: { select: { id: true, slug: true, name: true } },
          grant: { select: { tiers: true, createdAt: true, updatedAt: true } },
        },
        orderBy: byCreatedAt,
      }),
  },
  {
    model: 'AiConversation',
    section: 'conversations',
    disposition: 'export',
    description: 'Conversations with agents, including every message and any public share link.',
    // Inbound threads (SMS, WhatsApp, email, Slack) do not match here and need
    // no filter to keep them out: they are written system-owned, `userId =
    // null`, because the messages are a third party's rather than any account
    // holder's (#502). Between #467 and #502 this source carried an explicit
    // `channel: null` filter and a `scopeNote` disclosing the narrowing, to
    // contain a write path that stamped the operator who configured the
    // channel onto those rows. The write path is fixed and the history
    // backfilled, so the filter would now select nothing and the note would
    // announce a narrowing that no longer happens.
    fetch: ({ userId }) =>
      prisma.aiConversation.findMany({
        where: { userId },
        include: { messages: { orderBy: byCreatedAt }, share: true },
        orderBy: byCreatedAt,
      }),
  },
  {
    model: 'AiUserMemory',
    section: 'agentMemory',
    disposition: 'export',
    description: 'Facts agents have remembered about the subject across conversations.',
    fetch: ({ userId }) =>
      prisma.aiUserMemory.findMany({ where: { userId }, orderBy: byCreatedAt }),
  },
  {
    model: 'AiEvaluationSession',
    section: 'evaluationSessions',
    disposition: 'export',
    description: 'Evaluation sessions the subject ran, with their annotations.',
    fetch: ({ userId }) =>
      prisma.aiEvaluationSession.findMany({ where: { userId }, orderBy: byCreatedAt }),
  },
  {
    model: 'AiEvaluationRun',
    section: 'evaluationRuns',
    disposition: 'export',
    description: 'Batch evaluation runs the subject started.',
    fetch: ({ userId }) =>
      prisma.aiEvaluationRun.findMany({ where: { userId }, orderBy: byCreatedAt }),
  },
  {
    model: 'AiApiKey',
    section: 'apiKeys',
    disposition: 'export',
    description:
      'API keys the subject issued, including scopes and last use. The keys themselves are not stored.',
    // Only the SHA-256 hash is stored, but exporting it still leaks material
    // for an offline guess against a known key format.
    fetch: ({ userId }) =>
      prisma.aiApiKey.findMany({
        where: { userId },
        omit: { keyHash: true },
        orderBy: byCreatedAt,
      }),
  },
  {
    model: 'AiWorkflowExecution',
    section: 'workflowExecutions',
    disposition: 'export',
    description: 'Workflow runs the subject triggered, including their inputs and outputs.',
    // As with `AiConversation` above, the `triggerSource: null` filter this
    // carried between #467 and #502 is gone: inbound and scheduled runs are
    // system-owned now, so `userId` no longer selects them. That filter
    // guarded the worse half of the same bug — an inbound run's
    // `inputData.trigger` is the adapter payload written verbatim (sender
    // phone number, email From/Subject/body, base64 attachment bytes) and it
    // sat under a `userId` naming the operator who set the channel up.
    //
    // Pre-#502 rows were backfilled by migration
    // `20260801090000_system_owned_inbound_runs`, with one documented
    // exception: scheduled runs created before it are unidentifiable and keep
    // their author. They still export, and correctly — their `inputData` is
    // that operator's own `inputTemplate`, not anyone else's message.
    fetch: ({ userId }) =>
      prisma.aiWorkflowExecution.findMany({
        where: { userId },
        orderBy: byCreatedAt,
      }),
  },
  {
    model: 'AiWebhookSubscription',
    section: 'notificationSubscriptions',
    disposition: 'export',
    description: 'Event notification subscriptions (webhook or email) the subject set up.',
    // `secret` is the HMAC signing key for outbound deliveries.
    fetch: ({ userId }) =>
      prisma.aiWebhookSubscription.findMany({
        where: { createdBy: userId },
        omit: { secret: true },
        orderBy: byCreatedAt,
      }),
  },
  {
    model: 'AiAdminAuditLog',
    section: 'adminActions',
    disposition: 'export',
    // Retained (`SetNull`) rather than cascaded, but the row carries the
    // subject's own IP address, so it is their personal data while the link
    // exists — erasure scrubs `clientIp` for exactly this reason. A row made in
    // a support session (§121 t-825) also carries `supportGrantId` /
    // `supportOrgId`: ids of the grant and the org the subject acted in, which
    // say where the subject's own act happened and nothing of the org's. They
    // stay on erasure for the same reason the row does: once `userId` is
    // null they name no one, and the org reads its support history by them.
    // `actingOrgId` (t-1005) is the org every act was made in, support or
    // not, kept on erasure for the same reason.
    description:
      'Admin configuration changes the subject made, including the IP address recorded, which organisation each change was made in and, for a change made while working in a customer organisation as support, which grant.',
    fetch: ({ userId }) =>
      prisma.aiAdminAuditLog.findMany({ where: { userId }, orderBy: byCreatedAt }),
  },
  {
    model: 'ContactSubmission',
    section: 'contactSubmissions',
    disposition: 'export',
    description:
      'Messages sent through the public contact form from the subject’s email address. Included only once the account has verified that address: the form does not check who typed it.',
    // ⚠️ No FK to `User`, and no user id in any column — the public contact form
    // takes an address, not a session. So this table is invisible to the erasure
    // cascade AND to both of the guard's nets: the relation scan and the
    // user-id-column scan. It is listed here purely by hand, and it is the
    // reason the manifest still needs a human deciding what a new table holds.
    // Any table keyed by email, phone number, or an external identifier needs
    // the same treatment; nothing mechanical will find it for you.
    //
    // ⚠️ If you copy this, match EXACTLY on a value normalised the way the
    // writer normalises it — never `mode: 'insensitive'`, whose unescaped
    // `ILIKE` matches a stranger's address. `contactSubmissionsOf()` says why,
    // and erasure deletes through the same matcher.
    //
    // And only for a verified address: the form proves nothing about who
    // typed it, so an unverified account gets none (see the matcher).
    fetch: async (subject: SubjectQuery): Promise<unknown[]> => {
      const where = contactSubmissionsOf(subject);
      if (!where) return [];
      return prisma.contactSubmission.findMany({ where, orderBy: byCreatedAt });
    },
  },
  {
    model: 'WaitlistEntry',
    section: 'waitlistEntries',
    disposition: 'export',
    description:
      'Places on a waitlist: the address and answers given when joining, where the visit came from, when consent was given and under which version of the notice, and whether the entry was confirmed, removed, invited or turned into this account. Entries joined under the subject’s address are included only once the account has verified it; an entry linked to the account is always included.',
    // ⚠️ Keyed by address as well as by `userId`, like `ContactSubmission`
    // above: an entry is written by a public form before any account exists,
    // and is linked to one only when a waitlist invitation is redeemed. The
    // address arm trusts a verified address only — `waitlistEntriesOf()` says
    // why, and erasure deletes through the same matcher. Every org and list.
    fetch: ({ userId, email, emailVerified }: SubjectQuery) =>
      prisma.waitlistEntry.findMany({
        where: waitlistEntriesOf({ userId, email, emailVerified }),
        orderBy: byCreatedAt,
      }),
  },
  {
    model: 'AiWebhookDelivery',
    section: 'webhookDeliveries',
    disposition: 'export',
    description:
      'Event notifications the organisation sent that concern the subject: those emailed to their address (when, which event, and whether it was delivered), and those whose event was about their own conversations or workflow runs, or about a change they made. For an event about their own activity, which event it was and what it said about them; for a change they made, which change. These records outlive the subscription that sent them. Notifications emailed to an address are included only once the account has verified it. Other people named in an event — colleagues asked to approve a step, an administrator who acted on the subject’s run — are left out.',
    // Two ways a delivery concerns the subject, merged by row: `sentTo` when it
    // was emailed to their address, `about` when its payload names them
    // (t-783). A row can be both.
    //
    // ⚠️ `sentTo` is keyed by address, like `ContactSubmission` above, and for
    // the same reason no net finds it: a delivery has no user column, and
    // since §109 t-739 it outlives its subscription, so the address it was
    // emailed to can stay on the row after the subscription (which this
    // manifest exports under `notificationSubscriptions`) is gone. Matched
    // through the rule erasure redacts with — exact on the normalised address,
    // verified only.
    //
    // ⚠️ Never the row's own `destination` or `previousDestinations`. A retry
    // after the subscription was re-pointed leaves one row naming two inboxes —
    // say the subject's in the history and a colleague's as the current one —
    // and either column would hand the subject someone else's address. The
    // match already proves the row went to the subject's address, so that,
    // and only that, is what the export says.
    //
    // `about` is matched and shaped by `lib/privacy/delivery-payloads.ts`, the
    // same rule erasure redacts with.
    fetch: async (subject: SubjectQuery): Promise<unknown[]> => {
      const where = webhookDeliveriesAddressedTo(subject);
      // One read, then the other: at `multi` each is its own transaction on a
      // pooled connection, and `exportUserData` reads one at a time so that an
      // export never holds more than one (see export-user.ts).
      const addressed = where
        ? await prisma.aiWebhookDelivery.findMany({
            where,
            select: {
              id: true,
              eventType: true,
              status: true,
              lastAttemptAt: true,
              createdAt: true,
            },
          })
        : [];
      const named = await deliveriesNamingSubject(prisma, 'webhook', subject.userId);
      const sentTo = normaliseAddress(subject.email);
      const sentToIds = new Set(addressed.map((row) => row.id));
      const aboutById = new Map(named.map((row) => [row.id, row]));
      const rows = [...addressed, ...named.filter((row) => !sentToIds.has(row.id))];
      rows.sort(byCreatedAtThenId);
      // Field by field, not a spread: widening a select must not be enough to
      // put a row's own address columns, or its raw payload, in front of the
      // subject.
      return rows.map((row) => {
        const about = aboutById.get(row.id);
        return {
          id: row.id,
          eventType: row.eventType,
          status: row.status,
          lastAttemptAt: row.lastAttemptAt,
          createdAt: row.createdAt,
          sentTo: sentToIds.has(row.id) ? sentTo : null,
          about: about
            ? {
                basis: about.basis,
                data: subjectViewOfPayload(
                  about.payload,
                  about.basis,
                  subject.userId,
                  about.eventType
                ),
              }
            : null,
        };
      });
    },
  },
  {
    model: 'AiEventHookDelivery',
    section: 'eventHookDeliveries',
    disposition: 'export',
    description:
      'Events the organisation sent to its own integrations that concern the subject: those about their own conversations or workflow runs (what the event said), and those about a change they made (which change). These records outlive the hook that sent them. Other people named in an event — colleagues asked to approve a step, an administrator who acted on the subject’s run — are left out.',
    // ⚠️ No FK to `User` and no user column: listed by hand, like
    // `ContactSubmission`. The payload names the subject; matched and shaped by
    // `lib/privacy/delivery-payloads.ts` (t-783), the rule erasure redacts with.
    // Never the row's destination: a hook's URL is the org's, not the subject's.
    fetch: async (subject: SubjectQuery): Promise<unknown[]> => {
      const rows = await deliveriesNamingSubject(prisma, 'hook', subject.userId);
      return rows.map((row) => ({
        id: row.id,
        eventType: row.eventType,
        status: row.status,
        lastAttemptAt: row.lastAttemptAt,
        createdAt: row.createdAt,
        about: {
          basis: row.basis,
          data: subjectViewOfPayload(row.payload, row.basis, subject.userId, row.eventType),
        },
      }));
    },
  },
  {
    model: 'AiCostLog',
    section: 'usageCosts',
    disposition: 'export',
    description:
      'AI usage recorded against the subject: the model and provider used, token counts, and the cost of each request they caused. Usage is attributed to an account only from 2026-09-02, when cost logging gained a user link; earlier activity, and activity from paths with no signed-in user (document ingestion, scheduled runs, the embeddable widget), carries no attribution and appears here for nobody.',
    // Was in EXCLUDED_SOURCES until this column existed, on the stated grounds
    // that it "carries no user link". That was true and is not any more, so the
    // exclusion went with it. `export` rather than `attribution`: attribution is
    // for org config the subject authored, where the fact of authorship is
    // theirs and the contents are not. This is the inverse — the rows ARE a
    // record of the subject's own activity, so they get the rows.
    //
    // Rows from before the column existed, and rows from user-less paths
    // (ingestion, scheduled runs, embed traffic), carry NULL and so are
    // correctly absent from any subject's export rather than misattributed.
    fetch: ({ userId }) =>
      prisma.aiCostLog.findMany({
        where: { userId },
        orderBy: byCreatedAt,
      }),
  },

  // ---------------------------------------------------------------------
  // Attribution — org config the subject created. Identity of the thing,
  // never its contents: the config belongs to the organisation, the fact of
  // authorship belongs to the subject.
  // ---------------------------------------------------------------------
  {
    // No `User` FK — ownership is a membership role, not a creator column —
    // so the coverage guard does not demand this entry; the tenancy spec does
    // (`multi-tenancy-design.md`, Identity: "export-manifest ... dispositions").
    // What the subject receives is the fact of owning an org, not the org.
    model: 'Org',
    section: 'orgsOwned',
    disposition: 'attribution',
    description: 'Organisations the subject is an OWNER of.',
    fetch: async ({ userId }) =>
      toAttribution(
        await prisma.org.findMany({
          where: { memberships: { some: { userId, role: ORG_OWNER_ROLE } } },
          select: namedSelect,
          orderBy: byCreatedAt,
        })
      ),
  },
  {
    model: 'WaitlistListState',
    section: 'waitlistListChanges',
    disposition: 'attribution',
    description:
      'Waitlists the subject last opened or closed to new sign-ups, as an administrator.',
    // Only the last change of each list is kept, so this is "the subject is the
    // last person who changed this list", not a history.
    fetch: async ({ userId }: SubjectQuery): Promise<AttributionRow[]> => {
      const rows = await prisma.waitlistListState.findMany({
        where: { changedById: userId },
        select: { id: true, list: true, open: true, changedAt: true },
        orderBy: { changedAt: 'asc' },
      });
      return rows.map((row) => ({
        id: row.id,
        label: `${row.open ? 'Opened' : 'Closed'} the ${row.list} waitlist`,
        createdAt: row.changedAt,
      }));
    },
  },
  {
    // `SetNull`: a price book version is the operator's price list, and the
    // database refuses any other change to a published one (§144 t-1215).
    // What the subject receives is that they published it, not its prices.
    model: 'PriceBookVersion',
    section: 'priceBookVersionsPublished',
    disposition: 'attribution',
    description:
      'Price list versions the subject published, as platform staff. The prices are not included.',
    fetch: async ({ userId }: SubjectQuery): Promise<AttributionRow[]> => {
      const rows = await prisma.priceBookVersion.findMany({
        where: { publishedById: userId },
        select: { id: true, number: true, publishedAt: true, createdAt: true },
        orderBy: { publishedAt: 'asc' },
      });
      return rows.map((row) => ({
        id: row.id,
        label: `Published price list version ${row.number ?? '?'}`,
        createdAt: row.publishedAt ?? row.createdAt,
      }));
    },
  },
  {
    // `SetNull`: a consent is the org's record of what was agreed to, kept
    // when the person is erased (§144 t-1218). It is also the subject's own
    // act, so they receive it whole: the text they agreed to, in the locale
    // shown, and the settings.
    model: 'TopUpConsent',
    section: 'topUpConsents',
    disposition: 'export',
    description:
      "Agreements the subject gave, as an organisation's owner, to automatic top-up of its prepaid balance: the exact terms shown, the settings agreed to, and when each ended.",
    // Amounts are `bigint`: as decimal strings, so the bundle serialises
    // (review round 1).
    fetch: async ({ userId }) =>
      toWire(
        await prisma.topUpConsent.findMany({
          where: { userId },
          include: { org: { select: { id: true, slug: true, name: true } } },
          orderBy: { agreedAt: 'asc' },
        })
      ),
  },
  {
    // `SetNull`: the key is the org's, not the person's (§137 t-1044). What
    // the subject receives is that they last saved it, never the key or its hint.
    model: 'AiOrgProviderKey',
    section: 'orgProviderKeysSaved',
    disposition: 'attribution',
    description:
      'AI provider keys the subject last saved for an organisation, as one of its administrators. The keys are not included.',
    fetch: async ({ userId }: SubjectQuery): Promise<AttributionRow[]> => {
      const rows = await prisma.aiOrgProviderKey.findMany({
        where: { savedById: userId },
        select: {
          id: true,
          savedAt: true,
          providerConfig: { select: { name: true } },
          org: { select: { name: true } },
        },
        orderBy: { savedAt: 'asc' },
      });
      return rows.map((row) => ({
        id: row.id,
        label: `Saved ${row.org.name}'s key for ${row.providerConfig.name}`,
        createdAt: row.savedAt,
      }));
    },
  },
  {
    // Two `User` FKs, both `SetNull`: the grant is the org's consent record,
    // not the person's, so it outlives them (§121 t-823). What the subject
    // receives is each act of theirs — granting, revoking — as its own row,
    // dated when they did it and labelled with the act and the org, not the
    // grant's reason or terms. One person can do both to one grant: two rows,
    // each id the grant's with the act appended, so ids stay unique.
    model: 'OrgSupportGrant',
    section: 'supportGrants',
    disposition: 'attribution',
    description:
      'Support-access grants the subject gave to the platform, or revoked, on behalf of an organisation.',
    fetch: async ({ userId }: SubjectQuery): Promise<AttributionRow[]> => {
      const grants = await prisma.orgSupportGrant.findMany({
        where: { OR: [{ grantedById: userId }, { revokedById: userId }] },
        select: {
          id: true,
          createdAt: true,
          revokedAt: true,
          grantedById: true,
          revokedById: true,
          org: { select: { name: true } },
        },
        orderBy: byCreatedAt,
      });
      const acts: AttributionRow[] = [];
      for (const grant of grants) {
        if (grant.grantedById === userId) {
          acts.push({
            id: `${grant.id}:granted`,
            label: `Granted support access to ${grant.org.name}`,
            createdAt: grant.createdAt,
          });
        }
        if (grant.revokedById === userId && grant.revokedAt) {
          acts.push({
            id: `${grant.id}:revoked`,
            label: `Revoked support access to ${grant.org.name}`,
            createdAt: grant.revokedAt,
          });
        }
      }
      return acts.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
    },
  },
  {
    // `SetNull`: the entry is the org's (t-1269). What the subject receives is
    // that something failed for them, and the reference they were shown.
    model: 'OrgProblem',
    section: 'problems',
    disposition: 'attribution',
    description:
      'Failures the subject ran into while signed in: the reference they were shown, when, and in which organisation.',
    fetch: async ({ userId }: SubjectQuery): Promise<AttributionRow[]> => {
      const rows = await prisma.orgProblem.findMany({
        where: { userId },
        select: {
          id: true,
          reference: true,
          code: true,
          createdAt: true,
          org: { select: { name: true } },
        },
        orderBy: byCreatedAt,
      });
      return rows.map((row) => ({
        id: row.id,
        label: `Failure ${row.reference} (${row.code}) in ${row.org.name}`,
        createdAt: row.createdAt,
      }));
    },
  },
  {
    // `SetNull`: the name is the org's (§140 t-1136). What the subject
    // receives is that they claimed or reviewed it.
    model: 'OrgSubdomain',
    section: 'subdomains',
    disposition: 'attribution',
    description:
      'Subdomains the subject claimed for an organisation, or reviewed as platform staff.',
    fetch: async ({ userId }: SubjectQuery): Promise<AttributionRow[]> => {
      const rows = await prisma.orgSubdomain.findMany({
        where: { OR: [{ claimedById: userId }, { reviewedById: userId }] },
        select: {
          id: true,
          name: true,
          createdAt: true,
          reviewedAt: true,
          claimedById: true,
          reviewedById: true,
          org: { select: { name: true } },
        },
        orderBy: byCreatedAt,
      });
      const acts: AttributionRow[] = [];
      for (const row of rows) {
        if (row.claimedById === userId) {
          acts.push({
            id: `${row.id}:claimed`,
            label: `Claimed the subdomain ${row.name} for ${row.org.name}`,
            createdAt: row.createdAt,
          });
        }
        if (row.reviewedById === userId && row.reviewedAt) {
          acts.push({
            id: `${row.id}:reviewed`,
            label: `Reviewed the subdomain ${row.name} for ${row.org.name}`,
            createdAt: row.reviewedAt,
          });
        }
      }
      return acts.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
    },
  },
  {
    // `SetNull`: a block is the platform's (§140 t-1136).
    model: 'OrgSubdomainBlockedName',
    section: 'subdomainNamesBlocked',
    disposition: 'attribution',
    description: 'Subdomain names the subject blocked as platform staff.',
    fetch: async ({ userId }: SubjectQuery): Promise<AttributionRow[]> => {
      const rows = await prisma.orgSubdomainBlockedName.findMany({
        where: { blockedById: userId },
        select: { id: true, name: true, createdAt: true },
        orderBy: byCreatedAt,
      });
      return rows.map((row) => ({
        id: row.id,
        label: `Blocked the subdomain name ${row.name}`,
        createdAt: row.createdAt,
      }));
    },
  },
  {
    model: 'AiAgent',
    section: 'agents',
    disposition: 'attribution',
    description: 'Agents the subject created.',
    fetch: async ({ userId }) =>
      toAttribution(
        await prisma.aiAgent.findMany({
          where: { createdBy: userId },
          select: namedSelect,
          orderBy: byCreatedAt,
        })
      ),
  },
  {
    model: 'AiAgentProfile',
    section: 'agentProfiles',
    disposition: 'attribution',
    description: 'Shared agent profiles the subject created.',
    fetch: async ({ userId }) =>
      toAttribution(
        await prisma.aiAgentProfile.findMany({
          where: { createdBy: userId },
          select: namedSelect,
          orderBy: byCreatedAt,
        })
      ),
  },
  {
    model: 'AiAgentVersion',
    section: 'agentVersions',
    disposition: 'attribution',
    description: 'Agent versions the subject published.',
    fetch: async ({ userId }: SubjectQuery): Promise<AttributionRow[]> => {
      const rows = await prisma.aiAgentVersion.findMany({
        where: { createdBy: userId },
        select: { id: true, version: true, createdAt: true },
        orderBy: byCreatedAt,
      });
      return rows.map((row) => ({
        id: row.id,
        label: `v${row.version}`,
        createdAt: row.createdAt,
      }));
    },
  },
  {
    model: 'AiAgentInviteToken',
    section: 'agentInviteTokens',
    disposition: 'attribution',
    description: 'Agent invite links the subject issued. The token values are not included.',
    fetch: async ({ userId }: SubjectQuery): Promise<AttributionRow[]> => {
      const rows = await prisma.aiAgentInviteToken.findMany({
        where: { createdBy: userId },
        select: { id: true, label: true, createdAt: true },
        orderBy: byCreatedAt,
      });
      return rows.map((row) => ({ id: row.id, label: row.label, createdAt: row.createdAt }));
    },
  },
  {
    model: 'AiAgentEmbedToken',
    section: 'agentEmbedTokens',
    disposition: 'attribution',
    description: 'Embed tokens the subject issued. The token values are not included.',
    fetch: async ({ userId }: SubjectQuery): Promise<AttributionRow[]> => {
      const rows = await prisma.aiAgentEmbedToken.findMany({
        where: { createdBy: userId },
        select: { id: true, label: true, createdAt: true },
        orderBy: byCreatedAt,
      });
      return rows.map((row) => ({ id: row.id, label: row.label, createdAt: row.createdAt }));
    },
  },
  {
    model: 'AiWorkflow',
    section: 'workflows',
    disposition: 'attribution',
    description: 'Workflows the subject created.',
    fetch: async ({ userId }) =>
      toAttribution(
        await prisma.aiWorkflow.findMany({
          where: { createdBy: userId },
          select: namedSelect,
          orderBy: byCreatedAt,
        })
      ),
  },
  {
    model: 'AiWorkflowVersion',
    section: 'workflowVersions',
    disposition: 'attribution',
    description: 'Workflow versions the subject published.',
    fetch: async ({ userId }: SubjectQuery): Promise<AttributionRow[]> => {
      const rows = await prisma.aiWorkflowVersion.findMany({
        where: { createdBy: userId },
        select: { id: true, version: true, createdAt: true },
        orderBy: byCreatedAt,
      });
      return rows.map((row) => ({
        id: row.id,
        label: `v${row.version}`,
        createdAt: row.createdAt,
      }));
    },
  },
  {
    model: 'AiWorkflowSchedule',
    section: 'workflowSchedules',
    disposition: 'attribution',
    description: 'Workflow schedules the subject created.',
    fetch: async ({ userId }) =>
      toAttribution(
        await prisma.aiWorkflowSchedule.findMany({
          where: { createdBy: userId },
          select: namedSelect,
          orderBy: byCreatedAt,
        })
      ),
  },
  {
    model: 'AiWorkflowTrigger',
    section: 'workflowTriggers',
    disposition: 'attribution',
    description: 'Workflow triggers the subject created.',
    fetch: async ({ userId }) =>
      toAttribution(
        await prisma.aiWorkflowTrigger.findMany({
          where: { createdBy: userId },
          select: namedSelect,
          orderBy: byCreatedAt,
        })
      ),
  },
  {
    model: 'AiEventHook',
    section: 'eventHooks',
    disposition: 'attribution',
    description: 'Event hooks the subject created. Signing secrets are not included.',
    fetch: async ({ userId }) =>
      toAttribution(
        await prisma.aiEventHook.findMany({
          where: { createdBy: userId },
          select: namedSelect,
          orderBy: byCreatedAt,
        })
      ),
  },
  {
    model: 'AiKnowledgeDocument',
    section: 'knowledgeDocuments',
    disposition: 'attribution',
    description:
      'Knowledge-base documents the subject uploaded. Document contents are not included.',
    fetch: async ({ userId }) =>
      toAttribution(
        await prisma.aiKnowledgeDocument.findMany({
          where: { uploadedBy: userId },
          select: namedSelect,
          orderBy: byCreatedAt,
        })
      ),
  },
  {
    // The install's change of embedding model (§132 t-1252), shared by every
    // org; the subject started it as platform staff.
    model: 'AiEmbeddingSwitch',
    section: 'embeddingSwitchesStarted',
    disposition: 'attribution',
    description:
      'Changes of embedding model the subject started, as platform staff: from which model to which, and when.',
    fetch: async ({ userId }: SubjectQuery): Promise<AttributionRow[]> => {
      const rows = await prisma.aiEmbeddingSwitch.findMany({
        where: { startedById: userId },
        select: { id: true, fromModelId: true, toModelId: true, startedAt: true },
        orderBy: { startedAt: 'asc' },
      });
      return rows.map((row) => ({
        id: row.id,
        label: `${row.fromModelId} → ${row.toModelId}`,
        createdAt: row.startedAt,
      }));
    },
  },
  {
    model: 'AiKnowledgeDocumentRevision',
    section: 'knowledgeDocumentRevisions',
    disposition: 'attribution',
    description:
      'Document Clean Up edits the subject made or triggered. Revision content is not included.',
    fetch: async ({ userId }: SubjectQuery): Promise<AttributionRow[]> => {
      const rows = await prisma.aiKnowledgeDocumentRevision.findMany({
        where: { actorId: userId },
        select: { id: true, source: true, createdAt: true },
        orderBy: byCreatedAt,
      });
      return rows.map((row) => ({ id: row.id, label: row.source, createdAt: row.createdAt }));
    },
  },
  {
    model: 'AiKnowledgeDocumentPendingChange',
    section: 'knowledgeDocumentPendingChanges',
    disposition: 'attribution',
    description:
      'LLM rewrite proposals the subject triggered during Document Clean Up. Proposal content is not included.',
    fetch: async ({ userId }: SubjectQuery): Promise<AttributionRow[]> => {
      const rows = await prisma.aiKnowledgeDocumentPendingChange.findMany({
        where: { actorId: userId },
        select: { id: true, source: true, createdAt: true },
        orderBy: byCreatedAt,
      });
      return rows.map((row) => ({ id: row.id, label: row.source, createdAt: row.createdAt }));
    },
  },
  {
    model: 'AiDataset',
    section: 'datasets',
    disposition: 'attribution',
    description: 'Evaluation datasets the subject created. Test cases are not included.',
    fetch: async ({ userId }) =>
      toAttribution(
        await prisma.aiDataset.findMany({
          where: { userId },
          select: namedSelect,
          orderBy: byCreatedAt,
        })
      ),
  },
  {
    model: 'AiProviderConfig',
    section: 'providerConfigs',
    disposition: 'attribution',
    description: 'LLM provider configurations the subject created.',
    fetch: async ({ userId }) =>
      toAttribution(
        await prisma.aiProviderConfig.findMany({
          where: { createdBy: userId },
          select: namedSelect,
          orderBy: byCreatedAt,
        })
      ),
  },
  {
    model: 'AiProviderModel',
    section: 'providerModels',
    disposition: 'attribution',
    description: 'Provider models the subject registered.',
    fetch: async ({ userId }) =>
      toAttribution(
        await prisma.aiProviderModel.findMany({
          where: { createdBy: userId },
          select: namedSelect,
          orderBy: byCreatedAt,
        })
      ),
  },
  {
    model: 'AiExperiment',
    section: 'experiments',
    disposition: 'attribution',
    description: 'A/B experiments the subject created.',
    fetch: async ({ userId }) =>
      toAttribution(
        await prisma.aiExperiment.findMany({
          where: { createdBy: userId },
          select: namedSelect,
          orderBy: byCreatedAt,
        })
      ),
  },
  {
    model: 'McpApiKey',
    section: 'mcpApiKeys',
    disposition: 'attribution',
    description: 'MCP server API keys the subject issued. Key hashes are not included.',
    fetch: async ({ userId }) =>
      toAttribution(
        await prisma.mcpApiKey.findMany({
          where: { createdBy: userId },
          select: namedSelect,
          orderBy: byCreatedAt,
        })
      ),
  },
  {
    model: 'FeatureFlag',
    section: 'featureFlags',
    disposition: 'attribution',
    description: 'Feature flags the subject created.',
    // ⚠️ Second table with no `@relation` to `User` (see `ContactSubmission`
    // above). `createdBy` is a plain `String?` holding a user id, written by
    // `POST /api/v1/admin/feature-flags`, so the FK-based coverage scan cannot
    // see it. Listed by hand, and pinned by a test row.
    fetch: async ({ userId }) =>
      toAttribution(
        await prisma.featureFlag.findMany({
          where: { createdBy: userId },
          select: namedSelect,
          orderBy: byCreatedAt,
        })
      ),
  },
  {
    model: 'McpExposedPrompt',
    section: 'mcpPrompts',
    disposition: 'attribution',
    description: 'MCP prompts the subject exposed.',
    fetch: async ({ userId }) =>
      toAttribution(
        await prisma.mcpExposedPrompt.findMany({
          where: { createdBy: userId },
          select: namedSelect,
          orderBy: byCreatedAt,
        })
      ),
  },
];

/**
 * Models deliberately left out, and why. Surfaced in the export's `meta` so a
 * subject can see the boundary of what they received rather than having to
 * infer it. These have no `User` FK, so the coverage guard does not require
 * them — they are listed because a reader would reasonably wonder.
 */
export const EXCLUDED_SOURCES: ExcludedSource[] = [
  {
    model: 'AiMessageEmbedding',
    reason:
      'Numeric vectors derived from message text that is already included in full under `conversations`. They carry no information the messages do not.',
  },
  {
    model: 'Verification',
    reason:
      'Short-lived email verification and password-reset tokens. Live credential material, deleted on use or expiry, and never retained as a record.',
  },
];

/** Sources returned in full. */
export function exportedSources(): SubjectDataSource[] {
  return SUBJECT_DATA_SOURCES.filter((source) => source.disposition === 'export');
}

/** Sources returned as id + label + date only. */
export function attributionSources(): SubjectDataSource[] {
  return SUBJECT_DATA_SOURCES.filter((source) => source.disposition === 'attribution');
}
