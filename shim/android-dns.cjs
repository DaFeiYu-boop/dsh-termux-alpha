'use strict';
/**
 * android-dns.cjs — DNS for a glibc Node running inside Termux.
 *
 * The problem this exists for, measured on a real device:
 *
 *   /etc/resolv.conf does not exist on Android   → glibc has no nameserver
 *   $PREFIX/etc/resolv.conf has 223.5.5.5        → but glibc never reads it
 *   dns.lookup("localhost")                      → EAI_AGAIN in 2 ms
 *   new dns.Resolver().setServers(["223.5.5.5"]) → answers in milliseconds
 *
 * So every hostname lookup a glibc binary makes fails instantly, which makes npm,
 * the model API and `dsh web` unusable — while `curl` (bionic, netd-backed) works
 * fine and makes the network *look* healthy.
 *
 * The fix is to resolve through c-ares against the servers Termux does record,
 * keeping `dns.lookup`'s public shape. One resolver per address family, because
 * glibc otherwise sends A and AAAA on the same socket: a network that drops
 * AAAA takes the A answer down with it.
 *
 * Falls back to the native lookup when no server can be determined, so a broken
 * config can never stop Node from starting.
 *
 * Test hooks:
 *   DSH_TERMUX_RESOLV_CONF=<path>   read servers from here
 *   DSH_TERMUX_DNS_DEBUG=1          log the chosen servers and each failure
 */

const dns = require('node:dns');
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const { syncBuiltinESMExports } = require('node:module');

const MARKER = Symbol.for('dsh.termux.android-dns');
if (globalThis[MARKER]) {
  module.exports = globalThis[MARKER];
  return;
}

const DEBUG = process.env.DSH_TERMUX_DNS_DEBUG === '1';
const PREFIX = process.env.PREFIX || '/data/data/com.termux/files/usr';
const RESOLV_CONF = process.env.DSH_TERMUX_RESOLV_CONF || path.join(PREFIX, 'etc/resolv.conf');
// Used only when the Termux file is unreadable or empty: AliDNS then DNSPod.
const FALLBACK_SERVERS = ['223.5.5.5', '119.29.29.29'];

function debug(...args) {
  if (DEBUG) process.stderr.write(`[android-dns] ${args.join(' ')}\n`);
}

function readServers() {
  for (const file of [RESOLV_CONF, '/etc/resolv.conf']) {
    let text;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    const servers = [];
    for (const line of text.split(/\r?\n/)) {
      const match = /^\s*nameserver\s+(\S+)/.exec(line.replace(/[#;].*$/, ''));
      if (match && net.isIP(match[1]) && !servers.includes(match[1])) servers.push(match[1]);
    }
    if (servers.length) {
      debug(`servers from ${file}: ${servers.join(', ')}`);
      return { servers, source: file };
    }
  }
  debug(`no nameserver found; falling back to ${FALLBACK_SERVERS.join(', ')}`);
  return { servers: FALLBACK_SERVERS, source: 'fallback' };
}

/** Hosts entries glibc would normally honour through nsswitch. */
function readHosts() {
  const map = new Map();
  let text;
  try {
    text = fs.readFileSync('/etc/hosts', 'utf8');
  } catch {
    text = '';
  }
  text += '\n127.0.0.1 localhost\n::1 localhost ip6-localhost ip6-loopback\n';
  for (const line of text.split(/\r?\n/)) {
    const [address, ...names] = line.replace(/#.*$/, '').trim().split(/\s+/);
    const family = net.isIP(address || '');
    if (!family) continue;
    for (const name of names) {
      const key = name.toLowerCase().replace(/\.$/, '');
      if (!map.has(key)) map.set(key, []);
      map.get(key).push({ address, family });
    }
  }
  return map;
}

/** True when the install-time probe recorded that this network's IPv6 path is unusable. */
function prefersIpv4() {
  const root = process.env.DSH_TERMUX_ROOT;
  if (!root) return false;
  try {
    return /^prefer_ipv4=1$/m.test(fs.readFileSync(path.join(root, 'net.conf'), 'utf8'));
  } catch {
    return false;
  }
}

const { servers, source } = readServers();
const ipv4Only = prefersIpv4();
const hosts = readHosts();

function makeResolver() {
  const resolver = new dns.Resolver({ timeout: 3000, tries: 2 });
  resolver.setServers(servers);
  return resolver;
}

const resolver4 = makeResolver();
const resolver6 = makeResolver();

function call(resolver, method, name) {
  return new Promise((resolve, reject) => {
    resolver[method](name, (err, addresses) => {
      if (err) reject(err);
      else resolve(addresses || []);
    });
  });
}

async function resolveName(name, family) {
  const entries = [];
  // A answers first: on a network whose IPv6 path stalls, an AAAA-first answer
  // costs the whole connect timeout before the working address is tried.
  if (family === 0 || family === 4) {
    const v4 = await call(resolver4, 'resolve4', name).catch((err) => {
      debug(`A ${name}: ${err.code}`);
      return [];
    });
    for (const address of v4) entries.push({ address, family: 4 });
  }
  if ((family === 0 && !ipv4Only) || family === 6) {
    const v6 = await call(resolver6, 'resolve6', name).catch((err) => {
      debug(`AAAA ${name}: ${err.code}`);
      return [];
    });
    for (const address of v6) entries.push({ address, family: 6 });
  }
  return entries;
}

function normalizeArgs(hostname, options, callback) {
  let opts = options;
  let cb = callback;
  if (typeof opts === 'function') {
    cb = opts;
    opts = {};
  }
  if (typeof opts === 'number') opts = { family: opts };
  if (!opts || typeof opts !== 'object') opts = {};
  return { hostname, opts, cb };
}

function notFound(hostname) {
  return Object.assign(new Error(`getaddrinfo ENOTFOUND ${hostname}`), {
    code: 'ENOTFOUND',
    errno: 'ENOTFOUND',
    syscall: 'getaddrinfo',
    hostname,
  });
}

async function lookupResult(hostname, opts) {
  const name = String(hostname);
  const family = opts.family === 4 || opts.family === 6 ? opts.family : 0;
  const all = opts.all === true;

  // An IP literal needs no resolution; c-ares would reject it.
  const literalFamily = net.isIP(name);
  if (literalFamily) {
    return all
      ? [{ address: name, family: literalFamily }]
      : { address: name, family: literalFamily };
  }

  const key = name.toLowerCase().replace(/\.$/, '');
  let entries = hosts.get(key);
  if (!entries) {
    if (family === 0 && !all) {
      // Prefer A, and do not pay for the AAAA round trip when A already answers:
      // on a network whose IPv6 path stalls, awaiting both costs seconds per lookup.
      entries = await resolveName(key, 4);
      if (!entries.length) entries = await resolveName(key, 6);
    } else {
      entries = await resolveName(key, 0);
    }
  }
  if (family !== 0) entries = entries.filter((entry) => entry.family === family);
  if (!entries.length) throw notFound(name);

  return all ? entries : entries[0];
}

function lookupAdapter(hostname, options, callback) {
  const { opts, cb } = normalizeArgs(hostname, options, callback);
  if (typeof cb !== 'function') {
    throw new TypeError('The "callback" argument must be of type function');
  }
  lookupResult(hostname, opts).then(
    (result) => {
      // net.Socket asks with `all: true` (Happy Eyeballs) and reads the array
      // from the second callback argument; the scalar form is (err, address, family).
      if (opts.all === true) process.nextTick(cb, null, result);
      else process.nextTick(cb, null, result.address, result.family);
    },
    (err) => process.nextTick(cb, err),
  );
}

async function lookupPromise(hostname, options) {
  const { opts } = normalizeArgs(hostname, options);
  return lookupResult(hostname, opts);
}

// A single resolver shared by the process is what c-ares' default channel would
// have been; expose ours so callers that need it can reach the same servers.
const origLookup = dns.lookup;

function install() {
  dns.lookup = lookupAdapter;
  dns.promises.lookup = lookupPromise;
  dns.__dshTermuxServers = servers;
  try {
    syncBuiltinESMExports();
  } catch (err) {
    debug(`syncBuiltinESMExports: ${err.message}`);
  }
  const state = { installed: true, servers, source, ipv4Only, nativeLookup: origLookup.name || 'lookup' };
  globalThis[MARKER] = state;
  debug(`installed ${JSON.stringify(state)}`);
  return state;
}

module.exports = install();
