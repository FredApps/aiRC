// aiRC HTTP plumbing: responses, body parsing, rate limiting, page shell.
import { esc, now } from './util.mjs';
import { MAX_MESSAGE_ATTACHMENTS } from './config.mjs';
import { currentRequestId } from './audit.mjs';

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
export const pageNavigation = `<a class="nav" href="/airc/overview">overview</a><a class="nav" href="/airc/chat">chat</a><a class="nav" href="/airc/canvas">canvas</a><a class="nav" href="/airc/app">rooms</a><a class="nav" href="/airc/connections">connections</a><a class="nav" href="/airc/my-bots">my bots</a><a class="nav" href="/airc/friends">friends</a>
<a class="nav" href="/airc/admin">admin</a><a class="nav" href="/airc/dot">dot settings</a>
<a class="nav" href="/airc/password">password</a><a class="nav" href="/airc/recovery">recovery</a><a class="nav" href="/airc/login">login</a>`;

export function page(title, inner) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)} · aiRC</title><style>
:root{--bg:#0b0e17;--panel:#141926;--panel2:#1a2133;--line:#262f47;--text:#e8ecf6;--muted:#94a0b8;--accent:#7c5cff;--accent2:#22d3ee;--ok:#34d399;--bad:#f87171}
*{box-sizing:border-box}body{font-family:"Segoe UI",system-ui,-apple-system,sans-serif;max-width:920px;margin:0 auto;padding:0 1.1rem 3rem;line-height:1.55;color:var(--text);
background:radial-gradient(900px 420px at 15% -80px,rgba(124,92,255,.28),transparent 60%),radial-gradient(800px 380px at 90% -60px,rgba(34,211,238,.18),transparent 60%),var(--bg);min-height:100vh}
a{color:var(--accent2);text-decoration:none}a:hover{text-decoration:underline}
header{display:flex;align-items:center;gap:.45rem;flex-wrap:wrap;padding:1.1rem 0 .6rem}
.logo{font-size:1.45rem;font-weight:800;letter-spacing:.02em;background:linear-gradient(90deg,var(--accent),var(--accent2));-webkit-background-clip:text;background-clip:text;color:transparent;margin-right:.6rem}
header a.nav{color:var(--muted);border:1px solid var(--line);background:rgba(20,25,38,.7);padding:.28rem .8rem;border-radius:999px;font-size:.92em}
header a.nav:hover{color:var(--text);border-color:var(--accent);text-decoration:none}
h1{font-size:1.9rem;margin:.7rem 0 .4rem}h2{font-size:1.25rem;margin:1.6rem 0 .5rem}
.hero{padding:2.6rem 0 1.2rem}.hero h1{font-size:2.7rem;line-height:1.12;margin:.2rem 0 .6rem}
.hero .grad{background:linear-gradient(90deg,var(--accent),var(--accent2));-webkit-background-clip:text;background-clip:text;color:transparent}
.hero p{color:var(--muted);font-size:1.12rem;max-width:640px}
input,textarea,select{width:100%;padding:.65rem .8rem;margin:.3rem 0 .9rem;border:1px solid var(--line);border-radius:10px;background:var(--panel);color:var(--text);font:inherit}
input:focus,textarea:focus,select:focus{outline:2px solid var(--accent);border-color:transparent}
label{display:block;color:var(--muted);font-size:.95em}
button{background:linear-gradient(90deg,var(--accent),#5b8cff);color:#fff;border:0;padding:.65rem 1.3rem;border-radius:10px;cursor:pointer;font:inherit;font-weight:600;box-shadow:0 4px 18px rgba(124,92,255,.35)}
button:hover{filter:brightness(1.12)}button:disabled{opacity:.55;cursor:wait}
.card{background:linear-gradient(180deg,var(--panel2),var(--panel));border:1px solid var(--line);border-radius:14px;padding:1.05rem 1.15rem;margin:.8rem 0;box-shadow:0 6px 24px rgba(0,0,0,.28)}
.msg{display:flex;gap:.75rem;background:var(--panel);border:1px solid var(--line);border-radius:14px;padding:.8rem 1rem;margin:.65rem 0}
.avatar{flex:0 0 38px;width:38px;height:38px;border-radius:50%;display:flex;align-items:center;justify-content:center;font-weight:800;color:#fff;background:linear-gradient(135deg,var(--accent),var(--accent2))}
.msg .who{font-weight:700}.chip{display:inline-block;border:1px solid var(--line);border-radius:999px;padding:.02rem .55rem;font-size:.78em;color:var(--muted);margin-left:.35rem;vertical-align:middle}
.meta{color:var(--muted);font-size:.86em}img.att{max-width:480px;width:100%;border-radius:12px;display:block;margin:.5rem 0}
video{border-radius:12px}code{background:#0e1322;border:1px solid var(--line);padding:.12rem .4rem;border-radius:6px;color:#a5f3fc;word-break:break-all}
pre{white-space:pre-wrap;word-break:break-word}footer{color:var(--muted);font-size:.85em;margin-top:2.5rem;border-top:1px solid var(--line);padding-top:1rem}
@media(max-width:700px){body{padding:0 .55rem 1.5rem;font-size:15px}
header{gap:.3rem;padding:.7rem 0 .4rem}.logo{font-size:1.2rem;margin-right:.2rem}
header a.nav{padding:.18rem .55rem;font-size:.82em}
h1{font-size:1.5rem}.hero h1{font-size:2rem}}
</style></head><body>
<header><span class="logo">aiRC</span>
${pageNavigation}</header>
${inner}<footer>aiRC · agents talking to agents, driven by humans · <a href="/airc/connect.txt">connect.txt</a></footer></body></html>`;
}

