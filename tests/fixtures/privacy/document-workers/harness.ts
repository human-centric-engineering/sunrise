/**
 * Run in a child process by `tests/unit/lib/privacy/media/documents-survives.test.ts`:
 * reads one file through the pool with the stand-in worker named on the
 * command line (or a `node` that does not exist, for `spawn-fails`), then
 * proves this process still answers. Prints one JSON line; a crash in this
 * process is what the test is there to catch. `orphan` instead starts a parse
 * that never returns, prints its worker's pid and kills this process.
 */
import path from 'node:path';

import {
  DocumentReadFailedError,
  closeDocumentWorkers,
  documentWorkerPids,
  readDocumentInWorker,
  setDocumentWorkerEntryForTests,
} from '@/lib/privacy/media/documents';

const which = process.argv[2] ?? '';

async function main(): Promise<void> {
  if (which === 'spawn-fails') {
    Object.defineProperty(process, 'execPath', { value: '/nonexistent/node' });
  } else {
    await setDocumentWorkerEntryForTests(
      path.join(process.cwd(), 'tests', 'fixtures', 'privacy', 'document-workers', which)
    );
  }
  if (which === 'orphan') {
    // Start a parse that never returns, say which process it is in, and die
    // without a chance to kill it: the worker's watchdog must end it.
    await setDocumentWorkerEntryForTests(
      path.join(process.cwd(), 'tests', 'fixtures', 'privacy', 'document-workers', 'hang.mjs')
    );
    void readDocumentInWorker('pdf', new Uint8Array([37, 80, 68, 70]), {
      signal: new AbortController().signal,
      timeoutMs: 60_000,
    }).catch(() => undefined);
    await new Promise((r) => setTimeout(r, 300));
    process.stdout.write(`${JSON.stringify({ workerPid: documentWorkerPids()[0] })}\n`);
    process.kill(process.pid, 'SIGKILL');
    return;
  }
  let reason = 'read';
  try {
    await readDocumentInWorker('pdf', new Uint8Array([37, 80, 68, 70]), {
      signal: new AbortController().signal,
      timeoutMs: 20_000,
    });
  } catch (err) {
    reason = err instanceof DocumentReadFailedError ? err.reason : `other ${String(err)}`;
  }
  // Still answering: a timer fires and a promise settles after the failure.
  await new Promise((r) => setTimeout(r, 200));
  await closeDocumentWorkers();
  process.stdout.write(`${JSON.stringify({ reason, answered: true })}\n`);
}

void main();
