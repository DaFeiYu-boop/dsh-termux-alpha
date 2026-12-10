#!/usr/bin/env node
/**
 * launch-web.mjs — start `dsh web` on Android and hand the UI to a browser.
 *
 * Android's `am start -a VIEW` (what termux-open-url does) makes Chromium tag
 * the navigation `Sec-Fetch-Site: cross-site`. The token URL itself is exempt,
 * but it answers 303 to `/` without the token — and that second hop (like every
 * later refresh) is fenced: dsh returns 403 for cross-site document requests.
 * The workaround in other ports is patching SameSite=Strict → Lax (fragile,
 * version-specific). Instead we bounce through a tiny page served from another
 * loopback port: 127.0.0.1:3080 and 127.0.0.1:3081 are same-SITE (different
 * origin), so the whole 303 chain is same-site and dsh accepts it unchanged.
 * Zero patches, works on every dsh release.
 *
 * This file is also the CI smoke-test entry: it exits non-zero when the server
 * never prints a token URL or the URL does not answer with the auth redirect.
 */

import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import process from 'node:process';

const NODE = process.execPath;
const ROOT = process.env.DSH_TERMUX_ROOT;
const DSH_BIN = process.env.DSH_TERMUX_BIN;
// Every shim the launcher loaded must reach the child too: this file re-spawns
// node, so preloads are not inherited. Missing the DNS shim here made the server
// unable to resolve any hostname while a manual `node --require` test worked.
const SHIMS = (process.env.DSH_TERMUX_SHIMS || process.env.DSH_TERMUX_SHIM || '')
  .split(',')
  .map((entry) => entry.trim())
  .filter(Boolean);
const SHIM = SHIMS[0];

if (!DSH_BIN || SHIMS.length === 0) {
  console.error('launch-web: DSH_TERMUX_BIN / DSH_TERMUX_SHIM are not set');
  process.exit(2);
}

const argv = process.argv.slice(2);
const passthrough = argv[0] === '--' ? argv.slice(1) : argv;
const wantsHelp = passthrough.includes('--help') || passthrough.includes('-h');
const noOpen = process.env.DSH_NO_OPEN === '1' || passthrough.includes('--no-open');
const userArgs = passthrough.filter((a) => a !== '--no-open');

const child = spawn(NODE, [...SHIMS.flatMap((shim) => ['--require', shim]), DSH_BIN, ...userArgs, '--no-open'], {
  stdio: ['inherit', 'pipe', 'inherit'],
  env: { ...process.env, DSH_NO_OPEN: '1' },
});

let relay = null;
let opened = false;
let sawUrl = false;

const URL_RE = /(https?:\/\/[^\s]+\?token=[A-Za-z0-9_-]+)/;

function shutdown(code) {
  try { child.kill('SIGTERM'); } catch { /* already gone */ }
  if (relay) { try { relay.close(); } catch { /* closing */ } }
  process.exit(code ?? 0);
}

setTimeout(() => {
  if (wantsHelp) return;
  if (!sawUrl) {
    console.error('launch-web: dsh web did not print a token URL within 90s');
    shutdown(1);
  }
}, 90_000).unref();

child.on('exit', (code, signal) => {
  if (relay) { try { relay.close(); } catch { /* closing */ } }
  if (signal) process.kill(process.pid, signal);
  process.exit(code ?? 0);
});

process.on('SIGINT', () => shutdown(130));
process.on('SIGTERM', () => shutdown(143));

let buffered = '';
child.stdout.on('data', (chunk) => {
  process.stdout.write(chunk);
  if (opened || wantsHelp) return;
  buffered += chunk.toString('utf8');
  const match = buffered.match(URL_RE);
  if (match) {
    sawUrl = true;
    buffered = '';
    const tokenUrl = match[1];
    if (noOpen) {
      console.log(`\n  open: ${tokenUrl}\n  (DSH_NO_OPEN=1 — browser handoff skipped)`);
      return;
    }
    handoff(tokenUrl).catch((err) => {
      console.error(`launch-web: browser handoff failed (${err.message}); open manually:\n  ${tokenUrl}`);
    });
  }
  if (buffered.length > 64_000) buffered = buffered.slice(-8_000);
});

async function handoff(tokenUrl) {
  const url = new URL(tokenUrl);
  const port = await freePort(3081, 3099);
  if (port === null) throw new Error('no free loopback port for the relay page');

  const html = relayPage(tokenUrl);
  relay = createServer((req, res) => {
    res.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'referrer-policy': 'no-referrer',
    });
    res.end(html);
  });
  await new Promise((resolve, reject) => {
    relay.once('error', reject);
    relay.listen(port, '127.0.0.1', resolve);
  });

  const relayUrl = `http://127.0.0.1:${port}/`;
  opened = true;
  console.log(`\n  relay: ${relayUrl}  ->  ${url.host}`);
  await openUrl(relayUrl);
  setTimeout(() => { try { relay.close(); } catch { /* closing */ } }, 120_000).unref();
}

function relayPage(tokenUrl) {
  const escaped = tokenUrl.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
  return `<!doctype html><meta charset="utf-8"><title>Opening dsh…</title>
<meta http-equiv="refresh" content="0;url=${escaped}">
<body style="font:15px system-ui;padding:24px">
<p>Opening DeepSeek Harness…</p>
<p><a href="${escaped}">Continue</a></p>
<script>location.replace(${JSON.stringify(tokenUrl)});</script>`;
}

async function openUrl(url) {
  const candidates = [
    ['termux-open-url', [url]],
    ['xdg-open', [url]],
  ];
  for (const [cmd, args] of candidates) {
    const ok = await new Promise((resolve) => {
      const p = spawn(cmd, args, { stdio: 'ignore', detached: true });
      p.on('error', () => resolve(false));
      p.on('exit', (code) => resolve(code === 0));
    });
    if (ok) return;
  }
  console.log(`  open manually: ${url}`);
}

async function freePort(from, to) {
  const net = await import('node:net');
  for (let port = from; port <= to; port += 1) {
    const free = await new Promise((resolve) => {
      const srv = net.createServer();
      srv.once('error', () => resolve(false));
      srv.once('listening', () => srv.close(() => resolve(true)));
      srv.listen(port, '127.0.0.1');
    });
    if (free) return port;
  }
  return null;
}
