const test = require('node:test');
const assert = require('node:assert/strict');
const {
  isPrivateIpv4,
  getPrivateIpv4Subnets,
  isGlkvmHtml,
  dedupeDevices,
} = require('../src/discovery');

test('isPrivateIpv4 recognizes RFC1918 private ranges and rejects public/invalid IPs', () => {
  assert.equal(isPrivateIpv4('192.168.1.100'), true);
  assert.equal(isPrivateIpv4('10.0.0.5'), true);
  assert.equal(isPrivateIpv4('172.16.0.1'), true);
  assert.equal(isPrivateIpv4('172.31.255.254'), true);

  assert.equal(isPrivateIpv4('172.32.0.1'), false);
  assert.equal(isPrivateIpv4('8.8.8.8'), false);
  assert.equal(isPrivateIpv4('127.0.0.1'), false);
  assert.equal(isPrivateIpv4('not-an-ip'), false);
});

test('getPrivateIpv4Subnets filters out loopback, docker, and VPN interfaces', () => {
  const mockIfaces = {
    lo: [{ family: 'IPv4', internal: true, address: '127.0.0.1' }],
    docker0: [{ family: 'IPv4', internal: false, address: '172.17.0.1' }],
    tailscale0: [{ family: 'IPv4', internal: false, address: '100.64.0.1' }],
    enp0s31f6: [
      { family: 'IPv6', internal: false, address: 'fe80::1' },
      { family: 'IPv4', internal: false, address: '192.168.1.42' },
    ],
    wlp2s0: [{ family: 'IPv4', internal: false, address: '10.10.20.5' }],
  };

  assert.deepEqual(getPrivateIpv4Subnets(mockIfaces), ['192.168.1', '10.10.20']);
});

test('isGlkvmHtml detects GLKVM frontend HTML accurately', () => {
  assert.equal(isGlkvmHtml('<html><head><title>GLKVM</title></head></html>'), true);
  assert.equal(isGlkvmHtml('<script>const k = "gl-kvm-tab-name-key"</script>'), true);
  assert.equal(isGlkvmHtml('<html><head><title>Router Admin</title></head></html>'), false);
  assert.equal(isGlkvmHtml(''), false);
});

test('dedupeDevices merges duplicates by IP and keeps hostname when available', () => {
  const list = dedupeDevices([
    { ip: '192.168.1.50', hostname: '', url: 'https://192.168.1.50/' },
    { ip: '192.168.1.50', hostname: 'glkvm.lan', url: 'https://192.168.1.50/' },
    { ip: '192.168.1.10', hostname: 'glkvm-2.lan', url: 'https://192.168.1.10/' },
  ]);

  assert.deepEqual(list, [
    { ip: '192.168.1.10', hostname: 'glkvm-2.lan', url: 'https://192.168.1.10/' },
    { ip: '192.168.1.50', hostname: 'glkvm.lan', url: 'https://192.168.1.50/' },
  ]);
});
