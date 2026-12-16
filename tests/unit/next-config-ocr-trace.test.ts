// @vitest-environment node
/**
 * Tests: next.config.js carries core's OCR into the build (§129 t-1258).
 *
 * The standalone output holds only what the tracer finds plus
 * `outputFileTracingIncludes`, and the OCR reads its worker script, engine
 * and model by path, which no `import` reaches. A missing file shows only in
 * a deployed build with nothing to fall back on. This asserts that every file
 * the engine loads in Node, on any CPU, is matched by an include, and that
 * `tesseract.js` stays out of the bundle.
 */
import { existsSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

// eslint-disable-next-line @typescript-eslint/no-require-imports -- next.config.js is CommonJS, loaded as Node loads it
const config = require(path.join(process.cwd(), 'next.config.js')) as {
  serverExternalPackages?: string[];
  outputFileTracingIncludes?: Record<string, string[]>;
};

const includes = config.outputFileTracingIncludes?.['/api/**'] ?? [];
const matched = (file: string) => includes.some((glob) => path.matchesGlob(file, glob));

/** What `worker-script/node/getCore.js` requires: the full engine, plain, SIMD or relaxed SIMD by the CPU. */
const ENGINES = ['tesseract-core', 'tesseract-core-simd', 'tesseract-core-relaxedsimd'];

describe('next.config.js: the OCR in the build', () => {
  it('keeps tesseract.js out of the bundle', () => {
    expect(config.serverExternalPackages).toContain('tesseract.js');
  });

  it.each(ENGINES.flatMap((e) => [`${e}.js`, `${e}.wasm`]))(
    'carries the engine file %s, which exists',
    (file) => {
      const rel = `./node_modules/tesseract.js-core/${file}`;
      expect(existsSync(rel)).toBe(true);
      expect(matched(rel)).toBe(true);
    }
  );

  it.each([
    './node_modules/tesseract.js/src/worker-script/node/index.js',
    './node_modules/tesseract.js/src/worker-script/node/getCore.js',
    './node_modules/@tesseract.js-data/eng/4.0.0_best_int/eng.traineddata.gz',
    './node_modules/bmp-js/index.js',
    './node_modules/wasm-feature-detect/package.json',
    './node_modules/regenerator-runtime/runtime.js',
    './node_modules/is-url/index.js',
  ])('carries %s, which exists', (file) => {
    expect(existsSync(file)).toBe(true);
    expect(matched(file)).toBe(true);
  });

  it('does not carry the English model with the legacy engine (4.0.0), which core does not use', () => {
    expect(matched('./node_modules/@tesseract.js-data/eng/4.0.0/eng.traineddata.gz')).toBe(false);
  });
});
