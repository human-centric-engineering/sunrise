/**
 * Unit Tests: GET /api/v1/admin/orchestration/privacy/adapters (§128 t-1248)
 *
 * Real `withAdminAuth`, the real adapter registry and Sunrise's real core
 * defaults; the app seam is a hoisted function each test fills. Prisma is
 * mocked: the guard's membership read, and the one org query the approval
 * count makes. Pins: core's rows with nothing registered, the app's rows with
 * every field, replaced core adapters, the health readings (throws, hangs,
 * markup, malformed, none) never failing the request, the count over two
 * orgs in one query, and the failure states.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { NextRequest } from 'next/server';
import { INSTALL_ORG_ID } from '@/lib/tenancy/constants';
import type { PrivacyDetector, SensitivityClassifier } from '@/lib/privacy/adapters/types';

const mockEnv = vi.hoisted(() => ({ TENANCY_MODE: 'single' }));
vi.mock('@/lib/env', () => ({ env: mockEnv }));

const mockGetSession = vi.hoisted(() => vi.fn());
vi.mock('@/lib/auth/config', () => ({ auth: { api: { getSession: mockGetSession } } }));
vi.mock('next/headers', () => ({ headers: vi.fn(() => Promise.resolve(new Headers())) }));

const mockPrisma = vi.hoisted(() => ({
  org: { findMany: vi.fn() },
  orgMembership: { findUnique: vi.fn() },
}));
vi.mock('@/lib/db/client', () => ({ prisma: mockPrisma }));

const mockLog = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
}));
vi.mock('@/lib/api/context', () => ({ getRouteLogger: vi.fn(async () => mockLog) }));
vi.mock('@/lib/logging', () => ({ logger: mockLog }));

/** What the app's `initAppPrivacyAdapters()` does in this test. */
const app = vi.hoisted(() => ({ init: (): void => {} }));
vi.mock('@/lib/app/privacy-adapters', () => ({
  initAppPrivacyAdapters: () => app.init(),
}));

import { GET } from '@/app/api/v1/admin/orchestration/privacy/adapters/route';
import {
  __resetPrivacyAdaptersForTests,
  registerPrivacyDetector,
  registerSensitivityClassifier,
} from '@/lib/privacy/adapters/registry';
import { createMockAuthSession } from '@/tests/helpers/auth';

function session(role: 'USER' | 'ADMIN') {
  const base = createMockAuthSession();
  return {
    ...base,
    session: { ...base.session, activeOrgId: INSTALL_ORG_ID },
    user: { ...base.user, role },
  };
}

const get = () =>
  GET(new Request('http://localhost/api/v1/admin/orchestration/privacy/adapters') as NextRequest);

interface Row {
  id: string;
  kind: string;
  source: string;
  egress: string;
  jurisdiction: string | null;
  required: boolean | null;
  timeoutMs: number;
  replaces: string | null;
  mediaTypes: string[] | null;
  health: { status: string; reason?: string; detail?: string | null };
  approvals: { approved: number; of: number } | null;
}
interface Body {
  success: boolean;
  data: {
    tenancy: string;
    appInitFailure: { message: string; remedy: string } | null;
    coreFailure: { message: string; remedy: string } | null;
    adapters: Row[];
    replaced: { id: string; kind: string; replacedBy: string }[];
  };
}

async function body(res: Response): Promise<Body> {
  return JSON.parse(await res.text()) as Body;
}

const row = (b: Body, id: string): Row => {
  const found = b.data.adapters.find((a) => a.id === id);
  if (!found) throw new Error(`no row ${id}`);
  return found;
};

function detector(overrides: Partial<PrivacyDetector> & { id: string }): PrivacyDetector {
  return {
    egress: 'in_process',
    entityTypes: ['EMAIL'],
    detect: () => Promise.resolve([]),
    ...overrides,
  };
}

function classifier(
  overrides: Partial<SensitivityClassifier> & { id: string }
): SensitivityClassifier {
  return {
    egress: 'external',
    categories: { health: 'personal' },
    classify: () => Promise.resolve([]),
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  __resetPrivacyAdaptersForTests();
  app.init = () => {};
  mockEnv.TENANCY_MODE = 'single';
  mockGetSession.mockResolvedValue(session('ADMIN'));
  mockPrisma.orgMembership.findUnique.mockResolvedValue({
    role: 'OWNER',
    org: { status: 'ACTIVE' },
  });
  mockPrisma.org.findMany.mockResolvedValue([]);
});

afterEach(() => {
  vi.useRealTimers();
});

describe('who may read it', () => {
  it('refuses a signed-in user who is not platform staff', async () => {
    mockGetSession.mockResolvedValue(session('USER'));
    const res = await get();
    expect(res.status).toBe(403);
  });

  it('refuses an unauthenticated request', async () => {
    mockGetSession.mockResolvedValue(null);
    expect((await get()).status).toBe(401);
  });
});

describe('with nothing registered', () => {
  it("lists Sunrise's three detectors, its classifier and its media processor, all in-app, and nothing else", async () => {
    const res = await get();
    expect(res.status).toBe(200);
    const b = await body(res);

    expect(b.data.adapters.map((a) => [a.id, a.kind])).toEqual([
      ['core.rules', 'detector'],
      ['core.known-values', 'detector'],
      ['core.lists', 'detector'],
      ['core.sensitivity-phrases', 'classifier'],
      ['core.media', 'processor'],
    ]);
    for (const a of b.data.adapters) {
      expect(a.source).toBe('sunrise');
      expect(a.egress).toBe('in_process');
      expect(a.health).toEqual({ status: 'no_check' });
      expect(a.approvals).toBeNull();
      expect(a.replaces).toBeNull();
    }
    expect(row(b, 'core.rules').required).toBe(true);
    // A classifier has no required flag: its failure is the policy's to judge.
    expect(row(b, 'core.sensitivity-phrases').required).toBeNull();
    // Nor has a media processor: a file it fails on goes to the next reader.
    expect(row(b, 'core.media').required).toBeNull();
    expect(row(b, 'core.media').mediaTypes).toEqual(
      expect.arrayContaining(['application/pdf', 'text/plain', 'image/png'])
    );
    expect(row(b, 'core.rules').mediaTypes).toBeNull();
    expect(b.data.replaced).toEqual([]);
    expect(b.data.appInitFailure).toBeNull();
    expect(b.data.coreFailure).toBeNull();
  });

  it('makes no org query when there is no outside service to count, even at multi', async () => {
    mockEnv.TENANCY_MODE = 'multi';
    await get();
    expect(mockPrisma.org.findMany).not.toHaveBeenCalled();
  });
});

describe("with the app's adapters registered", () => {
  beforeEach(() => {
    app.init = () => {
      registerPrivacyDetector(detector({ id: 'acme.names' }), { replace: 'core.lists' });
      registerPrivacyDetector(detector({ id: 'acme.presidio', egress: 'self_hosted' }), {
        required: true,
        timeoutMs: 400,
      });
      registerPrivacyDetector(
        detector({ id: 'acme.comprehend', egress: 'external', jurisdiction: 'us' }),
        { timeoutMs: 1000 }
      );
      registerSensitivityClassifier(classifier({ id: 'acme.topics', jurisdiction: 'EU' }), {
        timeoutMs: 800,
      });
    };
  });

  it('reports each one with egress, country, required, timeout and what it replaces', async () => {
    const b = await body(await get());

    expect(row(b, 'acme.names')).toMatchObject({
      kind: 'detector',
      source: 'app',
      egress: 'in_process',
      jurisdiction: null,
      // A replacement stands in for a required core detector.
      required: true,
      replaces: 'core.lists',
    });
    expect(row(b, 'acme.presidio')).toMatchObject({
      source: 'app',
      egress: 'self_hosted',
      required: true,
      timeoutMs: 400,
      replaces: null,
    });
    expect(row(b, 'acme.comprehend')).toMatchObject({
      source: 'app',
      egress: 'external',
      // Normalised at registration.
      jurisdiction: 'US',
      required: false,
      timeoutMs: 1000,
    });
    expect(row(b, 'acme.topics')).toMatchObject({
      kind: 'classifier',
      source: 'app',
      egress: 'external',
      jurisdiction: 'EU',
      required: null,
      timeoutMs: 800,
    });
  });

  it('names the replaced core detector and what runs in its place, and no longer lists it as running', async () => {
    const b = await body(await get());
    expect(b.data.replaced).toEqual([
      { id: 'core.lists', kind: 'detector', replacedBy: 'acme.names' },
    ]);
    expect(b.data.adapters.map((a) => a.id)).not.toContain('core.lists');
  });

  it('names a replaced core classifier too', async () => {
    app.init = () => {
      registerSensitivityClassifier(classifier({ id: 'acme.topics', egress: 'in_process' }), {
        replace: 'core.sensitivity-phrases',
      });
    };
    const b = await body(await get());
    expect(b.data.replaced).toEqual([
      { id: 'core.sensitivity-phrases', kind: 'classifier', replacedBy: 'acme.topics' },
    ]);
  });

  it('gives no approval count at single, where no org list is applied, and reads no org', async () => {
    const b = await body(await get());
    expect(row(b, 'acme.comprehend').approvals).toBeNull();
    expect(mockPrisma.org.findMany).not.toHaveBeenCalled();
  });
});

describe('the approval count at multi', () => {
  beforeEach(() => {
    mockEnv.TENANCY_MODE = 'multi';
    app.init = () => {
      registerPrivacyDetector(
        detector({ id: 'acme.comprehend', egress: 'external', jurisdiction: 'US' })
      );
      registerSensitivityClassifier(classifier({ id: 'acme.topics', jurisdiction: 'EU' }));
      registerPrivacyDetector(detector({ id: 'acme.presidio', egress: 'self_hosted' }));
    };
  });

  it('counts each service across two orgs with different approvals, in one query', async () => {
    mockPrisma.org.findMany.mockResolvedValue([
      {
        id: 'org-a',
        settings: { providers: { approved: [], privacyServices: ['acme.comprehend'] } },
      },
      {
        id: 'org-b',
        settings: {
          providers: { approved: [], privacyServices: ['acme.comprehend', 'acme.topics'] },
        },
      },
    ]);
    const b = await body(await get());

    expect(row(b, 'acme.comprehend').approvals).toEqual({ approved: 2, of: 2 });
    expect(row(b, 'acme.topics').approvals).toEqual({ approved: 1, of: 2 });
    // Only an outside service has a count.
    expect(row(b, 'acme.presidio').approvals).toBeNull();
    expect(row(b, 'core.rules').approvals).toBeNull();

    // One query for every org, never one per org; the install org is not counted.
    expect(mockPrisma.org.findMany).toHaveBeenCalledTimes(1);
    expect(mockPrisma.org.findMany).toHaveBeenCalledWith({
      where: { id: { not: INSTALL_ORG_ID } },
      select: { id: true, settings: true },
    });
  });

  it('does not count an org whose countries leave the service out, or whose policy cannot be read', async () => {
    mockPrisma.org.findMany.mockResolvedValue([
      // Ticked, but held to the UK: the runner would not call a US service.
      {
        id: 'org-a',
        settings: {
          providers: { approved: [], privacyServices: ['acme.comprehend'], jurisdictions: ['UK'] },
        },
      },
      // Unreadable (an unknown key in a strict slice): approves nothing.
      {
        id: 'org-b',
        settings: { providers: { approved: [], privacyServices: ['acme.comprehend'], x: 1 } },
      },
      {
        id: 'org-c',
        settings: { providers: { approved: [], privacyServices: ['acme.comprehend'] } },
      },
      { id: 'org-d', settings: null },
    ]);
    const b = await body(await get());
    expect(row(b, 'acme.comprehend').approvals).toEqual({ approved: 1, of: 4 });
  });

  it('reads 0 of 0 with no other org', async () => {
    const b = await body(await get());
    expect(row(b, 'acme.comprehend').approvals).toEqual({ approved: 0, of: 0 });
  });
});

describe('health', () => {
  it('reads a check that answers ok as responding, and one with none as no check', async () => {
    app.init = () => {
      registerPrivacyDetector(
        detector({ id: 'acme.ok', health: () => Promise.resolve({ ok: true }) })
      );
      registerPrivacyDetector(detector({ id: 'acme.none' }));
    };
    const b = await body(await get());
    expect(row(b, 'acme.ok').health).toEqual({ status: 'responding' });
    expect(row(b, 'acme.none').health).toEqual({ status: 'no_check' });
  });

  it('reads a check that throws as not responding, logs the error and does not return it', async () => {
    app.init = () => {
      registerPrivacyDetector(
        detector({
          id: 'acme.throws',
          health: () => Promise.reject(new Error('connect ECONNREFUSED 10.0.0.5 key=SECRET')),
        })
      );
      registerPrivacyDetector(
        detector({
          id: 'acme.throws-sync',
          health: () => {
            throw new Error('sync');
          },
        })
      );
    };
    const res = await get();
    expect(res.status).toBe(200);
    const text = await res.clone().text();
    expect(text).not.toContain('ECONNREFUSED');
    const b = await body(res);
    expect(row(b, 'acme.throws').health).toEqual({
      status: 'not_responding',
      reason: 'threw',
      detail: null,
    });
    expect(row(b, 'acme.throws-sync').health).toMatchObject({ reason: 'threw' });
    expect(mockLog.warn).toHaveBeenCalledWith(
      'privacy-adapters: a health check threw',
      expect.objectContaining({ adapterId: 'acme.throws' })
    );
  });

  it('reads a check that hangs past the timeout as not responding, without holding the request', async () => {
    vi.useFakeTimers();
    app.init = () => {
      registerPrivacyDetector(detector({ id: 'acme.hangs', health: () => new Promise(() => {}) }));
      registerPrivacyDetector(
        detector({ id: 'acme.ok', health: () => Promise.resolve({ ok: true }) })
      );
    };
    const pending = get();
    // Just short of the limit, the request is still waiting on the hung check.
    let settled = false;
    void pending.then(() => (settled = true));
    await vi.advanceTimersByTimeAsync(5_999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const res = await pending;
    expect(res.status).toBe(200);
    const b = await body(res);
    expect(row(b, 'acme.hangs').health).toEqual({
      status: 'not_responding',
      reason: 'timeout',
      detail: null,
    });
    // Checked side by side: the hung one did not stop the other answering.
    expect(row(b, 'acme.ok').health).toEqual({ status: 'responding' });
  });

  it('passes a detail with markup on as plain text, never as markup', async () => {
    const markup = '<img src=x onerror="alert(1)"><b>down</b>';
    app.init = () => {
      registerPrivacyDetector(
        detector({
          id: 'acme.markup',
          health: () => Promise.resolve({ ok: false, detail: markup }),
        })
      );
    };
    const b = await body(await get());
    // The string, as a string: the page renders it as text (its own test).
    expect(row(b, 'acme.markup').health).toEqual({
      status: 'not_responding',
      reason: 'reported',
      detail: markup,
    });
  });

  it('makes a detail one bounded line', async () => {
    app.init = () => {
      registerPrivacyDetector(
        detector({
          id: 'acme.long',
          health: () =>
            Promise.resolve({ ok: false, detail: `line one\nline two ${'x'.repeat(400)}` }),
        })
      );
      registerPrivacyDetector(
        detector({ id: 'acme.blank', health: () => Promise.resolve({ ok: false, detail: '  ' }) })
      );
    };
    const b = await body(await get());
    const detail = row(b, 'acme.long').health.detail ?? '';
    expect(detail.startsWith('line one line two')).toBe(true);
    expect(detail).toHaveLength(300);
    expect(detail.endsWith('…')).toBe(true);
    expect(row(b, 'acme.blank').health.detail).toBeNull();
  });

  it('reads an answer that is not { ok: boolean } as not responding', async () => {
    app.init = () => {
      registerPrivacyDetector(
        detector({
          id: 'acme.odd',
          health: () => Promise.resolve('fine' as unknown as { ok: boolean }),
        })
      );
      registerSensitivityClassifier(
        classifier({
          id: 'acme.odd-class',
          egress: 'in_process',
          health: () => Promise.resolve({ ok: 'yes' } as unknown as { ok: boolean }),
        })
      );
    };
    const b = await body(await get());
    expect(row(b, 'acme.odd').health).toMatchObject({ reason: 'unreadable' });
    expect(row(b, 'acme.odd-class').health).toMatchObject({ reason: 'unreadable' });
  });
});

describe('a failed setup', () => {
  it("reports a failed app init with the remedy the stage logs, and core's rows only", async () => {
    app.init = () => {
      registerPrivacyDetector(detector({ id: 'acme.first' }));
      throw new Error('missing PRESIDIO_URL');
    };
    const b = await body(await get());
    expect(b.data.appInitFailure?.message).toContain('missing PRESIDIO_URL');
    expect(b.data.appInitFailure?.remedy).toContain('lib/app/privacy-adapters.ts');
    // Rolled back: what the init registered before it threw is gone.
    expect(b.data.adapters.map((a) => a.id)).not.toContain('acme.first');
  });
});
