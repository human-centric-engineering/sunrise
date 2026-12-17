// @vitest-environment node
/**
 * Tests: core's OCR fetches nothing (§129 t-1258). A child process reads the
 * generated payslip from a cold start with every outbound network call made
 * to throw — `fetch`, `http`, `https`, `net`, `tls` and DNS — in the main
 * thread and in the OCR's worker thread (`--require` preloads run in both;
 * the child says which thread read the English model, and it is a worker). Had the engine or the English data been
 * fetched, the read would fail and a BLOCKED line would show.
 */
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

import { PAYSLIP_SEEDED } from '@/tests/helpers/attachment-images';

const dir = path.join(process.cwd(), 'tests', 'helpers', 'ocr-network');

describe('core OCR with the network blocked', () => {
  it('reads an image from a cold start, fetching nothing in either thread', () => {
    const child = spawnSync(
      process.execPath,
      [
        '--require',
        path.join(dir, 'block-network.cjs'),
        '--import',
        'tsx',
        path.join(dir, 'read-cold.ts'),
      ],
      { cwd: process.cwd(), encoding: 'utf-8', timeout: 90_000, env: { ...process.env } }
    );

    expect(child.stderr).not.toMatch(/BLOCKED/);
    expect(child.stderr).toMatch(/ARMED main/);
    // The thread that read the model, the OCR worker, ran the preload.
    expect(child.stderr).toMatch(/MODEL READ IN worker/);
    expect(child.status).toBe(0);
    const result = JSON.parse(child.stdout) as { kind: string; text?: string };
    expect(result.kind).toBe('image');
    expect(result.text).toContain(PAYSLIP_SEEDED.email);
  }, 120_000);
});
