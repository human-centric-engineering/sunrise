// A stand-in document worker whose parse never returns: it spins, so only a
// kill stops it (tests/unit/lib/privacy/media/documents.test.ts). It runs the
// real worker's watchdog, as the real worker does, so a test can prove the
// watchdog ends it when the web process is gone. A relative path: Node runs
// this file directly and cannot resolve the `@/` alias.
import { startWatchdog } from '../../../../lib/privacy/media/document-worker-watchdog.mjs';

const watchdog = startWatchdog();

process.on('message', () => {
  watchdog.started();
  for (;;) {
    // Never yields.
  }
});
