/**
 * Coverage guard: lib/privacy/stale-writers.ts vs every file in the tree
 * (§122 t-887).
 *
 * Erasure scrubs a person out of rows it keeps. Any file that writes one of
 * those columns from an older copy can put them back, and until now each such
 * writer was found only when a review happened to read it. This test parses
 * the tree (`scripts/ci/scrubbed-column-writes.ts`) and holds the manifest
 * level with what it finds, so a new writer cannot land without saying how it
 * knows its copy is stale.
 *
 * ---------------------------------------------------------------------------
 * IF THIS TEST IS FAILING
 * ---------------------------------------------------------------------------
 * "not listed": your file writes a column erasure scrubs in place. Add it to
 * `STALE_WRITERS` with the anchor that says how it knows its copy is stale —
 * the header of `lib/privacy/stale-writers.ts` lists them. If it can't say,
 * that is the bug the test is for: an older copy will put an erased person
 * back.
 *
 * "listed but does not write": the file no longer writes that model's scrubbed
 * columns (or moved). Remove or move the entry. **Never** delete an entry for a
 * file that still writes, to make the first test pass.
 *
 * ---------------------------------------------------------------------------
 * FORK NOTE — you satisfy this from your own code
 * ---------------------------------------------------------------------------
 * Your files are scanned too. Declare yours with `registerStaleWriter()` from
 * `initAppErasureHooks()` in `lib/app/erasure.ts` — a framework tier from a
 * function that init calls, not from `initFramework()` at boot, which this
 * test never runs. If your own erasure hook rewrites columns in place, declare
 * each model with `registerScrubbedColumns()` from the same init: the scan
 * then finds your writers of those columns and holds them to the same rule.
 * Nothing here needs editing.
 *
 * Whole-tree: declared in `ALWAYS_RUN_TESTS`, because no import chain connects
 * a new writer to this file.
 *
 * @see lib/privacy/stale-writers.ts
 * @see scripts/ci/scrubbed-column-writes.ts
 */

import { execSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { describe, it, expect, vi } from 'vitest';
import { escapeRegExp } from '@/lib/privacy/pii/text';
import { readSchemaFiles, schemaTierOf } from '@/scripts/ci/schema-files';

// A fork's erasure hooks may import the Prisma client at module scope; this
// file never runs them.
vi.mock('@/lib/db/client', () => ({ prisma: {} }));
// tests/setup.ts pins the erasure seam to empty for every file (#1139); this
// one must read the fork's real `registerStaleWriter()` calls.
vi.mock('@/lib/app/erasure', (importOriginal) => importOriginal());

const { SCRUBBED_COLUMNS, STALE_WRITERS } = await import('@/lib/privacy/stale-writers');
const { getAppStaleWriters, getAppScrubbedColumns, __resetErasureCleanupHooksForTests } =
  await import('@/lib/privacy/erasure-hooks');
const { createScanner, relationsOf } = await import('@/scripts/ci/scrubbed-column-writes');

const SCHEMA_FILES = readSchemaFiles();
const SCHEMAS = SCHEMA_FILES.map((file) => file.contents);

/**
 * Not scanned, each with the reason:
 *
 * - `tests/` — fixtures, not write paths.
 * - `scripts/smoke/` — creates the rows a smoke run against a development
 *   database then erases. A fixture written to be scrubbed is not a stale copy
 *   of anything.
 * - `scripts/spikes/` — the same, for one-off measurements against a
 *   development database (`erasure-delivery-scale.ts` seeds deliveries to time
 *   erasing them).
 */
const NOT_SCANNED = [/^tests\//, /^scripts\/smoke\//, /^scripts\/spikes\//];

function sources(): string[] {
  return execSync("git ls-files --cached --others --exclude-standard -- '*.ts' '*.tsx'", {
    encoding: 'utf8',
  })
    .split('\n')
    .filter(
      (p) =>
        p !== '' &&
        !p.endsWith('.d.ts') &&
        !/\.test\.tsx?$/.test(p) &&
        !p.startsWith('node_modules/') &&
        !NOT_SCANNED.some((re) => re.test(p)) &&
        // Deleted from the working tree but still in the index: nothing to read.
        existsSync(p)
    );
}

/**
 * The fork's init, run here once directly so a throw is seen. Through the
 * registry's gate a throw is logged and rolled back, and the registries read
 * empty: the fork's scrubbed models would drop out of the scan and its writers
 * of them pass unseen. The registries are then reset, so what a direct call
 * that threw part-way left behind is not what the gated read below sees.
 */
const { initAppErasureHooks } = await import('@/lib/app/erasure');
let APP_INIT_FAILURE: unknown;
try {
  const returned: unknown = initAppErasureHooks();
  if (returned instanceof Promise) APP_INIT_FAILURE = 'initAppErasureHooks() returned a promise';
} catch (err) {
  APP_INIT_FAILURE = err;
}
__resetErasureCleanupHooksForTests();

/** The app's own scrubbed models (t-1175), scanned beside Sunrise's. */
const APP_SCRUBBED = getAppScrubbedColumns();

/**
 * A registration the scanner can be built from: identifier model and table,
 * at least one column. A malformed one is kept out of the scan, so it fails
 * the named assertion below rather than crashing this file's import.
 */
const IDENTIFIER = /^[A-Za-z_]\w*$/;
const wellFormed = (m: { model: unknown; table: unknown; columns: unknown }): boolean =>
  // typeof first: `RegExp.test` would read a missing model as the word "undefined".
  typeof m.model === 'string' &&
  typeof m.table === 'string' &&
  IDENTIFIER.test(m.model) &&
  IDENTIFIER.test(m.table) &&
  Array.isArray(m.columns) &&
  m.columns.length > 0 &&
  m.columns.every((c) => typeof c === 'string');

/**
 * `model X { … }` → its field names, its table (the `@@map`, else the model
 * name, as Postgres names an unmapped model's table) and the schema file
 * that defines it.
 */
function modelOf(
  name: string
): { fields: Set<string>; table: string; mapped: boolean; file: string } | null {
  for (const { name: file, contents: source } of SCHEMA_FILES) {
    const block = new RegExp(
      String.raw`^model\s+${escapeRegExp(name)}\s*\{([\s\S]*?)^\}`,
      'm'
    ).exec(source);
    if (!block) continue;
    const fields = new Set(
      block[1]
        .split('\n')
        .map((line) => /^\s+(\w+)\s+\w/.exec(line)?.[1])
        .filter((f): f is string => f !== undefined)
    );
    const map = /@@map\("(\w+)"\)/.exec(block[1])?.[1];
    return { fields, table: map ?? name, mapped: map !== undefined, file };
  }
  return null;
}

/** Defined in a Sunrise schema file: Sunrise's model, not the app's. */
const isPlatformModel = (model: string): boolean => {
  const file = modelOf(model)?.file;
  return file !== undefined && schemaTierOf(file) === 'core';
};

/**
 * Sunrise's list, then the app's well-formed registrations of its own models.
 * A platform model registered by the app is kept out too: in the scanner it
 * would replace Sunrise's columns for that model and hide Sunrise's writers.
 * So is an app model with no `@@map`: its table is its model name, often a
 * common word (`note`, `task`) the scan would find in unrelated files. Each is
 * reported by name below instead.
 */
const ALL_SCRUBBED = [
  ...SCRUBBED_COLUMNS,
  ...APP_SCRUBBED.filter(
    (m) => wellFormed(m) && !isPlatformModel(m.model) && modelOf(m.model)?.mapped !== false
  ),
];

const scanner = createScanner(ALL_SCRUBBED, relationsOf(SCHEMAS));
const FOUND = sources().flatMap((p) => scanner.scan({ path: p, source: readFileSync(p, 'utf8') }));
const APP = getAppStaleWriters();
const LISTED = [...STALE_WRITERS, ...APP];

const key = (w: { file: string; model: string }): string => `${w.file}#${w.model}`;

describe('the stale-writer manifest', () => {
  it('reads the app’s declarations from an init that did not throw', () => {
    // Otherwise the registries are empty and the app's writers go unscanned.
    expect(APP_INIT_FAILURE, 'initAppErasureHooks() threw — fix it first').toBeUndefined();
  });

  it('scans a population that contains the known writers', () => {
    // An "everything is listed" pass is free on an empty scan. Erasure's own
    // writers exist by construction, so finding none means the scan is broken.
    const found = new Set(FOUND.map(key));
    expect(FOUND.length).toBeGreaterThan(20);
    expect(found).toContain('lib/privacy/run-recipients.ts#AiWorkflowExecution');
    expect(found).toContain('lib/privacy/delivery-payloads.ts#AiWebhookDelivery');
  });

  it('lists every file that writes a scrubbed column', () => {
    const listed = new Set(LISTED.map(key));
    const unlisted = FOUND.filter((w) => !listed.has(key(w))).map(
      (w) =>
        `${w.file} writes ${w.model} (${w.via === 'unresolved' ? 'through a delegate the scan cannot follow' : `found by ${w.via}`})`
    );
    expect(
      unlisted,
      'Not listed in lib/privacy/stale-writers.ts — add each with its anchor (see this file’s header)'
    ).toEqual([]);
  });

  it('lists no file that does not write', () => {
    const found = new Set(FOUND.map(key));
    const stale = LISTED.filter((w) => !found.has(key(w))).map(key);
    expect(
      stale,
      'Listed but no write found — remove or move the entry if the file stopped writing'
    ).toEqual([]);
  });

  it('lists each file and model once, across Sunrise and the app', () => {
    const keys = LISTED.map(key);
    expect(keys.filter((k, i) => keys.indexOf(k) !== i)).toEqual([]);
  });

  it('gives every entry a scrubbed model and a reason', () => {
    const models = new Set(ALL_SCRUBBED.map((m) => m.model));
    for (const w of LISTED) {
      expect(models, key(w)).toContain(w.model);
      expect(w.how.length, `${key(w)}: say how it knows its copy is stale`).toBeGreaterThanOrEqual(
        20
      );
    }
  });

  it('gives every entry one of the six anchors', () => {
    // `pending` went with §122's last task (t-900). The type says so; this
    // holds a registration that got past it, a fork's included.
    const anchors = ['version', 'row-lock', 'taken-at', 'intent', 'erasure', 'seed'];
    for (const w of LISTED) expect(anchors, key(w)).toContain(w.anchor);
  });
});

describe('SCRUBBED_COLUMNS and the app’s scrubbed models', () => {
  it.each(ALL_SCRUBBED.map((m) => [m.model, m] as const))(
    '%s names a real model, its table and its columns',
    (_name, scrubbed) => {
      const schema = modelOf(scrubbed.model);
      expect(schema, `no model ${scrubbed.model}`).not.toBeNull();
      expect(schema?.table).toBe(scrubbed.table);
      expect(scrubbed.columns.length, `${scrubbed.model}: name its columns`).toBeGreaterThan(0);
      for (const column of scrubbed.columns) expect(schema?.fields).toContain(column);
    }
  );

  it('names each scrubbed table once, ignoring case', () => {
    // The scanner looks tables up lowercased; two differing only in case would collide.
    const tables = ALL_SCRUBBED.map((m) => m.table.toLowerCase());
    expect(tables.filter((t, i) => tables.indexOf(t) !== i)).toEqual([]);
  });

  it('takes only models with an @@map from the app', () => {
    expect(
      APP_SCRUBBED.filter(wellFormed)
        .filter((m) => modelOf(m.model)?.mapped === false)
        .map((m) => m.model),
      'registerScrubbedColumns() named a model with no @@map — give it one'
    ).toEqual([]);
  });

  it('takes only well-formed registrations from the app', () => {
    expect(
      APP_SCRUBBED.filter((m) => !wellFormed(m)),
      'registerScrubbedColumns() needs an identifier model and table, and at least one column'
    ).toEqual([]);
  });

  it('takes only the app’s own models from the app', () => {
    // Sunrise's models, and the files that write them, are Sunrise's: an app
    // registering one would hold Sunrise's files to declarations only the app
    // could make, and would quietly change what they are held to. Scrub a
    // column of your own model instead.
    const platform = APP_SCRUBBED.filter(wellFormed)
      .filter((m) => isPlatformModel(m.model))
      .map((m) => m.model);
    expect(
      platform,
      'registerScrubbedColumns() named a model defined in a Sunrise schema file'
    ).toEqual([]);
  });
});
