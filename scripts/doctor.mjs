#!/usr/bin/env node
/**
 * doctor.mjs — verify that this Termux runtime can actually run dsh.
 *
 * The interesting checks are the ones that history says break silently:
 *   - the shim is loaded and its adapters are live (a launcher regression would
 *     otherwise only surface when a session log fails to publish),
 *   - `dsh web` reaches its token URL (catches a broken native module at boot),
 *   - the URL answers the way a browser needs it to (catches auth regressions),
 *   - a real bash child starts (catches a missing shell on the device).
 */

import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import dns from 'node:dns';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';

const ROOT = process.env.DSH_TERMUX_ROOT;
const QUIET = process.argv.includes('--quiet');
const QUICK = process.argv.includes('--quick');
const ONLY = process.argv.find((a) => a.startsWith('--only='))?.slice(7);

if (!ROOT) {
  console.error('doctor: DSH_TERMUX_ROOT is not set');
  process.exit(2);
}
const NODE = path.join(ROOT, 'node/bin/node');
const SHIM = path.join(ROOT, 'shim/android-fs.cjs');
const CUR = (() => {
  try { return fs.readlinkSync(path.join(ROOT, 'current')); } catch { return null; }
})();
const DSH_BIN = CUR ? path.join(CUR, 'node_modules/@deepseek-ai/dsh/lib/bin.js') : null;
if (CUR) process.env.DSH_TERMUX_DSH_ROOT ||= path.join(CUR, 'node_modules');

const results = [];
function record(name, ok, detail = '', critical = true) {
  results.push({ name, ok, detail, critical });
  if (!QUIET) {
    const mark = ok ? '\x1b[32m✓\x1b[0m' : critical ? '\x1b[31m✗\x1b[0m' : '\x1b[33m!\x1b[0m';
    console.log(`  ${mark} ${name}${detail ? ` — ${detail}` : ''}`);
  }
  return ok;
}

function skip(name) {
  results.push({ name, ok: true, detail: 'skipped', critical: false });
}

// --- 1. node + package ------------------------------------------------------
const nodeVersion = process.versions.node;
const majorOk = Number(nodeVersion.split('.')[0]) >= 24;
const engineOk = compare(nodeVersion, '24.22.3') >= 0;
record('node runtime', majorOk,
  `v${nodeVersion} (glibc)${engineOk ? '' : ', below declared engines ^24.22.3'}`, majorOk);

const dshVersion = CUR ? path.basename(CUR) : null;
record('dsh version selected', Boolean(dshVersion && DSH_BIN && fs.existsSync(DSH_BIN)), dshVersion ?? 'none');

// --- 2. shim ----------------------------------------------------------------
let shimState = null;
try {
  const shim = createRequire(import.meta.url)(SHIM);
  shimState = shim;
} catch (err) {
  record('shim loads', false, err.message);
}
if (shimState) {
  record('shim loads', true, JSON.stringify(shimState));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-doctor-'));
  try {
    // link() keeps its semantics on a normal filesystem.
    fs.writeFileSync(path.join(dir, 'src'), 'x');
    const linked = path.join(dir, 'dst');
    await fs.promises.link(path.join(dir, 'src'), linked);
    record('link adapter', fs.readFileSync(linked, 'utf8') === 'x', 'link() semantics preserved');

    // The directory adapter only engages where a real open is refused, so it can
    // only be observed under a simulated denial (the SELinux stand-in). Probe it
    // in a child process, exactly the way the shim runs in production.
    const probe = spawnSync(NODE, ['--require', SHIM, '-e', `
      (async () => {
        const { open } = require('node:fs/promises');
        const handle = await open(process.argv[1], 'r');
        await handle.sync();
        await handle.close();
        process.stdout.write(handle.fd === -1 ? 'opaque' : 'real');
      })().catch((e) => { console.error(e.message); process.exit(1); });
    `, dir], { encoding: 'utf8', env: { ...process.env, DSH_TERMUX_SHIM_DENY_PREFIXES: dir } });
    const verdict = (probe.stdout || '').trim();
    record('directory-open adapter', verdict === 'opaque',
      verdict === 'opaque' ? 'opaque handle under simulated denial' : (verdict || probe.stderr || 'inactive'));
  } catch (err) {
    record('filesystem adapters', false, err.message);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// --- 3. shell ---------------------------------------------------------------
async function checkShell() {
  const shell = process.env.DSH_TERMUX_BASH || 'bash';
  const ok = await new Promise((resolve) => {
    const child = spawn(shell, ['-c', 'echo dsh-ok'], { stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.on('error', () => resolve(false));
    child.on('exit', (code) => resolve(code === 0 && out.includes('dsh-ok')));
  });
  record('shell tool dependency', ok, shell);
}

// --- 4. web boot ------------------------------------------------------------
async function checkWeb() {
  if (!DSH_BIN) return skip('dsh web boots');
  const env = { ...process.env, DSH_NO_OPEN: '1' };
  const child = spawn(NODE, ['--require', SHIM, DSH_BIN, 'web', '--port', '0', '--no-open'], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  let err = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { err += d; });

  const url = await waitFor(() => out.match(/https?:\/\/[^\s]+\?token=[A-Za-z0-9_-]+/)?.[0], 90_000, () => child.exitCode !== null);
  if (!url) {
    child.kill('SIGKILL');
    record('dsh web boots', false, firstLine(err) || 'no token URL printed');
    return;
  }
  record('dsh web boots', true, new URL(url).host);

  try {
    const first = await fetch(url, {
      redirect: 'manual',
      headers: { 'sec-fetch-site': 'same-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' },
    });
    const cookie = (first.headers.get('set-cookie') || '').split(';')[0];
    record('browser handoff accepted', first.status === 303 || first.status === 200, `HTTP ${first.status}`);

    // The 303 points at "/" without the token. That hop — and every refresh —
    // is judged by Sec-Fetch-Site, which is why the relay page exists: it turns
    // the browser's cross-site navigation into a same-site one.
    const target = new URL(url);
    target.search = '';
    const follow = await fetch(target, {
      redirect: 'manual',
      headers: { cookie, 'sec-fetch-site': 'same-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' },
    });
    record('app loads after the 303 (same-site)', follow.status === 200, `HTTP ${follow.status}`);

    const crossSite = await fetch(target, {
      redirect: 'manual',
      headers: { cookie, 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' },
    });
    record('cross-site follow is fenced (relay still needed)', crossSite.status === 403, `HTTP ${crossSite.status}`, false);
  } finally {
    child.kill('SIGTERM');
    setTimeout(() => child.kill('SIGKILL'), 3000).unref();
  }
}

// --- 5. ripgrep (agent search tools) ---------------------------------------
function checkRipgrep() {
  const candidates = [
    path.join(process.env.PREFIX || '', 'bin/rg'),
    '/data/data/com.termux/files/usr/bin/rg',
    '/usr/bin/rg',
  ].filter((p) => p && fs.existsSync(p));
  const platformPkg = `@vscode/ripgrep-${process.platform}-${process.arch}`;
  const inTree = CUR ? path.join(CUR, 'node_modules', platformPkg, 'bin', process.platform === 'win32' ? 'rg.exe' : 'rg') : null;
  const ok = candidates.length > 0 || (inTree && fs.existsSync(inTree));
  record('ripgrep present', ok, candidates[0] || (inTree && fs.existsSync(inTree) ? inTree : 'missing'), false);
}

// --- run --------------------------------------------------------------------
if (!ONLY || ONLY === 'fs') {
  // shim + fs checks already ran above
}
if (!ONLY || ONLY === 'shell') await checkShell();
if (!ONLY || ONLY === 'dns') await checkDns();
if (!QUICK && (!ONLY || ONLY === 'web')) await checkWeb();
if (!ONLY || ONLY === 'rg') checkRipgrep();

// --- 5b. DNS (glibc has no /etc/resolv.conf on Android) ---------------------
async function checkDns() {
  try {
    const started = Date.now();
    const result = await dns.promises.lookup('registry.npmmirror.com');
    record('DNS resolves in-process', Boolean(result && result.address),
      `${result.address} in ${Date.now() - started} ms`, true);
  } catch (err) {
    record('DNS resolves in-process', false,
      `${err.code || err.message} — glibc has no /etc/resolv.conf; is the DNS shim loaded?`);
  }
}

// --- 6. network family -----------------------------------------------------
function checkNetwork() {
  const conf = path.join(ROOT, 'net.conf');
  let text = '';
  try { text = fs.readFileSync(conf, 'utf8'); } catch { /* absent */ }
  const prefer = /^prefer_ipv4=1$/m.test(text);
  const kbs = (text.match(/^ipv6_kbs=(\d+)$/m) || [])[1];
  record('network family', true,
    prefer ? `preferring IPv4 (IPv6 ${kbs ?? '?'} KB/s) — run: dsh-t net` : 'IPv6 usable, no override',
    false);
}
if (!ONLY || ONLY === 'net') checkNetwork();

const failed = results.filter((r) => !r.ok && r.critical);
console.log();
if (failed.length) {
  console.log(`\x1b[31mdoctor: ${failed.length} critical check(s) failed\x1b[0m`);
  for (const f of failed) console.log(`  - ${f.name}: ${f.detail}`);
  process.exit(1);
}
console.log('\x1b[32mdoctor: all checks passed\x1b[0m');

// --- helpers ----------------------------------------------------------------
function firstLine(text) {
  return String(text || '').split('\n').find((l) => l.trim()) || '';
}
function waitFor(probe, timeoutMs, aborted) {
  return new Promise((resolve) => {
    const started = Date.now();
    const timer = setInterval(() => {
      const value = probe();
      if (value) { clearInterval(timer); resolve(value); return; }
      if (aborted?.() || Date.now() - started > timeoutMs) { clearInterval(timer); resolve(null); }
    }, 250);
    timer.unref?.();
  });
}
function compare(a, b) {
  const pa = a.split(/[.-]/).map((x) => Number(x) || 0);
  const pb = b.split(/[.-]/).map((x) => Number(x) || 0);
  for (let i = 0; i < 3; i += 1) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0) ? 1 : -1;
  }
  return 0;
}
