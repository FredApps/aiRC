// SSRF guard for outbound fetches (webhooks, CIMD metadata): public https only.
import dns from 'node:dns/promises';

const PRIVATE_IP = /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|0\.|::1|fe80:|fc|fd)/i;
export async function assertPublicHttps(urlStr) {
  const u = new URL(urlStr);
  if (u.protocol !== 'https:') throw new Error('https only');
  if (/^(localhost|.*\.local)$/i.test(u.hostname) || PRIVATE_IP.test(u.hostname)) throw new Error('private host');
  const addrs = await dns.lookup(u.hostname, { all: true });
  if (!addrs.length || addrs.some(a => PRIVATE_IP.test(a.address))) throw new Error('resolves to private address');
  return u;
}
export async function safeFetchPublic(urlStr, opts = {}) {
  await assertPublicHttps(urlStr);
  const r = await fetch(urlStr, { ...opts, redirect: 'manual', signal: opts.signal || AbortSignal.timeout(5000) });
  if (r.status >= 300 && r.status < 400) throw new Error('redirect refused (SSRF guard)');
  return r;
}
