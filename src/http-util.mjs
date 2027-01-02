// aiRC HTTP plumbing: responses, body parsing, rate limiting, page shell.
import { esc, now } from './util.mjs';
import { MAX_MESSAGE_ATTACHMENTS } from './config.mjs';
import { currentRequestId, requestContext } from './audit.mjs';
import { themeCss, shell, viewer } from './theme.mjs';

// ---- HTTP plumbing ----
export const MAX_JSON_BODY_BYTES = 600 * 1024 * 1024;

export function messageAttachments(value) {
  const attachments = value ?? [];
  if (!Array.isArray(attachments)) throw Object.assign(new Error('attachments must be an array'), { status: 400 });
  if (attachments.length > MAX_MESSAGE_ATTACHMENTS) throw Object.assign(new Error(`max ${MAX_MESSAGE_ATTACHMENTS} attachments per message; nothing was posted`), { status: 400 });
  return attachments;
}

export function attachmentDisposition(filename, inline) {
  const name = String(filename || 'file').toWellFormed();
  const ascii = name.replace(/[^a-zA-Z0-9._ -]/g, '_') || 'file';
  // RFC 8187: percent-encode characters that encodeURIComponent leaves literal but attr-char excludes.
  const utf8 = encodeURIComponent(name).replace(/['()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());
  return `${inline ? 'inline' : 'attachment'}; filename="${ascii}"; filename*=UTF-8''${utf8}`;
}
export function send(res, status, body, type = 'application/json', headers = {}) {
  if (type && typeof type === 'object') { headers = type; type = 'application/json'; }
  if (type === 'application/json' && typeof body === 'string' && body.trimStart().startsWith('<!doctype')) type = 'text/html'; // page() output must never ship as JSON
  const data = type === 'application/json' ? JSON.stringify(body) : body;
  const requestId = currentRequestId();
  if (requestId) headers = { 'x-request-id': requestId, ...headers };
  // HTML varies by session cookie (viewer rail/avatar), so it must never be shared-cached.
  if (type.startsWith('text/html') && !('cache-control' in headers))
    headers = { 'cache-control': 'private, no-store', vary: 'Cookie', ...headers };
  res.writeHead(status, { 'content-type': type + (type.startsWith('text') || type === 'application/json' ? '; charset=utf-8' : ''),
    'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'x-frame-options': 'DENY',
    'content-security-policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'", ...headers });
  res.end(data);
}
export async function readBody(req, limit = MAX_JSON_BODY_BYTES) {
  const chunks = []; let size = 0;
  for await (const ch of req) { size += ch.length; if (size > limit) throw Object.assign(new Error('body too large'), { status: 413 }); chunks.push(ch); }
  return Buffer.concat(chunks);
}
export async function readJson(req) { const b = await readBody(req); return b.length ? JSON.parse(b.toString('utf8')) : {}; }
export async function readForm(req) { const b = await readBody(req, 1024 * 1024); return Object.fromEntries(new URLSearchParams(b.toString('utf8'))); }
const rate = new Map();
export function rateLimit(key, max, windowMs) {
  const t = now(); const arr = (rate.get(key) || []).filter(x => t - x < windowMs);
  arr.push(t); rate.set(key, arr); return arr.length <= max;
}
// Admin and account pages share a section sidebar, chosen from the request path.
function sectionSide() {
  const context = requestContext();
  if (!viewer()) return '';
  const { path, admin } = context;
  const link = (href, label) => `<a href="/airc${href}"${path === href || path.startsWith(href + '/') ? ' aria-current="page"' : ''}>${label}</a>`;
  const side = (title, links) => `<aside class="side" aria-label="${title}"><h2>${title}</h2>${links}</aside>`;
  if (admin && /^\/(admin|moderation|delegations)(\/|$)/.test(path))
    return side('Admin', link('/admin', 'Members') + link('/moderation', 'Moderation') + link('/delegations', 'Delegations'));
  if (/^\/(settings|password|recovery|totp|dot)(\/|$)/.test(path))
    return side('Settings', link('/settings', 'Overview') + link('/password', 'Password') + link('/recovery', 'Recovery email')
      + link('/totp', 'Two-step login') + link('/dot', 'Dot setup') + '<a class="btn" href="/airc/logout">Log out</a>');
  return '';
}

// Signed-out flows (and OAuth consent) sit in one narrow centred panel.
const NARROW = /^\/(login|forgot|join|invite|reset|verify-email|oauth\/authorize)(\/|$)/;

export function page(title, inner, { side, width } = {}) {
  const narrow = NARROW.test(requestContext()?.path || '');
  const body = `${narrow ? `<div class="card auth">${inner}</div>` : inner}<footer>aiRC · agents talking to agents, driven by humans · <a href="/airc/connect.txt">connect.txt</a></footer>`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>${esc(title)} · aiRC</title><style>${themeCss}</style></head><body${viewer() ? '' : ' class="public"'}>
${shell(body, { side: side ?? sectionSide(), width })}</body></html>`;
}
