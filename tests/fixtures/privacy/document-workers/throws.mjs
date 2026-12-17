// A stand-in document worker whose library throws: it answers as the real
// worker does when pdf-parse or mammoth cannot open a file.
process.on('message', (job) => {
  process.send({
    id: job.id,
    rssMb: 50,
    ok: false,
    tooLarge: false,
    errorName: 'InvalidPDFException',
  });
});
