// A stand-in document worker that dies mid-parse, as a native crash would.
process.on('message', () => {
  process.abort();
});
