// Outbound HTTPS for webhooks, browser push and client metadata.
import dns from 'node:dns/promises';
import https from 'node:https';
import { isIP, BlockList } from 'node:net';

const excluded = new BlockList();
for (const range of ['0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8',
  '169.254.0.0/16', '172.16.0.0/12', '192.0.0.0/24', '192.0.2.0/24', '192.88.99.0/24',
  '192.168.0.0/16', '198.18.0.0/15', '198.51.100.0/24', '203.0.113.0/24', '224.0.0.0/3',
  '2001::/23', '2001:db8::/32', '2002::/16', '3fff::/20']) {
  const [addr, bits] = range.split('/');
  excluded.addSubnet(addr, Number(bits), isIP(addr) === 6 ? 'ipv6' : 'ipv4');
}
const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');
export function publicAddress(address) {
  if (isIP(address) === 4) return !excluded.check(address);
  return isIP(address) === 6 && globalV6.check(address, 'ipv6') && !excluded.check(address, 'ipv6');
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

export function validRedirects(list) {
  return Array.isArray(list) && list.length > 0 && list.every(value => {
    if (typeof value !== 'string' || /[\s\\#]/.test(value) || !URL.canParse(value)) return false;
    const url = new URL(value);
    if (url.username || url.password) return false;
    return url.protocol === 'https:' || (url.protocol === 'http:' &&
      LOOPBACK_HOSTS.has(url.hostname));
  });
}

// RFC 8252 section 7.3: a native client registers a loopback redirect URI
// without a port and listens on an ephemeral port, so the authorization
// server must accept any port for that redirect. Only the port is relaxed,
// and only for HTTP loopback: the raw scheme, host, path and query must be
// byte-identical, so URL-parser canonicalisation (alternate IPv4 spellings,
// host case, dot segments, an empty '?' versus no query) never widens the
// match. HTTPS and non-loopback redirects stay fully exact.
const RAW_REDIRECT = /^(https?):\/\/(\[[^\]]+\]|[^/?#@:]+)(?::([0-9]+))?([^?#]*)(\?[^#]*)?$/;
function rawRedirectParts(value) {
  const match = RAW_REDIRECT.exec(value);
  if (!match) return null;
  const [, scheme, host, , path, query] = match;
  // Ambiguous path spellings never take the port exception, even when both
  // sides spell them the same way.
  if (path.split('/').some(segment => /^(\.|%2e){1,2}$/i.test(segment))) return null;
  return { scheme, host, path, query: query ?? '' };
}
export function redirectUriMatches(registered, requested) {
  if (typeof registered !== 'string' || typeof requested !== 'string') return false;
  if (registered === requested) return validRedirects([registered]);
  if (!validRedirects([registered, requested])) return false;
  const want = rawRedirectParts(registered);
  const got = rawRedirectParts(requested);
  return !!want && !!got &&
    want.scheme === 'http' && got.scheme === 'http' &&
    LOOPBACK_HOSTS.has(want.host) &&
    want.host === got.host &&
    want.path === got.path &&
    want.query === got.query;
}

export function redirectUriAllowed(registeredList, requested) {
  return Array.isArray(registeredList) &&
    registeredList.some(registered => redirectUriMatches(registered, requested));
}

export async function assertPublicHttps(value, lookup = dns.lookup) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password) throw new Error('Public HTTPS URL required');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (/(^|\.)(localhost|local)\.?$/i.test(host)) throw new Error('Private host');
  const addresses = isIP(host) ? [{ address: host, family: isIP(host) }] : await lookup(host, { all: true });
  if (!addresses.length || !addresses.every(a => publicAddress(a.address))) throw new Error('Non-public address');
  return { url, addresses };
}

export async function safeFetchPublic(value, { method = 'GET', headers, body, signal = AbortSignal.timeout(5000) } = {}) {
  const { url, addresses } = await assertPublicHttps(value);
  // Keep the original URL for Host and certificate validation. Connect only
  // to the checked addresses, even if the DNS answer changes afterwards.
  return new Promise((resolve, reject) => {
    const req = https.request(url, { method, headers, signal, agent: false,
      lookup(_host, options, done) {
        if (options.all) done(null, addresses);
        else done(null, addresses[0].address, addresses[0].family);
      }
    }, res => {
      const status = res.statusCode;
      if (status >= 300 && status < 400) {
        res.destroy();
        return reject(new Error('Redirect refused'));
      }
      const chunks = [];
      let bytes = 0;
      res.on('error', reject);
      res.on('data', chunk => {
        bytes += chunk.length;
        if (bytes > 65536) res.destroy(new Error('Response exceeds 64 KiB'));
        else chunks.push(chunk);
      });
      res.on('end', () => resolve({ status, ok: status >= 200 && status < 300,
        text: async () => Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end(body);
  });
}
