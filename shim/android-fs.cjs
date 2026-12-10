'use strict';
/**
 * android-fs.cjs — Termux/Android filesystem adapters for dsh.
 *
 * Loaded before dsh with `node --require`. It adapts two Android kernel/SELinux
 * behaviours that every dsh release hits, WITHOUT editing dsh's bundled code:
 *
 *   1. link(2) is denied (EACCES/EPERM/ENOTSUP) inside app-private storage.
 *      dsh uses hard links as its atomic-publish primitive in a dozen places
 *      (session logs, sqlite archive, fs writes, attachments, LiveShare).
 *      Existing Termux ports patch each call site by hand and break whenever
 *      upstream reshapes the bundle. We interpose the fs API itself, so every
 *      call site — present and future — gets the same copy+rename fallback.
 *
 *   2. fsync of ancestor directories walks up to `/`, where the open may be
 *      refused (EACCES on `/data`) or the fsync itself fails (EINVAL on the
 *      read-only `/` mount of a fresh boot), so attachment saves throw. We
 *      answer refused read-only opens with an opaque handle, and downgrade a
 *      refused sync() on any read-only handle to a no-op. Durability is
 *      best-effort on Android; correctness of the published bytes is still
 *      verified by dsh's digests.
 *
 * Both adapters are no-ops when the real operation succeeds, so this file is
 * also safe on regular Linux (used by CI and by `install.sh --dev`).
 *
 * Test hooks (used by tests/shim.test.mjs):
 *   DSH_TERMUX_FORCE_LINK_FALLBACK=1  treat every link() as denied
 *   DSH_TERMUX_SHIM_FORCE_SYNC_EINVAL=1  treat every read-only sync() as refused
 *                                     with EINVAL, like the read-only `/` mount
 *   DSH_TERMUX_SHIM_DEBUG=1           log what was patched to stderr
 */

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { createRequire, syncBuiltinESMExports } = require('node:module');

const DEBUG = process.env.DSH_TERMUX_SHIM_DEBUG === '1';
const FORCE_LINK_FALLBACK = process.env.DSH_TERMUX_FORCE_LINK_FALLBACK === '1';
const FORCE_SYNC_EINVAL = process.env.DSH_TERMUX_SHIM_FORCE_SYNC_EINVAL === '1';
const MARKER = Symbol.for('dsh.termux.android-fs');

if (globalThis[MARKER]) {
  // Double --require (NODE_OPTIONS + launcher) must not stack wrappers.
  module.exports = globalThis[MARKER];
  return;
}

/** errno set that means "this filesystem refuses hard links for us". */
const LINK_DENIED = new Set([
  'EACCES', 'EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EXDEV', 'EMLINK', 'EROFS',
]);
const UNREADABLE = new Set(['EACCES', 'EPERM']);

/** errno set meaning "this filesystem refuses to make the entry durable". */
const SYNC_UNSUPPORTED = new Set(['EINVAL', 'ENOTSUP', 'EOPNOTSUPP', 'EPERM', 'EACCES', 'EROFS']);

/**
 * Test-only simulation of SELinux denial: any path under one of these prefixes
 * behaves as if the app uid may not read it (this is what `/data` looks like on
 * a real device). Empty in production.
 */
const DENY_PREFIXES = (process.env.DSH_TERMUX_SHIM_DENY_PREFIXES || '')
  .split(path.delimiter)
  .map((s) => s.trim())
  .filter(Boolean);

function isDeniedPath(target) {
  if (DENY_PREFIXES.length === 0 || typeof target !== 'string') return false;
  return DENY_PREFIXES.some((prefix) => target === prefix || target.startsWith(prefix + path.sep));
}

function debug(...args) {
  if (DEBUG) process.stderr.write(`[android-fs] ${args.join(' ')}\n`);
}

function errnoError(code, syscall, target, message) {
  const err = new Error(`${code}: ${message}, ${syscall} '${target}'`);
  err.code = code;
  err.errno = code === 'EEXIST' ? -17 : -13;
  err.syscall = syscall;
  err.path = target;
  return err;
}

function eexist(existing, target) {
  return errnoError('EEXIST', 'link', target, `file already exists, link '${existing}' -> '${target}'`);
}

function tempSibling(target) {
  return path.join(
    path.dirname(target),
    `.${path.basename(target)}.dshlink-${process.pid}-${crypto.randomBytes(6).toString('hex')}`,
  );
}

function isReadOnlyFlags(flags) {
  if (flags === undefined || flags === null) return true;
  if (typeof flags === 'string') return flags === 'r' || flags === 'rs' || flags === 'sr';
  const write = fs.constants.O_WRONLY | fs.constants.O_RDWR | fs.constants.O_APPEND
    | fs.constants.O_CREAT | fs.constants.O_TRUNC;
  return (flags & write) === 0;
}

// ---------------------------------------------------------------------------
// 1. link() fallback
// ---------------------------------------------------------------------------

const origLink = fsp.link.bind(fsp);
const origLinkSync = fs.linkSync.bind(fs);
const origLinkCb = fs.link.bind(fs);

function copyPublishSync(existing, target) {
  if (fs.existsSync(target)) throw eexist(existing, target);
  const tmp = tempSibling(target);
  try {
    fs.copyFileSync(existing, tmp);
    fs.renameSync(tmp, target);
  } catch (err) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* best effort */ }
    throw err;
  }
}

async function linkAsync(existing, target) {
  if (FORCE_LINK_FALLBACK || isDeniedPath(target) || isDeniedPath(existing)) {
    if (await fsp.lstat(target).catch(() => null)) throw eexist(existing, target);
    const tmp = tempSibling(target);
    try {
      await fsp.copyFile(existing, tmp);
      await fsp.rename(tmp, target);
    } catch (err) {
      await fsp.rm(tmp, { force: true }).catch(() => {});
      throw err;
    }
    return;
  }
  try {
    return await origLink(existing, target);
  } catch (err) {
    if (!LINK_DENIED.has(err && err.code)) throw err;
    debug(`link(${existing} -> ${target}) denied (${err.code}); publishing by copy+rename`);
    if (await fsp.lstat(target).catch(() => null)) throw eexist(existing, target);
    const tmp = tempSibling(target);
    try {
      await fsp.copyFile(existing, tmp);
      await fsp.rename(tmp, target);
    } catch (inner) {
      await fsp.rm(tmp, { force: true }).catch(() => {});
      throw inner;
    }
  }
}

function linkSyncAdapter(existing, target) {
  if (FORCE_LINK_FALLBACK || isDeniedPath(target) || isDeniedPath(existing)) {
    copyPublishSync(existing, target);
    return;
  }
  try {
    origLinkSync(existing, target);
  } catch (err) {
    if (!LINK_DENIED.has(err && err.code)) throw err;
    debug(`linkSync(${existing} -> ${target}) denied (${err.code}); publishing by copy+rename`);
    copyPublishSync(existing, target);
  }
}

function linkCallbackAdapter(existing, target, callback) {
  const cb = typeof callback === 'function' ? callback : () => {};
  linkAsync(existing, target).then(
    () => process.nextTick(cb, null),
    (err) => process.nextTick(cb, err),
  );
}

// ---------------------------------------------------------------------------
// 2. directory-open adapter (ancestor fsync walk)
// ---------------------------------------------------------------------------

function opaqueHandle(target) {
  const denied = () => errnoError('EACCES', 'open', target, 'permission denied');
  const noop = async () => {};
  return {
    get fd() { return -1; },
    sync: noop,
    datasync: noop,
    close: noop,
    async stat() { throw denied(); },
    async read() { throw denied(); },
    async write() { throw denied(); },
    async readFile() { throw denied(); },
    async writeFile() { throw denied(); },
    async truncate() { throw denied(); },
    async chmod() { throw denied(); },
    async utimes() { throw denied(); },
  };
}

const origOpen = fsp.open.bind(fsp);

const TOLERANT_SYNC = Symbol.for('dsh.termux.tolerant-sync');

/**
 * Downgrade a refused fsync of a read-only handle to a no-op. dsh proves
 * durability by syncing every ancestor directory up to `/`; on Android that
 * final sync fails (EINVAL on the read-only root mount) even though the bytes
 * were published and are digest-verified, so the refusal must not fail the
 * save. Write handles keep their strict fsync.
 */
function tolerateSync(handle, target) {
  if (handle === null || typeof handle !== 'object' || handle[TOLERANT_SYNC] === true) return handle;
  for (const name of ['sync', 'datasync']) {
    const original = handle[name];
    if (typeof original !== 'function') continue;
    handle[name] = async function tolerantSync(...args) {
      try {
        if (FORCE_SYNC_EINVAL) throw errnoError('EINVAL', name, target, 'invalid argument');
        return await original.apply(handle, args);
      } catch (err) {
        if (!SYNC_UNSUPPORTED.has(err && err.code)) throw err;
        debug(`${name}(${target}) ${err.code}; treating as durable`);
        return undefined;
      }
    };
  }
  try {
    Object.defineProperty(handle, TOLERANT_SYNC, { value: true });
  } catch (err) {
    debug(`tolerateSync(${target}) not markable: ${(err && err.message) || err}`);
  }
  return handle;
}

/** Test hook: make a handle's sync refuse with EINVAL, as the `/` mount does. */
function refuseSync(handle, target) {
  const MARK = Symbol.for('dsh.termux.refused-sync');
  if (handle === null || typeof handle !== 'object' || handle[MARK] === true) return handle;
  for (const name of ['sync', 'datasync']) {
    if (typeof handle[name] !== 'function') continue;
    handle[name] = async () => { throw errnoError('EINVAL', name, target, 'invalid argument'); };
  }
  try {
    Object.defineProperty(handle, MARK, { value: true });
  } catch (err) {
    debug(`refuseSync(${target}) not markable: ${(err && err.message) || err}`);
  }
  return handle;
}

async function openAdapter(target, flags, mode) {
  // A deny-listed path is the SELinux stand-in used by the integration tests;
  // in production the list is empty and this is a length check.
  if (typeof target === 'string' && isReadOnlyFlags(flags) && isDeniedPath(target)) {
    debug(`open(${target}) denied by policy; returning opaque handle`);
    return opaqueHandle(target);
  }
  // Happy path first: no probe, no extra syscall. Android only differs when the
  // real open is refused — a directory we may not fsync, or an ancestor such as
  // `/data` the app uid cannot reach at all (EACCES/EPERM).
  try {
    const handle = await origOpen(target, flags, mode);
    // The root mount answers a read-only open but refuses its fsync, so the
    // tolerance has to live on the handle, not on the open error.
    if (isReadOnlyFlags(flags)) return tolerateSync(handle, target);
    // Test hook: prove a write handle keeps the strict fsync (tolerance must
    // never mask a real durability failure on data files).
    return FORCE_SYNC_EINVAL ? refuseSync(handle, target) : handle;
  } catch (err) {
    const code = err && err.code;
    if (!isReadOnlyFlags(flags) || typeof target !== 'string') throw err;
    if (code !== 'EISDIR' && !UNREADABLE.has(code)) throw err;
    if (code === 'EISDIR' && !isDeniedPath(target)) {
      debug(`open(${target}) is a directory; returning opaque handle`);
      return opaqueHandle(target);
    }
    if (code === 'EISDIR' || UNREADABLE.has(code)) {
      debug(`open(${target}) ${code}; returning opaque handle`);
      return opaqueHandle(target);
    }
    throw err;
  }
}

// ---------------------------------------------------------------------------
// 3. node-pty `/bin/bash` default (interactive terminal panel)
// ---------------------------------------------------------------------------

const DEFAULT_BASH = '/bin/bash';

function patchNodePty(dshRoot) {
  if (!dshRoot) return false;
  let pty;
  try {
    const req = createRequire(path.join(dshRoot, '__dsh_termux__.cjs'));
    pty = req('node-pty');
  } catch (err) {
    debug(`node-pty not loadable: ${(err && err.message) || err}`);
    return false;
  }
  if (!pty || typeof pty.spawn !== 'function') return false;
  if (pty.spawn[MARKER]) return true;
  const origSpawn = pty.spawn.bind(pty);
  const wrapped = function spawn(file, args, options) {
    if (file === DEFAULT_BASH && !fs.existsSync(DEFAULT_BASH)) {
      file = process.env.DSH_TERMUX_BASH || 'bash';
    }
    return origSpawn(file, args, options);
  };
  wrapped[MARKER] = true;
  pty.spawn = wrapped;
  debug('patched node-pty spawn (/bin/bash -> bash)');
  return true;
}

// ---------------------------------------------------------------------------
// install
// ---------------------------------------------------------------------------

function install() {
  fsp.link = linkAsync;
  fs.link = linkCallbackAdapter;
  fs.linkSync = linkSyncAdapter;
  fsp.open = openAdapter;
  // Keep ESM named imports (`import { link, open } from 'node:fs/promises'`)
  // pointing at the adapters even when a facade was built before we patched.
  try { syncBuiltinESMExports(); } catch (err) { debug(`syncBuiltinESMExports: ${err.message}`); }

  const ptyPatched = patchNodePty(process.env.DSH_TERMUX_DSH_ROOT);
  const state = {
    linkFallback: true,
    directoryOpen: true,
    nodePty: ptyPatched,
    forced: FORCE_LINK_FALLBACK,
  };
  globalThis[MARKER] = state;
  debug(`installed ${JSON.stringify(state)}`);
  return state;
}

module.exports = install();
