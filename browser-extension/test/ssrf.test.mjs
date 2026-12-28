import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { isBlockedIp, validateNavigationUrl, domainAllowed } from '../mcp/ssrf.js';

const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }];

describe('isBlockedIp', () => {
  it('blocks IPv4 loopback, RFC1918, link-local/metadata, CGNAT, unspecified and multicast', () => {
    for (const ip of [
      '127.0.0.1',
      '127.255.255.254',
      '10.0.0.1',
      '172.16.0.1',
      '172.31.255.254',
      '192.168.1.10',
      '169.254.169.254',
      '100.64.0.1',
      '100.127.255.254',
      '0.0.0.0',
      '0.1.2.3',
      '224.0.0.1',
      '239.255.255.250',
      '255.255.255.255',
    ]) {
      assert.equal(isBlockedIp(ip), true, ip);
    }
  });

  it('blocks IPv6 loopback, ULA, link-local, unspecified, multicast and IPv4-mapped IPv6', () => {
    for (const ip of [
      '::1',
      '::',
      'fe80::1',
      'fe9a::1',
      'fc00::1',
      'fd12:3456:789a::1',
      'ff02::1',
      '::ffff:127.0.0.1',
      '::ffff:10.0.0.1',
      '::ffff:169.254.169.254',
      '::ffff:7f00:1',
    ]) {
      assert.equal(isBlockedIp(ip), true, ip);
    }
  });

  it('allows public IPv4 and IPv6 addresses', () => {
    for (const ip of [
      '93.184.216.34',
      '8.8.8.8',
      '1.1.1.1',
      '172.32.0.1',
      '2606:2800:220:1:248:1893:25c8:1946',
      '2001:4860:4860::8888',
    ]) {
      assert.equal(isBlockedIp(ip), false, ip);
    }
  });
});

describe('validateNavigationUrl', () => {
  it('rejects non-http(s) schemes and about:blank unless explicitly allowed', async () => {
    for (const url of [
      'file:///etc/passwd',
      'javascript:alert(1)',
      'ftp://example.com/file',
      'data:text/html,hello',
      'chrome://settings',
      'about:config',
    ]) {
      await assert.rejects(() => validateNavigationUrl(url, { lookup: publicLookup }), /only http:\/\/ and https:\/\//);
    }
    await assert.rejects(() => validateNavigationUrl('about:blank', { lookup: publicLookup }));
    assert.equal(await validateNavigationUrl('about:blank', { allowAboutBlank: true }), 'about:blank');
  });

  it('rejects loopback/private literal IPs and localhost', async () => {
    for (const url of [
      'http://127.0.0.1/',
      'http://[::1]/',
      'http://10.0.0.5/',
      'http://169.254.169.254/latest/meta-data/',
      'http://192.168.0.1/',
      'http://zero/',
      'http://[::ffff:127.0.0.1]/',
    ]) {
      const lookup = async () => (url === 'http://zero/' ? [{ address: '0.0.0.0', family: 4 }] : []);
      await assert.rejects(() => validateNavigationUrl(url, { lookup }), /Blocked/);
    }
    await assert.rejects(() => validateNavigationUrl('http://localhost:8080/', { lookup: async () => [{ address: '127.0.0.1', family: 4 }] }), /Blocked/);
  });

  it('rejects DNS answers that rebind to private or metadata addresses', async () => {
    await assert.rejects(
      () => validateNavigationUrl('https://rebind.example/', { lookup: async () => [{ address: '127.0.0.1', family: 4 }] }),
      /Blocked navigation/,
    );
    await assert.rejects(
      () => validateNavigationUrl('https://mixed.example/', {
        lookup: async () => [
          { address: '93.184.216.34', family: 4 },
          { address: '169.254.169.254', family: 4 },
        ],
      }),
      /Blocked navigation/,
    );
  });

  it('allows public URLs and invokes injected lookup with { all: true }', async () => {
    const calls = [];
    const lookup = async (hostname, options) => {
      calls.push({ hostname, options });
      return [{ address: '93.184.216.34', family: 4 }];
    };
    const result = await validateNavigationUrl('https://example.com/path?q=1', { lookup });
    assert.equal(result, 'https://example.com/path?q=1');
    assert.deepEqual(calls, [{ hostname: 'example.com', options: { all: true } }]);
  });

  it('allows private addresses when allowPrivate=true without DNS lookup', async () => {
    let called = false;
    const lookup = async () => {
      called = true;
      throw new Error('should not be called');
    };
    assert.equal(await validateNavigationUrl('http://127.0.0.1:8931/healthz', { allowPrivate: true, lookup }), 'http://127.0.0.1:8931/healthz');
    assert.equal(await validateNavigationUrl('http://localhost/', { allowPrivate: true, lookup }), 'http://localhost/');
    assert.equal(called, false);
  });

  it('enforces optional allowedDomains allowlist', async () => {
    await assert.rejects(
      () => validateNavigationUrl('https://evil.example/', { allowedDomains: ['example.com', '*.trusted.test'], lookup: publicLookup }),
      /DOMAIN_BLOCKED/,
    );
    assert.equal(
      await validateNavigationUrl('https://a.example.com/', { allowedDomains: ['example.com', '*.example.com'], lookup: publicLookup }),
      'https://a.example.com/',
    );
  });

  it('domainAllowed supports exact and wildcard patterns', () => {
    assert.equal(domainAllowed('example.com', ['example.com']), true);
    assert.equal(domainAllowed('a.example.com', ['*.example.com']), true);
    assert.equal(domainAllowed('a.b.example.com', ['*.example.com']), true);
    assert.equal(domainAllowed('evilexample.com', ['*.example.com']), false);
    assert.equal(domainAllowed('EXAMPLE.COM', ['example.com']), true);
  });
});
