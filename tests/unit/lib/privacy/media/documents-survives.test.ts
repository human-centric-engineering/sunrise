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
