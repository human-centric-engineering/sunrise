// A stand-in document worker whose parse never returns: it spins, so only a
// kill stops it (tests/unit/lib/privacy/media/documents.test.ts).
process.on('message', () => {
  for (;;) {
    // Never yields.
  }
});
