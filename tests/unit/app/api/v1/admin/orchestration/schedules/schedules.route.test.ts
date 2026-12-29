/**
 * Unit Test: Schedule CRUD endpoints + scheduler tick
 *
 * Covers:
 * - GET  /workflows/:id/schedules — list schedules
 * - POST /workflows/:id/schedules — create schedule
 * - GET  /workflows/:id/schedules/:scheduleId — get single schedule
 * - PATCH /workflows/:id/schedules/:scheduleId — update schedule
 * - DELETE /workflows/:id/schedules/:scheduleId — delete schedule
 * - POST /schedules/tick — trigger scheduler tick
 *
 * @see app/api/v1/admin/orchestration/workflows/[id]/schedules/route.ts
 * @see app/api/v1/admin/orchestration/workflows/[id]/schedules/[scheduleId]/route.ts
 * @see app/api/v1/admin/orchestration/schedules/tick/route.ts
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { Prisma } from '@prisma/client';

// ─── Mocks ──────────────────────────────────────────────────────────────────

vi.mock('@/lib/auth/config', () => ({
  auth: { api: { getSession: vi.fn() } },
}));

vi.mock('next/headers', () => ({
  headers: vi.fn(() => Promise.resolve(new Headers())),
}));

vi.mock('@/lib/db/client', () => {
  const prisma = {
    aiWorkflow: { findUnique: vi.fn() },
    aiWorkflowSchedule: {
      findMany: vi.fn(),
      findFirst: vi.fn(),
      // The row as the versioned save reads it under its lock (t-899)
      findUniqueOrThrow: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      delete: vi.fn(),
      count: vi.fn(),
    },
    aiAdminAuditLog: { create: vi.fn() },
    // §108: the tick sweeps per org, so the scope runner reads the active
    // orgs. One install org is what a `single` install has.
    org: { findMany: vi.fn(async () => [{ id: 'install' }]) },
    // The erased-person check runs in the write's transaction (t-805)
    // Watched so a test can show a create asks erasure nothing (t-899)
    dataErasureReceipt: { findMany: vi.fn() },
    // The row lock a versioned save takes (t-899)
    $queryRaw: vi.fn(),
    $transaction: vi.fn(),
  };
  prisma.$transaction.mockImplementation((cb: (tx: typeof prisma) => unknown) => cb(prisma));
  return { prisma };
});

vi.mock('@/lib/orchestration/audit/admin-audit-logger', () => ({
  logAdminAction: vi.fn(),
}));

vi.mock('@/lib/security/ip', () => ({
  getClientIP: vi.fn(() => '127.0.0.1'),
}));

vi.mock('@/lib/orchestration/scheduling', () => ({
  isValidCron: vi.fn((expr: string) => expr === '0 9 * * *' || expr === '*/5 * * * *'),
  getNextRunAt: vi.fn(() => new Date('2026-04-19T09:00:00Z')),
  processDueSchedules: vi.fn(),
}));

// The maintenance tick's idle gate (#442): a new or edited schedule can be due
// sooner than an armed gate would next sweep.
vi.mock('@/lib/orchestration/maintenance/idle-gate', () => ({
  noteMaintenanceWork: vi.fn(),
}));

// ─── Imports ────────────────────────────────────────────────────────────────

import {
  GET as listSchedules,
  POST as createSchedule,
} from '@/app/api/v1/admin/orchestration/workflows/[id]/schedules/route';
import {
  GET as getSchedule,
  PATCH as updateSchedule,
  DELETE as deleteSchedule,
} from '@/app/api/v1/admin/orchestration/workflows/[id]/schedules/[scheduleId]/route';
import { POST as tickScheduler } from '@/app/api/v1/admin/orchestration/schedules/tick/route';
import { auth } from '@/lib/auth/config';
import { prisma } from '@/lib/db/client';
import { getNextRunAt, processDueSchedules } from '@/lib/orchestration/scheduling';
import { noteMaintenanceWork } from '@/lib/orchestration/maintenance/idle-gate';
import { mockAdminUser, mockUnauthenticatedUser } from '@/tests/helpers/auth';
import { scheduleVersion } from '@/lib/orchestration/config-versions';

// ─── Helpers ────────────────────────────────────────────────────────────────

const VALID_WF_ID = 'cmjbv4i3x00003wsloputgwul';
const VALID_SCHED_ID = 'cmjbv4i3x00004wsloputgwum';

function makeGetRequest(): NextRequest {
  return {
    method: 'GET',
    headers: new Headers(),
    url: 'http://localhost:3000/test',
  } as unknown as NextRequest;
}

function makePostRequest(body: unknown): NextRequest {
  const req = new Request('http://localhost:3000/test', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return req as unknown as NextRequest;
}

function makePatchRequest(body: unknown, ifMatch: string | null = LOADED_VERSION): NextRequest {
  const req = new Request('http://localhost:3000/test', {
    method: 'PATCH',
    headers: {
      'Content-Type': 'application/json',
      ...(ifMatch === null ? {} : { 'If-Match': ifMatch }),
    },
    body: JSON.stringify(body),
  });
  return req as unknown as NextRequest;
}

function makeDeleteRequest(): NextRequest {
  return {
    method: 'DELETE',
    headers: new Headers(),
    url: 'http://localhost:3000/test',
  } as unknown as NextRequest;
}

const mockWorkflow = { id: VALID_WF_ID, slug: 'test-wf', isActive: true };

const mockScheduleRecord = {
  orgId: null,
  id: VALID_SCHED_ID,
  workflowId: VALID_WF_ID,
  name: 'Daily run',
  cronExpression: '0 9 * * *',
  inputTemplate: {},
  scope: null,
  isEnabled: true,
  lastRunAt: null,
  nextRunAt: new Date('2026-04-19T09:00:00Z'),
  createdBy: 'cmjbv4i3x00003wsloputgwul',
  createdAt: new Date(),
  updatedAt: new Date(),
};

/** The stored schedule's version, as the tab loaded it (t-899). */
const LOADED_VERSION = scheduleVersion(mockScheduleRecord);

// ─── Tests ──────────────────────────────────────────────────────────────────

describe('Schedule CRUD API', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());
    vi.mocked(prisma.$queryRaw).mockResolvedValue([] as never);
    vi.mocked(prisma.dataErasureReceipt.findMany).mockResolvedValue([]);
    // Unchanged since the form loaded it, unless a test says otherwise
    vi.mocked(prisma.aiWorkflowSchedule.findUniqueOrThrow).mockResolvedValue(mockScheduleRecord);
  });

  // ── List Schedules ──────────────────────────────────────────────────────

  describe('GET /workflows/:id/schedules', () => {
    it('returns schedules for a valid workflow', async () => {
      vi.mocked(prisma.aiWorkflow.findUnique).mockResolvedValue(mockWorkflow as never);
      vi.mocked(prisma.aiWorkflowSchedule.findMany).mockResolvedValue([
        mockScheduleRecord,
      ] as never);

      const res = await listSchedules(makeGetRequest(), {
        params: Promise.resolve({ id: VALID_WF_ID }),
      });
      const json = JSON.parse(await res.text());

      expect(res.status).toBe(200);
      expect(json.data.schedules).toHaveLength(1);
      // The version a save from the tab sends back as If-Match (t-899)
      expect(json.data.schedules[0].version).toBe(LOADED_VERSION);
    });

    it('returns 404 for unknown workflow', async () => {
      vi.mocked(prisma.aiWorkflow.findUnique).mockResolvedValue(null);

      const res = await listSchedules(makeGetRequest(), {
        params: Promise.resolve({ id: VALID_WF_ID }),
      });

      expect(res.status).toBe(404);
    });

    it('rejects unauthenticated requests', async () => {
      vi.mocked(auth.api.getSession).mockResolvedValue(mockUnauthenticatedUser());

      const res = await listSchedules(makeGetRequest(), {
        params: Promise.resolve({ id: VALID_WF_ID }),
      });

      expect(res.status).toBe(401);
    });

    it('rejects invalid workflow ID', async () => {
      const res = await listSchedules(makeGetRequest(), {
        params: Promise.resolve({ id: 'not-a-cuid' }),
      });

      expect(res.status).toBe(400);
    });
  });

  // ── Create Schedule ─────────────────────────────────────────────────────

  describe('POST /workflows/:id/schedules', () => {
    it('creates a schedule with valid data (201)', async () => {
      vi.mocked(prisma.aiWorkflow.findUnique).mockResolvedValue(mockWorkflow as never);
      vi.mocked(prisma.aiWorkflowSchedule.count).mockResolvedValue(0);
      vi.mocked(prisma.aiWorkflowSchedule.create).mockResolvedValue(mockScheduleRecord);

      const res = await createSchedule(
        makePostRequest({ name: 'Daily run', cronExpression: '0 9 * * *' }),
        { params: Promise.resolve({ id: VALID_WF_ID }) }
      );
      const json = JSON.parse(await res.text());

      expect(res.status).toBe(201);
      expect(json.data.schedule.name).toBe('Daily run');
    });

    it('creates a schedule whose template an admin typed, without asking who was erased (t-899)', async () => {
      vi.mocked(prisma.aiWorkflow.findUnique).mockResolvedValue(mockWorkflow as never);
      vi.mocked(prisma.aiWorkflowSchedule.count).mockResolvedValue(0);
      vi.mocked(prisma.aiWorkflowSchedule.create).mockResolvedValue(mockScheduleRecord);

      const res = await createSchedule(
        makePostRequest({
          name: 'Digest',
          cronExpression: '0 9 * * *',
          inputTemplate: { sendTo: 'readded@example.com' },
        }),
        { params: Promise.resolve({ id: VALID_WF_ID }) }
      );
      const json = JSON.parse(await res.text());

      expect(res.status).toBe(201);
      expect(prisma.dataErasureReceipt.findMany).not.toHaveBeenCalled();
      expect(json.data.schedule.version).toBe(scheduleVersion(mockScheduleRecord));
    });

    it('persists the scope carrier on create when provided', async () => {
      vi.mocked(prisma.aiWorkflow.findUnique).mockResolvedValue(mockWorkflow as never);
      vi.mocked(prisma.aiWorkflowSchedule.count).mockResolvedValue(0);
      vi.mocked(prisma.aiWorkflowSchedule.create).mockResolvedValue(mockScheduleRecord);

      await createSchedule(
        makePostRequest({
          name: 'Scoped',
          cronExpression: '0 9 * * *',
          scope: { projectId: 'proj-42' },
        }),
        { params: Promise.resolve({ id: VALID_WF_ID }) }
      );

      expect(prisma.aiWorkflowSchedule.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ scope: { projectId: 'proj-42' } }),
        })
      );
    });

    it('rejects a scope carrier with non-string values (400)', async () => {
      vi.mocked(prisma.aiWorkflow.findUnique).mockResolvedValue(mockWorkflow as never);
      vi.mocked(prisma.aiWorkflowSchedule.count).mockResolvedValue(0);

      const res = await createSchedule(
        makePostRequest({ name: 'Bad', cronExpression: '0 9 * * *', scope: { projectId: 42 } }),
        { params: Promise.resolve({ id: VALID_WF_ID }) }
      );

      expect(res.status).toBe(400);
      expect(prisma.aiWorkflowSchedule.create).not.toHaveBeenCalled();
    });

    it('wakes the maintenance tick so the new schedule can fire on time (#442)', async () => {
      vi.mocked(prisma.aiWorkflow.findUnique).mockResolvedValue(mockWorkflow as never);
      vi.mocked(prisma.aiWorkflowSchedule.count).mockResolvedValue(0);
      vi.mocked(prisma.aiWorkflowSchedule.create).mockResolvedValue(mockScheduleRecord);

      await createSchedule(makePostRequest({ name: 'Daily run', cronExpression: '0 9 * * *' }), {
        params: Promise.resolve({ id: VALID_WF_ID }),
      });

      expect(noteMaintenanceWork).toHaveBeenCalledWith('schedule-created');
    });

    it('does not wake the tick for a schedule created disabled', async () => {
      // `isEnabled: false` means no `nextRunAt`, so there is nothing for the
      // tick to wake up for — disarming the gate would just cost a sweep.
      vi.mocked(prisma.aiWorkflow.findUnique).mockResolvedValue(mockWorkflow as never);
      vi.mocked(prisma.aiWorkflowSchedule.count).mockResolvedValue(0);
      vi.mocked(prisma.aiWorkflowSchedule.create).mockResolvedValue({
        ...mockScheduleRecord,
        isEnabled: false,
        nextRunAt: null,
      });

      const res = await createSchedule(
        makePostRequest({ name: 'Paused', cronExpression: '0 9 * * *', isEnabled: false }),
        { params: Promise.resolve({ id: VALID_WF_ID }) }
      );

      expect(res.status).toBe(201);
      expect(prisma.aiWorkflowSchedule.create).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ nextRunAt: null }) })
      );
      expect(noteMaintenanceWork).not.toHaveBeenCalled();
    });

    it('rejects invalid cron expression (400)', async () => {
      vi.mocked(prisma.aiWorkflow.findUnique).mockResolvedValue(mockWorkflow as never);
      vi.mocked(prisma.aiWorkflowSchedule.count).mockResolvedValue(0);

      const res = await createSchedule(
        makePostRequest({ name: 'Bad cron', cronExpression: 'nope nope' }),
        { params: Promise.resolve({ id: VALID_WF_ID }) }
      );

      expect(res.status).toBe(400);
    });

    it('returns 404 when workflow does not exist', async () => {
      vi.mocked(prisma.aiWorkflow.findUnique).mockResolvedValue(null);

      const res = await createSchedule(
        makePostRequest({ name: 'Test', cronExpression: '0 9 * * *' }),
        { params: Promise.resolve({ id: VALID_WF_ID }) }
      );

      expect(res.status).toBe(404);
    });
  });

  // ── Get Single Schedule ─────────────────────────────────────────────────

  describe('GET /workflows/:id/schedules/:scheduleId', () => {
    it('returns the schedule', async () => {
      vi.mocked(prisma.aiWorkflowSchedule.findFirst).mockResolvedValue(mockScheduleRecord);

      const res = await getSchedule(makeGetRequest(), {
        params: Promise.resolve({ id: VALID_WF_ID, scheduleId: VALID_SCHED_ID }),
      });
      const json = JSON.parse(await res.text());

      expect(res.status).toBe(200);
      expect(json.data.schedule.id).toBe(VALID_SCHED_ID);
      expect(json.data.schedule.version).toBe(LOADED_VERSION);
      expect(res.headers.get('ETag')).toBeNull();
    });

    it('returns 404 when schedule not found', async () => {
      vi.mocked(prisma.aiWorkflowSchedule.findFirst).mockResolvedValue(null);

      const res = await getSchedule(makeGetRequest(), {
        params: Promise.resolve({ id: VALID_WF_ID, scheduleId: VALID_SCHED_ID }),
      });

      expect(res.status).toBe(404);
    });
  });

  // ── Update Schedule ─────────────────────────────────────────────────────

  describe('PATCH /workflows/:id/schedules/:scheduleId', () => {
    it('updates schedule fields', async () => {
      vi.mocked(prisma.aiWorkflowSchedule.findFirst).mockResolvedValue(mockScheduleRecord);
      vi.mocked(prisma.aiWorkflowSchedule.update).mockResolvedValue({
        ...mockScheduleRecord,
        name: 'Updated name',
      });

      const res = await updateSchedule(makePatchRequest({ name: 'Updated name' }), {
        params: Promise.resolve({ id: VALID_WF_ID, scheduleId: VALID_SCHED_ID }),
      });
      const json = JSON.parse(await res.text());

      expect(res.status).toBe(200);
      expect(json.data.schedule.name).toBe('Updated name');
    });

    it('does not wake the tick when an update disables the schedule (#442)', async () => {
      // Disabling clears `nextRunAt`, so there is no horizon to protect.
      vi.mocked(prisma.aiWorkflowSchedule.findFirst).mockResolvedValue(mockScheduleRecord);
      vi.mocked(prisma.aiWorkflowSchedule.update).mockResolvedValue({
        ...mockScheduleRecord,
        isEnabled: false,
        nextRunAt: null,
      });

      const res = await updateSchedule(makePatchRequest({ isEnabled: false }), {
        params: Promise.resolve({ id: VALID_WF_ID, scheduleId: VALID_SCHED_ID }),
      });

      expect(res.status).toBe(200);
      expect(prisma.aiWorkflowSchedule.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ nextRunAt: null }) })
      );
      expect(noteMaintenanceWork).not.toHaveBeenCalled();
    });

    it('rejects invalid cron on update (400)', async () => {
      vi.mocked(prisma.aiWorkflowSchedule.findFirst).mockResolvedValue(mockScheduleRecord);

      const res = await updateSchedule(makePatchRequest({ cronExpression: 'bad cron' }), {
        params: Promise.resolve({ id: VALID_WF_ID, scheduleId: VALID_SCHED_ID }),
      });

      expect(res.status).toBe(400);
    });

    describe('a saved expression the parser no longer accepts (t-1275)', () => {
      const stopped = { ...mockScheduleRecord, cronExpression: '0 9 * * MON/FRI' };
      const params = Promise.resolve({ id: VALID_WF_ID, scheduleId: VALID_SCHED_ID });

      beforeEach(() => {
        vi.mocked(prisma.aiWorkflowSchedule.update).mockResolvedValue(stopped);
      });

      it.each([
        ['renaming it while enabled', { ...stopped, isEnabled: true }, { name: 'Weekly report' }],
        ['enabling it', { ...stopped, isEnabled: false }, { isEnabled: true }],
      ])('refuses %s (400), writing nothing', async (_what, existing, patch) => {
        vi.mocked(getNextRunAt).mockReturnValueOnce(null);
        vi.mocked(prisma.aiWorkflowSchedule.findFirst).mockResolvedValue(existing);

        const res = await updateSchedule(makePatchRequest(patch), { params });

        expect(res.status).toBe(400);
        const json = JSON.parse(await res.text());
        expect(json.error.details).toHaveProperty('cronExpression');
        expect(prisma.aiWorkflowSchedule.update).not.toHaveBeenCalled();
      });

      it('still lets an admin switch it off', async () => {
        vi.mocked(prisma.aiWorkflowSchedule.findFirst).mockResolvedValue(stopped);

        const res = await updateSchedule(makePatchRequest({ isEnabled: false }), { params });

        expect(res.status).toBe(200);
      });
    });

    it('sets a new scope on update', async () => {
      vi.mocked(prisma.aiWorkflowSchedule.findFirst).mockResolvedValue(mockScheduleRecord);
      vi.mocked(prisma.aiWorkflowSchedule.update).mockResolvedValue(mockScheduleRecord);

      await updateSchedule(makePatchRequest({ scope: { projectId: 'proj-42' } }), {
        params: Promise.resolve({ id: VALID_WF_ID, scheduleId: VALID_SCHED_ID }),
      });

      expect(prisma.aiWorkflowSchedule.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ scope: { projectId: 'proj-42' } }),
        })
      );
    });

    it('clears the scope with Prisma.DbNull when scope is null (not JS null)', async () => {
      // A `Json?` column can only be cleared with the DbNull sentinel — passing
      // JS null throws at the Prisma layer.
      vi.mocked(prisma.aiWorkflowSchedule.findFirst).mockResolvedValue(mockScheduleRecord);
      vi.mocked(prisma.aiWorkflowSchedule.update).mockResolvedValue(mockScheduleRecord);

      await updateSchedule(makePatchRequest({ scope: null }), {
        params: Promise.resolve({ id: VALID_WF_ID, scheduleId: VALID_SCHED_ID }),
      });

      const call = vi.mocked(prisma.aiWorkflowSchedule.update).mock.calls[0][0];
      expect((call.data as { scope: unknown }).scope).toBe(Prisma.DbNull);
    });

    it('leaves scope untouched when the field is absent from the patch', async () => {
      vi.mocked(prisma.aiWorkflowSchedule.findFirst).mockResolvedValue(mockScheduleRecord);
      vi.mocked(prisma.aiWorkflowSchedule.update).mockResolvedValue(mockScheduleRecord);

      await updateSchedule(makePatchRequest({ name: 'Renamed' }), {
        params: Promise.resolve({ id: VALID_WF_ID, scheduleId: VALID_SCHED_ID }),
      });

      const call = vi.mocked(prisma.aiWorkflowSchedule.update).mock.calls[0][0];
      expect(call.data).not.toHaveProperty('scope');
    });

    describe('stale saves (t-899)', () => {
      const params = { params: Promise.resolve({ id: VALID_WF_ID, scheduleId: VALID_SCHED_ID }) };

      beforeEach(() => {
        vi.mocked(prisma.aiWorkflowSchedule.findFirst).mockResolvedValue(mockScheduleRecord);
        vi.mocked(prisma.aiWorkflowSchedule.update).mockResolvedValue(mockScheduleRecord);
      });

      it('refuses a save with no If-Match with 428, writing nothing', async () => {
        const res = await updateSchedule(makePatchRequest({ name: 'x' }, null), params);

        expect(res.status).toBe(428);
        expect(prisma.aiWorkflowSchedule.update).not.toHaveBeenCalled();
      });

      it('refuses a save loaded before an erasure blanked the template, with 412, writing nothing', async () => {
        vi.mocked(prisma.aiWorkflowSchedule.findUniqueOrThrow).mockResolvedValue({
          ...mockScheduleRecord,
          inputTemplate: { sendTo: '' },
        });

        const res = await updateSchedule(makePatchRequest({ name: 'Renamed' }), params);
        const json = JSON.parse(await res.text());

        expect(res.status).toBe(412);
        expect(json.error.code).toBe('STALE_RECORD');
        expect(prisma.aiWorkflowSchedule.update).not.toHaveBeenCalled();
      });

      it('is not refused because the tick moved nextRunAt or lastRunAt since the form loaded', async () => {
        vi.mocked(prisma.aiWorkflowSchedule.findUniqueOrThrow).mockResolvedValue({
          ...mockScheduleRecord,
          nextRunAt: new Date('2026-04-20T09:00:00Z'),
          lastRunAt: new Date('2026-04-19T09:00:00Z'),
        });

        const res = await updateSchedule(makePatchRequest({ name: 'Renamed' }), params);

        expect(res.status).toBe(200);
      });

      it('locks the row before reading the version it checks, and returns the new one', async () => {
        const saved = { ...mockScheduleRecord, name: 'Renamed' };
        vi.mocked(prisma.aiWorkflowSchedule.update).mockResolvedValue(saved);

        const res = await updateSchedule(makePatchRequest({ name: 'Renamed' }), params);
        const json = JSON.parse(await res.text());

        expect(vi.mocked(prisma.$queryRaw).mock.invocationCallOrder[0]).toBeLessThan(
          vi.mocked(prisma.aiWorkflowSchedule.findUniqueOrThrow).mock.invocationCallOrder[0]
        );
        expect(json.data.schedule.version).toBe(scheduleVersion(saved));
      });
    });
  });

  // ── Delete Schedule ─────────────────────────────────────────────────────

  describe('DELETE /workflows/:id/schedules/:scheduleId', () => {
    it('deletes the schedule', async () => {
      vi.mocked(prisma.aiWorkflowSchedule.findFirst).mockResolvedValue(mockScheduleRecord);
      vi.mocked(prisma.aiWorkflowSchedule.delete).mockResolvedValue(mockScheduleRecord);

      const res = await deleteSchedule(makeDeleteRequest(), {
        params: Promise.resolve({ id: VALID_WF_ID, scheduleId: VALID_SCHED_ID }),
      });
      const json = JSON.parse(await res.text());

      expect(res.status).toBe(200);
      // test-review:accept tobe_true — structural boolean assertion on API response field
      expect(json.data.deleted).toBe(true);
    });
  });

  // ── Scheduler Tick ──────────────────────────────────────────────────────

  describe('POST /schedules/tick', () => {
    it('calls processDueSchedules and returns result', async () => {
      vi.mocked(processDueSchedules).mockResolvedValue({
        processed: 2,
        succeeded: 2,
        failed: 0,
        errors: [],
      });

      const res = await tickScheduler(makePostRequest({}));
      const json = JSON.parse(await res.text());

      expect(res.status).toBe(200);
      expect(json.data.processed).toBe(2);
      expect(json.data.succeeded).toBe(2);
    });

    it('rejects unauthenticated requests', async () => {
      vi.mocked(auth.api.getSession).mockResolvedValue(mockUnauthenticatedUser());

      const res = await tickScheduler(makePostRequest({}));

      expect(res.status).toBe(401);
    });

    it('answers 500 when the sweep failed for every org, not 200 with an error list (§108)', async () => {
      // With one org the throw reaches the guard and this route 500s. Without
      // this, adding a second org would turn the same total failure into a
      // 200 — a cron monitor would stop alerting exactly when it got worse.
      const { prisma } = await import('@/lib/db/client');
      vi.mocked(prisma.org.findMany).mockResolvedValueOnce([
        { id: 'org_a' },
        { id: 'org_b' },
      ] as never);
      vi.mocked(processDueSchedules).mockRejectedValue(new Error('schedules down'));

      const res = await tickScheduler(makePostRequest({}));
      const json = JSON.parse(await res.text());

      expect(res.status).toBe(500);
      expect(json.error.code).toBe('SCHEDULER_TICK_FAILED');
      expect(json.error.details.orgErrors).toHaveLength(2);
    });

    it('answers 500 when there is no active org to sweep for', async () => {
      // No ACTIVE org is a broken install, not a quiet one — a cron monitor
      // must not read it as a healthy idle sweep.
      const { prisma } = await import('@/lib/db/client');
      vi.mocked(prisma.org.findMany).mockResolvedValueOnce([] as never);

      const res = await tickScheduler(makePostRequest({}));
      const json = JSON.parse(await res.text());

      expect(res.status).toBe(500);
      expect(json.error.code).toBe('SCHEDULER_TICK_FAILED');
      expect(processDueSchedules).not.toHaveBeenCalled();
    });

    it('still answers 200 when only some orgs failed', async () => {
      const { prisma } = await import('@/lib/db/client');
      const { getTenantContext } = await import('@/lib/tenancy/context');
      vi.mocked(prisma.org.findMany).mockResolvedValueOnce([
        { id: 'org_a' },
        { id: 'org_b' },
      ] as never);
      vi.mocked(processDueSchedules).mockImplementation(async () => {
        if (getTenantContext()?.orgId === 'org_a') throw new Error('A down');
        return { processed: 1, succeeded: 1, failed: 0, errors: [] };
      });

      const res = await tickScheduler(makePostRequest({}));
      const json = JSON.parse(await res.text());

      expect(res.status).toBe(200);
      expect(json.data.processed).toBe(1);
      expect(json.data.orgErrors).toHaveLength(1);
    });

    it('runs the sweep inside the iterated org, not the calling admin’s session org (§108)', async () => {
      // Before §108 this route ran `processDueSchedules()` bare, so at `multi`
      // it swept only the org the admin's guard had entered. Now it goes
      // through the same per-org runner as the maintenance tick.
      const { getTenantContext } = await import('@/lib/tenancy/context');
      let orgSeen: string | null | undefined = 'never-ran';
      vi.mocked(processDueSchedules).mockImplementation(async () => {
        orgSeen = getTenantContext()?.orgId;
        return { processed: 0, succeeded: 0, failed: 0, errors: [] };
      });

      const res = await tickScheduler(makePostRequest({}));

      expect(res.status).toBe(200);
      expect(orgSeen).toBe('install');
    });

    it('returns partial results when some schedules fail', async () => {
      // Arrange: 3 processed, 2 succeeded, 1 failed
      vi.mocked(processDueSchedules).mockResolvedValue({
        processed: 3,
        succeeded: 2,
        failed: 1,
        errors: [{ scheduleId: 'sched-1', error: 'Workflow execution failed' }],
      });

      const res = await tickScheduler(makePostRequest({}));
      const json = JSON.parse(await res.text());

      expect(res.status).toBe(200);
      expect(json.data.processed).toBe(3);
      expect(json.data.failed).toBe(1);
      expect(json.data.errors).toHaveLength(1);
    });

    it('returns zero counts when no schedules are due', async () => {
      // Arrange: nothing to process
      vi.mocked(processDueSchedules).mockResolvedValue({
        processed: 0,
        succeeded: 0,
        failed: 0,
        errors: [],
      });

      const res = await tickScheduler(makePostRequest({}));
      const json = JSON.parse(await res.text());

      expect(res.status).toBe(200);
      expect(json.data.processed).toBe(0);
    });
  });
});
