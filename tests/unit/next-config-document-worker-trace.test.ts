// @vitest-environment node
/**
 * Tests: next.config.js carries core's document worker into the build (§129 t-1261).
 *
 * The worker is a child process started from
 * `lib/privacy/media/document-worker.mjs` by path, which no `import`
 * reaches, so neither it nor the libraries it imports are traced into the
 * standalone output or a Vercel function unless `outputFileTracingIncludes`
 * names them. A missing file shows only in a deployed build with nothing to
 * fall back on. This traces the entry with the same tracer Next uses and
 * asserts every file it loads is matched by an include for every API route:
 * a library that gains a dependency fails here, naming the file.
 */
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';

// eslint-disable-next-line @typescript-eslint/no-require-imports -- next.config.js is CommonJS, loaded as Node loads it
const config = require(path.join(process.cwd(), 'next.config.js')) as {
  serverExternalPackages?: string[];
  outputFileTracingIncludes?: Record<string, string[]>;
};

const includes = config.outputFileTracingIncludes?.['/api/**'] ?? [];
const matched = (file: string) => includes.some((glob) => path.matchesGlob(`./${file}`, glob));

const ENTRY = 'lib/privacy/media/document-worker.mjs';

interface Tracer {
  nodeFileTrace(files: string[], opts: { base: string }): Promise<{ fileList: Set<string> }>;
}

let traced: string[] = [];

beforeAll(async () => {
  // The tracer Next itself runs over the server's code.
  const fromNext = createRequire(path.join(process.cwd(), 'node_modules', 'next', 'package.json'));
  const tracer = fromNext('next/dist/compiled/@vercel/nft') as Tracer;
  const { fileList } = await tracer.nodeFileTrace([path.join(process.cwd(), ENTRY)], {
    base: process.cwd(),
  });
  traced = [...fileList].sort();
}, 60_000);

describe('next.config.js: the document worker in the build', () => {
  it('carries the entry file, which exists', () => {
    expect(existsSync(ENTRY)).toBe(true);
    expect(matched(ENTRY)).toBe(true);
  });

  it('traces the libraries the worker loads', () => {
    for (const lib of ['pdf-parse', 'pdfjs-dist', '@napi-rs/canvas', 'mammoth']) {
      expect(traced.some((f) => f.startsWith(`node_modules/${lib}/`))).toBe(true);
    }
    // And the platform's canvas binary, whichever is installed.
    expect(traced.some((f) => /^node_modules\/@napi-rs\/canvas-[^/]+\/.+\.node$/.test(f))).toBe(
      true
    );
  });

  it('matches every file the worker loads with an include', () => {
    const missing = traced.filter((f) => !matched(f));

    expect(missing).toEqual([]);
  });

  it("carries pdfjs-dist's worker, which pdfjs loads through a specifier the tracer cannot follow", () => {
    expect(matched('node_modules/pdfjs-dist/build/pdf.worker.mjs')).toBe(true);
    expect(existsSync('node_modules/pdfjs-dist/build/pdf.worker.mjs')).toBe(true);
  });
});
