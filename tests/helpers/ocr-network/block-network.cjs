/**
 * Preloaded with `node --require` by `ocr-network.test.ts` (§129 t-1258):
 * makes every outbound network call throw, in the main thread and in every
 * worker thread (Node runs `--require` preloads in workers too), and says so
 * on stderr. `fetch`, `http`/`https` requests, `net` and `tls` connections,
 * and DNS lookups. It also says which thread reads the English model. A connection to this machine (a Unix socket, 127.0.0.1,
 * ::1, localhost) is let through: the child's IPC with its parent uses one.
 */
'use strict';
const { isMainThread } = require('node:worker_threads');
const net = require('node:net');
const tls = require('node:tls');
const http = require('node:http');
const https = require('node:https');
const dns = require('node:dns');

const where = isMainThread ? 'main' : 'worker';
function blocked(what) {
  process.stderr.write(`BLOCKED ${where} ${what}\n`);
  throw new Error(`network blocked in test: ${what}`);
}
function isLocal(host) {
  return host === undefined || host === 'localhost' || host === '127.0.0.1' || host === '::1';
}
function hostOf(args) {
  const [first] = args;
  if (first && typeof first === 'object') {
    if (first.path && !first.host && !first.port) return undefined;
    return first.host || first.hostname;
  }
  if (typeof first === 'string' && !/^\d+$/.test(first)) return undefined; // a socket path
  return typeof args[1] === 'string' ? args[1] : 'localhost';
}

globalThis.fetch = (input) => blocked(`fetch ${String(input && input.url ? input.url : input)}`);
for (const mod of [http, https]) {
  for (const fn of ['request', 'get']) {
    mod[fn] = () => blocked(`${mod === http ? 'http' : 'https'}.${fn}`);
  }
}
for (const fn of ['connect', 'createConnection']) {
  const original = net[fn];
  net[fn] = (...args) => (isLocal(hostOf(args)) ? original.apply(net, args) : blocked(`net.${fn}`));
}
const socketConnect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function connect(...args) {
  return isLocal(hostOf(args)) ? socketConnect.apply(this, args) : blocked('net.Socket.connect');
};
tls.connect = () => blocked('tls.connect');
dns.lookup = (host, ...rest) =>
  isLocal(host) ? rest[rest.length - 1](null, '127.0.0.1', 4) : blocked(`dns.lookup ${host}`);
// The OCR worker reads the English model from disk (`fs.readFile`): say so,
// so the test knows this preload ran in the thread that does the reading.
const fs = require('node:fs');
const readFile = fs.readFile;
fs.readFile = function (file, ...rest) {
  if (String(file).endsWith('.traineddata.gz')) process.stderr.write(`MODEL READ IN ${where}\n`);
  return readFile.call(this, file, ...rest);
};
process.stderr.write(`ARMED ${where}\n`);
