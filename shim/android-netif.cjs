'use strict';
// Android: untrusted apps cannot use netlink RTM_GETLINK, so libuv's
// uv_interface_addresses() fails with EACCES ("Unknown system error 13") and
// Node's os.networkInterfaces() throws. werift (the plugin's JS WebRTC stack)
// calls it to build host candidates, so without this the whole WebRTC path
// fails and every session falls back to Relay.
//
// We keep the real call when it works (e.g. root), and otherwise synthesise a
// minimal list from the egress address obtained with a UDP connect probe.
// Set DSH_NETIF_ADDRESS to force an address, DSH_NETIF_PROBE to change target.

const os = require('node:os');
const dgram = require('node:dgram');

const realNetworkInterfaces = os.networkInterfaces;
const probeTarget = process.env.DSH_NETIF_PROBE || '223.5.5.5';
const state = { ipv4: null };

function probe() {
  let socket;
  try {
    socket = dgram.createSocket('udp4');
  } catch {
    return;
  }
  const done = () => {
    try { socket.close(); } catch { /* already closed */ }
  };
  const timer = setTimeout(done, 1200);
  timer.unref?.();
  socket.once('error', () => { clearTimeout(timer); done(); });
  socket.connect(53, probeTarget, () => {
    clearTimeout(timer);
    try {
      const address = socket.address().address;
      if (address && address !== '0.0.0.0') state.ipv4 = address;
    } catch { /* keep null */ }
    done();
  });
}

function synthesized() {
  const address = process.env.DSH_NETIF_ADDRESS || state.ipv4;
  const interfaces = {
    lo: [{
      address: '127.0.0.1',
      netmask: '255.0.0.0',
      family: 'IPv4',
      mac: '00:00:00:00:00:00',
      internal: true,
      cidr: '127.0.0.1/8',
    }],
  };
  if (address) {
    interfaces.wlan0 = [{
      address,
      netmask: '255.255.255.0',
      family: 'IPv4',
      mac: '02:00:00:00:00:00',
      internal: false,
      cidr: `${address}/24`,
    }];
  }
  return interfaces;
}

function patched() {
  try {
    const real = realNetworkInterfaces.call(os);
    if (real && Object.keys(real).length > 0) return real;
  } catch { /* fall through to the synthesized list */ }
  return synthesized();
}

os.networkInterfaces = patched;
probe();
