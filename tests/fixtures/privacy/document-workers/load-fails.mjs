// A stand-in document worker whose parsing library would not load (a build
// that left it out): it answers as the real worker does then.
process.on('message', (job) => {
  process.send({
    id: job.id,
    rssMb: 50,
    ok: false,
    tooLarge: false,
    loadFailed: true,
    errorName: 'LoadError',
  });
});
