/**
 * Centralized API Endpoint Constants
 *
 * All API paths used by client components and server component fetches.
 * Import from here instead of hardcoding paths in components.
 *
 * @example
 * ```typescript
 * import { API } from '@/lib/api/endpoints';
 *
 * // Client component
 * const user = await apiClient.get<User>(API.USERS.ME);
 *
 * // Server component
 * const res = await serverFetch(API.ADMIN.STATS);
 * ```
 */

export const API = {
  /** Auth endpoints (better-auth) */
  AUTH: {
    /** better-auth catch-all */
    BASE: '/api/auth',
    SIGN_OUT: '/api/auth/sign-out',
    /** Send a verification email to an unverified address (rate limited) */
    SEND_VERIFICATION_EMAIL: '/api/auth/send-verification-email',
  },

  /** Current user endpoints */
  USERS: {
    ME: '/api/v1/users/me',
    ME_PREFERENCES: '/api/v1/users/me/preferences',
    ME_AVATAR: '/api/v1/users/me/avatar',
    /** User by ID (admin) */
    byId: (id: string): string => `/api/v1/users/${id}`,
    /** User list (admin) */
    LIST: '/api/v1/users',
    /** Send invitation (admin) */
    INVITE: '/api/v1/users/invite',
  },

  /** Invitation endpoints (public, token-gated) */
  INVITATIONS: {
    METADATA: '/api/v1/invitations/metadata',
    /** Accept as an account that already exists — needs a session (#1199) */
    ACCEPT: '/api/v1/invitations/accept',
    /** Decline — token-gated, no session needed (#1199) */
    DECLINE: '/api/v1/invitations/decline',
  },

  /** Org endpoints (§106) */
  ORGS: {
    /** The caller's memberships */
    LIST: '/api/v1/orgs',
    /** Change the org the current session acts in */
    SWITCH: '/api/v1/orgs/switch',
    /** One org, as one of its members */
    byId: (id: string): string => `/api/v1/orgs/${id}`,
    /** An org's default interface language (OWNER/ADMIN of that org, §138) */
    locale: (id: string): string => `/api/v1/orgs/${id}/locale`,
    /** An org's roster (OWNER/ADMIN of that org) */
    members: (id: string): string => `/api/v1/orgs/${id}/members`,
    /** One membership (OWNER/ADMIN of that org) */
    member: (id: string, userId: string): string => `/api/v1/orgs/${id}/members/${userId}`,
    /** One member's named-tier grant (t-1123) */
    memberTiers: (id: string, userId: string): string =>
      `/api/v1/orgs/${id}/members/${userId}/tiers`,
    /** Invite someone into the org (OWNER/ADMIN of that org) */
    invitations: (id: string): string => `/api/v1/orgs/${id}/invitations`,
    /** The org's support grants (OWNER grants; OWNER/ADMIN or a platform admin reads and revokes) */
    supportGrants: (id: string): string => `/api/v1/orgs/${id}/support-grants`,
    /** One support grant (revoke) */
    supportGrant: (id: string, grantId: string): string =>
      `/api/v1/orgs/${id}/support-grants/${grantId}`,
    /** What support did under the org's grants (who reads the grants reads this) */
    supportActivity: (id: string): string => `/api/v1/orgs/${id}/support-grants/activity`,
    /** The switches the org's own admins may set (`setBy: 'org'`; OWNER/ADMIN acting in the org, by default) */
    entitlements: (id: string): string => `/api/v1/orgs/${id}/entitlements`,
    /** The org's own AI keys and their state (OWNER/ADMIN acting in the org, by default) */
    providerKeys: (id: string): string => `/api/v1/orgs/${id}/provider-keys`,
    /** The org's plan, usage and the plans it could buy (OWNER/ADMIN acting in the org, §139) */
    billing: (id: string): string => `/api/v1/orgs/${id}/billing`,
    /** Start a checkout for a plan, as the org's owner (§139) */
    billingCheckout: (id: string): string => `/api/v1/orgs/${id}/billing/checkout`,
    /** Take up the plan the org's signup chose, as its owner (§139 t-1096) */
    billingSignupPlan: (id: string): string => `/api/v1/orgs/${id}/billing/signup-plan`,
    /** Open the payment provider's billing portal, as the org's owner (§139) */
    billingPortal: (id: string): string => `/api/v1/orgs/${id}/billing/portal`,
    /** The org's prepaid balance, packs and activity (OWNER/ADMIN acting in the org, §144) */
    billingBalance: (id: string): string => `/api/v1/orgs/${id}/billing/balance`,
    /** Automatic top-up: read (GET), set (PUT, as the owner), turn off (DELETE) (§144) */
    billingTopUp: (id: string): string => `/api/v1/orgs/${id}/billing/top-up`,
    /** Start a checkout for a prepaid pack, as the org's owner (§144) */
    billingPackCheckout: (id: string): string => `/api/v1/orgs/${id}/billing/packs/checkout`,
    /** What failed in the org, for its admins (t-1269) */
    problems: (id: string): string => `/api/v1/orgs/${id}/problems`,
    /** The org's subdomains, its released names and its limit; claim (POST) (§140) */
    subdomains: (id: string): string => `/api/v1/orgs/${id}/subdomains`,
    /** One of the org's subdomains: make it primary (PATCH), release it (DELETE) */
    subdomain: (id: string, subdomainId: string): string =>
      `/api/v1/orgs/${id}/subdomains/${subdomainId}`,
    /** One provider's key: save or replace (PUT), remove (DELETE) */
    providerKey: (id: string, providerId: string): string =>
      `/api/v1/orgs/${id}/provider-keys/${providerId}`,
    /** Test one provider's saved key with one cheap vendor call */
    providerKeyTest: (id: string, providerId: string): string =>
      `/api/v1/orgs/${id}/provider-keys/${providerId}/test`,
  },

  /** Admin endpoints */
  ADMIN: {
    STATS: '/api/v1/admin/stats',
    /** Roles and access in the admin console, for the caller (§143) */
    ACCESS: '/api/v1/admin/access',
    /** Whether the settings that quietly switch features off are set (presence only, #865) */
    CONFIG_HEALTH: '/api/v1/admin/config-health',
    LOGS: '/api/v1/admin/logs',
    INVITATIONS: '/api/v1/admin/invitations',
    /** Every org, the vendor's view */
    ORGS: '/api/v1/admin/orgs',
    /** One org (rename, suspend, delete) */
    orgById: (id: string): string => `/api/v1/admin/orgs/${id}`,
    /** An org's data export bundle */
    orgExport: (id: string): string => `/api/v1/admin/orgs/${id}/export`,
    /** An org's approved providers and jurisdictions (§120) */
    orgProviders: (id: string): string => `/api/v1/admin/orgs/${id}/providers`,
    /** An org's LLM privacy minimum and protected terms (§127) */
    orgPrivacy: (id: string): string => `/api/v1/admin/orgs/${id}/privacy`,
    /** An org's approved outside privacy services (§128 t-1247). */
    orgPrivacyServices: (id: string): string => `/api/v1/admin/orgs/${id}/privacy-services`,
    /** An org's entitlement switches (§135) */
    orgEntitlements: (id: string): string => `/api/v1/admin/orgs/${id}/entitlements`,
    /** An org's meters and their limits (§135) */
    orgMeters: (id: string): string => `/api/v1/admin/orgs/${id}/meters`,
    /** An org's billing plan, assigned by hand (§139) */
    orgPlan: (id: string): string => `/api/v1/admin/orgs/${id}/plan`,
    /** An org's pricing terms for AI use (§144) */
    orgPricingTerms: (id: string): string => `/api/v1/admin/orgs/${id}/pricing-terms`,
    /** An org's prepaid balance, its lots and every movement, for staff (§144) */
    orgBalance: (id: string): string => `/api/v1/admin/orgs/${id}/balance`,
    /** Grant an org balance, adjust it, or record an offline purchase (§144) */
    orgBalanceGrants: (id: string): string => `/api/v1/admin/orgs/${id}/balance/grants`,
    orgBalanceAdjustments: (id: string): string => `/api/v1/admin/orgs/${id}/balance/adjustments`,
    orgBalanceRefundDecisions: (id: string): string =>
      `/api/v1/admin/orgs/${id}/balance/refund-decisions`,
    /** Write off an org's AI charges that failed and wait (§144 t-1233) */
    orgBalanceWaitingCharges: (id: string): string =>
      `/api/v1/admin/orgs/${id}/balance/waiting-charges`,
    orgBalanceWaitingChargesRetry: (id: string): string =>
      `/api/v1/admin/orgs/${id}/balance/waiting-charges/retry`,
    orgBalanceOfflinePurchases: (id: string): string =>
      `/api/v1/admin/orgs/${id}/balance/offline-purchases`,
    /** The prepaid ledger as a CSV, for one org or every org (§144) */
    BILLING_LEDGER_EXPORT: '/api/v1/admin/billing/ledger/export',
    /** The price book's versions for AI charging: list, start the draft (POST) (§144) */
    PRICE_BOOK: '/api/v1/admin/billing/price-book',
    /** One price book version: read, edit or delete the draft */
    priceBookVersion: (id: string): string => `/api/v1/admin/billing/price-book/${id}`,
    /** Publish the price book draft */
    priceBookPublish: (id: string): string => `/api/v1/admin/billing/price-book/${id}/publish`,
    /** Find a failure by its reference in every org, for platform staff (t-1269) */
    PROBLEMS: '/api/v1/admin/problems',
    /** Every org's subdomains in one status; the review queue by default (§140) */
    SUBDOMAINS: '/api/v1/admin/subdomains',
    /** Approve a name awaiting review */
    subdomainApprove: (subdomainId: string): string =>
      `/api/v1/admin/subdomains/${subdomainId}/approve`,
    /** Refuse a name awaiting review, with a reason */
    subdomainRefuse: (subdomainId: string): string =>
      `/api/v1/admin/subdomains/${subdomainId}/refuse`,
    /** Take a name from its org */
    subdomainRevoke: (subdomainId: string): string =>
      `/api/v1/admin/subdomains/${subdomainId}/revoke`,
    /** Names blocked from every org: list, block (POST) */
    SUBDOMAINS_BLOCKED: '/api/v1/admin/subdomains/blocked',
    /** One blocked name: unblock (DELETE) */
    subdomainBlocked: (name: string): string =>
      `/api/v1/admin/subdomains/blocked/${encodeURIComponent(name)}`,
    /**
     * Delete invitation by email. With `orgId` (`null` for the install org)
     * only that org's invitation goes; without it, every org's (#1199).
     */
    invitationByEmail: (email: string, orgId?: string | null): string =>
      `/api/v1/admin/invitations/${encodeURIComponent(email)}` +
      (orgId === undefined ? '' : `?orgId=${encodeURIComponent(orgId ?? 'install')}`),
    FEATURE_FLAGS: '/api/v1/admin/feature-flags',
    /** Feature flag by ID */
    featureFlag: (id: string): string => `/api/v1/admin/feature-flags/${id}`,

    /** The org's waitlist (§125): list, counts, export, invites, one entry, one list's state */
    WAITLIST: '/api/v1/admin/waitlist',
    WAITLIST_COUNTS: '/api/v1/admin/waitlist/counts',
    WAITLIST_EXPORT: '/api/v1/admin/waitlist/export',
    WAITLIST_INVITE_WAVE: '/api/v1/admin/waitlist/invite',
    waitlistEntry: (id: string): string => `/api/v1/admin/waitlist/${encodeURIComponent(id)}`,
    waitlistEntryInvite: (id: string): string =>
      `/api/v1/admin/waitlist/${encodeURIComponent(id)}/invite`,
    waitlistList: (key: string): string =>
      `/api/v1/admin/waitlist/lists/${encodeURIComponent(key)}`,

    /** AI Orchestration admin endpoints (Phase 3 / Phase 4) */
    ORCHESTRATION: {
      AGENTS: '/api/v1/admin/orchestration/agents',
      AGENTS_BULK: '/api/v1/admin/orchestration/agents/bulk',
      AGENTS_COMPARE: '/api/v1/admin/orchestration/agents/compare',
      AGENTS_EXPORT: '/api/v1/admin/orchestration/agents/export',
      AGENTS_IMPORT: '/api/v1/admin/orchestration/agents/import',
      agentById: (id: string): string => `/api/v1/admin/orchestration/agents/${id}`,
      agentClone: (id: string): string => `/api/v1/admin/orchestration/agents/${id}/clone`,
      agentBudget: (id: string): string => `/api/v1/admin/orchestration/agents/${id}/budget`,
      agentCapabilities: (id: string): string =>
        `/api/v1/admin/orchestration/agents/${id}/capabilities`,
      agentCapabilityById: (id: string, capId: string): string =>
        `/api/v1/admin/orchestration/agents/${id}/capabilities/${capId}`,
      agentCapabilitiesUsage: (id: string): string =>
        `/api/v1/admin/orchestration/agents/${id}/capabilities/usage`,
      agentInstructionsHistory: (id: string): string =>
        `/api/v1/admin/orchestration/agents/${id}/instructions-history`,
      agentInstructionsRevert: (id: string): string =>
        `/api/v1/admin/orchestration/agents/${id}/instructions-revert`,
      agentInviteTokens: (id: string): string =>
        `/api/v1/admin/orchestration/agents/${id}/invite-tokens`,
      agentInviteTokenById: (id: string, tokenId: string): string =>
        `/api/v1/admin/orchestration/agents/${id}/invite-tokens/${tokenId}`,
      agentVersions: (id: string): string => `/api/v1/admin/orchestration/agents/${id}/versions`,
      agentVersionById: (id: string, versionId: string): string =>
        `/api/v1/admin/orchestration/agents/${id}/versions/${versionId}`,
      agentVersionRestore: (id: string, versionId: string): string =>
        `/api/v1/admin/orchestration/agents/${id}/versions/${versionId}/restore`,
      agentEmbedTokens: (id: string): string =>
        `/api/v1/admin/orchestration/agents/${id}/embed-tokens`,
      agentEmbedTokenById: (id: string, tokenId: string): string =>
        `/api/v1/admin/orchestration/agents/${id}/embed-tokens/${tokenId}`,
      agentWidgetConfig: (id: string): string =>
        `/api/v1/admin/orchestration/agents/${id}/widget-config`,
      CAPABILITIES: '/api/v1/admin/orchestration/capabilities',
      capabilityById: (id: string): string => `/api/v1/admin/orchestration/capabilities/${id}`,
      capabilityAgents: (id: string): string =>
        `/api/v1/admin/orchestration/capabilities/${id}/agents`,
      capabilityStats: (id: string): string =>
        `/api/v1/admin/orchestration/capabilities/${id}/stats`,
      capabilityQuarantine: (id: string): string =>
        `/api/v1/admin/orchestration/capabilities/${id}/quarantine`,
      capabilityUnquarantine: (id: string): string =>
        `/api/v1/admin/orchestration/capabilities/${id}/unquarantine`,
      capabilityQuarantineAttribution: (id: string): string =>
        `/api/v1/admin/orchestration/capabilities/${id}/quarantine-attribution`,
      PROVIDER_MODELS: '/api/v1/admin/orchestration/provider-models',
      providerModelById: (id: string): string =>
        `/api/v1/admin/orchestration/provider-models/${id}`,
      providerModelMoveUses: (id: string): string =>
        `/api/v1/admin/orchestration/provider-models/${id}/move-uses`,
      providerModelMoveUsesPreview: (id: string): string =>
        `/api/v1/admin/orchestration/provider-models/${id}/move-uses/preview`,
      PROVIDER_MODELS_BULK: '/api/v1/admin/orchestration/provider-models/bulk',
      PROVIDER_MODEL_RECOMMEND: '/api/v1/admin/orchestration/provider-models/recommend',
      DISCOVERY_MODELS: '/api/v1/admin/orchestration/discovery/models',
      AGENT_PROFILES: '/api/v1/admin/orchestration/agent-profiles',
      agentProfileById: (id: string): string => `/api/v1/admin/orchestration/agent-profiles/${id}`,
      PROVIDERS: '/api/v1/admin/orchestration/providers',
      PROVIDERS_DETECT: '/api/v1/admin/orchestration/providers/detect',
      PROVIDERS_TEST_BULK: '/api/v1/admin/orchestration/providers/test-bulk',
      providerById: (id: string): string => `/api/v1/admin/orchestration/providers/${id}`,
      providerTest: (id: string): string => `/api/v1/admin/orchestration/providers/${id}/test`,
      providerTestModel: (id: string): string =>
        `/api/v1/admin/orchestration/providers/${id}/test-model`,
      providerModels: (id: string): string => `/api/v1/admin/orchestration/providers/${id}/models`,
      providerHealth: (id: string): string => `/api/v1/admin/orchestration/providers/${id}/health`,
      MODELS: '/api/v1/admin/orchestration/models',
      WORKFLOWS: '/api/v1/admin/orchestration/workflows',
      WORKFLOW_TEMPLATES: '/api/v1/admin/orchestration/workflows/templates',
      workflowById: (id: string): string => `/api/v1/admin/orchestration/workflows/${id}`,
      workflowSchedules: (id: string): string =>
        `/api/v1/admin/orchestration/workflows/${id}/schedules`,
      workflowScheduleById: (workflowId: string, scheduleId: string): string =>
        `/api/v1/admin/orchestration/workflows/${workflowId}/schedules/${scheduleId}`,
      workflowValidate: (id: string): string =>
        `/api/v1/admin/orchestration/workflows/${id}/validate`,
      workflowDryRun: (id: string): string => `/api/v1/admin/orchestration/workflows/${id}/dry-run`,
      workflowExecute: (id: string): string =>
        `/api/v1/admin/orchestration/workflows/${id}/execute`,
      workflowExecuteStream: (id: string): string =>
        `/api/v1/admin/orchestration/workflows/${id}/execute-stream`,
      workflowCostEstimate: (id: string): string =>
        `/api/v1/admin/orchestration/workflows/${id}/cost-estimate`,
      workflowSaveAsTemplate: (id: string): string =>
        `/api/v1/admin/orchestration/workflows/${id}/save-as-template`,
      EXECUTIONS: '/api/v1/admin/orchestration/executions',
      // Status-count aggregate (groupBy). Used by the admin sidebar to
      // drive approval / in-progress badges with a single request instead
      // of N list queries.
      EXECUTION_COUNTS: '/api/v1/admin/orchestration/executions/counts',
      // Live-engine dashboard snapshot (collection-scoped — running /
      // queued / orphaned counts + per-provider in-flight). NOT the
      // per-execution SSE stream below (`executionLive(id)`).
      EXECUTIONS_LIVE_SNAPSHOT: '/api/v1/admin/orchestration/executions/live',
      executionForceFail: (id: string): string =>
        `/api/v1/admin/orchestration/executions/${id}/force-fail`,
      executionLease: (id: string): string => `/api/v1/admin/orchestration/executions/${id}/lease`,
      executionById: (id: string): string => `/api/v1/admin/orchestration/executions/${id}`,
      executionStatus: (id: string): string =>
        `/api/v1/admin/orchestration/executions/${id}/status`,
      executionLive: (id: string): string => `/api/v1/admin/orchestration/executions/${id}/live`,
      executionApprove: (id: string): string =>
        `/api/v1/admin/orchestration/executions/${id}/approve`,
      executionReject: (id: string): string =>
        `/api/v1/admin/orchestration/executions/${id}/reject`,
      executionCancel: (id: string): string =>
        `/api/v1/admin/orchestration/executions/${id}/cancel`,
      executionRetryStep: (id: string): string =>
        `/api/v1/admin/orchestration/executions/${id}/retry-step`,
      executionReview: (id: string): string =>
        `/api/v1/admin/orchestration/executions/${id}/review`,
      executionRerun: (id: string): string => `/api/v1/admin/orchestration/executions/${id}/rerun`,
      executionReportMarkdown: (id: string): string =>
        `/api/v1/admin/orchestration/executions/${id}/report.md`,
      APPROVALS_HISTORY: '/api/v1/admin/orchestration/approvals/history',
      workflowVersions: (id: string): string =>
        `/api/v1/admin/orchestration/workflows/${id}/versions`,
      workflowVersionById: (id: string, version: number): string =>
        `/api/v1/admin/orchestration/workflows/${id}/versions/${version}`,
      workflowPublish: (id: string): string =>
        `/api/v1/admin/orchestration/workflows/${id}/publish`,
      workflowDiscardDraft: (id: string): string =>
        `/api/v1/admin/orchestration/workflows/${id}/discard-draft`,
      workflowRollback: (id: string): string =>
        `/api/v1/admin/orchestration/workflows/${id}/rollback`,
      CHAT_STREAM: '/api/v1/admin/orchestration/chat/stream',
      // Registered rather than left as a literal in chat-interface.tsx, so the
      // transcribe route is discoverable next to the stream route it pairs
      // with, and so the component can take it as an overridable prop (#526).
      CHAT_TRANSCRIBE: '/api/v1/admin/orchestration/chat/transcribe',
      CONVERSATIONS: '/api/v1/admin/orchestration/conversations',
      conversationById: (id: string): string => `/api/v1/admin/orchestration/conversations/${id}`,
      conversationMessages: (id: string): string =>
        `/api/v1/admin/orchestration/conversations/${id}/messages`,
      conversationProvenance: (id: string): string =>
        `/api/v1/admin/orchestration/conversations/${id}/provenance`,
      conversationProvenanceMarkdown: (id: string): string =>
        `/api/v1/admin/orchestration/conversations/${id}/provenance.md`,
      CONVERSATIONS_CLEAR: '/api/v1/admin/orchestration/conversations/clear',
      CONVERSATIONS_EXPORT: '/api/v1/admin/orchestration/conversations/export',
      CONVERSATIONS_SEARCH: '/api/v1/admin/orchestration/conversations/search',
      KNOWLEDGE_DOCUMENTS: '/api/v1/admin/orchestration/knowledge/documents',
      knowledgeDocumentById: (id: string): string =>
        `/api/v1/admin/orchestration/knowledge/documents/${id}`,
      knowledgeDocumentRechunk: (id: string): string =>
        `/api/v1/admin/orchestration/knowledge/documents/${id}/rechunk`,
      // `variant` picks cleaned / original / chunks; omitted takes the best
      // available for the document's state.
      knowledgeDocumentDownload: (
        id: string,
        variant?: 'cleaned' | 'original' | 'chunks'
      ): string =>
        `/api/v1/admin/orchestration/knowledge/documents/${id}/download${
          variant ? `?variant=${variant}` : ''
        }`,
      knowledgeDocumentEnrichKeywords: (id: string): string =>
        `/api/v1/admin/orchestration/knowledge/documents/${id}/enrich-keywords`,
      knowledgeDocumentRetry: (id: string): string =>
        `/api/v1/admin/orchestration/knowledge/documents/${id}/retry`,
      knowledgeDocumentConfirm: (id: string): string =>
        `/api/v1/admin/orchestration/knowledge/documents/${id}/confirm`,
      knowledgeDocumentChunks: (id: string): string =>
        `/api/v1/admin/orchestration/knowledge/documents/${id}/chunks`,
      knowledgeDocumentAgents: (id: string): string =>
        `/api/v1/admin/orchestration/knowledge/documents/${id}/agents`,
      KNOWLEDGE_SEARCH: '/api/v1/admin/orchestration/knowledge/search',
      KNOWLEDGE_GRAPH: '/api/v1/admin/orchestration/knowledge/graph',
      KNOWLEDGE_EMBEDDINGS: '/api/v1/admin/orchestration/knowledge/embeddings',
      KNOWLEDGE_PATTERNS: '/api/v1/admin/orchestration/knowledge/patterns',
      knowledgePatternByNumber: (num: number): string =>
        `/api/v1/admin/orchestration/knowledge/patterns/${num}`,
      KNOWLEDGE_SEED: '/api/v1/admin/orchestration/knowledge/seed',
      EMBEDDING_MODELS: '/api/v1/admin/orchestration/embedding-models',
      /** The embedding model switch (§132): `GET` the view, `POST` to start. */
      EMBEDDING_SWITCH: '/api/v1/admin/orchestration/embeddings/switch',
      EMBEDDING_SWITCH_ESTIMATE: '/api/v1/admin/orchestration/embeddings/switch/estimate',
      EMBEDDING_SWITCH_CANCEL: '/api/v1/admin/orchestration/embeddings/switch/cancel',
      EMBEDDING_SWITCH_CUTOVER: '/api/v1/admin/orchestration/embeddings/switch/cutover',
      KNOWLEDGE_EMBED: '/api/v1/admin/orchestration/knowledge/embed',
      KNOWLEDGE_EMBEDDING_STATUS: '/api/v1/admin/orchestration/knowledge/embedding-status',
      KNOWLEDGE_TAGS: '/api/v1/admin/orchestration/knowledge/tags',
      knowledgeTagById: (id: string): string => `/api/v1/admin/orchestration/knowledge/tags/${id}`,
      TRIGGERS: '/api/v1/admin/orchestration/triggers',
      triggerById: (id: string): string => `/api/v1/admin/orchestration/triggers/${id}`,
      WEBHOOKS: '/api/v1/admin/orchestration/webhooks',
      webhookById: (id: string): string => `/api/v1/admin/orchestration/webhooks/${id}`,
      webhookDeliveries: (id: string): string =>
        `/api/v1/admin/orchestration/webhooks/${id}/deliveries`,
      webhookTest: (id: string): string => `/api/v1/admin/orchestration/webhooks/${id}/test`,
      retryDelivery: (id: string): string =>
        `/api/v1/admin/orchestration/webhooks/deliveries/${id}/retry`,
      deliveryById: (id: string): string => `/api/v1/admin/orchestration/webhooks/deliveries/${id}`,
      WEBHOOK_DLQ: '/api/v1/admin/orchestration/webhooks/dlq',
      WEBHOOK_DLQ_STATS: '/api/v1/admin/orchestration/webhooks/dlq/stats',
      WEBHOOK_DLQ_REPLAY: '/api/v1/admin/orchestration/webhooks/dlq/replay',
      COSTS: '/api/v1/admin/orchestration/costs',
      COSTS_SUMMARY: '/api/v1/admin/orchestration/costs/summary',
      COSTS_ALERTS: '/api/v1/admin/orchestration/costs/alerts',
      COSTS_ORGS: '/api/v1/admin/orchestration/costs/orgs',
      ANALYTICS_TOPICS: '/api/v1/admin/orchestration/analytics/topics',
      ANALYTICS_UNANSWERED: '/api/v1/admin/orchestration/analytics/unanswered',
      ANALYTICS_ENGAGEMENT: '/api/v1/admin/orchestration/analytics/engagement',
      ANALYTICS_CONTENT_GAPS: '/api/v1/admin/orchestration/analytics/content-gaps',
      ANALYTICS_FEEDBACK: '/api/v1/admin/orchestration/analytics/feedback',
      MAINTENANCE_TICK: '/api/v1/admin/orchestration/maintenance/tick',
      SETTINGS: '/api/v1/admin/orchestration/settings',
      /** Every registered privacy adapter, with health and approvals (§128 t-1248). */
      PRIVACY_ADAPTERS: '/api/v1/admin/orchestration/privacy/adapters',
      EVALUATIONS: '/api/v1/admin/orchestration/evaluations',
      evaluationById: (id: string): string => `/api/v1/admin/orchestration/evaluations/${id}`,
      evaluationComplete: (id: string): string =>
        `/api/v1/admin/orchestration/evaluations/${id}/complete`,
      evaluationRescore: (id: string): string =>
        `/api/v1/admin/orchestration/evaluations/${id}/rescore`,
      evaluationLogs: (id: string): string => `/api/v1/admin/orchestration/evaluations/${id}/logs`,
      // Phase 1 dataset-driven evaluations
      EVAL_DATASETS: '/api/v1/admin/orchestration/evaluations/datasets',
      evalDatasetById: (id: string): string =>
        `/api/v1/admin/orchestration/evaluations/datasets/${id}`,
      evalDatasetCases: (id: string): string =>
        `/api/v1/admin/orchestration/evaluations/datasets/${id}/cases`,
      evalDatasetCaseByPosition: (id: string, position: number): string =>
        `/api/v1/admin/orchestration/evaluations/datasets/${id}/cases/${position}`,
      evalDatasetCapture: (id: string): string =>
        `/api/v1/admin/orchestration/evaluations/datasets/${id}/capture`,
      evalDatasetGenerateCases: (id: string): string =>
        `/api/v1/admin/orchestration/evaluations/datasets/${id}/generate-cases`,
      evalDatasetGenerateCasesCommit: (id: string): string =>
        `/api/v1/admin/orchestration/evaluations/datasets/${id}/generate-cases/commit`,
      // Phase 3.6 — cold-start dataset creation (no existing dataset)
      EVAL_DATASETS_GENERATE_FROM_DESCRIPTION:
        '/api/v1/admin/orchestration/evaluations/datasets/generate-from-description',
      EVAL_DATASETS_GENERATE_FROM_DESCRIPTION_COMMIT:
        '/api/v1/admin/orchestration/evaluations/datasets/generate-from-description/commit',
      experimentCompareById: (id: string): string =>
        `/api/v1/admin/orchestration/experiments/${id}/compare`,
      experimentVerdictsById: (id: string): string =>
        `/api/v1/admin/orchestration/experiments/${id}/verdicts`,
      EVAL_RUNS: '/api/v1/admin/orchestration/evaluations/runs',
      EVAL_RUN_ESTIMATE: '/api/v1/admin/orchestration/evaluations/runs/estimate',
      evalRunById: (id: string): string => `/api/v1/admin/orchestration/evaluations/runs/${id}`,
      evalRunCases: (id: string): string =>
        `/api/v1/admin/orchestration/evaluations/runs/${id}/cases`,
      evalRunCancel: (id: string): string =>
        `/api/v1/admin/orchestration/evaluations/runs/${id}/cancel`,
      EVAL_GRADERS: '/api/v1/admin/orchestration/evaluations/graders',
      agentEvaluationTrend: (id: string): string =>
        `/api/v1/admin/orchestration/agents/${id}/evaluation-trend`,
      agentQuarantinedCapabilities: (id: string): string =>
        `/api/v1/admin/orchestration/agents/${id}/quarantined-capabilities`,
      OBSERVABILITY_DASHBOARD_STATS: '/api/v1/admin/orchestration/observability/dashboard-stats',
      OBSERVABILITY_ACTIVE_QUARANTINES:
        '/api/v1/admin/orchestration/observability/active-quarantines',
      QUIZ_SCORES: '/api/v1/admin/orchestration/quiz-scores',

      /** MCP Server admin endpoints */
      MCP_SETTINGS: '/api/v1/admin/orchestration/mcp/settings',
      MCP_TOOLS: '/api/v1/admin/orchestration/mcp/tools',
      mcpToolById: (id: string): string => `/api/v1/admin/orchestration/mcp/tools/${id}`,
      MCP_RESOURCES: '/api/v1/admin/orchestration/mcp/resources',
      mcpResourceById: (id: string): string => `/api/v1/admin/orchestration/mcp/resources/${id}`,
      MCP_PROMPTS: '/api/v1/admin/orchestration/mcp/prompts',
      mcpPromptById: (id: string): string => `/api/v1/admin/orchestration/mcp/prompts/${id}`,
      MCP_KEYS: '/api/v1/admin/orchestration/mcp/keys',
      mcpKeyById: (id: string): string => `/api/v1/admin/orchestration/mcp/keys/${id}`,
      mcpKeyRotate: (id: string): string => `/api/v1/admin/orchestration/mcp/keys/${id}/rotate`,
      MCP_AUDIT: '/api/v1/admin/orchestration/mcp/audit',

      /** Admin audit log */
      AUDIT_LOG: '/api/v1/admin/orchestration/audit-log',
    },
  },

  /** Consumer chat endpoints */
  CHAT: {
    AGENTS: '/api/v1/chat/agents',
    STREAM: '/api/v1/chat/stream',
    CONVERSATIONS: '/api/v1/chat/conversations',
    CONVERSATIONS_SEARCH: '/api/v1/chat/conversations/search',
    conversationById: (id: string): string => `/api/v1/chat/conversations/${id}`,
    conversationMessages: (id: string): string => `/api/v1/chat/conversations/${id}/messages`,
    conversationShare: (id: string): string => `/api/v1/chat/conversations/${id}/share`,
    validateToken: (slug: string): string => `/api/v1/chat/agents/${slug}/validate-token`,
  },

  /** Webhook trigger (API-key authenticated, not admin) */
  WEBHOOKS: {
    trigger: (slug: string): string => `/api/v1/webhooks/trigger/${slug}`,
  },

  /** Public endpoints */
  /** Public orchestration endpoints (token-authenticated, no session) */
  ORCHESTRATION: {
    approvalApprove: (id: string): string => `/api/v1/orchestration/approvals/${id}/approve`,
    approvalReject: (id: string): string => `/api/v1/orchestration/approvals/${id}/reject`,
    /** Chat-channel approval routes — server pins `actorLabel: 'token:chat'` and enforces same-origin CORS. */
    approvalApproveChat: (id: string): string =>
      `/api/v1/orchestration/approvals/${id}/approve/chat`,
    approvalRejectChat: (id: string): string => `/api/v1/orchestration/approvals/${id}/reject/chat`,
    /** Embed-channel approval routes — server pins `actorLabel: 'token:embed'` and enforces a configured origin allowlist. */
    approvalApproveEmbed: (id: string): string =>
      `/api/v1/orchestration/approvals/${id}/approve/embed`,
    approvalRejectEmbed: (id: string): string =>
      `/api/v1/orchestration/approvals/${id}/reject/embed`,
    /** Token-authenticated execution status read — used by chat-rendered approval cards to poll. */
    approvalStatus: (id: string): string => `/api/v1/orchestration/approvals/${id}/status`,
  },
  PUBLIC: {
    HEALTH: '/api/health',
    CONTACT: '/api/v1/contact',
    WAITLIST: '/api/v1/waitlist',
    WAITLIST_CONFIRM: '/api/v1/waitlist/confirm',
    WAITLIST_LEAVE: '/api/v1/waitlist/leave',
    /** A visitor's own choice of interface language, kept in a cookie (§138) */
    LOCALE: '/api/v1/locale',
    CSP_REPORT: '/api/csp-report',
    /** A crash in the browser, reported by an error page */
    CLIENT_ERRORS: '/api/v1/client-errors',
  },
} as const;
