// A stand-in document worker that answers a DOCX's result for whatever it was sent.
process.on('message', (job) => {
  process.send({
    id: job.id,
    rssMb: 50,
    ok: true,
    result: { kind: 'docx', markdown: 'x', messages: [] },
  });
});
