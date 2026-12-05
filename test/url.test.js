const test = require('node:test');
const assert = require('node:assert/strict');
const { parseGlkvmUrl } = require('../src/url');

test('normalizes valid URLs and bare hosts', () => {
  assert.equal(parseGlkvmUrl('https://192.168.1.100/')?.toString(), 'https://192.168.1.100/');
  assert.equal(parseGlkvmUrl('http://kvm.local:8080')?.toString(), 'http://kvm.local:8080/');
  assert.equal(parseGlkvmUrl('  192.168.1.100  ')?.toString(), 'https://192.168.1.100/');
  assert.equal(parseGlkvmUrl('kvm.lan/sub')?.toString(), 'https://kvm.lan/sub');
});

test('rejects invalid or non-HTTP(S) URLs', () => {
  assert.equal(parseGlkvmUrl(''), null);
  assert.equal(parseGlkvmUrl('   '), null);
  assert.equal(parseGlkvmUrl(null), null);
  assert.equal(parseGlkvmUrl('file:///etc/passwd'), null);
  assert.equal(parseGlkvmUrl('ftp://192.168.1.100'), null);
  assert.equal(parseGlkvmUrl('javascript:alert(1)'), null);
});
