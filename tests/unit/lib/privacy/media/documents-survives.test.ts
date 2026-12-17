// @vitest-environment node
/**
 * Tests: a document worker that crashes, runs out of memory, cannot start or
 * cannot be spawned fails its read and leaves the web process answering
 * (§129 t-1261). Each case runs the pool in a child process
 * (`tests/fixtures/privacy/document-workers/harness.ts`), so a failure that
 * escaped as an uncaught error would end that process, not this test run.
 */
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const HARNESS = path.join(
  process.cwd(),
  'tests',
  'fixtures',
  'privacy',
  'document-workers',
  'harness.ts'
);

function run(which: string): { status: number | null; out: unknown } {
  const result = spawnSync(process.execPath, ['--import', 'tsx', HARNESS, which], {
    cwd: process.cwd(),
    encoding: 'utf-8',
    timeout: 50_000,
    env: { ...process.env, LOG_LEVEL: 'error' },
  });
  const line = result.stdout.trim().split('\n').pop() ?? '';
  let out: unknown = null;
  try {
    out = JSON.parse(line);
  } catch {
    out = { stdout: result.stdout, stderr: result.stderr.slice(-2000) };
  }
  return { status: result.status, out };
}

describe('documents: the web process survives its worker', () => {
  it.each([
    ['crashes.mjs', 'failed'],
    ['out-of-memory.mjs', 'out_of_memory'],
    ['missing-library.mjs', 'failed'],
    ['spawn-fails', 'failed'],
  ])(
    '%s: the read fails as %s and the process still answers',
    (which, reason) => {
      const { status, out } = run(which);

      expect(out).toEqual({ reason, answered: true });
      expect(status).toBe(0);
    },
    60_000
  );
});

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe('documents: a worker outlives no web process', () => {
  it('ends a worker that is spinning when the web process is killed mid-parse', async () => {
    const result = spawnSync(process.execPath, ['--import', 'tsx', HARNESS, 'orphan'], {
      cwd: process.cwd(),
      encoding: 'utf-8',
      timeout: 50_000,
    });
    const line = result.stdout.trim().split('\n').pop() ?? '{}';
    const parsed: unknown = JSON.parse(line);
    const workerPid =
      typeof parsed === 'object' && parsed !== null ? Reflect.get(parsed, 'workerPid') : undefined;

    expect(result.signal).toBe('SIGKILL');
    expect(typeof workerPid).toBe('number');
    if (typeof workerPid !== 'number') return;
    // The watchdog looks once a second; allow a slow machine several.
    const until = Date.now() + 8_000;
    while (alive(workerPid) && Date.now() < until) await new Promise((r) => setTimeout(r, 50));
    expect(alive(workerPid)).toBe(false);
  }, 60_000);
});
