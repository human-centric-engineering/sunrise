/**
 * The conformance kit stays out of production code (§128 t-1249).
 *
 * `lib/privacy/adapters/conformance.ts` imports the PII corpus fixtures from
 * `tests/fixtures/`. It sits under `lib/` only so an app's own tests can
 * import it by `@/lib/...`; Next bundles what the app's entry points reach,
 * so the fixtures stay out of the build exactly as long as no module those
 * entry points can reach imports the kit. This holds that: no source file
 * outside a test imports it, and no source file the build can reach (anything
 * but `scripts/`) imports a test fixture, except the kit.
 *
 * It reads the tree, so it is declared in `ALWAYS_RUN_TESTS`
 * (`scripts/ci/scoped-tests.ts`): a new importer in an unrelated module would
 * not select it by module graph.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = process.cwd();
/** Everything a route, the proxy or the instrumentation hook can reach, and the scripts. */
const SCANNED_DIRS = ['lib', 'app', 'components', 'emails', 'scripts', 'hooks', 'types'];
const SCANNED_ROOT_FILES = [
  'proxy.ts',
  'middleware.ts',
  'instrumentation.ts',
  'instrumentation-client.ts',
  'next.config.ts',
  'next.config.js',
  'next.config.mjs',
];

const KIT = 'lib/privacy/adapters/conformance.ts';
// Any specifier naming the kit: by alias, or relatively (`./conformance`, `../adapters/conformance`).
const IMPORTS_KIT =
  /['"](?:@\/lib\/privacy\/adapters\/|(?:\.{1,2}\/)+(?:[\w-]+\/)*)conformance['"]/;
const IMPORTS_TESTS =
  /(?:from\s+|import\s+|import\s*\(\s*|require\s*\(\s*)['"](?:@\/tests\/|(?:\.\.\/)+tests\/|\.\/tests\/)/;

function sourceFiles(dir: string): string[] {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const entry of entries) {
    if (entry === 'node_modules' || entry.startsWith('.')) continue;
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) out.push(...sourceFiles(path));
    else if (/\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/.test(entry) && !/\.(?:test|spec)\./.test(entry))
      out.push(path);
  }
  return out;
}

/** Every line breaking the rule, as `file:line: text`. */
function violations(files: readonly { file: string; source: string }[]): string[] {
  const out: string[] = [];
  for (const { file, source } of files) {
    source.split('\n').forEach((line, i) => {
      const trimmed = line.trim();
      if (trimmed.startsWith('//') || trimmed.startsWith('*')) return;
      if (IMPORTS_KIT.test(line) && file !== KIT) {
        out.push(`${file}:${i + 1}: imports the conformance kit, which is test code`);
      }
      // Scripts are run by hand or in CI, never bundled; some read fixtures.
      if (IMPORTS_TESTS.test(line) && file !== KIT && !file.startsWith('scripts/')) {
        out.push(`${file}:${i + 1}: imports from tests/, which the build must not bundle`);
      }
    });
  }
  return out;
}

describe('the conformance kit stays out of production code', () => {
  it('flags an importer of the kit and of a test fixture, and lets the kit import fixtures', () => {
    expect(
      violations([
        {
          file: 'lib/orchestration/llm/privacy-stage.ts',
          source: [
            "import { checkPrivacyDetector } from '@/lib/privacy/adapters/conformance';",
            "import baseline from '@/tests/fixtures/privacy/pii-corpus/baseline.json';",
            "const kit = await import('@/lib/privacy/adapters/conformance');",
            "// import { x } from '@/tests/fixtures/y'; — a comment is fine",
            "import '@/tests/fixtures/privacy/pii-corpus';",
            "import { checkPrivacyDetector } from './conformance';",
          ].join('\n'),
        },
        {
          file: KIT,
          source: "import baseline from '@/tests/fixtures/privacy/pii-corpus/baseline.json';",
        },
        { file: 'scripts/smoke/x.ts', source: "import { y } from '@/tests/fixtures/y';" },
        {
          file: 'scripts/ci/x.ts',
          source: "import { checkPrivacyDetector } from '@/lib/privacy/adapters/conformance';",
        },
      ])
    ).toEqual([
      'lib/orchestration/llm/privacy-stage.ts:1: imports the conformance kit, which is test code',
      'lib/orchestration/llm/privacy-stage.ts:2: imports from tests/, which the build must not bundle',
      'lib/orchestration/llm/privacy-stage.ts:3: imports the conformance kit, which is test code',
      'lib/orchestration/llm/privacy-stage.ts:5: imports from tests/, which the build must not bundle',
      'lib/orchestration/llm/privacy-stage.ts:6: imports the conformance kit, which is test code',
      'scripts/ci/x.ts:1: imports the conformance kit, which is test code',
    ]);
  });

  it('no production file imports the kit or a test fixture', () => {
    const paths = [
      ...SCANNED_DIRS.flatMap((dir) => sourceFiles(join(ROOT, dir))),
      ...SCANNED_ROOT_FILES.map((f) => join(ROOT, f)).filter((p) => {
        try {
          return statSync(p).isFile();
        } catch {
          return false;
        }
      }),
    ];
    const files = paths.map((path) => ({
      file: relative(ROOT, path).split('\\').join('/'),
      source: readFileSync(path, 'utf8'),
    }));
    // A scan of nothing would pass: make sure it saw what it is about.
    expect(files.map((f) => f.file)).toEqual(
      expect.arrayContaining([KIT, 'lib/privacy/adapters/run.ts', 'proxy.ts', 'instrumentation.ts'])
    );
    expect(violations(files)).toEqual([]);
  });
});
