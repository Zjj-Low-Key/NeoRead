import { spawn } from 'node:child_process';
import { createServer } from 'node:https';
import { networkInterfaces } from 'node:os';
import { isLAN } from './bridge.mjs';

const port = 18431;
const ipv4 = address => address.split('.').reduce((value, octet) => (value << 8) | Number(octet), 0);

export function sameNetwork(link, remote) {
  return isLAN(link.address) && isLAN(remote) && ipv4(link.netmask) !== 0 &&
    ((ipv4(remote) ^ ipv4(link.address)) & ipv4(link.netmask)) === 0;
}

// A separate listener exposes only the paired offline API, never pairing or chat.
// The DNS-SD name is a discovery hint. The tablet authenticates the TLS leaf.
export function localNetwork(identity, fingerprint, bridge) {
  const listeners = new Map();
  function open(link) {
    const host = link.address;
    const server = createServer({ ...identity, minVersion: 'TLSv1.2', headersTimeout: 10000,
      requestTimeout: 20000, keepAliveTimeout: 30000 }, (req,res) => {
      if (!sameNetwork(link, req.socket.remoteAddress) || req.socket.localAddress !== host) return res.destroy();
      void bridge.handleLocal(req,res,`${host}:${port}`);
    });
    server.maxConnections = 32;
    server.setTimeout(85000, socket => socket.destroy());
    let announcement;
    function close() {
      if (listeners.get(host)?.server !== server) return;
      listeners.delete(host);
      announcement?.kill();
      server.close();
      server.closeAllConnections();
    }
    listeners.set(host,{ server, mask:link.netmask, close });
    server.once('error',close);
    server.listen(port,host,()=>{
      if (!server.listening) return;
      announcement = spawn('/usr/bin/dns-sd', ['-R',`NeoRead-${fingerprint.slice(0,16)}-${host}`,
        '_neoread._tcp','local.',String(port)],{stdio:'ignore'});
      announcement.once('error',close);
      announcement.once('exit',close);
    });
  }
  function refresh() {
    const desired = new Map();
    if (bridge.devices().some(([,device]) => device.offline)) {
      let interfaces;
      try { interfaces = networkInterfaces(); } catch { return; }
      for (const [name,links] of Object.entries(interfaces)) {
        if (!/^en\d+$/.test(name)) continue;
        for (const link of links) if (!link.internal && link.family==='IPv4' && isLAN(link.address)) desired.set(link.address,link);
      }
    }
    for (const [host,item] of listeners) if (desired.get(host)?.netmask !== item.mask) item.close();
    for (const [host,link] of desired) if (!listeners.has(host)) open(link);
  }
  return { refresh, close() { for (const entry of listeners.values()) entry.close(); } };
}
