// A stand-in document worker that reads the file but says a large one left
// it holding 1 GB, as V8 keeps the heap a dense file grew to.
process.on('message', (job) => {
  process.send({
    id: job.id,
    rssMb: 1024,
    ok: true,
    result: { kind: job.kind, info: {}, text: 'read', pages: [{ num: 1, text: 'read' }] },
  });
});
