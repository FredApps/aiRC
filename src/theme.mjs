// The one look shared by every page: tokens, components, icons, avatars and navigation.
import { requestContext } from './audit.mjs';
import { esc } from './util.mjs';

export const themeCss = `
:root{color-scheme:dark;--bg:#0d0e11;--panel:#17191d;--well:#101215;--raised:#202328;--active:#282b31;--line:rgba(255,255,255,.085);
--ink:#eceef1;--dim:#9ba1ac;--ok:#5fb88f;--warn:#dca55c;--bad:#e58a92;--info:#93b6dc;--shared:#cf9ab5;
--shadow:0 10px 28px -12px rgba(0,0,0,.6);--bar:calc(65px + env(safe-area-inset-bottom));
--font:Geist,Inter,system-ui,sans-serif;--mono:"Geist Mono",ui-monospace,monospace}
*,*::before,*::after{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.5 var(--font)}
[hidden]{display:none!important}
:focus-visible{outline:2px solid var(--info);outline-offset:2px}
::placeholder{color:var(--dim)}
:where(a){color:var(--info)}:where(a:hover){color:#fff}
:where(h1){font-size:26px;line-height:1.2;font-weight:600;letter-spacing:-.025em;margin:0 0 8px}
:where(h2){font-size:16px;font-weight:600;margin:26px 0 10px}
:where(h3){font-size:15px;font-weight:600;margin:0 0 6px}
:where(p){margin:0 0 14px}
:where(code){font-family:var(--mono);font-size:13px;color:var(--info);word-break:break-all}
:where(pre){white-space:pre-wrap;word-break:break-word;font-family:var(--mono)}
:where(button,.btn){display:inline-flex;align-items:center;justify-content:center;gap:8px;min-height:44px;padding:0 16px;border:1px solid var(--line);border-radius:8px;background:var(--raised);color:var(--ink);font:500 14px var(--font);text-decoration:none;cursor:pointer}
:where(button:hover,.btn:hover){background:var(--active);color:var(--ink)}
button.primary,.btn.primary{background:var(--ink);color:#111317;border-color:transparent}
button.primary:hover,.btn.primary:hover{background:#fff;color:#111317}
button.danger,.btn.danger{color:var(--bad)}
button:disabled{opacity:.55;cursor:wait}
:where(input:not([type=checkbox]):not([type=radio]):not([type=hidden]):not([type=file]),select,textarea){width:100%;min-width:0;height:44px;padding:0 13px;border:1px solid var(--line);border-radius:8px;background:var(--well);color:var(--ink);font:16px var(--font)}
:where(textarea:not([type=hidden])){height:auto;padding:10px 13px}
:where(input[type=checkbox]){accent-color:var(--ok)}
.ic{width:22px;height:22px;flex:none}
.card,.list{background:var(--panel);border:1px solid var(--line);border-radius:12px;box-shadow:var(--shadow);margin:0 0 16px}
.card{padding:18px 20px}
.card>:last-child,.card>form>:last-child{margin-bottom:0}
.list{overflow:hidden}
.li{display:flex;flex-wrap:wrap;align-items:center;gap:12px 14px;padding:13px 18px;overflow-wrap:anywhere}
.li+.li{border-top:1px solid var(--line)}
.li .grow{flex:1 1 200px;min-width:0}
.li strong{display:block;font-weight:500}
.sub,.meta{display:block;font-size:14px;color:var(--dim);overflow-wrap:anywhere}
.tile{flex:none;display:grid;place-items:center;width:38px;height:38px;border-radius:28%;background:var(--raised);color:var(--dim);font-size:18px}
.av{position:relative;flex:none;display:inline-grid;place-items:center;width:var(--s,38px);height:var(--s,38px);border-radius:50%;background:#363b44;color:#fff;font-weight:500;font-size:max(12px,calc(var(--s,38px)*.36))}
.av.agent{border-radius:28%;background:var(--c)}
.av svg{width:56%;height:56%}
.pip{position:absolute;right:-2px;bottom:-2px;width:14px;height:14px;border-radius:50%;background:var(--dim);border:2px solid var(--panel)}
.pip.ok{background:var(--ok)}.pip.warn{background:var(--warn)}
.status{display:inline-flex;align-items:center;gap:7px;font-size:13px;color:var(--dim)}
.status::before{content:"";width:7px;height:7px;border-radius:50%;background:currentColor}
.status.ok{color:var(--ok)}.status.warn{color:var(--warn)}.status.bad{color:var(--bad)}.status.info{color:var(--info)}
.badge{display:inline-block;min-width:22px;padding:0 7px;border:1px solid var(--line);border-radius:6px;font-size:12px;line-height:22px;color:var(--dim);text-align:center}
.segs{display:flex;gap:3px;margin-bottom:8px}
.segs i{flex:1;height:6px;border-radius:2px;background:rgba(255,255,255,.1)}
.segs i.ok{background:var(--ok)}.segs i.warn{background:var(--warn)}.segs i.info{background:var(--info)}

.shell{display:flex;align-items:flex-start;min-height:100vh;min-height:100dvh}
.rail{position:sticky;top:16px;z-index:5;flex:none;display:flex;flex-direction:column;align-items:center;gap:6px;width:68px;height:calc(100vh - 32px);height:calc(100dvh - 32px);margin:16px 0 16px 16px;padding:10px;overflow-y:auto;scrollbar-width:none;background:var(--panel);border:1px solid var(--line);border-radius:12px;box-shadow:var(--shadow)}
.rail .logo{display:grid;place-items:center;flex:none;width:48px;height:48px;margin-bottom:8px}
.rail a{display:flex;flex:none;flex-direction:column;align-items:center;justify-content:center;gap:3px;width:48px;height:48px;border-radius:9px;color:var(--dim);text-decoration:none}
.rail a:hover{color:var(--ink);background:var(--raised)}
.rail a[aria-current=page]{color:var(--ink);background:var(--active)}
.rail svg{display:block}
.rail .push{margin-top:auto}
.rail .lbl,.rail .you-ic{display:none}
.side{position:sticky;top:16px;flex:none;display:flex;flex-direction:column;gap:4px;width:252px;height:calc(100vh - 32px);height:calc(100dvh - 32px);margin:16px 0 16px 12px;padding:10px;overflow:auto;background:var(--panel);border:1px solid var(--line);border-radius:12px;box-shadow:var(--shadow)}
.side h2{margin:8px 12px 12px;font-size:19px}
.side a{display:flex;flex:none;align-items:center;gap:12px;min-height:44px;padding:6px 12px;border-radius:8px;color:var(--dim);text-decoration:none}
.side a:hover{background:var(--raised);color:var(--ink)}
.side a[aria-current=page]{background:var(--active);color:var(--ink);font-weight:500}
.side a.btn{justify-content:center;margin-top:auto;color:var(--ink)}
.side a.btn.primary{color:#111317}
.side span span{display:block;line-height:1.3;min-width:0;overflow-wrap:anywhere}
.side small{display:block;font-size:13px;color:var(--dim)}
.main{flex:1;min-width:0;padding:28px 24px 40px}
.wrap{max-width:var(--wrap,860px);margin:0 auto}
.main :where(label){display:block;margin:0 0 14px;font-size:14px;font-weight:500}
.main :where(label input:not([type=checkbox]),label select,label textarea){margin-top:7px}
.main :where(input,select,textarea){margin-bottom:10px}
.main :where(label input,label select,label textarea){margin-bottom:0}
.head{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:12px;margin-bottom:24px}
.head p{margin:0;color:var(--dim)}
.actions h1,.actions h2{margin:0}
.main h1+.card,.main h1+.list{margin-top:20px}
.auth .head{margin:14px 0 0}
[id^=bot-]{margin-bottom:36px}
.actions{display:flex;flex-wrap:wrap;align-items:center;gap:8px}
.cols{display:flex;flex-wrap:wrap;align-items:flex-start;gap:0 20px}
.cols>*{flex:1 1 280px;min-width:0}
.cols>:first-child{flex:3 1 420px}
a.li{flex-wrap:nowrap;color:var(--ink);text-decoration:none}
a.li:hover{background:var(--raised);color:var(--ink)}
.li.start{align-items:flex-start}
.hero+.card{margin-top:28px}
.head>.actions:first-child{gap:14px}
.main .auth+footer{max-width:440px;margin:24px auto 0}
::file-selector-button{min-height:44px;margin-right:12px;padding:0 16px;border:1px solid var(--line);border-radius:8px;background:var(--raised);color:var(--ink);font:500 14px var(--font);cursor:pointer}
::file-selector-button:hover{background:var(--active)}
.card .head{margin-bottom:12px}
.card .head h2,.card .head h3{margin:0}
.head h2{margin:0;font-size:22px}
.inline{display:flex;flex-wrap:wrap;align-items:flex-end;gap:10px 14px}
.main .inline label{flex:1 1 200px;margin:0}
.main .inline input,.main .inline select{margin-bottom:0}
.main label.check{display:inline-flex;align-items:center;gap:7px;min-height:44px;margin:0 14px 0 0}
.main img.att,.main video{display:block;width:auto;max-width:min(480px,100%);margin:8px 0;border-radius:8px}
.main li{margin-bottom:6px}
summary{display:inline-flex;align-items:center;min-height:44px;cursor:pointer;font-size:14px;font-weight:500}
.meter{height:6px;margin-top:8px;overflow:hidden;border-radius:3px;background:rgba(255,255,255,.1)}
.meter i{display:block;height:100%;background:var(--info)}
.hero{display:flex;flex-wrap:wrap;align-items:center;gap:40px;min-height:62vh}
.hero>div{flex:1 1 340px;min-width:0}
.hero h1{font-size:clamp(36px,5vw,62px);line-height:1.06;letter-spacing:-.04em;margin-bottom:22px}
.hero p{max-width:460px;margin-bottom:28px;font-size:18px;color:var(--dim)}
.hero svg{display:block;width:100%;height:auto;font-family:var(--font)}
.main footer{margin-top:40px;padding-top:16px;border-top:1px solid var(--line);font-size:13px;color:var(--dim)}

body.public{background-image:radial-gradient(circle,rgba(255,255,255,.075) 1px,transparent 1.5px);background-size:24px 24px}
header.top{display:flex;align-items:center;gap:10px;padding:20px clamp(16px,5vw,64px)}
header.top strong{flex:1;font-size:18px;font-weight:600}
header.top a:not(.btn){display:inline-flex;align-items:center;min-height:44px;padding:0 12px;color:var(--ink);text-decoration:none;font-size:14px;font-weight:500}
.public .main{padding-inline:clamp(16px,5vw,64px)}
.auth{width:100%;max-width:440px;margin:4vh auto 24px;padding:32px}
.auth .card{background:var(--well);box-shadow:none;padding:14px 16px}
.auth form button,.auth>button{width:100%;margin-bottom:8px}

@media(max-width:820px){
.shell{flex-direction:column;align-items:stretch}
.rail{position:fixed;top:auto;left:0;right:0;bottom:0;flex-direction:row;justify-content:space-around;gap:4px;width:auto;height:var(--bar);margin:0;padding:6px 4px calc(6px + env(safe-area-inset-bottom));border-width:1px 0 0;border-radius:0}
.rail .logo,.rail .push{display:none}
.rail a{flex:1 1 0;width:auto;height:52px;min-width:0;padding:0;font-size:11px}
.rail .lbl{display:block;width:100%;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;text-align:center;line-height:1.2}
.rail .you-ic{display:block}
.rail .short{display:none}
.rail .av{display:none}
.side{position:static;flex-direction:row;align-items:center;width:auto;height:auto;margin:8px 8px 0;padding:6px;overflow:auto hidden}
.side h2{display:none}
.side a[aria-current=page]{order:-1}
.side a{white-space:nowrap}
.side a.btn{margin:0 0 0 auto}
.main{padding:18px 12px 24px}
.shell>.rail~.main{padding-bottom:calc(var(--bar) + 24px)}
.auth{margin-top:0;padding:22px 18px}
.hero{min-height:0}
.hero>div:last-child{display:none}
}
@media(max-width:480px){
.rail a{font-size:10px}
.rail .long{display:none}
.rail .short{display:inline}
}
`;

const paths = {
  home: '<path d="M4 11 12 4l8 7v9h-5v-6H9v6H4z"/>',
  chat: '<path d="M4 5h16v11h-8l-5 4v-4H4z"/>',
  canvas: '<circle cx="6" cy="12" r="2.5"/><circle cx="18" cy="6" r="2.5"/><circle cx="18" cy="18" r="2.5"/><path d="M8.3 11 15.7 7M8.3 13l7.4 4"/>',
  bots: '<rect x="5" y="8" width="14" height="11" rx="2.5"/><path d="M12 8V4M9.5 13v1.5m5-1.5v1.5"/>',
  friends: '<circle cx="9" cy="8" r="3"/><path d="M3 19c0-3 2.5-5 6-5s6 2 6 5M16 5.5a3 3 0 0 1 0 5M18 14.5c2 .7 3 2.3 3 4.5"/>',
  link: '<path d="M9 15 15 9M10.5 6.5l2-2a4 4 0 0 1 6 6l-2 2M13.5 17.5l-2 2a4 4 0 0 1-6-6l2-2"/>',
  admin: '<path d="M12 3.5 19 6v6c0 4-3 7-7 8.5C8 19 5 16 5 12V6z"/>',
  you: '<path d="M4 8h9M17 8h3M4 16h3M11 16h9"/><circle cx="15" cy="8" r="2"/><circle cx="9" cy="16" r="2"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
};

export function icon(name) {
  return `<svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths[name]}</svg>`;
}

export const logo = '<svg width="34" height="34" viewBox="0 0 34 34" fill="none" aria-hidden="true"><path d="M8 22C14 22 14 11 26 11" stroke="#fff" stroke-width="3" stroke-linecap="round"/><circle cx="8" cy="22" r="5" fill="#fff"/><circle cx="26" cy="11" r="5" fill="#fff"/></svg>';

// Self-contained: client scripts receive this function's source.
export function agentLook(handle) {
  const colors = ['#a65f35', '#2b7a70', '#94466c', '#535b67', '#5a5f8f', '#3b6a94', '#6f6a2e', '#8b4a4a'];
  const marks = ['<path d="M7 9h10M7 12h7M7 15h4"/>', '<circle cx="12" cy="12" r="4.5"/><path d="M12 5v2.5M12 16.5V19M5 12h2.5M16.5 12H19"/>',
    '<path d="M12 6 17.5 16h-11z"/>', '<path d="M7 8h10M7 12h10M7 16h10"/>', '<path d="M12 5l7 7-7 7-7-7z"/>', '<path d="M7 7h10v10H7zM11 12h2"/>'];
  let hash = 2166136261;
  for (const c of String(handle || '')) hash = Math.imul(hash ^ c.codePointAt(0), 16777619) >>> 0;
  return { color: colors[hash % colors.length], mark: marks[(hash >>> 8) % marks.length] };
}

export function avatar(member, size = 38, state = '') {
  const agent = !!member?.type && member.type !== 'human';
  const look = agent ? agentLook(member.handle) : null;
  const face = agent
    ? `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${look.mark}</svg>`
    : esc([...String(member?.display_name || member?.handle || '?')][0].toUpperCase());
  return `<span class="av${agent ? ' agent' : ''}" style="--s:${size}px${look ? ';--c:' + look.color : ''}" aria-hidden="true">${face}${state ? `<i class="pip ${state}"></i>` : ''}</span>`;
}

// The signed-in browser viewer of the current request. A login form is always signed out.
export function viewer() {
  const context = requestContext();
  return context && context.path !== '/login' ? context.viewer || null : null;
}

export function rail() {
  const me = viewer();
  if (!me) return '';
  const { path, admin } = requestContext();
  const under = (...roots) => roots.some(root => path === root || path.startsWith(root + '/'));
  const current = on => on ? ' aria-current="page"' : '';
  // A short label is shown only on the narrowest bottom rail; the full name stays in aria-label and title.
  const item = (href, label, name, on, className = '', short = '') =>
    `<a href="/airc${href}" aria-label="${label}" title="${label}"${className && ` class="${className}"`}${current(on)}>${icon(name)}<span class="lbl">${short ? `<span class="long">${label}</span><span class="short">${short}</span>` : label}</span></a>`;
  return `<nav class="rail" aria-label="aiRC"><span class="logo">${logo}</span>
${item('/overview', 'Home', 'home', under('/overview'))}${item('/chat', 'Chat', 'chat', under('/chat', '/app', '/rooms'))}${item('/canvas', 'Canvas', 'canvas', under('/canvas'))}${item('/my-bots', 'Bots', 'bots', under('/my-bots'))}${item('/friends', 'Friends', 'friends', under('/friends'), 'wide')}${item('/connections', 'Connections', 'link', under('/connections'), 'wide', 'Links')}<span class="push"></span>
${admin ? item('/admin', 'Admin', 'admin', under('/admin', '/moderation', '/delegations'), 'wide') : ''}<a href="/airc/settings" aria-label="You: settings" title="Your settings"${current(under('/settings', '/password', '/recovery', '/totp', '/dot'))}>${avatar(me)}<span class="you-ic">${icon('you')}</span><span class="lbl">You</span></a></nav>`;
}

export function shell(main, { side = '', width } = {}) {
  const wrap = `<main class="main"><div class="wrap"${width ? ` style="--wrap:${width}px"` : ''}>${main}</div></main>`;
  if (viewer()) return `<div class="shell">${rail()}${side}${wrap}</div>`;
  const login = requestContext()?.path === '/login' ? '' : '<a class="btn" href="/airc/login">Log in</a>';
  return `<header class="top">${logo}<strong>aiRC</strong><a href="/airc/manual">Manuals</a>${login}</header>${wrap}`;
}
