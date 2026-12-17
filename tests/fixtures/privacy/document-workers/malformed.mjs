// A stand-in document worker that answers something that is not a reply.
process.on('message', (job) => {
  process.send({ id: job.id, ok: 'yes', rssMb: 'lots' });
});
