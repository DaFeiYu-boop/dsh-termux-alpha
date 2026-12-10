#!/usr/bin/env node
/**
 * dns.test.mjs — the glibc DNS shim must resolve names when /etc/resolv.conf is
 * absent (Android) and must keep dns.lookup's public shape.
 */
import assert from 'node:assert/strict';
import dns from 'node:dns';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';

const state = globalThis[Symbol.for('dsh.termux.android-dns')];
if (!state) {
  console.error('dns.test: shim not preloaded (node --require shim/android-dns.cjs)');
  process.exit(2);
}

let failed = 0;
function check(name, ok, detail = '') {
  if (ok) console.log(`  \x1b[32m✓\x1b[0m ${name}${detail ? ` — ${detail}` : ''}`);
  else { failed += 1; console.log(`  \x1b[31m✗\x1b[0m ${name}${detail ? ` — ${detail}` : ''}`); }
}

check('shim installed', state.installed === true, `${state.servers.length} servers from ${state.source}`);

const local = await dns.promises.lookup('localhost');
check('localhost comes from hosts', local.address === '127.0.0.1' || local.address === '::1', local.address);

const literal = await dns.promises.lookup('10.1.2.3');
check('IP literal bypasses the resolver', literal.address === '10.1.2.3' && literal.family === 4);

const all = await dns.promises.lookup('registry.npmmirror.com', { all: true });
check('{all:true} returns an array', Array.isArray(all) && all.length > 0, all.map((e) => e.address).join(','));

const cb = await new Promise((resolve, reject) => {
  dns.lookup('registry.npmmirror.com', (err, address, family) => (err ? reject(err) : resolve({ address, family })));
});
check('callback form still works', Boolean(cb.address) && cb.family === 4, cb.address);

await assert.rejects(dns.promises.lookup('nonexistent.invalid'), (err) => err.code === 'ENOTFOUND');
check('missing name reports ENOTFOUND', true);

// net.Socket asks with {all:true} and reads the array from the second callback
// argument. Getting that shape wrong crashes every HTTPS connection in Node.
const net = await import('node:net');
const connected = await new Promise((resolve) => {
  const socket = net.connect({ host: 'registry.npmmirror.com', port: 443 });
  socket.setTimeout(8000, () => { socket.destroy(); resolve(false); });
  socket.on('connect', () => { socket.destroy(); resolve(true); });
  socket.on('error', () => resolve(false));
});
check('net.connect survives the all:true shape', connected);

console.log(`\n${failed === 0 ? '\x1b[32m' : '\x1b[31m'}dns shim: ${failed === 0 ? 'ok' : `${failed} failed`}\x1b[0m`);
process.exit(failed === 0 ? 0 : 1);
