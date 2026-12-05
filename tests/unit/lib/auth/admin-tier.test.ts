/**
 * Tests: which pages the org-tier roster names (§111 t-810)
 *
 * A pattern names one page: segment for segment, `[x]` taking any one
 * segment, and never the pages below it. Everything it does not name is the
 * platform's, including a missing pathname.
 *
 * And the fork's registrar (t-817): what it refuses, so that a fork's list
 * cannot reach a page core owns. Running the fork's init is
 * `org-tier-admin-pages.test.ts`.
 *
 * And named tiers (t-999): what `registerAdminTier()` refuses, so no named
 * tier can widen `'org'`; which tier a page is in, by the pattern Next.js
 * serves it by; and who reaches which page, swept over core's whole roster.
 *
 * And switch requirements (§135 t-1034): what the registrar takes and
 * refuses, which switch a page needs by the pattern Next.js serves it by, and
 * that a reach opens a requiring surface only where the policy admitted it.
 */
import { describe, it, expect, afterEach } from 'vitest';

import {
  ADMIN_INDEX_PATH,
  adminPageTier,
  adminPageTierOf,
  mostSpecificAdminPagePattern,
  lockedAdminPageOf,
  lockedSwitchFor,
  reachesAdminPage,
  registerAdminTier,
  registeredAppNamedTierAdminPages,
  registeredNamedAdminTiers,
  restoreNamedAdminTiers,
  type AdminReach,
  type NamedTierAdminPage,
  adminSectionOf,
  CLOSABLE_CORE_ORG_TIER_SECTIONS,
  closeCoreOrgTierSection,
  effectiveRouteTier,
  registeredClosedCoreOrgTierSections,
  restoreClosedCoreOrgTierSections,
  withoutClosedSections,
  type ClosableCoreOrgTierSection,
  CORE_ADMIN_SECTIONS,
  EVERY_VIEWER_ADMIN_PAGES,
  isEveryViewerAdminPage,
  matchesAdminPagePattern,
  ORG_TIER_ADMIN_PAGES,
  registeredAppOrgTierAdminPages,
  registerOrgTierAdminPage,
  restoreAppOrgTierAdminPages,
  ADMIN_REQUIRES_KEY_PATTERN,
  adminPageRequirementOf,
  reachesTier,
  registeredAppAdminPageRequirements,
  registerEveryViewerAdminPage,
  registeredAppEveryViewerAdminPages,
  restoreAppEveryViewerAdminPages,
} from '@/lib/auth/admin-tier';
import { ENTITLEMENT_KEY_PATTERN } from '@/lib/validations/tenancy';

afterEach(() => {
  restoreAppOrgTierAdminPages([]);
  restoreNamedAdminTiers([]);
  restoreClosedCoreOrgTierSections([]);
  restoreAppEveryViewerAdminPages([]);
});

describe('matchesAdminPagePattern', () => {
  it.each([
    ['/admin/orchestration/agents', '/admin/orchestration/agents', true],
    ['/admin/orchestration/agents', '/admin/orchestration/agents/', true],
    ['/admin/orchestration/agents/[id]', '/admin/orchestration/agents/agent-1', true],
    ['/admin/orchestration/agents/[id]/edit', '/admin/orchestration/agents/a1/edit', true],
  ])('%s names %s', (pattern, pathname, expected) => {
    expect(matchesAdminPagePattern(pattern, pathname)).toBe(expected);
  });

  it.each([
    // Not the pages below it: a sub-page added later is the platform's until listed.
    ['/admin/orchestration/agents', '/admin/orchestration/agents/new'],
    // Not the page above it.
    ['/admin/orchestration/agents/[id]', '/admin/orchestration/agents'],
    // A dynamic segment takes one segment, and not an empty one.
    ['/admin/orchestration/agents/[id]', '/admin/orchestration/agents/a1/edit'],
    ['/admin/orchestration/agents/[id]/edit', '/admin/orchestration/agents//edit'],
    // A literal segment is a literal: no prefix match.
    ['/admin/orchestration/agents', '/admin/orchestration/agents-archive'],
    // A catch-all is not a pattern this roster takes, so it names nothing.
    ['/admin/[...rest]', '/admin/users'],
  ])('%s does not name %s', (pattern, pathname) => {
    expect(matchesAdminPagePattern(pattern, pathname)).toBe(false);
  });
});

describe('adminPageTier', () => {
  const pages = ['/admin/orchestration/agents'];

  it('is org for a listed page and the platform’s (null) for anything else', () => {
    expect(adminPageTier('/admin/orchestration/agents', pages)).toBe('org');
    expect(adminPageTier('/admin/users', pages)).toBeNull();
  });

  it('is the platform’s for a missing pathname: an unknown page is the one that must not open', () => {
    expect(adminPageTier(null, pages)).toBeNull();
    expect(adminPageTier(undefined, pages)).toBeNull();
    expect(adminPageTier('', pages)).toBeNull();
  });

  it('on core’s roster, the customer’s pages are the org’s and the platform’s are not (t-811)', () => {
    // What the roster holds is pinned in tests/unit/scripts/ci/admin-tier-roster.test.ts.
    const core = ORG_TIER_ADMIN_PAGES;
    expect(core).toContain('/admin/orchestration/agents/[id]');
    expect(adminPageTier('/admin/orchestration/agents', core)).toBe('org');
    expect(adminPageTier('/admin/orchestration/agents/cmagent00000000000000001', core)).toBe('org');
    expect(adminPageTier('/admin/orchestration/providers', core)).toBeNull();
    expect(adminPageTier('/admin/orchestration/knowledge/tags', core)).toBeNull();
    expect(adminPageTier('/admin/users', core)).toBeNull();
  });
});

describe('registerOrgTierAdminPage (t-817)', () => {
  it('lists a pattern of the fork’s own, once however often it is listed', () => {
    registerOrgTierAdminPage('/admin/reports');
    registerOrgTierAdminPage('/admin/reports/[id]');
    registerOrgTierAdminPage('/admin/reports');

    expect(registeredAppOrgTierAdminPages()).toEqual(['/admin/reports', '/admin/reports/[id]']);
  });

  it('hands back the same frozen list until it changes, and a new one after', () => {
    registerOrgTierAdminPage('/admin/reports');
    const first = registeredAppOrgTierAdminPages();
    expect(Object.isFrozen(first)).toBe(true);
    expect(registeredAppOrgTierAdminPages()).toBe(first);

    registerOrgTierAdminPage('/admin/reports'); // already listed: no change
    expect(registeredAppOrgTierAdminPages()).toBe(first);

    registerOrgTierAdminPage('/admin/invoices');
    expect(registeredAppOrgTierAdminPages()).not.toBe(first);
    expect(first).toEqual(['/admin/reports']); // a snapshot taken earlier is unchanged
  });

  it.each([
    ['a path outside the admin console', '/reports', 'not an admin page pattern'],
    ['the console root, which core owns', '/admin', 'not an admin page pattern'],
    ['a pattern with no leading slash', 'admin/reports', 'not an admin page pattern'],
    ['an empty segment', '/admin//reports', 'not an admin page pattern'],
    // The matcher strips a trailing slash; the roster check looks for
    // app/admin/reports//page.tsx. Refused so the two cannot disagree.
    ['a trailing slash', '/admin/reports/', 'not an admin page pattern'],
    ['a query string', '/admin/reports?tab=1', 'not an admin page pattern'],
    [
      'a route group, which is not in the URL',
      '/admin/(fork)/reports',
      'not an admin page pattern',
    ],
    [
      'a catch-all, which the matcher never matches',
      '/admin/reports/[...slug]',
      'not an admin page pattern',
    ],
    ['an optional catch-all', '/admin/reports/[[...slug]]', 'not an admin page pattern'],
    ['a parallel-route slot', '/admin/reports/@panel', 'not an admin page pattern'],
    ['a dot segment', '/admin/reports/..', 'not an admin page pattern'],
    // `[slug]` names /admin/users, /admin/settings — every top-level page.
    ['a dynamic first segment', '/admin/[slug]', 'starts with a dynamic segment'],
    [
      'a dynamic first segment with more below',
      '/admin/[slug]/edit',
      'starts with a dynamic segment',
    ],
    // Core's sections: a platform page, and room for one a core upgrade adds.
    ['a core platform page', '/admin/users', "which is core's"],
    ['a page under a core section', '/admin/orchestration/fork-page', "which is core's"],
    ['a dynamic page under a core section', '/admin/orchestration/[x]', "which is core's"],
    ['core’s own org-tier page', '/admin/members', "which is core's"],
  ])('refuses %s (%s)', (_label, pattern, why) => {
    expect(() => registerOrgTierAdminPage(pattern)).toThrow(why);
    expect(registeredAppOrgTierAdminPages()).toEqual([]);
  });

  it('refuses every core section, by name', () => {
    for (const section of CORE_ADMIN_SECTIONS) {
      expect(() => registerOrgTierAdminPage(`/admin/${section}`)).toThrow("which is core's");
    }
  });

  it('accepts a dynamic segment below a static first one', () => {
    registerOrgTierAdminPage('/admin/reports/[id]/edit');
    expect(adminPageTier('/admin/reports/r1/edit', registeredAppOrgTierAdminPages())).toBe('org');
  });
});

describe('closeCoreOrgTierSection (t-929)', () => {
  it('closes orchestration and nothing else: Members and Support access stay openable', () => {
    expect(CLOSABLE_CORE_ORG_TIER_SECTIONS).toEqual(['orchestration']);
  });

  it('records a section once however often it is closed', () => {
    closeCoreOrgTierSection('orchestration');
    closeCoreOrgTierSection('orchestration');
    expect(registeredClosedCoreOrgTierSections()).toEqual(['orchestration']);
  });

  it.each(['members', 'support-access', 'users', 'Orchestration', ''])(
    'refuses %j, so a typo closes nothing',
    (name) => {
      expect(() => closeCoreOrgTierSection(name as ClosableCoreOrgTierSection)).toThrow(
        'not a core section a fork may close'
      );
      expect(registeredClosedCoreOrgTierSections()).toEqual([]);
    }
  );
});

describe('adminSectionOf', () => {
  it.each([
    ['/admin/orchestration', 'orchestration'],
    ['/admin/orchestration/agents/[id]', 'orchestration'],
    ['/api/v1/admin/orchestration/agents', 'orchestration'],
    ['/api/v1/admin/orchestration', 'orchestration'],
    ['/admin/members', 'members'],
    ['/admin', null],
    ['/api/v1/orgs/o1/members', null],
    ['/api/v1/app/admin/orchestration', null],
    ['/dashboard', null],
    [null, null],
  ])('%s is in %s', (path, section) => {
    expect(adminSectionOf(path)).toBe(section);
  });
});

describe('withoutClosedSections', () => {
  it('returns the list it was handed when nothing is closed', () => {
    expect(withoutClosedSections(ORG_TIER_ADMIN_PAGES, [])).toBe(ORG_TIER_ADMIN_PAGES);
  });

  it('drops the closed section’s pages and keeps the console index', () => {
    expect(
      withoutClosedSections(
        ['/admin', '/admin/orchestration', '/admin/orchestration/agents', '/admin/members'],
        ['orchestration']
      )
    ).toEqual(['/admin', '/admin/members']);
  });
});

describe('effectiveRouteTier', () => {
  const AGENTS = '/api/v1/admin/orchestration/agents';

  it('is the declaration, untouched, when nothing is closed — a missing pathname included', () => {
    expect(effectiveRouteTier('org', AGENTS, [])).toBe('org');
    expect(effectiveRouteTier('org', undefined, [])).toBe('org');
    expect(effectiveRouteTier(undefined, AGENTS, [])).toBeUndefined();
  });

  it('is the platform’s for a route in a closed section', () => {
    expect(effectiveRouteTier('org', AGENTS, ['orchestration'])).toBeUndefined();
    expect(
      effectiveRouteTier('org', `${AGENTS}/a1/capabilities`, ['orchestration'])
    ).toBeUndefined();
  });

  it.each([
    ['an encoded letter', '/api/v1/admin/%6Frchestration/agents'],
    ['an encoded slash', '/api/v1/admin/orchestration%2Fagents'],
  ])('reads the section through %s, which names the same route', (_l, path) => {
    expect(effectiveRouteTier('org', path, ['orchestration'])).toBeUndefined();
    // Control: the same spelling outside a closed section keeps its tier.
    expect(
      effectiveRouteTier('org', path.replace('rchestration', 'thers'), ['orchestration'])
    ).toBe('org');
  });

  it('is the platform’s for a pathname that will not decode', () => {
    expect(
      effectiveRouteTier('org', '/api/v1/admin/%E0%A4%A/agents', ['orchestration'])
    ).toBeUndefined();
    expect(effectiveRouteTier('org', '/api/v1/admin/%E0%A4%A/agents', [])).toBe('org');
  });

  it('judges only the section segment, so a stray `%` deeper in the path closes nothing', () => {
    expect(effectiveRouteTier('org', '/api/v1/admin/reports/50%', ['orchestration'])).toBe('org');
    expect(
      effectiveRouteTier('org', '/api/v1/admin/orchestration/50%', ['orchestration'])
    ).toBeUndefined();
  });

  it('is the platform’s with a section closed and no pathname to judge', () => {
    expect(effectiveRouteTier('org', undefined, ['orchestration'])).toBeUndefined();
  });

  it('leaves a route outside the closed section as it declared', () => {
    expect(effectiveRouteTier('org', '/api/v1/admin/leads', ['orchestration'])).toBe('org');
    expect(effectiveRouteTier('org', '/api/v1/app/leads', ['orchestration'])).toBe('org');
  });

  it('never widens an undeclared route', () => {
    expect(effectiveRouteTier(undefined, '/api/v1/admin/leads', ['orchestration'])).toBeUndefined();
  });
});

const holds = (): boolean => true;

describe('registerAdminTier (t-999)', () => {
  it('registers a tier, once, in registration order', () => {
    registerAdminTier('page_designs', { holds, landing: '/admin/designs' });
    registerAdminTier('media', { holds });
    // The same definition again is a no-op, as under HMR.
    registerAdminTier('media', { holds });
    expect(registeredNamedAdminTiers().map(([name]) => name)).toEqual(['page_designs', 'media']);
    expect(registeredNamedAdminTiers()[0][1]).toEqual({
      holds,
      grantable: false,
      landing: '/admin/designs',
    });
    expect(Object.isFrozen(registeredNamedAdminTiers()[0][1])).toBe(true);
  });

  it.each([
    ['org', /reserved/],
    ['platform', /reserved/],
    ['Org', /not a tier name/],
    ['page designs', /not a tier name/],
    ['1st', /not a tier name/],
    ['', /not a tier name/],
    ['a'.repeat(49), /not a tier name/],
  ])('refuses the name %j, so no named tier reads as core’s', (name, why) => {
    expect(() => registerAdminTier(name, { holds })).toThrow(why);
    expect(registeredNamedAdminTiers()).toEqual([]);
  });

  it('refuses a holds that is not a function, a grantable that is not a boolean, or a landing that is not a plain admin path', () => {
    expect(() =>
      registerAdminTier('media', { holds: 'yes' } as unknown as { holds: () => boolean })
    ).toThrow(/holds that is not a function/);
    expect(() =>
      registerAdminTier('media', { grantable: 'yes' } as unknown as { grantable: boolean })
    ).toThrow(/grantable that is not true or false/);
    for (const landing of ['/designs', '/admin/designs/[id]', '/admin/designs/', '/admin/x?y=1']) {
      expect(() => registerAdminTier('media', { holds, landing })).toThrow(/landing/);
    }
    expect(registeredNamedAdminTiers()).toEqual([]);
  });

  it('replaces a definition registered again, as a hot reload of the scaffold does', () => {
    registerAdminTier('media', { holds });
    const view = registeredNamedAdminTiers();
    const reloaded = (): boolean => false;
    registerAdminTier('media', { holds: reloaded, landing: '/admin/media' });
    // One tier, in its first place, answering with the new holds().
    expect(registeredNamedAdminTiers()).toEqual([
      ['media', { holds: reloaded, grantable: false, landing: '/admin/media' }],
    ]);
    expect(registeredNamedAdminTiers()).not.toBe(view);
  });
});

describe('registerAdminTier without a holds() (t-1123)', () => {
  it('is grantable, with no holds() of its own: the policy reads the grant', () => {
    // The policy's reading of it is authorization-tier-grant.test.ts. Nothing
    // here may reach the grant's reader: client components import this module.
    registerAdminTier('media', {});
    const [[, definition]] = registeredNamedAdminTiers();
    expect(definition).toEqual({ grantable: true, landing: undefined });
    expect(definition.holds).toBeUndefined();
  });

  it('keeps an app’s own holds() not grantable unless it says so', () => {
    registerAdminTier('own', { holds });
    registerAdminTier('both', { holds, grantable: true });
    const tiers = Object.fromEntries(registeredNamedAdminTiers());
    expect(tiers.own.grantable).toBe(false);
    expect(tiers.both.grantable).toBe(true);
    expect(tiers.both.holds).toBe(holds);
  });

  it('refuses a tier nobody could hold: no holds() and not grantable', () => {
    expect(() => registerAdminTier('media', { grantable: false })).toThrow(/nobody but the org/);
    expect(registeredNamedAdminTiers()).toEqual([]);
  });

  it('is a no-op registered again with no holds(), as under HMR', () => {
    registerAdminTier('media', {});
    const view = registeredNamedAdminTiers();
    registerAdminTier('media', {});
    expect(registeredNamedAdminTiers()).toBe(view);
  });
});

describe('registerOrgTierAdminPage with a tier (t-999)', () => {
  it('lists a page for a registered named tier, among the pages an org admin opens', () => {
    registerAdminTier('page_designs', { holds });
    registerOrgTierAdminPage('/admin/designs', { tier: 'page_designs' });
    registerOrgTierAdminPage('/admin/designs/settings');
    expect(registeredAppOrgTierAdminPages()).toEqual(['/admin/designs', '/admin/designs/settings']);
    expect(registeredAppNamedTierAdminPages()).toEqual([
      { pattern: '/admin/designs', tier: 'page_designs' },
    ]);
  });

  it('refuses a tier nobody registered first, opening nothing', () => {
    expect(() => registerOrgTierAdminPage('/admin/designs', { tier: 'page_designs' })).toThrow(
      /register the tier before its pages/
    );
    expect(registeredAppOrgTierAdminPages()).toEqual([]);
  });

  it('refuses a page in two tiers, either way round', () => {
    registerAdminTier('page_designs', { holds });
    registerOrgTierAdminPage('/admin/designs', { tier: 'page_designs' });
    expect(() => registerOrgTierAdminPage('/admin/designs')).toThrow(/already listed for tier/);
    registerOrgTierAdminPage('/admin/leads');
    expect(() => registerOrgTierAdminPage('/admin/leads', { tier: 'page_designs' })).toThrow(
      /already listed for tier "org"/
    );
    // Listing again for the same tier is a no-op.
    registerOrgTierAdminPage('/admin/designs', { tier: 'page_designs' });
    expect(registeredAppNamedTierAdminPages()).toHaveLength(1);
  });

  it('keeps a named tier out of core’s sections, as it keeps the org tier out', () => {
    registerAdminTier('page_designs', { holds });
    expect(() =>
      registerOrgTierAdminPage('/admin/orchestration/agents', { tier: 'page_designs' })
    ).toThrow(/core's/);
    expect(() => registerOrgTierAdminPage('/admin/users', { tier: 'page_designs' })).toThrow(
      /core's/
    );
  });

  it('restores both lists, and drops a tier for a page the restored list does not hold', () => {
    registerAdminTier('page_designs', { holds });
    registerOrgTierAdminPage('/admin/designs', { tier: 'page_designs' });
    const pages = registeredAppOrgTierAdminPages();
    const tiers = registeredAppNamedTierAdminPages();
    restoreAppOrgTierAdminPages([]);
    expect(registeredAppNamedTierAdminPages()).toEqual([]);
    restoreAppOrgTierAdminPages(pages, tiers);
    expect(registeredAppNamedTierAdminPages()).toEqual(tiers);
    restoreAppOrgTierAdminPages([], tiers);
    expect(registeredAppNamedTierAdminPages()).toEqual([]);
  });
});

describe('adminPageTierOf (t-999)', () => {
  const NAMED: NamedTierAdminPage[] = [
    { pattern: '/admin/designs/[id]', tier: 'page_designs' },
    { pattern: '/admin/designs', tier: 'page_designs' },
  ];
  const PAGES = [
    '/admin/designs',
    '/admin/designs/[id]',
    '/admin/designs/settings',
    '/admin/leads',
  ];

  it('names the tier a page was registered for, and org for the rest of the list', () => {
    expect(adminPageTierOf('/admin/designs', PAGES, NAMED)).toBe('page_designs');
    expect(adminPageTierOf('/admin/designs/d1', PAGES, NAMED)).toBe('page_designs');
    expect(adminPageTierOf('/admin/leads', PAGES, NAMED)).toBe('org');
    expect(adminPageTierOf('/admin/users', PAGES, NAMED)).toBeNull();
    expect(adminPageTierOf(null, PAGES, NAMED)).toBeNull();
  });

  it('resolves a page by the pattern Next.js serves it by, so a named [id] opens no org page beside it', () => {
    // `/admin/designs/[id]` names `/admin/designs/settings` too; Next.js
    // serves the literal page, which is the org's.
    expect(matchesAdminPagePattern('/admin/designs/[id]', '/admin/designs/settings')).toBe(true);
    expect(adminPageTierOf('/admin/designs/settings', PAGES, NAMED)).toBe('org');
    // …whichever order the patterns were listed in.
    expect(adminPageTierOf('/admin/designs/settings', [...PAGES].reverse(), NAMED)).toBe('org');
  });

  it('prefers a literal segment at the first place two patterns differ', () => {
    const pages = ['/admin/a/[x]/c', '/admin/a/b/[y]', '/admin/a/[x]/[y]'];
    expect(mostSpecificAdminPagePattern('/admin/a/b/c', pages)).toBe('/admin/a/b/[y]');
    expect(mostSpecificAdminPagePattern('/admin/a/z/c', pages)).toBe('/admin/a/[x]/c');
    expect(mostSpecificAdminPagePattern('/admin/a/z/q', pages)).toBe('/admin/a/[x]/[y]');
    expect(mostSpecificAdminPagePattern('/admin/b', pages)).toBeNull();
  });

  it('with nothing named, answers as adminPageTier does', () => {
    for (const path of ['/admin/orchestration/agents/a1', '/admin/users', '/admin']) {
      expect(adminPageTierOf(path, ORG_TIER_ADMIN_PAGES, [])).toBe(
        adminPageTier(path, ORG_TIER_ADMIN_PAGES)
      );
    }
  });
});

describe('reachesAdminPage (t-999)', () => {
  const NAMED: NamedTierAdminPage[] = [{ pattern: '/admin/designs/[id]', tier: 'page_designs' }];
  const PAGES = [...ORG_TIER_ADMIN_PAGES, '/admin/designs/[id]', '/admin/designs/settings'];
  /** A concrete URL for a pattern: each `[x]` becomes `x1`. */
  const urlOf = (pattern: string) => pattern.replace(/\[([^\]]+)\]/g, '$11');
  const reaches = (reach: AdminReach, path: string) =>
    reachesAdminPage(reach, path, adminPageTierOf(path, PAGES, NAMED));

  const HOLDER: AdminReach = { tiers: ['page_designs'], landing: '/admin/designs' };
  const ORG_ADMIN: AdminReach = { tiers: ['org', 'page_designs'], landing: null };

  it('opens a holder their tier’s page', () => {
    expect(reaches(HOLDER, '/admin/designs/d1')).toBe(true);
  });

  it('opens a holder no org-tier page on core’s whole roster, and no platform page', () => {
    // Every core org-tier page, as a URL, but `/admin` (below).
    const orgPages = ORG_TIER_ADMIN_PAGES.filter((p) => p !== ADMIN_INDEX_PATH).map(urlOf);
    expect(orgPages.length).toBeGreaterThan(30);
    for (const path of [...orgPages, '/admin/designs/settings']) {
      expect([path, reaches(HOLDER, path)]).toEqual([path, false]);
    }
    for (const path of ['/admin/users', '/admin/overview', '/admin/orgs', '/admin/logs']) {
      expect([path, reaches(HOLDER, path)]).toEqual([path, false]);
    }
  });

  it('opens a holder no page of a tier they do not hold', () => {
    const other: AdminReach = { tiers: ['media'], landing: null };
    expect(reaches(other, '/admin/designs/d1')).toBe(false);
  });

  it('lets a holder with a landing through /admin, which only sends them on — and one without, not', () => {
    expect(reaches(HOLDER, ADMIN_INDEX_PATH)).toBe(true);
    expect(reaches({ tiers: ['page_designs'], landing: null }, ADMIN_INDEX_PATH)).toBe(false);
    // Only /admin itself: not a page below it.
    expect(reaches(HOLDER, '/admin/orchestration')).toBe(false);
  });

  it('opens an org admin the named tier’s page and the org pages, and a platform admin everything', () => {
    for (const path of [
      '/admin/designs/d1',
      '/admin/designs/settings',
      '/admin/members',
      '/admin',
    ]) {
      expect(reaches(ORG_ADMIN, path)).toBe(true);
    }
    expect(reaches(ORG_ADMIN, '/admin/users')).toBe(false);
    expect(reaches('platform', '/admin/users')).toBe(true);
    expect(reaches('platform', '/admin/designs/d1')).toBe(true);
  });

  it('opens nothing to a viewer the policy admitted to no tier', () => {
    const none: AdminReach = { tiers: [], landing: null };
    for (const path of ['/admin', '/admin/members', '/admin/designs/d1', '/admin/users']) {
      expect(reaches(none, path)).toBe(false);
    }
  });
});

describe('pages open to every admin viewer (t-1091)', () => {
  const reaches = (reach: AdminReach, path: string) =>
    reachesAdminPage(reach, path, adminPageTierOf(path, ORG_TIER_ADMIN_PAGES, []));

  it('opens the access explainer to a platform admin, an org admin and a named-tier holder', () => {
    for (const reach of [
      'platform',
      { tiers: ['org'], landing: null },
      { tiers: ['page_designs'], landing: '/admin/designs' },
      { tiers: ['page_designs'], landing: null },
    ] satisfies AdminReach[]) {
      expect(reaches(reach, '/admin/access')).toBe(true);
      expect(reaches(reach, '/admin/access/')).toBe(true);
    }
  });

  it('refuses it to a viewer the policy admitted to no tier, an org MEMBER among them', () => {
    expect(reaches({ tiers: [], landing: null }, '/admin/access')).toBe(false);
  });

  it('opens only the page listed, not one below it or beside it', () => {
    const holder: AdminReach = { tiers: ['page_designs'], landing: null };
    for (const path of ['/admin/access/x', '/admin/accessx', '/admin/users']) {
      expect([path, reaches(holder, path)]).toEqual([path, false]);
    }
    expect(isEveryViewerAdminPage(null)).toBe(false);
    expect(isEveryViewerAdminPage('/admin/access')).toBe(true);
  });

  it('is on no org-tier list, and in a section a fork may not list pages in', () => {
    for (const pattern of EVERY_VIEWER_ADMIN_PAGES) {
      expect(ORG_TIER_ADMIN_PAGES).not.toContain(pattern);
      expect(CORE_ADMIN_SECTIONS).toContain(adminSectionOf(pattern));
      expect(() => registerOrgTierAdminPage(pattern)).toThrow(/core's/);
      expect(() => registerOrgTierAdminPage(`${pattern}/agency`)).toThrow(/core's/);
    }
    expect(Object.isFrozen(EVERY_VIEWER_ADMIN_PAGES)).toBe(true);
  });
});

describe('registerEveryViewerAdminPage (#1456)', () => {
  const HOME = '/admin/home';
  const reaches = (reach: AdminReach, path: string, everyViewer?: readonly string[]) =>
    reachesAdminPage(
      reach,
      path,
      adminPageTierOf(path, [...ORG_TIER_ADMIN_PAGES, ...registeredAppOrgTierAdminPages()], []),
      null,
      everyViewer
    );
  const ORG_ADMIN: AdminReach = { tiers: ['org'], landing: null };
  const RESULTS_ONLY: AdminReach = { tiers: ['analyst'], landing: '/admin/results' };
  const AGENCY: AdminReach = { tiers: ['page_designs'], landing: '/admin/designs' };
  const NO_TIER: AdminReach = { tiers: [], landing: null };

  it('with nothing registered, opens /admin/access to every viewer and nothing else', () => {
    expect(registeredAppEveryViewerAdminPages()).toEqual([]);
    expect(isEveryViewerAdminPage('/admin/access')).toBe(true);
    // `/admin` itself is left out: it lets a holder with a landing through to be sent on.
    for (const path of [HOME, '/admin/reports', '/admin/users']) {
      expect([path, isEveryViewerAdminPage(path)]).toEqual([path, false]);
      expect([path, reaches(RESULTS_ONLY, path)]).toEqual([path, false]);
    }
  });

  it('opens a registered page to an org admin, a Results-only member and an agency person, and a platform admin', () => {
    registerEveryViewerAdminPage(HOME);

    for (const reach of ['platform', ORG_ADMIN, RESULTS_ONLY, AGENCY] satisfies AdminReach[]) {
      expect(reaches(reach, HOME)).toBe(true);
      expect(reaches(reach, `${HOME}/`)).toBe(true);
    }
    // Still the access explainer beside it.
    expect(reaches(AGENCY, '/admin/access')).toBe(true);
  });

  it('refuses a registered page to a viewer the policy admitted to no tier', () => {
    registerEveryViewerAdminPage(HOME);

    expect(reaches(NO_TIER, HOME)).toBe(false);
  });

  it('opens the page listed and not one below it', () => {
    registerEveryViewerAdminPage(HOME);

    expect(reaches(RESULTS_ONLY, `${HOME}/x`)).toBe(false);
    expect(reaches(RESULTS_ONLY, '/admin/homes')).toBe(false);
  });

  it('judges by the list it is handed over what this realm registered, as the browser must', () => {
    registerEveryViewerAdminPage(HOME);

    // The browser realm runs no fork init: handed core's list alone, the page is closed.
    expect(reaches(RESULTS_ONLY, HOME, EVERY_VIEWER_ADMIN_PAGES)).toBe(false);
    restoreAppEveryViewerAdminPages([]);
    // Handed the layout's list, it opens with nothing registered here.
    expect(reaches(RESULTS_ONLY, HOME, [...EVERY_VIEWER_ADMIN_PAGES, HOME])).toBe(true);
    expect(isEveryViewerAdminPage(HOME, [HOME])).toBe(true);
  });

  it('lists a pattern once however often it is registered, in a frozen list kept until it changes', () => {
    registerEveryViewerAdminPage(HOME);
    const first = registeredAppEveryViewerAdminPages();
    registerEveryViewerAdminPage(HOME);

    expect(registeredAppEveryViewerAdminPages()).toBe(first);
    expect(first).toEqual([HOME]);
    expect(Object.isFrozen(first)).toBe(true);
    // Core's list is untouched.
    expect(EVERY_VIEWER_ADMIN_PAGES).toEqual(['/admin/access']);
  });

  it.each([
    '/reports',
    '/admin',
    'admin/home',
    '/admin//home',
    '/admin/home/',
    '/admin/home?tab=1',
    '/admin/(fork)/home',
    '/admin/home/[...slug]',
    '/admin/home/[[...slug]]',
    '/admin/home/@panel',
    '/admin/home/..',
    '/admin/[slug]',
    '/admin/[slug]/edit',
    '/admin/users',
    '/admin/access',
    '/admin/access/agency',
    '/admin/orchestration/home',
    '/admin/members',
  ])('refuses %s with the words registerOrgTierAdminPage refuses it with', (pattern) => {
    let orgTierWhy = '';
    try {
      registerOrgTierAdminPage(pattern);
    } catch (error) {
      orgTierWhy = (error as Error).message.replace(/^registerOrgTierAdminPage: /, '');
    }
    expect(orgTierWhy).not.toBe('');
    expect(() => registerEveryViewerAdminPage(pattern)).toThrow(
      `registerEveryViewerAdminPage: ${orgTierWhy}`
    );
    expect(registeredAppEveryViewerAdminPages()).toEqual([]);
  });

  it('refuses every core section, by name', () => {
    for (const section of CORE_ADMIN_SECTIONS) {
      expect(() => registerEveryViewerAdminPage(`/admin/${section}`)).toThrow("which is core's");
    }
  });

  it('refuses a page already listed for a tier, and the org-tier registrar refuses one listed here', () => {
    registerAdminTier('page_designs', { holds: () => true });
    registerOrgTierAdminPage('/admin/designs', { tier: 'page_designs' });
    registerOrgTierAdminPage('/admin/reports');
    registerEveryViewerAdminPage(HOME);

    expect(() => registerEveryViewerAdminPage('/admin/designs')).toThrow(
      /already listed for tier "page_designs".*one class/
    );
    expect(() => registerEveryViewerAdminPage('/admin/reports')).toThrow(
      /already listed for tier "org".*one class/
    );
    expect(() => registerOrgTierAdminPage(HOME)).toThrow(/every admin viewer.*one class/);
    expect(registeredAppEveryViewerAdminPages()).toEqual([HOME]);
    expect(registeredAppOrgTierAdminPages()).toEqual(['/admin/designs', '/admin/reports']);
  });

  it('refuses a pattern naming a URL a tier’s page names, in either order, so no stricter page opens to every viewer', () => {
    registerAdminTier('finance', { holds: () => true });
    registerOrgTierAdminPage('/admin/foo/billing', { tier: 'finance' });
    registerEveryViewerAdminPage('/admin/bar/[id]');

    // A dynamic every-viewer pattern over a named-tier page.
    expect(() => registerEveryViewerAdminPage('/admin/foo/[id]')).toThrow(
      /names a URL "\/admin\/foo\/billing" also names.*tier "finance".*one class/
    );
    // A tier's page under a dynamic every-viewer pattern.
    expect(() => registerOrgTierAdminPage('/admin/bar/settings')).toThrow(
      /names a URL "\/admin\/bar\/\[id\]" also names.*every admin viewer.*one class/
    );
    expect(() => registerOrgTierAdminPage('/admin/bar/[x]')).toThrow(/one class/);
    // Different depths share no URL.
    registerOrgTierAdminPage('/admin/bar');
    registerOrgTierAdminPage('/admin/bar/[id]/edit');
    registerEveryViewerAdminPage('/admin/foo');

    const finance: AdminReach = { tiers: ['analyst'], landing: null };
    expect(reaches(finance, '/admin/foo/billing')).toBe(false);
    expect(registeredAppEveryViewerAdminPages()).toEqual(['/admin/bar/[id]', '/admin/foo']);
  });

  it('restores to a list it returned, which is how a failed init rolls it back', () => {
    const before = registeredAppEveryViewerAdminPages();
    registerEveryViewerAdminPage(HOME);
    expect(isEveryViewerAdminPage(HOME)).toBe(true);

    restoreAppEveryViewerAdminPages(before);

    expect(registeredAppEveryViewerAdminPages()).toEqual([]);
    expect(isEveryViewerAdminPage(HOME)).toBe(false);
  });
});

describe('switch requirements (t-1034)', () => {
  it('checks a switch key as the switch registry does', () => {
    // Repeated because admin-tier.ts imports nothing at runtime; held equal here.
    expect(ADMIN_REQUIRES_KEY_PATTERN.source).toBe(ENTITLEMENT_KEY_PATTERN.source);
    expect(ADMIN_REQUIRES_KEY_PATTERN.flags).toBe(ENTITLEMENT_KEY_PATTERN.flags);
  });

  it('records the switch a page requires, and none for one that declares none', () => {
    registerOrgTierAdminPage('/admin/leads', { requires: 'lead_gen' });
    registerOrgTierAdminPage('/admin/leads/[id]', { requires: 'lead_gen' });
    registerOrgTierAdminPage('/admin/reports');
    expect(registeredAppAdminPageRequirements()).toEqual([
      { pattern: '/admin/leads', requires: 'lead_gen' },
      { pattern: '/admin/leads/[id]', requires: 'lead_gen' },
    ]);
    expect(registeredAppOrgTierAdminPages()).toEqual([
      '/admin/leads',
      '/admin/leads/[id]',
      '/admin/reports',
    ]);
  });

  it.each([['Lead-Gen'], [''], ['1st'], [42]])(
    'refuses a requires that is not a switch key (%j), registering nothing',
    (requires) => {
      expect(() =>
        registerOrgTierAdminPage('/admin/leads', { requires: requires as string })
      ).toThrow(/is not a switch key/);
      expect(registeredAppOrgTierAdminPages()).toEqual([]);
    }
  );

  it('is idempotent for the same requirement, and refuses a second one for the same page', () => {
    registerOrgTierAdminPage('/admin/leads', { requires: 'lead_gen' });
    registerOrgTierAdminPage('/admin/leads', { requires: 'lead_gen' });
    expect(registeredAppAdminPageRequirements()).toHaveLength(1);
    expect(() => registerOrgTierAdminPage('/admin/leads', { requires: 'authoring' })).toThrow(
      /already listed requiring "lead_gen"/
    );
    expect(() => registerOrgTierAdminPage('/admin/leads')).toThrow(/already listed requiring/);
    registerOrgTierAdminPage('/admin/reports');
    expect(() => registerOrgTierAdminPage('/admin/reports', { requires: 'lead_gen' })).toThrow(
      /already listed requiring no switch/
    );
  });

  it('rolls a page’s requirement back with the page', () => {
    registerOrgTierAdminPage('/admin/leads', { requires: 'lead_gen' });
    const pages = registeredAppOrgTierAdminPages();
    const requirements = registeredAppAdminPageRequirements();
    registerOrgTierAdminPage('/admin/briefs', { requires: 'lead_gen' });
    restoreAppOrgTierAdminPages(pages, [], requirements);
    expect(registeredAppAdminPageRequirements()).toEqual([
      { pattern: '/admin/leads', requires: 'lead_gen' },
    ]);
  });

  describe('adminPageRequirementOf', () => {
    const PAGES = ['/admin/leads', '/admin/leads/[id]', '/admin/leads/settings'];
    const REQUIRED = [{ pattern: '/admin/leads/[id]', requires: 'lead_gen' }];

    it('names the switch of the pattern Next.js serves the page by', () => {
      expect(adminPageRequirementOf('/admin/leads/l1', PAGES, REQUIRED)).toBe('lead_gen');
      // The literal page beside the [id] one is served by its own pattern.
      expect(adminPageRequirementOf('/admin/leads/settings', PAGES, REQUIRED)).toBeNull();
      expect(adminPageRequirementOf('/admin/leads', PAGES, REQUIRED)).toBeNull();
    });

    it('is null with no pathname, an unlisted page, or nothing required', () => {
      expect(adminPageRequirementOf(null, PAGES, REQUIRED)).toBeNull();
      expect(adminPageRequirementOf('/admin/users', PAGES, REQUIRED)).toBeNull();
      expect(adminPageRequirementOf('/admin/leads/l1', PAGES, [])).toBeNull();
    });
  });

  describe('reachesTier and reachesAdminPage with a requirement', () => {
    const met: AdminReach = {
      tiers: ['org', 'page_designs'],
      landing: null,
      switchesMet: [{ tier: 'org', requires: 'lead_gen' }],
    };
    const unmet: AdminReach = { tiers: ['org', 'page_designs'], landing: null, switchesMet: [] };

    it('opens a requiring surface only where the policy admitted that tier with that switch', () => {
      expect(reachesTier(met, 'org', 'lead_gen')).toBe(true);
      expect(reachesTier(unmet, 'org', 'lead_gen')).toBe(false);
      // Met for 'org' is not met for another tier.
      expect(reachesTier(met, 'page_designs', 'lead_gen')).toBe(false);
      expect(reachesTier(met, 'org', 'authoring')).toBe(false);
    });

    it('reads a reach built without switchesMet as meeting none', () => {
      const old: AdminReach = { tiers: ['org'], landing: null };
      expect(reachesTier(old, 'org', 'lead_gen')).toBe(false);
      expect(reachesTier(old, 'org')).toBe(true);
    });

    it('answers a surface that requires nothing as before, and a platform reach as everything', () => {
      expect(reachesTier(unmet, 'org')).toBe(true);
      expect(reachesTier(unmet, 'org', null)).toBe(true);
      expect(reachesTier('platform', 'org', 'lead_gen')).toBe(true);
      expect(reachesTier('platform', null, 'lead_gen')).toBe(true);
    });

    it('refuses the page itself the same way', () => {
      expect(reachesAdminPage(met, '/admin/leads', 'org', 'lead_gen')).toBe(true);
      expect(reachesAdminPage(unmet, '/admin/leads', 'org', 'lead_gen')).toBe(false);
      expect(reachesAdminPage(unmet, '/admin/leads', 'org')).toBe(true);
      expect(reachesAdminPage('platform', '/admin/leads', 'org', 'lead_gen')).toBe(true);
    });
  });
});

describe('lockedSwitchFor / lockedAdminPageOf (§135 t-1053)', () => {
  const LOCK = {
    requires: 'lead_gen',
    label: 'Lead generation',
    message: 'Lead generation comes with the Growth plan.',
    upgradeUrl: null,
  };
  const lacks = { tiers: ['org'], landing: null, switchesMet: [] } as const;
  const has = {
    tiers: ['org'],
    landing: null,
    switchesMet: [{ tier: 'org', requires: 'lead_gen' }],
  } as const;

  it('locks a surface whose only missing piece is a locked switch', () => {
    expect(lockedSwitchFor(lacks, 'org', 'lead_gen', [LOCK])).toBe(LOCK);
    expect(lockedAdminPageOf(lacks, '/admin/leads', 'org', 'lead_gen', [LOCK])).toBe(LOCK);
  });

  it('locks nothing by default: no locked switch is handed down', () => {
    expect(lockedAdminPageOf(lacks, '/admin/leads', 'org', 'lead_gen', [])).toBeNull();
  });

  it('locks nothing that opens, nor for a platform reach', () => {
    expect(lockedAdminPageOf(has, '/admin/leads', 'org', 'lead_gen', [LOCK])).toBeNull();
    expect(lockedAdminPageOf('platform', '/admin/leads', 'org', 'lead_gen', [LOCK])).toBeNull();
  });

  it('locks nothing closed for another reason: a tier not held, a platform page, no requirement', () => {
    expect(lockedSwitchFor({ tiers: [], landing: null }, 'org', 'lead_gen', [LOCK])).toBeNull();
    expect(lockedAdminPageOf(lacks, '/admin/users', null, null, [LOCK])).toBeNull();
    expect(lockedSwitchFor(lacks, 'org', 'other', [LOCK])).toBeNull();
  });
});

describe('lib/auth/admin-tier.ts stays client-safe (t-1123)', () => {
  it('never imports the grant reader or the database, even lazily', async () => {
    // Client components (the sidebar, the tier gate) import this module, so a
    // reference to a server module here, even inside `import()`, is bundled
    // for the browser: Turbopack fails the page on `node:async_hooks`. The
    // grant is read by the policy instead (lib/auth/authorization.ts).
    const { readFileSync } = await import('node:fs');
    const source = readFileSync(`${process.cwd()}/lib/auth/admin-tier.ts`, 'utf8');
    expect(source).not.toMatch(/['"]@\/lib\/tenancy\/tier-grants['"]/);
    expect(source).not.toMatch(/['"]@\/lib\/db\//);
  });
});
