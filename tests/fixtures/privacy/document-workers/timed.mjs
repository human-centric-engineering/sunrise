// A stand-in document worker that takes 300 ms over each file and says when
// it started and finished, so a test can count how many ran at once.
import { setTimeout } from 'node:timers';

process.on('disconnect', () => process.exit(0));
process.on('message', (job) => {
  const start = Date.now();
  setTimeout(() => {
    process.send({
      id: job.id,
      rssMb: 50,
      ok: true,
      result: { kind: job.kind, info: { Title: `${start}-${Date.now()}` }, text: '', pages: [] },
    });
  }, 300);
});
