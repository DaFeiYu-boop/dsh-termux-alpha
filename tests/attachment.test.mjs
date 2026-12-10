#!/usr/bin/env node
/**
 * attachment.test.mjs — exercise dsh's REAL attachment publish path through the
 * shim. This is the path that historically needed two separate source patches
 * (link() EACCES in publishStagedObject, and the ancestor fsync walk up to
 * `/data`). Both are simulated here with DSH_TERMUX_SHIM_DENY_PREFIXES, which
 * makes the attachment home behave like app-private storage on Android.
 *
 * Usage (after install.sh):
 *   DSH_TERMUX_DSH_ROOT=~/.local/share/dsh-termux-alpha/current/node_modules \
 *   DSH_TERMUX_SHIM_DENY_PREFIXES=$TMP \
 *   node --require .../shim/android-fs.cjs tests/attachment.test.mjs
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';

const root = process.env.DSH_TERMUX_DSH_ROOT;
if (!root) {
  console.error('attachment.test: DSH_TERMUX_DSH_ROOT is not set');
  process.exit(2);
}
if (!globalThis[Symbol.for('dsh.termux.android-fs')]) {
  console.error('attachment.test: shim not preloaded (use node --require shim/android-fs.cjs)');
  process.exit(2);
}

const mod = path.join(root, '@deepseek-ai/dsh-attachment-local/lib/index.js');
const { saveImageFile, readImageFile } = await import(mod);

// 1x1 transparent PNG
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-attach-'));
const attachRoot = path.join(home, 'attachments', 'v1');

const limits = {
  maxImageBytes: 50 * 1024 * 1024,
  maxMessageImageBytes: 200 * 1024 * 1024,
  maxImagePixels: 64e6,
  maxImageDimension: 65535,
  mediaTypes: ['image/png', 'image/jpeg', 'image/webp', 'image/gif'],
};
const policy = { maxPixels: 4 * 1024 * 1024, maxDimension: 8192, maxBytes: 4 * 1024 * 1024 };

let failed = 0;
function check(name, ok, detail = '') {
  if (ok) console.log(`  \x1b[32m✓\x1b[0m ${name}`);
  else { failed += 1; console.log(`  \x1b[31m✗\x1b[0m ${name}${detail ? ` — ${detail}` : ''}`); }
}

try {
  const ref = await saveImageFile(
    attachRoot,
    { data: new Uint8Array(png), mediaType: 'image/png' },
    limits,
    policy,
  );
  check('publish under simulated link denial', Boolean(ref && ref.attachmentId), JSON.stringify(ref || {}));

  const stored = await readImageFile(attachRoot, ref);
  check('read back verifies digest', stored.ref.attachmentId === ref.attachmentId && stored.data.length === ref.bytes);

  const dedupe = await saveImageFile(
    attachRoot,
    { data: new Uint8Array(png), mediaType: 'image/png' },
    limits,
    policy,
  );
  check('dedupe (EEXIST path) keeps one object', dedupe.attachmentId === ref.attachmentId);
} finally {
  fs.rmSync(home, { recursive: true, force: true });
}

console.log(`\n${failed === 0 ? '\x1b[32m' : '\x1b[31m'}attachment path: ${failed === 0 ? 'ok' : `${failed} failed`}\x1b[0m`);
process.exit(failed === 0 ? 0 : 1);
