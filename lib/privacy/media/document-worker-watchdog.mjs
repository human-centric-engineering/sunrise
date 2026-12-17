/**
 * The document worker's watchdog (§129 t-1261): a thread inside the worker
 * process that ends it when nothing else can.
 *
 * The web process kills a worker at its hard stop. But a parse that spins
 * holds the worker's own thread, so the worker cannot hear the web process
 * go (`disconnect`), and if the web process is killed mid-parse nobody is
 * left to kill the worker: it would spin, orphaned, for ever. This thread is
 * not held by the parse. Once a second it checks the worker's parent is
 * still the process that started it, and that no file has been parsing for
 * longer than {@link MAX_JOB_MS}; either failing, it kills its own process.
 *
 * Plain JavaScript, imported by `document-worker.mjs` (and by the stand-in
 * workers in `tests/fixtures/privacy/document-workers/`, so the tests prove
 * this file, not a copy of it).
 */
import { Worker } from 'node:worker_threads';

/**
 * The longest one file may parse before the worker ends itself: a backstop
 * well past the web process's own 12 s limit, for a web process that is alive
 * but could not kill it.
 */
export const MAX_JOB_MS = 60_000;

const WATCHDOG = `
const { parentPort, workerData } = require('node:worker_threads');
let since = 0;
parentPort.on('message', (m) => { since = m === 'start' ? Date.now() : 0; });
setInterval(() => {
  const orphaned = process.ppid !== workerData.ppid;
  const overran = since !== 0 && Date.now() - since > workerData.maxJobMs;
  if (orphaned || overran) process.kill(process.pid, 'SIGKILL');
}, 1000);
`;

/**
 * Start the watchdog. Returns what to call when a file starts and ends
 * parsing, and the thread. The thread never keeps the worker alive on its own.
 */
export function startWatchdog() {
  const watchdog = new Worker(WATCHDOG, {
    eval: true,
    workerData: { ppid: process.ppid, maxJobMs: MAX_JOB_MS },
  });
  watchdog.unref();
  // A watchdog that failed leaves the web process's own kill in charge.
  watchdog.on('error', () => undefined);
  return {
    started: () => watchdog.postMessage('start'),
    ended: () => watchdog.postMessage('end'),
    /** The thread itself (tests). */
    thread: watchdog,
  };
}
