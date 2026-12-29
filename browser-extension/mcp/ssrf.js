/**
 * SSRF / navigation policy for the browser MCP HTTP front.
 *
 * The extension's `allowedDomains` setting is agent-clearable and therefore
 * is not a security boundary; this module is. It blocks loopback, private,
 * link-local, metadata, ULA, unspecified, carrier-grade NAT and multicast
 * addresses for both IPv4 and IPv6 (including IPv4-mapped IPv6), and checks
 * DNS answers before navigation is forwarded to the browser.
 */

import { isIP } from 'node:net';
import dns from 'node:dns/promises';

function parseIPv4(ip) {
  if (typeof ip !== 'string') return null;
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    value = ((value << 8) | n) >>> 0;
  }
  return value >>> 0;
}

const IPV4_BLOCKED_RANGES = [
  ['0.0.0.0', 8], // "this" / unspecified
  ['10.0.0.0', 8], // RFC1918
  ['100.64.0.0', 10], // carrier-grade NAT
  ['127.0.0.0', 8], // loopback
  ['169.254.0.0', 16], // link-local / cloud metadata
  ['172.16.0.0', 12], // RFC1918
  ['192.0.0.0', 24], // IETF protocol assignments
  ['192.168.0.0', 16], // RFC1918
  ['198.18.0.0', 15], // benchmarking
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved / broadcast
];

function isBlockedIPv4(ip) {
  const value = parseIPv4(ip);
  if (value === null) return true;
  for (const [base, prefix] of IPV4_BLOCKED_RANGES) {
    const start = parseIPv4(base);
    const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
    if ((value & mask) === (start & mask)) return true;
  }
  return false;
}

function parseIPv6(ip) {
  if (typeof ip !== 'string') return null;
  let text = ip.trim().toLowerCase();
  if (text.startsWith('[') && text.endsWith(']')) text = text.slice(1, -1);
  const zone = text.indexOf('%');
  if (zone !== -1) text = text.slice(0, zone);
  if (isIP(text) !== 6) return null;

  // Convert a trailing embedded IPv4 address (e.g. ::ffff:127.0.0.1) into
  // two hexadecimal groups.
  if (text.includes('.')) {
    const lastColon = text.lastIndexOf(':');
    if (lastColon === -1) return null;
    const v4 = parseIPv4(text.slice(lastColon + 1));
    if (v4 === null) return null;
    const hi = ((v4 >>> 16) & 0xffff).toString(16);
    const lo = (v4 & 0xffff).toString(16);
    text = `${text.slice(0, lastColon)}:${hi}:${lo}`;
  }

  const halves = text.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  let groups;
  if (halves.length === 2) {
    const missing = 8 - left.length - right.length;
    if (missing < 0) return null;
    groups = [...left, ...Array(missing).fill('0'), ...right];
  } else {
    groups = left;
  }
  if (groups.length !== 8) return null;
  const parsed = [];
  for (const group of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
    parsed.push(parseInt(group, 16));
  }
  return parsed;
}

function isBlockedIPv6(ip) {
  const groups = parseIPv6(ip);
  if (!groups) return true;

  // Unspecified (::) and loopback (::1).
  if (groups.every((g) => g === 0)) return true;
  if (groups.slice(0, 7).every((g) => g === 0) && groups[7] === 1) return true;

  // IPv4-mapped IPv6 (::ffff:0:0/96) and IPv4-compatible (::/96) forms.
  if (groups.slice(0, 5).every((g) => g === 0)) {
    if (groups[5] === 0xffff || groups[5] === 0) {
      const v4 = `${(groups[6] >>> 8) & 0xff}.${groups[6] & 0xff}.${(groups[7] >>> 8) & 0xff}.${groups[7] & 0xff}`;
      return isBlockedIPv4(v4);
    }
  }
  // IPv4-translated (::ffff:0:a.b.c.d) form.
  if (groups.slice(0, 4).every((g) => g === 0) && groups[4] === 0xffff && groups[5] === 0) {
    const v4 = `${(groups[6] >>> 8) & 0xff}.${groups[6] & 0xff}.${(groups[7] >>> 8) & 0xff}.${groups[7] & 0xff}`;
    return isBlockedIPv4(v4);
  }

  // NAT64 well-known prefix (64:ff9b::/96) and local-use NAT64 (64:ff9b:1::/48).
  if (groups[0] === 0x0064 && groups[1] === 0xff9b) {
    if (groups[2] === 0x0001) return true;
    if (groups.slice(2, 6).every((g) => g === 0)) return true;
  }

  // Link-local (fe80::/10) and deprecated site-local (fec0::/10).
  if ((groups[0] & 0xffc0) === 0xfe80) return true;
  if ((groups[0] & 0xffc0) === 0xfec0) return true;
  // Unique local addresses (fc00::/7).
  if ((groups[0] & 0xfe00) === 0xfc00) return true;
  // Multicast (ff00::/8).
  if ((groups[0] & 0xff00) === 0xff00) return true;

  return false;
}

/**
 * True when `ip` is an address that must not be reached by browser
 * navigation (loopback, RFC1918, metadata/link-local, ULA, CGNAT,
 * unspecified, multicast, IPv4-mapped IPv6, or unparseable input).
 */
export function isBlockedIp(ip) {
  if (typeof ip !== 'string') return true;
  let value = ip.trim();
  if (value.startsWith('[') && value.endsWith(']')) value = value.slice(1, -1);
  const family = isIP(value);
  if (family === 4) return isBlockedIPv4(value);
  if (family === 6) return isBlockedIPv6(value);
  return true;
}

/**
 * Match a hostname against a claudezilla-style domain allowlist.
 *
 *   "example.com"    matches only that host
 *   "*.example.com"  matches example.com and any subdomain depth
 *   "*"              matches everything
 */
export function domainAllowed(hostname, allowedDomains = []) {
  if (!hostname || typeof hostname !== 'string') return false;
  if (!Array.isArray(allowedDomains) || allowedDomains.length === 0) return false;
  const host = hostname.toLowerCase().replace(/\.$/, '');
  return allowedDomains.some((rawPattern) => {
    if (typeof rawPattern !== 'string') return false;
    const pattern = rawPattern.trim().toLowerCase().replace(/\.$/, '');
    if (!pattern) return false;
    if (pattern === '*') return true;
    if (pattern.startsWith('*.')) {
      const base = pattern.slice(2);
      if (!base) return false;
      return host === base || host.endsWith(`.${base}`);
    }
    if (pattern.startsWith('.')) {
      const base = pattern.slice(1);
      return host === base || host.endsWith(`.${base}`);
    }
    return host === pattern;
  });
}

function normalizeLookupResults(results) {
  if (results == null) return [];
  if (typeof results === 'string') return [results];
  if (Array.isArray(results)) {
    return results
      .map((entry) => (typeof entry === 'string' ? entry : entry && entry.address))
      .filter((entry) => typeof entry === 'string' && entry.length > 0);
  }
  if (typeof results === 'object' && typeof results.address === 'string') {
    return [results.address];
  }
  return [];
}

/**
 * Validate a URL before forwarding it to the browser.
 *
 * @param {string} urlString
 * @param {object} [opts]
 * @param {boolean} [opts.allowPrivate=false] - skip private-IP checks (tests/local)
 * @param {string[]} [opts.allowedDomains] - optional host allowlist
 * @param {boolean} [opts.allowAboutBlank=false]
 * @param {Function} [opts.lookup] - injectable dns.lookup(hostname,{all:true})
 * @param {Function} [opts.dnsLookup] - alias for opts.lookup
 * @returns {Promise<string>} normalized http(s) URL
 */
export async function validateNavigationUrl(urlString, opts = {}) {
  const {
    allowPrivate = false,
    allowedDomains,
    allowAboutBlank = false,
    lookup = dns.lookup,
    dnsLookup,
  } = opts || {};
  const resolver = typeof lookup === 'function' ? lookup : dnsLookup;

  if (typeof urlString !== 'string' || !urlString.trim()) {
    throw new Error('URL is required');
  }

  let parsed;
  try {
    parsed = new URL(urlString);
  } catch {
    throw new Error(`Invalid URL: ${urlString}`);
  }

  if (parsed.protocol === 'about:') {
    if (allowAboutBlank && parsed.href === 'about:blank') return 'about:blank';
    throw new Error('only http:// and https:// URLs are allowed');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('only http:// and https:// URLs are allowed');
  }

  const hostname = parsed.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
  if (!hostname) throw new Error('URL has no hostname');

  if (Array.isArray(allowedDomains) && allowedDomains.length > 0) {
    if (!domainAllowed(hostname, allowedDomains)) {
      throw new Error(`DOMAIN_BLOCKED: Navigation to "${hostname}" not allowed`);
    }
  }

  if (allowPrivate) return parsed.href;

  if (isIP(hostname)) {
    if (isBlockedIp(hostname)) {
      throw new Error(`Blocked private or special-use IP address: ${hostname}`);
    }
    return parsed.href;
  }

  if (typeof resolver !== 'function') {
    throw new Error('No DNS resolver available for navigation validation');
  }

  let raw;
  try {
    raw = await resolver(hostname, { all: true });
  } catch (error) {
    throw new Error(`DNS lookup failed for ${hostname}: ${error?.message || error}`);
  }
  const addresses = normalizeLookupResults(raw);
  if (addresses.length === 0) {
    throw new Error(`DNS lookup returned no addresses for ${hostname}`);
  }
  for (const address of addresses) {
    if (isBlockedIp(address)) {
      throw new Error(`Blocked navigation to ${hostname}: resolves to private or special-use address ${address}`);
    }
  }

  return parsed.href;
}

export default { isBlockedIp, validateNavigationUrl, domainAllowed };
