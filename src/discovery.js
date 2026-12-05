const dns = require('node:dns').promises;
const https = require('node:https');
const net = require('node:net');
const os = require('node:os');

const CANDIDATE_HOSTNAMES = [
  'glkvm',
  'glkvm.local',
  'glkvm.lan',
  'glkvm.home',
  'glkvm.fritz.box',
  'comet',
  'comet.local',
];

function isPrivateIpv4(ip) {
  if (typeof ip !== 'string') return false;
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return false;
  }
  if (parts[0] === 10) return true;
  if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
  if (parts[0] === 192 && parts[1] === 168) return true;
  return false;
}

function getPrivateIpv4Subnets(interfaces = os.networkInterfaces()) {
  const prefixes = new Set();
  for (const [name, addrs] of Object.entries(interfaces || {})) {
    if (/^(lo|docker|br-|veth|virbr|tailscale|wg|tun|tap)/i.test(name)) continue;
    for (const addr of addrs || []) {
      if (addr.family !== 'IPv4' || addr.internal) continue;
      if (!isPrivateIpv4(addr.address)) continue;
      const octets = addr.address.split('.');
      prefixes.add(`${octets[0]}.${octets[1]}.${octets[2]}`);
    }
  }
  return [...prefixes];
}

function isGlkvmHtml(html) {
  if (typeof html !== 'string') return false;
  return (
    /<title>\s*GLKVM\s*<\/title>/i.test(html) ||
    html.includes('gl-kvm-tab-name-key')
  );
}

function checkTcpPort(ip, port, timeoutMs = 450) {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    let settled = false;
    const done = (open) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(open);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
    socket.connect(port, ip);
  });
}

function probeGlkvmHttps(host, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const req = https.request(
      {
        hostname: host,
        port: 443,
        path: '/',
        method: 'GET',
        rejectUnauthorized: false,
        timeout: timeoutMs,
      },
      (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          resolve(false);
          return;
        }
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          if (body.length < 4096) body += chunk;
        });
        res.on('end', () => resolve(isGlkvmHtml(body)));
      }
    );
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
    req.on('error', () => resolve(false));
    req.end();
  });
}

async function resolveWithTimeout(hostname, timeoutMs = 1200) {
  return Promise.race([
    dns.lookup(hostname, { family: 4 }).then((r) => r.address).catch(() => null),
    new Promise((resolve) => setTimeout(() => resolve(null), timeoutMs)),
  ]);
}

async function reverseLookupSafe(ip, timeoutMs = 800) {
  return Promise.race([
    dns.reverse(ip).then((names) => names[0] || '').catch(() => ''),
    new Promise((resolve) => setTimeout(() => resolve(''), timeoutMs)),
  ]);
}

async function mapConcurrent(items, limit, worker) {
  const results = [];
  let idx = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (idx < items.length) {
      const current = items[idx++];
      results.push(await worker(current));
    }
  });
  await Promise.all(runners);
  return results;
}

function dedupeDevices(devices) {
  const byIp = new Map();
  for (const dev of devices) {
    if (!dev || !dev.ip) continue;
    const existing = byIp.get(dev.ip);
    if (!existing || (!existing.hostname && dev.hostname)) {
      byIp.set(dev.ip, dev);
    }
  }
  return [...byIp.values()].sort((a, b) => a.ip.localeCompare(b.ip));
}

async function discoverGlkvmDevices({ scanSubnet = false } = {}) {
  const candidateIps = new Map(); // ip -> hostname

  // 1. Fast DNS / router-domain probe for standard GLKVM hostnames.
  await Promise.all(
    CANDIDATE_HOSTNAMES.map(async (hostname) => {
      const ip = await resolveWithTimeout(hostname);
      if (ip && isPrivateIpv4(ip) && !candidateIps.has(ip)) {
        candidateIps.set(ip, hostname);
      }
    })
  );

  // 2. Optional /24 LAN scan on port 443 when explicitly triggered by the user.
  if (scanSubnet) {
    const subnets = getPrivateIpv4Subnets().slice(0, 2);
    const ips = [];
    for (const prefix of subnets) {
      for (let last = 1; last <= 254; last++) {
        const ip = `${prefix}.${last}`;
        if (!candidateIps.has(ip)) ips.push(ip);
      }
    }
    await mapConcurrent(ips, 36, async (ip) => {
      if (await checkTcpPort(ip, 443, 450)) {
        candidateIps.set(ip, '');
      }
    });
  }

  // 3. Verify each candidate actually serves the GLKVM web interface.
  const verified = [];
  await mapConcurrent([...candidateIps.entries()], 8, async ([ip, hintHost]) => {
    const ok = await probeGlkvmHttps(ip, 1500);
    if (!ok) return;
    const rev = await reverseLookupSafe(ip);
    const hostname = rev || hintHost || '';
    verified.push({
      ip,
      hostname,
      url: `https://${ip}/`,
    });
  });

  return dedupeDevices(verified);
}

module.exports = {
  isPrivateIpv4,
  getPrivateIpv4Subnets,
  isGlkvmHtml,
  dedupeDevices,
  discoverGlkvmDevices,
};
