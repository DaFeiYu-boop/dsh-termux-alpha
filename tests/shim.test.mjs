#!/usr/bin/env node
/**
 * shim.test.mjs — behavioural tests for shim/android-fs.cjs.
 *
 * Each case runs in a child process because the adapter reads its test hook
 * (DSH_TERMUX_FORCE_LINK_FALLBACK) once, at load time.
 *
 * Fails loudly; used by CI and by `dsh-t doctor --full` maintainers.
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SHIM = path.resolve(HERE, '../shim/android-fs.cjs');
const NODE = process.execPath;

let passed = 0;
let failed = 0;

function run(name, source, env = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-shim-'));
  const script = path.join(dir, 'case.mjs');
  fs.writeFileSync(script, source);
  const result = spawnSync(NODE, ['--require', SHIM, script], {
    encoding: 'utf8',
    env: { ...process.env, ...env, SHIM_CASE_DIR: dir },
  });
  if (result.status === 0) {
    passed += 1;
    console.log(`  \x1b[32m✓\x1b[0m ${name}`);
  } else {
    failed += 1;
    console.log(`  \x1b[31m✗\x1b[0m ${name}`);
    console.log((result.stderr || result.stdout || '').split('\n').map((l) => `      ${l}`).join('\n'));
  }
  fs.rmSync(dir, { recursive: true, force: true });
  return result;
}

const common = `
import fs from 'node:fs';
import assert from 'node:assert/strict';
const dir = process.env.SHIM_CASE_DIR;
`;

run('forced fallback publishes by copy (no hard link)', `${common}
import { link, stat } from 'node:fs/promises';
const src = dir + '/src.bin';
fs.writeFileSync(src, 'payload');
await link(src, dir + '/dst.bin');
assert.equal(fs.readFileSync(dir + '/dst.bin', 'utf8'), 'payload');
const s1 = await stat(src), s2 = await stat(dir + '/dst.bin');
assert.notEqual(s1.ino, s2.ino, 'fallback must copy, not hard-link');
`, { DSH_TERMUX_FORCE_LINK_FALLBACK: '1' });

run('fallback keeps EEXIST semantics', `${common}
import { link } from 'node:fs/promises';
fs.writeFileSync(dir + '/src.bin', 'payload');
fs.writeFileSync(dir + '/dst.bin', 'already here');
await assert.rejects(link(dir + '/src.bin', dir + '/dst.bin'), (e) => e.code === 'EEXIST');
assert.equal(fs.readFileSync(dir + '/dst.bin', 'utf8'), 'already here');
`, { DSH_TERMUX_FORCE_LINK_FALLBACK: '1' });

run('callback and sync link adapters keep working', `${common}
fs.writeFileSync(dir + '/src.bin', 'callback');
fs.link(dir + '/src.bin', dir + '/cb.bin', (err) => {
  assert.equal(err, null);
  fs.linkSync(dir + '/src.bin', dir + '/sync.bin');
  assert.equal(fs.readFileSync(dir + '/sync.bin', 'utf8'), 'callback');
});
`, { DSH_TERMUX_FORCE_LINK_FALLBACK: '1' });

run('real link is used when the platform allows it', `${common}
import { link, stat } from 'node:fs/promises';
fs.writeFileSync(dir + '/src.bin', 'native');
await link(dir + '/src.bin', dir + '/dst.bin');
const s1 = await stat(dir + '/src.bin'), s2 = await stat(dir + '/dst.bin');
assert.equal(s1.ino, s2.ino, 'native link must stay a hard link when available');
`);

run('open() adds no syscall on the happy path', `${common}
import { open } from 'node:fs/promises';
fs.writeFileSync(dir + '/a.txt', 'x');
// A real open must stay a real fd: probing before every open would double the
// syscalls on dsh's hottest read path.
const handle = await open(dir + '/a.txt', 'r');
assert.notEqual(handle.fd, -1);
await handle.close();
`);

run('a denied read-only open returns the opaque handle', `${common}
import { open } from 'node:fs/promises';
const handle = await open(dir, 'r');
assert.equal(handle.fd, -1, 'expected opaque handle under a deny prefix');
await handle.sync();
await handle.close();
`, { DSH_TERMUX_SHIM_DENY_PREFIXES: os.tmpdir() });

// The read-only `/` mount of a fresh Android boot answers open() but refuses
// fsync() with EINVAL, so dsh's ancestor-durability walk (and every attachment
// save) used to fail. A refused sync on a read-only handle must be a no-op.
run('a refused sync on a read-only handle becomes a no-op', `${common}
import { open } from 'node:fs/promises';
fs.writeFileSync(dir + '/durable.txt', 'x');
const handle = await open(dir + '/durable.txt', 'r');
await handle.sync();
await handle.datasync();
await handle.close();
`, { DSH_TERMUX_SHIM_FORCE_SYNC_EINVAL: '1' });

run('a refused sync on a write handle still throws', `${common}
import { open } from 'node:fs/promises';
const handle = await open(dir + '/write.txt', 'w');
await assert.rejects(handle.sync(), (e) => e.code === 'EINVAL');
await handle.close();
`, { DSH_TERMUX_SHIM_FORCE_SYNC_EINVAL: '1' });

run('file opens stay real', `${common}
import { open, writeFile } from 'node:fs/promises';
await writeFile(dir + '/f.txt', 'abc');
const handle = await open(dir + '/f.txt', 'r');
assert.notEqual(handle.fd, -1);
const buf = Buffer.alloc(3);
await handle.read(buf, 0, 3, 0);
await handle.close();
assert.equal(buf.toString(), 'abc');
`);

console.log(`\n${failed === 0 ? '\x1b[32m' : '\x1b[31m'}shim tests: ${passed} passed, ${failed} failed\x1b[0m`);
process.exit(failed === 0 ? 0 : 1);
