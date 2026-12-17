// A stand-in document worker whose parse builds objects until V8's heap limit
// (the --max-old-space-size documents.ts starts it with) ends the process.
process.on('message', () => {
  const held = [];
  for (let i = 0; ; i++) held.push({ i, s: `row ${i} ${Math.random()}` });
});
