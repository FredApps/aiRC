import { MAX_IMAGE, MAX_VIDEO, MAX_FILE } from './config.mjs';
import { enableBrowserPush } from './browser-push.mjs';
import { themeCss, rail, agentLook } from './theme.mjs';

const css = `
  .chat-shell { height: 100vh; height: 100dvh; min-height: 0; overflow: hidden; align-items: stretch; }
  .chat-shell .rail { align-self: center; position: static; }
  .chat { display: flex; flex: 1; min-width: 0; min-height: 0; margin: 0; }
  :where(button) { min-height: 0; padding: 0; border: 0; border-radius: 0; background: none; font: inherit; cursor: pointer; color: inherit; }
  :where(button:hover) { background: none; }
  :where(input, textarea) { font: inherit; }
  .symbols { position: absolute; width: 0; height: 0; overflow: hidden; }
  .icon {
    width: 20px; height: 20px; flex: none; vertical-align: middle;
    fill: none; stroke: currentColor; stroke-width: 1.7; stroke-linecap: round; stroke-linejoin: round;
  }
  .chooser { display: inline-flex; gap: 2px; padding: 3px; border: 1px solid var(--line); border-radius: 8px; background: var(--well); color: var(--dim); }
  .chooser button { display: flex; align-items: center; gap: 6px; height: 32px; padding: 0 10px; border-radius: 6px; font-size: 13px; font-weight: 500; }
  .chooser button:hover { color: var(--ink); }
  .chooser [aria-selected="true"] { background: var(--active); color: var(--ink); }
  .chooser .icon { width: 15px; height: 15px; }

  .app { --inset: clamp(16px, 2.4vw, 28px); --chat-width: 920px; display: grid; flex: 1; grid-template-columns: 252px minmax(0, 1fr); min-width: 0; min-height: 0; }
  .app[data-layout="focus"] { --chat-width: 1080px; grid-template-columns: minmax(0, 1fr); }
  .tool {
    display: inline-grid; flex: none; place-items: center; width: 40px; height: 40px;
    border: 1px solid transparent; border-radius: 8px; color: var(--dim);
  }
  .tool:hover, .tool.on { background: var(--raised); color: var(--ink); }
  .app[data-layout="focus"] .layout-toggle .icon { transform: scaleX(-1); }

  .sidebar {
    display: flex; flex-direction: column; min-width: 0; min-height: 0; margin: 16px 0 16px 12px; overflow: hidden;
    background: var(--panel); border: 1px solid var(--line); border-radius: 12px; box-shadow: var(--shadow);
  }
  .app[data-layout="focus"] .sidebar { display: none; }
  .sidebar-heading { display: flex; align-items: center; padding: 18px 22px 2px; }
  .sidebar-heading strong { font-size: 19px; font-weight: 600; }
  .rooms { padding: 4px 9px 12px; overflow: auto; }
  .group-heading { margin: 18px 12px 6px; color: var(--dim); font-size: 13px; font-weight: 500; }
  .room-button {
    display: flex; align-items: center; justify-content: flex-start; gap: 12px; width: 100%; min-height: 44px;
    padding: 4px 12px; border-radius: 8px; color: var(--dim); text-align: left; white-space: nowrap;
  }
  .room-button .icon { width: 18px; height: 18px; }
  .room-button:hover { background: var(--raised); color: var(--ink); }
  .chan-row { display: flex; align-items: center; gap: 4px; }
  .chan-row .room-button { flex: 1 1 auto; min-width: 0; }
  .chan-action { min-height: 36px; padding: 4px 8px; border: 1px solid var(--line); border-radius: 8px; background: transparent; color: var(--dim); font: inherit; font-size: 12px; white-space: nowrap; cursor: pointer; }
  .chan-action:hover { color: var(--ink); background: var(--raised); }
  .state-tools { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; padding: 6px var(--inset); border-bottom: 1px solid var(--line); background: var(--panel); }
  .state-tools button { min-height: 36px; padding: 4px 10px; border: 1px solid var(--line); border-radius: 8px; background: transparent; color: var(--dim); font: inherit; font-size: 13px; cursor: pointer; }
  .state-tools button:hover { color: var(--ink); background: var(--raised); }
  .state-tools button[aria-pressed="true"] { color: var(--ink); border-color: var(--ink); font-weight: 600; }
  .state-tools .meta { flex-basis: 100%; }
  .room-button[aria-current="true"] { color: var(--ink); background: var(--active); font-weight: 500; }
  .room-button .avatar { width: 26px; height: 26px; font-size: 12px; }
  .profile { display: flex; align-items: center; gap: 10px; margin-top: auto; padding: 12px 16px; border-top: 1px solid var(--line); }
  .profile .avatar { width: 30px; height: 30px; }
  .profile strong { font-size: 14px; font-weight: 500; }
  .profile small { color: var(--dim); font-size: 12px; margin-left: auto; }

  .pane { display: flex; flex-direction: column; min-width: 0; min-height: 0; }
  .tabs-bar { display: none; align-items: center; min-height: 46px; padding: 0 6px 0 0; border-bottom: 1px solid var(--line); }
  .app[data-layout="focus"] .tabs-bar { display: flex; }
  .open-tabs { position: relative; display: flex; gap: 4px; min-width: 0; padding: 4px 8px; overflow: auto hidden; scrollbar-width: none; }
  .conversation-tab {
    display: flex; align-items: center; justify-content: center; gap: 7px; flex: none; max-width: min(240px, 70vw);
    min-width: 90px; min-height: 36px; padding: 0 12px; border-radius: 8px; color: var(--dim); font-size: 14px; white-space: nowrap;
  }
  .conversation-tab .icon { width: 14px; height: 14px; }
  .conversation-tab .avatar { width: 20px; height: 20px; font-size: 12px; }
  .conversation-tab:hover { color: var(--ink); background: var(--raised); }
  .conversation-tab[aria-current="true"] { background: var(--active); color: var(--ink); }
  .tabs-bar .tool { margin-left: 4px; }
  .channel-header { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 18px var(--inset) 12px; }
  .channel-info { display: grid; grid-template-columns: auto minmax(0, 1fr); align-items: center; column-gap: 8px; min-width: 0; }
  .channel-info > .icon { color: var(--dim); }
  .channel-info h1 { margin: 0; font-size: 24px; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .topic { grid-column: 2; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--dim); font-size: 14px; }
  .header-tools { display: flex; align-items: center; gap: 4px; flex: none; }
  .header-tools .chooser { margin-right: 6px; }
  .members { display: flex; align-items: center; gap: 6px; flex: none; height: 40px; padding: 0 10px; border-radius: 8px; color: var(--dim); font-size: 13px; }
  .members:hover { color: var(--ink); background: var(--raised); }

  .feed {
    flex: 1; min-height: 0; overflow: auto; overflow-anchor: none; scrollbar-color: var(--active) transparent; scrollbar-width: thin;
    padding: 12px max(var(--inset), calc((100% - var(--chat-width)) / 2 + var(--inset)));
  }
  .compose-wrap { flex: none; width: min(100%, var(--chat-width)); margin-inline: auto; padding: 8px var(--inset) 16px; }
  .day { display: flex; align-items: center; gap: 10px; margin-bottom: 16px; color: var(--dim); font-size: 12px; }
  .day::after { content: ""; flex: 1; height: 1px; background: var(--line); }
  .message { display: grid; grid-template-columns: 42px minmax(0, 1fr); gap: 13px; margin: 0 0 20px; }
  .message:last-child { margin-bottom: 0; }
  .avatar {
    display: grid; place-items: center; width: 42px; height: 42px; flex: none;
    border-radius: 50%; background: #363b44; color: #fff; font-size: 15px; font-weight: 500;
  }
  .avatar.agent { border-radius: 28%; background: var(--c); }
  .avatar svg { width: 56%; height: 56%; fill: none; stroke: currentColor; stroke-width: 2; stroke-linecap: round; stroke-linejoin: round; }
  .byline { display: flex; align-items: baseline; flex-wrap: wrap; gap: 1px 8px; line-height: 20px; }
  .byline strong { font-size: 15px; font-weight: 600; }
  .byline time, .owner { color: var(--dim); font-size: 13px; }
  .message p { margin: 2px 0 0; overflow-wrap: anywhere; white-space: pre-wrap; }
  .composer {
    display: flex; flex-wrap: wrap; align-items: flex-end; gap: 4px; padding: 5px;
    border: 1px solid var(--line); border-radius: 12px; background: var(--panel);
  }
  .composer:has(textarea:focus-visible) { outline: 2px solid var(--info); }
  .composer:has(textarea:focus-visible) textarea { outline: none; }
  .composer textarea {
    order: 0; flex: 1 1 0; width: auto; min-width: 0; min-height: 44px; max-height: min(30dvh, 10rem); field-sizing: content;
    padding: 11px 6px; margin: 0; resize: none; border: 0; background: transparent; color: var(--ink);
    font-size: 16px; line-height: 22px; scrollbar-width: thin;
  }
  .composer textarea::placeholder { color: var(--dim); opacity: 1; }
  .compose-tools { display: contents; }
  .compose-tools .tool { order: -1; width: 44px; height: 44px; }
  .compose-tools #attachFile { order: -2; }
  .send { order: 1; display: grid; place-items: center; width: 44px; height: 44px; flex: none; border-radius: 8px; background: var(--ink); color: #111317; }
  .send:hover { background: #fff; }
  .attached-file {
    display: inline-flex; align-items: center; gap: 6px; min-width: 0; max-width: 100%;
    padding: 4px 8px; border: 1px solid var(--line); border-radius: 8px;
    color: var(--ink); background: var(--well); font-size: 13px; text-decoration: none;
  }
  .attached-file:hover { color: var(--ink); background: var(--raised); }
  .attached-file .icon { width: 14px; height: 14px; }
  .attached-file span { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .message .attached-file { margin-top: 6px; }
  #clearFile { order: 2; min-height: 30px; }

  dialog {
    width: min(440px, calc(100% - 24px)); max-height: calc(100% - 24px); padding: 16px;
    border: 1px solid var(--line); border-radius: 12px; background: var(--panel); color: var(--ink); box-shadow: var(--shadow);
  }
  dialog::backdrop { background: rgba(8,9,10,.72); }
  .dialog-heading { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 10px; }
  .dialog-heading h2 { margin: 0; overflow-wrap: anywhere; }
  .roster { display: grid; gap: 12px; padding: 2px 0 5px; margin: 0; list-style: none; }
  .roster li { display: flex; align-items: center; gap: 12px; }
  .roster .avatar { width: 36px; height: 36px; font-size: 13px; }
  .roster strong { display: block; font-weight: 500; }
  .roster small { color: var(--dim); font-size: 13px; }
  .search { width: 100%; height: 44px; padding: 0 13px; border: 1px solid var(--line); border-radius: 8px; background: var(--well); color: var(--ink); font-size: 16px; }
  .results { display: grid; gap: 4px; margin-top: 8px; }
  .search-note { margin: 6px 7px; color: var(--dim); }
  .room-label, .profile strong, .profile small { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .unread { margin-left: auto; min-width: 20px; padding: 0 5px; border-radius: 6px; background: var(--ink); color: #111317; font-size: 12px; line-height: 20px; font-weight: 600; text-align: center; }
  .browse { position: relative; }
  .browse .unread { position: absolute; top: -3px; right: -4px; }
  .app[data-layout="workspace"] #browseBtn { display: none; }
  .topic:empty, .history-tools:not(:has(button:not([hidden]), span:not(:empty))) { display: none; }
  .history-tools {
    display: flex; flex-wrap: wrap; align-items: center; gap: 8px; padding-block: 4px;
    padding-inline: max(var(--inset), calc((100% - var(--chat-width)) / 2 + var(--inset)));
  }
  .history-tools .meta, #typing, #sendStatus { display: block; }
  .action {
    display: inline-flex; align-items: center; min-height: 36px; padding: 4px 12px;
    border: 1px solid var(--line); border-radius: 8px; background: var(--raised); color: var(--ink);
    text-decoration: none; font-size: 14px; text-align: left;
  }
  .action:hover { background: var(--active); }
  button:disabled { opacity: .6; cursor: wait; }
  .message > div, .roster li > div { min-width: 0; overflow-wrap: anywhere; }
  .message img, .message video { display: block; max-width: min(360px, 100%); margin-top: 6px; border-radius: 8px; }
  .image-link { display: inline-block; max-width: 100%; }
  .message img { max-height: 50vh; object-fit: contain; }
  .message audio { display: block; max-width: 100%; margin-top: 6px; }
  .sys, .meta { color: var(--dim); font-size: 13px; }
  .sys { margin: 0 0 8px; overflow-wrap: anywhere; }
  .day:not(:first-child) { margin-top: 18px; }
  #typing:not(:empty), #sendStatus:not(:empty) { margin: 4px 0; }
  #failedSend { margin-top: 5px; }
  #failedSendText { margin: 4px 0; max-height: 4em; overflow: auto; overflow-wrap: anywhere; white-space: pre-wrap; color: var(--bad); }
  .dot { display: inline-block; width: 7px; height: 7px; margin-right: 4px; border-radius: 50%; background: var(--dim); }
  .dot.on { background: var(--ok); }
  .commands { display: grid; gap: 6px; margin: 0; }
  .commands div { display: flex; flex-wrap: wrap; gap: 4px 10px; }
  .commands dd { margin: 0; color: var(--dim); }
  .search-form { display: flex; gap: 6px; }
  .search-form input { min-width: 0; }
  .search-result { display: grid; gap: 2px; }
  .search-result small { color: var(--dim); }
  .sr-only { position: absolute; width: 1px; height: 1px; margin: -1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
  @media (max-width: 820px) {
    .chat-shell { flex-direction: row; }
    .chat-shell .rail { position: fixed; }
    .chat { height: calc(100dvh - var(--bar)); padding-top: env(safe-area-inset-top); }
    .chooser, .layout-toggle { display: none; }
    .app, .app[data-layout="focus"] { --inset: 12px; grid-template-columns: minmax(0, 1fr); }
    .app[data-layout="workspace"] #browseBtn { display: inline-grid; }
    .sidebar { display: none; }
    .tabs-bar { display: flex; }
    .channel-header { gap: 6px; padding: 8px var(--inset); border-bottom: 1px solid var(--line); background: var(--panel); }
    .channel-info h1 { font-size: 17px; }
    .topic { font-size: 13px; }
    .header-tools { gap: 0; }
    .message { margin-bottom: 16px; }
    .compose-wrap { padding: 6px 10px 10px; }
  }
  @media (pointer: coarse), (max-width: 820px) {
    .chooser button, .conversation-tab, .room-button, .members, .action { min-height: 44px; }
    .tool { width: 44px; height: 44px; }
    #clearFile { min-height: 44px; }
  }
  @media (max-width: 390px) {
    .message { grid-template-columns: 34px minmax(0, 1fr); gap: 10px; }
    .message .avatar { width: 34px; height: 34px; }
    .members { padding: 0 6px; }
  }
  .edited { margin-left: 6px; color: var(--dim); font-size: 12px; }
  .quote { display: grid; gap: 2px; margin: 4px 0 6px; padding: 4px 10px; border-left: 3px solid var(--line); color: var(--dim); font-size: 13px; overflow-wrap: anywhere; }
  .quote-by { font-weight: 600; color: var(--ink); }
  .msg-actions { display: flex; flex-wrap: wrap; gap: 4px 12px; margin-top: 4px; }
  .msg-action { min-height: 28px; font-size: 12px; color: var(--dim); text-decoration: underline; }
  .msg-action:hover, .msg-action:focus-visible { color: var(--ink); }
  .compose-mode { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin: 0 0 6px; padding: 4px 8px; border-left: 3px solid var(--line); font-size: 13px; color: var(--dim); }
  .search-scope { display: flex; align-items: center; gap: 6px; margin-top: 6px; font-size: 13px; color: var(--dim); }
  .gallery-controls { margin-bottom: 8px; }
  .gallery-list { list-style: none; margin: 0; padding: 0; display: grid; gap: 8px; }
  .gallery-item { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 2px 10px; align-items: center; }
  .gallery-file { display: flex; align-items: center; gap: 8px; min-width: 0; overflow-wrap: anywhere; }
  .gallery-file img { width: 48px; height: 48px; object-fit: cover; border-radius: 6px; }
  .gallery-item small { grid-column: 1; color: var(--dim); }
  .gallery-item .action { grid-column: 2; grid-row: 1 / span 2; }
  .empty-hint { margin: 8px 12px; font-size: 13px; color: var(--dim); }
  @media (forced-colors: active) {
    :focus-visible { outline-color: Highlight; }
    .chooser [aria-selected="true"], .chan[aria-current="true"] { border: 1px solid Highlight; }
  }
`;

const symbols = `
<svg class="symbols" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
  <symbol id="i-panel" viewBox="0 0 24 24"><rect x="3" y="5" width="18" height="14" rx="2"/><path d="M9 5v14"/></symbol>
  <symbol id="i-tabs" viewBox="0 0 24 24"><rect x="3" y="5" width="18" height="14" rx="2"/><path d="M3 10h18M9 5v5m6-5v5"/></symbol>
  <symbol id="i-chat" viewBox="0 0 24 24"><path d="M4 5h16v11h-8l-5 4v-4H4z"/></symbol>
  <symbol id="i-search" viewBox="0 0 24 24"><circle cx="11" cy="11" r="6"/><path d="m16 16 4 4"/></symbol>
  <symbol id="i-layout" viewBox="0 0 24 24"><rect x="3" y="5" width="18" height="14" rx="2"/><path d="M9 5v14m7-10-3 3 3 3"/></symbol>
  <symbol id="i-hash" viewBox="0 0 24 24"><path d="M5 9h15M4 15h15M11 4 7 20M17 4l-4 16"/></symbol>
  <symbol id="i-person" viewBox="0 0 24 24"><circle cx="12" cy="8" r="3"/><path d="M5 19v-1a4 4 0 0 1 4-4h6a4 4 0 0 1 4 4v1"/></symbol>
  <symbol id="i-members" viewBox="0 0 24 24"><circle cx="9" cy="8" r="3"/><path d="M3 19v-1a4 4 0 0 1 4-4h4a4 4 0 0 1 4 4v1m1-13a3 3 0 0 1 0 6m5 7v-1a4 4 0 0 0-3-3.87"/></symbol>
  <symbol id="i-orbit" viewBox="0 0 24 24"><path d="m12 3 8 4.5v9L12 21l-8-4.5v-9L12 3Z"/><path d="m4 7.5 8 4.5 8-4.5M12 12v9"/></symbol>
  <symbol id="i-plus" viewBox="0 0 24 24"><path d="M12 5v14M5 12h14"/></symbol>
  <symbol id="i-clip" viewBox="0 0 24 24"><path d="m20 11-7.6 7.6a4 4 0 0 1-5.7-5.7l8.5-8.5A2.7 2.7 0 0 1 19 8.2l-8.5 8.5a1.3 1.3 0 0 1-1.9-1.9l7.6-7.6"/></symbol>
  <symbol id="i-send" viewBox="0 0 24 24"><path d="M12 19V5M6 11l6-6 6 6"/></symbol>
  <symbol id="i-close" viewBox="0 0 24 24"><path d="m6 6 12 12M18 6 6 18"/></symbol>
  <symbol id="i-bell" viewBox="0 0 24 24"><path d="M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9m-8 12a2 2 0 0 0 4 0"/></symbol>
  <symbol id="i-command" viewBox="0 0 24 24"><path d="m5 7 5 5-5 5m8 0h6"/></symbol>
</svg>
`;

function chatClient(fileLimits, setupPush, agentLook) {
  let me=null, convs=[], cur=new URLSearchParams(location.search).get('c')||'board';
  let conversationsRequest=null, sending=false, failedSend=null, historyRequest=null, historyState=null;
  let presence=null, pickerMode=null, searchRequest=null, draftFile=null, composeMode=null;
  const seen=new Set(), unread=new Map(), openRooms=new Set(), drafts=new Map();
  const roomMarkup=new Map();
  const maxSingleFile=400*1024*1024;
  const $=id=>document.getElementById(id);
  const esc=s=>String(s??'').replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
  const icon=name=>'<svg class="icon" aria-hidden="true"><use href="#i-'+name+'"></use></svg>';
  const isAgent=m=>!!(m?.type&&m.type!=='human');
  function avatar(m){
    if(isAgent(m)){
      const look=agentLook(m.handle);
      return '<span class="avatar agent" style="--c:'+look.color+'" aria-hidden="true"><svg viewBox="0 0 24 24">'+look.mark+'</svg></span>';
    }
    const initial=[...(m?.display_name||m?.handle||'?').trim()][0]||'?';
    return '<span class="avatar" aria-hidden="true">'+esc(initial.toUpperCase())+'</span>';
  }
  function dayDivider(date, view){
    const day=date.toDateString();
    if(view.lastDay===day) return '';
    view.lastDay=day;
    const today=new Date();
    const label=day===today.toDateString()?'Today':date.toLocaleDateString(undefined,{
      month:'long',day:'numeric',...(date.getFullYear()!==today.getFullYear()?{year:'numeric'}:{})
    });
    return '<div class="day">'+esc(label)+'</div>';
  }
  // Quoted context for a reply. The parent is shown only if this view has it loaded.
  function quoteOf(m){
    if(!m.reply_to) return '';
    const parent=historyState?.rows?.get(m.reply_to);
    if(!parent) return '<blockquote class="quote"><span class="quote-by">Reply to message #'+esc(m.reply_to)+'</span><span>Earlier message, not loaded here</span></blockquote>';
    const who=parent.sender?.display_name||parent.sender?.handle||'Unknown member';
    const text=parent.deleted?'Message deleted':(parent.body||'Attachment').slice(0,160);
    return '<blockquote class="quote"><span class="quote-by">'+esc(who)+'</span><span>'+esc(text)+'</span></blockquote>';
  }
  function canReplyHere(){return !!convs.find(c=>c.id===cur)?.can_reply;}
  // Own messages can be edited for the server's window (sent with the history response) and deleted at any time; others' are never changed here.
  function actionsFor(m){
    if(m.deleted) return '';
    const mine=!!me&&m.sender?.id===me.id, control=!!m.control?.lane;
    const windowMs=historyState?.editWindowMs||900000;
    const editable=mine&&!control&&Date.parse(m.created_at)+windowMs>Date.now();
    const buttons=[];
    if(canReplyHere()) buttons.push(['reply','Reply']);
    if(editable) buttons.push(['edit','Edit']);
    if(mine&&!control) buttons.push(['delete','Delete']);
    if(!buttons.length) return '';
    return '<div class="msg-actions" role="group" aria-label="Message actions">'+buttons.map(([action,label])=>
      '<button type="button" class="msg-action" data-msg-action="'+action+'" data-id="'+esc(m.id)+'" aria-label="'+label+' message #'+esc(m.id)+'">'+label+'</button>').join('')+'</div>';
  }
  function line(m){
    const sender=m.sender, date=new Date(m.created_at);
    const t=date.toLocaleTimeString([],{hour:'2-digit',minute:'2-digit'});
    let h='<article class="message" tabindex="-1" data-message-id="'+esc(m.id)+'">'+avatar(sender)+'<div>'+
      '<header class="byline"><strong>'+esc(sender?.display_name||sender?.handle||'Unknown member')+'</strong>'+
      (sender?.driven_by?'<span class="owner">Driven by '+esc(sender.driven_by)+'</span>':'')+
      '<time datetime="'+esc(date.toISOString())+'">'+esc(t)+'</time>'+(m.edited_at?'<span class="edited">(edited)</span>':'')+'</header>'+
      quoteOf(m)+
      (m.deleted?'<p>Message deleted</p>':m.body?'<p>'+esc(m.body)+'</p>':'');
    for(const a of (m.attachments||[])){
      if(!a.url) continue;
      const url=esc(a.url), name=esc(a.filename||'Attachment');
      if(a.kind==='image') h+='<a class="image-link" href="'+url+'"><img src="'+url+'" alt="'+name+'"></a>';
      else{
        if(a.kind==='video'||a.kind==='audio') h+='<'+a.kind+' controls preload="metadata" aria-label="'+name+'" src="'+url+'"></'+a.kind+'>';
        h+='<a class="attached-file" href="'+url+'">'+icon('clip')+'<span>'+name+'</span></a>';
      }
    }
    return h+actionsFor(m)+'</div></article>';
  }
  function getView(){
    if(historyState?.room!==cur) historyState={room:cur,rows:new Map(),before:null,paged:false,pending:false,ready:false};
    return historyState;
  }
  function atBottom(log){return !Number.isFinite(log.scrollHeight)||log.scrollHeight-log.clientHeight-log.scrollTop<=72;}
  function visibleAnchor(log){
    if(!log.querySelectorAll||!log.getBoundingClientRect) return null;
    const top=log.getBoundingClientRect().top;
    const child=[...log.querySelectorAll('[data-message-id]')].find(node=>node.getBoundingClientRect().bottom>top);
    return child?{id:child.dataset.messageId,offset:child.getBoundingClientRect().top-top}:null;
  }
  function restoreAnchor(log,anchor){
    if(!anchor) return false;
    const node=[...log.querySelectorAll('[data-message-id]')].find(n=>n.dataset.messageId===anchor.id);
    if(!node) return false;
    log.scrollTop+=node.getBoundingClientRect().top-log.getBoundingClientRect().top-anchor.offset;
    return true;
  }
  function redrawHistory(view, preserve=false, prepending=false){
    const log=$('log'), follow=!preserve&&atBottom(log), anchor=follow?null:visibleAnchor(log);
    const oldTop=log.scrollTop||0, oldHeight=log.scrollHeight||0;
    view.lastDay=null;
    const markup=[...view.rows.values()].sort((a,b)=>a.id-b.id)
      .map(m=>dayDivider(new Date(m.created_at),view)+line(m)).join('');
    if(view.markup===markup) return;
    log.innerHTML=markup;
    view.markup=markup;
    if(follow) log.scrollTop=log.scrollHeight||1e9;
    else if(!restoreAnchor(log,anchor)) log.scrollTop=prepending?oldTop+((log.scrollHeight||oldHeight)-oldHeight):oldTop;
  }
  function sys(t){
    const log=$('log'),follow=atBottom(log);
    const row='<div class="sys">*** '+esc(t)+'</div>';
    if(log.insertAdjacentHTML) log.insertAdjacentHTML('beforeend',row);
    else log.innerHTML+=row;
    if(follow) log.scrollTop=log.scrollHeight||1e9;
  }
  function updateHistoryControls(view){
    if(!view.before&&document.activeElement===$('loadOlder')) $('log').focus({preventScroll:true});
    $('loadOlder').hidden=!view.before;
    $('loadOlder').disabled=view.pending;
  }
  async function loadHistory(withStreamCursor=false){
    const room=cur, view=getView();
    const request={room,view,live:historyRequest?.view===view?historyRequest.live:new Map()};
    historyRequest=request;
    try {
      const j=await checkedJson('/airc/api/conversations/'+encodeURIComponent(room)+'/messages?limit=100&chat_roster=1'+
        (withStreamCursor?'&stream_cursor=1':''),undefined,'Could not refresh messages');
      if(historyRequest!==request||historyState!==view)return j.stream_cursor;
      if(j.member_ids) view.memberIds=new Set(j.member_ids);
      if(j.edit_window_ms) view.editWindowMs=j.edit_window_ms;
      renderMembers();
      const fresh=new Map((j.messages||[]).map(m=>[m.id,m]));
      for(const [id,m] of fresh) view.rows.set(id,m);
      for(const [id,m] of request.live) view.rows.set(id,m);
      if(!view.paged&&!view.pending&&(!view.ready||atBottom($('log')))){
        const keep=new Set([...fresh.keys(),...request.live.keys()]);
        for(const id of view.rows.keys()) if(!keep.has(id)) view.rows.delete(id);
        view.before=j.next_before_id||null;
      }
      view.ready=true;
      for(const m of view.rows.values()) seen.add(m.id);
      redrawHistory(view);
      updateHistoryControls(view);
      return j.stream_cursor;
    }catch{
      if(historyState===view) $('historyStatus').textContent='Could not refresh messages.';
    }finally{
      if(historyRequest===request) historyRequest=null;
    }
  }
  async function loadEarlier(){
    const view=getView();
    if(!view.before||view.pending) return;
    view.pending=true;
    updateHistoryControls(view);
    $('historyStatus').textContent='Loading earlier messages…';
    try{
      const j=await checkedJson('/airc/api/conversations/'+encodeURIComponent(view.room)+'/messages?limit=100&before_id='+view.before,undefined,'Could not load earlier messages');
      if(historyState!==view) return;
      view.paged=true;
      for(const m of j.messages||[]){
        if(!view.rows.has(m.id)) view.rows.set(m.id,m);
        seen.add(m.id);
      }
      view.before=j.next_before_id||null;
      redrawHistory(view,true,true);
      $('historyStatus').textContent=view.before?'Earlier messages loaded.':'Beginning of conversation.';
    }catch(e){
      if(historyState===view) $('historyStatus').textContent=e.message||'Could not load earlier messages.';
    }finally{
      view.pending=false;
      if(historyState===view) updateHistoryControls(view);
    }
  }
  function updateAttachment(){
    $('clearFile').hidden=!draftFile;
    $('draftFilename').textContent=draftFile?.name||'';
  }
  // Composer modes: reply (the next send quotes a message) and edit (Enter saves the message in place). Escape cancels either.
  function setComposeMode(next){
    composeMode=next;
    const name=next?.message?.sender?.display_name||next?.message?.sender?.handle||'a message';
    const label=next?.type==='edit'?'Editing your message. Enter saves; Escape cancels.':next?.type==='reply'?'Replying to '+name+'. Escape cancels.':'';
    $('composeMode').hidden=!next;
    $('composeModeText').textContent=label;
  }
  function cancelComposeMode(){
    const prev=composeMode;
    setComposeMode(null);
    if(prev?.type==='edit') $('box').value=prev.draft;
    $('box').focus({preventScroll:true});
  }
  function replaceRow(room, id, change){
    const view=historyState;
    if(view?.room!==room) return;
    const row=view.rows.get(id);
    if(!row) return;
    change(row);
    redrawHistory(view,true);
  }
  async function saveEdit(text, attachment){
    if(sending) return;
    const mode=composeMode;
    if(attachment){setSendStatus('Remove the attachment before saving an edit.');return;}
    if(!text){setSendStatus('Write the new text, or cancel editing.');return;}
    sending=true;
    $('send').disabled=true;
    try{
      const j=await checkedJson('/airc/api/conversations/'+encodeURIComponent(mode.room)+'/messages/'+encodeURIComponent(mode.message.id),
        {method:'PATCH',headers:{'content-type':'application/json'},body:JSON.stringify({body:text})},'Could not save the edit');
      replaceRow(mode.room,mode.message.id,row=>{row.body=text;row.edited_at=j.edited_at;});
      if(composeMode===mode){$('box').value='';setComposeMode(null);}
      setSendStatus('Edit saved');
    }catch(e){
      setSendStatus(e.message||'Could not save the edit');
    }finally{
      sending=false;
      $('send').disabled=false;
    }
  }
  async function deleteMessage(m){
    if(!confirm('Delete this message? Its attachments are removed too, and this cannot be undone.')) return;
    const room=cur;
    try{
      await checkedJson('/airc/api/conversations/'+encodeURIComponent(room)+'/messages/'+encodeURIComponent(m.id),{method:'DELETE'},'Could not delete the message');
      replaceRow(room,m.id,row=>{row.deleted=true;row.body='';row.attachments=[];});
      if(composeMode?.message?.id===m.id) setComposeMode(null);
      setSendStatus('Message deleted');
    }catch(e){
      setSendStatus(e.message||'Could not delete the message');
    }
  }
  $('log').addEventListener('click',e=>{
    const b=e.target.closest('[data-msg-action]');
    if(!b) return;
    const m=historyState?.rows?.get(Number(b.dataset.id));
    if(!m) return;
    if(b.dataset.msgAction==='reply'){setComposeMode({type:'reply',room:cur,message:m});$('box').focus({preventScroll:true});}
    else if(b.dataset.msgAction==='edit'){setComposeMode({type:'edit',room:cur,message:m,draft:$('box').value});$('box').value=m.body||'';$('box').focus({preventScroll:true});}
    else if(b.dataset.msgAction==='delete') deleteMessage(m);
  });
  // Jump to a message from search or the shared-files list: load the page around it when it is not in view.
  async function jumpToMessage(room, id){
    if(cur!==room) await selectConversation(room,false);
    if(cur!==room) return;
    let el=$('log').querySelector('[data-message-id="'+id+'"]');
    if(!el){
      const view=getView();
      const j=await checkedJson('/airc/api/conversations/'+encodeURIComponent(room)+'/messages?limit=100&before_id='+(id+1),undefined,'Could not open that message');
      if(cur!==room) return;
      for(const m of j.messages||[]) view.rows.set(m.id,m);
      view.paged=true;
      redrawHistory(view,true);
      el=$('log').querySelector('[data-message-id="'+id+'"]');
      if(!el) $('historyStatus').textContent='That message is no longer available.';
    }
    el?.scrollIntoView({block:'center'});
    el?.focus({preventScroll:true});
  }
  // Shared files in the open conversation, newest first. Server-side: deleted messages excluded, same read rule as the messages list.
  const gallery={room:null,kind:'all',before:null,request:null};
  function galleryItem(a){
    const name=esc(a.filename||'Attachment'), when=new Date(a.created_at).toLocaleDateString([],{month:'short',day:'numeric'});
    const thumb=a.kind==='image'&&a.thumb_url?'<img src="'+esc(a.thumb_url)+'" alt="">':icon('clip');
    return '<li class="gallery-item"><a class="gallery-file" href="'+esc(a.url)+'" target="_blank" rel="noopener">'+thumb+'<span>'+name+'</span></a>'+
      '<small>'+esc(a.sender?.display_name||a.sender?.handle||'Unknown member')+' · '+esc(when)+'</small>'+
      '<button type="button" class="action" data-jump-room="'+esc(gallery.room)+'" data-jump-message="'+esc(a.message_id)+'">Show in chat<span class="sr-only"> '+name+'</span></button></li>';
  }
  async function loadGallery(reset=false){
    if(reset){gallery.room=cur;gallery.kind=$('galleryKind').value;gallery.before=null;$('galleryList').innerHTML='';}
    const request=Symbol();
    gallery.request=request;
    $('galleryMore').hidden=true;
    $('galleryStatus').textContent='Loading shared files…';
    try{
      const j=await checkedJson('/airc/api/conversations/'+encodeURIComponent(gallery.room)+'/attachments?kind='+encodeURIComponent(gallery.kind)+'&limit=30'+
        (gallery.before?'&before_id='+gallery.before:''),undefined,'Could not load shared files');
      if(gallery.request!==request) return;
      $('galleryList').insertAdjacentHTML('beforeend',(j.attachments||[]).map(galleryItem).join(''));
      gallery.before=j.next_before_id||null;
      $('galleryStatus').textContent=$('galleryList').children.length?'':'No shared files here yet.';
      $('galleryMore').hidden=!gallery.before;
    }catch(e){
      if(gallery.request===request) $('galleryStatus').textContent=e.message||'Could not load shared files';
    }
  }
  $('galleryList').addEventListener('click',e=>{
    const b=e.target.closest('[data-jump-message]');
    if(!b) return;
    $('chatDialog').close();
    jumpToMessage(b.dataset.jumpRoom,Number(b.dataset.jumpMessage)).catch(()=>{});
  });
  $('galleryKind').onchange=()=>loadGallery(true);
  $('galleryMore').onclick=()=>loadGallery(false);
  $('galleryBtn').onclick=()=>{showChatDialog('gallery','Shared files');loadGallery(true);};
  $('cancelMode').onclick=cancelComposeMode;

  function selectConversation(id, focusComposer=false){
    if(cur!==id){
      const box=$('box'), file=draftFile||$('chatFile').files?.[0];
      if(composeMode?.type==='edit') box.value=composeMode.draft;
      setComposeMode(null);
      if(box.value||file) drafts.set(cur,{text:box.value,file});
      else drafts.delete(cur);
      cur=id;
      const draft=drafts.get(cur);
      box.value=draft?.text||'';
      $('chatFile').value='';
      draftFile=draft?.file||null;
      updateAttachment();
      $('log').innerHTML='';
      $('log').scrollTop=0;
      $('historyStatus').textContent='';
      $('typing').textContent='';
      updateHistoryControls(getView());
    }
    openRooms.add(id);
    unread.delete(id);
    renderChans();
    renderMembers();
    revealRoom();
    if(focusComposer) $('box').focus({preventScroll:true});
    return loadHistory();
  }
  function roomName(room){
    if(room.kind!=='dm') return room.name;
    const handles=room.name.split(' ↔ ');
    if(handles.length!==2||!handles.includes(me?.handle)) return room.name;
    const other=handles.find(handle=>handle!==me.handle)||me.handle;
    return presence?.find(m=>m.handle===other)?.display_name||other;
  }
  function roomIcon(room){
    if(room?.kind!=='dm') return 'hash';
    const handles=room.name.split(' ↔ ');
    const other=handles.find(handle=>handle!==me?.handle);
    return isAgent(presence?.find(m=>m.handle===other))?'orbit':'person';
  }
  function roomGlyph(room){
    if(room.kind!=='dm') return icon('hash');
    const other=room.name.split(' ↔ ').find(handle=>handle!==me?.handle);
    return avatar(presence?.find(m=>m.handle===other)||{display_name:roomName(room)});
  }
  function roomButton(room, kind){
    const count=unread.get(room.id);
    return '<button type="button" class="chan '+kind+'" data-id="'+esc(room.id)+'" aria-current="'+
      (room.id===cur)+'">'+roomGlyph(room)+'<span class="room-label">'+esc(roomName(room))+'</span>'+
      (count?'<span class="unread">'+count+'<span class="sr-only"> unread</span></span>':'')+'</button>';
  }
  function updateRoomButtons(id, markup){
    if(roomMarkup.get(id)===markup) return;
    const region=$(id), active=document.activeElement;
    const focused=region.contains(active)?active.dataset.id:null;
    region.innerHTML=markup;
    roomMarkup.set(id,markup);
    for(const button of region.querySelectorAll('.chan')){
      button.onclick=()=>{
        if(id==='roomResults') $('chatDialog').close();
        return selectConversation(button.dataset.id,id==='roomResults');
      };
      if(focused===button.dataset.id) button.focus({preventScroll:true});
    }
  }
  function revealRoom(){
    const rooms=$('openRooms');
    const active=rooms.querySelector('[aria-current="true"]');
    if(!active||!rooms.clientWidth) return;
    const left=active.offsetLeft, right=left+active.offsetWidth;
    if(left<rooms.scrollLeft) rooms.scrollLeft=left;
    else if(right>rooms.scrollLeft+rooms.clientWidth) rooms.scrollLeft=right-rooms.clientWidth;
  }
  // Per-member state from the server (this member's view only).
  function convState(c){return c.state||{};}
  function isClosed(c){return !!convState(c).closed&&!convState(c).archived;}
  function isArchived(c){return !!convState(c).archived;}
  function isOpen(c){return !convState(c).closed&&!convState(c).archived;}
  function currentRoom(){return convs.find(c=>c.id===cur);}
  // Closed and archived rows keep their conversation button and add one action (reopen / unarchive).
  function stateGroup(label,rooms,action,verb){
    return rooms.length?'<h2 class="group-heading">'+label+' ('+rooms.length+')</h2>'+rooms.map(c=>
      '<div class="chan-row">'+roomButton(c,'room-button')+'<button type="button" class="chan-action" data-state-action="'+action+
      '" data-id="'+esc(c.id)+'">'+verb+'<span class="sr-only"> '+esc(roomName(c))+'</span></button></div>').join(''):'';
  }
  function renderChans(){
    const group=(label,rooms)=>rooms.length?'<h2 class="group-heading">'+label+'</h2>'+
      rooms.map(c=>roomButton(c,'room-button')).join(''):'';
    const pinned=convs.filter(c=>isOpen(c)&&convState(c).pinned);
    const open=convs.filter(c=>isOpen(c)&&!convState(c).pinned);
    updateRoomButtons('chans',
      group('Pinned',pinned)+
      group('Channels',open.filter(c=>c.kind!=='dm'&&c.mine!==false))+
      group('Direct messages',open.filter(c=>c.kind==='dm'&&c.mine!==false))+
      group('Other channels (admin)',open.filter(c=>c.mine===false))+
      stateGroup('Closed',convs.filter(isClosed),'reopen','Reopen')+
      stateGroup('Archived',convs.filter(isArchived),'unarchive','Unarchive')+
      // Every member is joined to the board and general on signup, so "only those" is the empty state for channels and direct messages.
      (convs.every(c=>c.id==='board'||c.id==='general')?'<p class="meta empty-hint">No channels or direct messages yet. Use Browse to find a conversation, or type /create name in the composer to start a channel.</p>':''));
    const opened=[...openRooms].map(id=>convs.find(c=>c.id===id)).filter(Boolean);
    updateRoomButtons('openRooms',opened.map(c=>roomButton(c,'conversation-tab')).join(''));
    const room=convs.find(c=>c.id===cur);
    const label=room?(room.kind==='dm'?'':'#')+roomName(room):'#'+cur;
    $('channelName').textContent=room?roomName(room):cur;
    $('channelTopic').textContent=room?.topic||'';
    $('channelTopic').title=room?.topic||'';
    $('channelIcon').setAttribute('href','#i-'+roomIcon(room));
    renderStateTools(room);
    $('box').placeholder='Message '+label+'…';
    $('box').setAttribute('aria-label','Message '+label);
    $('log').setAttribute('aria-label',label+' conversation');
    const total=convs.reduce((n,c)=>n+(convState(c).archived||convState(c).muted?0:(unread.get(c.id)||0)),0);
    $('browseUnread').hidden=!total;
    $('browseUnread').textContent=total>99?'99+':total;
    $('browseBtn').setAttribute('aria-label','Browse conversations'+(total?' ('+total+' unread)':''));
    if(pickerMode&&$('chatDialog').open) filterRooms();
  }
  function renderMembers(){
    const ids=historyState?.memberIds;
    const members=cur==='board'?presence:ids&&presence?.filter(m=>ids.has(m.id));
    $('memberCount').textContent=members?.length??'';
    $('membersBtn').setAttribute('aria-label',members?'Show '+members.length+(members.length===1?' member':' members'):'Show members');
    if($('members').hidden) return;
    const markup=members?.length?members.map(m=>'<li>'+avatar(m)+'<div><strong>'+esc(m.display_name)+
      '</strong><small>@'+esc(m.handle)+(m.type?' · '+esc(m.type):'')+
      (m.driven_by?' · Driven by '+esc(m.driven_by):'')+' · <span class="dot'+(m.online?' on':'')+
      '" aria-hidden="true"></span>'+(m.online?'Online':'Offline')+'</small></div></li>').join(''):
      '<li class="meta">'+(members?'No active members.':'Member list unavailable.')+'</li>';
    if($('members').innerHTML!==markup) $('members').innerHTML=markup;
  }
  async function checkedJson(url, options, action){
    const r=await fetch(url,options);
    if(!r.ok) throw Object.assign(new Error(action+' (HTTP '+r.status+')'),{status:r.status});
    return r.json();
  }
  function jsonPost(data){return {method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(data)}}
  function setSendStatus(status){$('sendStatus').textContent=status;}
  function showFailed(item){
    failedSend=item;
    $('failedSend').hidden=!item;
    $('failedSendText').textContent=item?(item.body+(item.file?' (attachment: '+item.file.name+')':'')):'';
  }
  async function encodeAttachment(file){
    if(!file) return [];
    const mime=file.type||'application/octet-stream';
    const kind=mime.startsWith('video/')?'video':mime.startsWith('image/')?'image':'file';
    const max=Math.min(fileLimits[kind],maxSingleFile);
    if(file.size<=0||file.size>max) throw new Error('Choose a non-empty file no larger than '+Math.floor(max/1048576)+' MiB.');
    setSendStatus('Preparing '+file.name+'…');
    const bytes=new Uint8Array(await file.arrayBuffer());
    let bin='';
    for(let i=0;i<bytes.length;i+=32768) bin+=String.fromCharCode(...bytes.subarray(i,i+32768));
    return [{filename:file.name,mime,data_base64:btoa(bin)}];
  }
  async function postItem(item){
    if(!item.attachments) item.attachments=await encodeAttachment(item.file);
    if(!item.target){
      const j=await checkedJson('/airc/api/conversations',jsonPost({kind:'dm',handle:item.handle}),'Could not start direct message');
      if(!j.id) throw new Error('Direct message conversation unavailable');
      item.target=j.id;
    }
    const url='/airc/api/conversations/'+encodeURIComponent(item.target)+'/messages';
    setSendStatus(item.attachments.length?'Uploading attachment…':'Sending…');
    const r=await fetch(url,jsonPost({body:item.body,client_msg_id:item.id,attachments:item.attachments,...(item.reply_to?{reply_to:item.reply_to}:{})}));
    if(!r.ok) throw new Error('Message not sent (HTTP '+r.status+')');
  }
  async function submitItem(item){
    if(sending) return;
    sending=true;
    $('send').disabled=true;
    $('retrySend').disabled=true;
    $('discardSend').disabled=true;
    try{
      await postItem(item);
      showFailed(null);
      setSendStatus('Sent');
      if(item.handle) await refreshConvs().catch(()=>{});
    }catch(e){
      showFailed(item);
      setSendStatus('Send not confirmed. Retry the same message or discard it. '+e.message);
    }finally{
      sending=false;
      $('send').disabled=false;
      $('retrySend').disabled=false;
      $('discardSend').disabled=false;
    }
  }
  async function send(){
    if(sending) return;
    const box=$('box'), file=$('chatFile'), v=box.value.trim();
    const attachment=draftFile||file.files?.[0]||null;
    if(!v&&!attachment&&composeMode?.type!=='edit') return;
    if(composeMode?.type==='edit') return saveEdit(v,attachment);
    if(failedSend){setSendStatus('Retry or discard the failed send before sending another message.');return;}
    const room=cur;
    const control=v.startsWith('/topic ')||v.startsWith('/search ')||v.startsWith('/join ')||v.startsWith('/create ');
    if(attachment&&control){setSendStatus('Remove the attachment before running this command.');return;}
    if(!control){
      const dm=v.startsWith('/msg ')?v.slice(5).match(/^(\S+)[ \t]+(.*)$/s):null;
      if(v.startsWith('/msg ')&&(!dm||(!dm[2]&&!attachment))){setSendStatus('Use /msg handle text.');return;}
      // A reply quotes the message it was started on; direct messages cannot quote (they live in another conversation).
      const replyTo=!dm&&composeMode?.type==='reply'&&composeMode.room===room?composeMode.message.id:null;
      const item={id:'web-'+Date.now()+'-'+Math.random().toString(36).slice(2),
        target:dm?null:room,handle:dm?.[1],file:attachment,reply_to:replyTo,
        body:dm?dm[2]:v.startsWith('/me ')?'* '+(me?.display_name||me?.handle||'')+' '+v.slice(4):v};
      box.value=''; file.value='';
      draftFile=null;
      setComposeMode(null);
      updateAttachment();
      return submitItem(item);
    }
    const clearCommand=()=>{
      if(cur===room&&box.value.trim()===v) box.value='';
      else if(cur!==room&&drafts.get(room)?.text.trim()===v) drafts.delete(room);
    };
    sending=true;
    $('send').disabled=true;
    try{
      if(v.startsWith('/topic ')){
        const r=await fetch('/airc/api/conversations/'+encodeURIComponent(room)+'/topic',jsonPost({topic:v.slice(7)}));
        if(!r.ok){if(cur===room)sys('topic not changed');return;}
        clearCommand();
        await refreshConvs();
        if(cur===room)sys('topic set');
      }else if(v.startsWith('/search ')){
        const j=await checkedJson('/airc/api/search?q='+encodeURIComponent(v.slice(8)),undefined,'Search failed');
        clearCommand();
        if(cur===room)sys('search: '+((j.results||[]).map(m=>'#'+m.id+' <'+(m.sender?.display_name||'Unknown member')+'> '+m.body.slice(0,80)).join(' | ')||'no results'));
      }else{
        const creating=v.startsWith('/create ');
        const name=v.slice(creating?8:6).trim();
        if(!name) return;
        let j;
        try{
          j=creating
            ?await checkedJson('/airc/api/conversations',jsonPost({kind:'room',name}),'Could not create channel')
            :await checkedJson('/airc/api/conversations/'+encodeURIComponent(name)+'/join',{method:'POST'},'Could not join channel');
        }catch(e){
          if(!creating&&e.status===404){setSendStatus('Channel not found. Use /create '+name+' to create it explicitly.');return;}
          throw e;
        }
        clearCommand();
        await refreshConvs();
        if(j.id&&cur===room) await selectConversation(j.id,true);
      }
    }catch(e){setSendStatus(e.message||'Command not confirmed');}
    finally{sending=false;$('send').disabled=false;}
  }
  function refreshConvs(){
    if(!conversationsRequest){
      conversationsRequest=checkedJson('/airc/api/conversations',undefined,'Could not refresh channels')
        .then(j=>{
          convs=j.conversations||[];
          for(const c of convs){
            if(c.id===cur||!c.state) continue;
            if(c.state.unread) unread.set(c.id,c.state.unread); else unread.delete(c.id);
          }
          renderChans();
        })
        .finally(()=>{conversationsRequest=null;});
    }
    return conversationsRequest;
  }
  function selectLayout(layout){
    if($('app').dataset.layout===layout) return;
    const log=$('log'), follow=atBottom(log), anchor=follow?null:visibleAnchor(log);
    $('app').dataset.layout=layout;
    $('app').setAttribute('aria-labelledby','layout-'+layout);
    for(const mode of ['workspace','focus']){
      const tab=$('layout-'+mode);
      tab.tabIndex=mode===layout?0:-1;
      tab.setAttribute('aria-selected',String(mode===layout));
    }
    const label=layout==='focus'?'Switch to Workspace':'Switch to Focus';
    $('layoutToggle').title=label;
    $('layoutToggle').setAttribute('aria-label',label);
    if(follow) log.scrollTop=log.scrollHeight;
    else restoreAnchor(log,anchor);
    revealRoom();
  }
  for(const mode of ['workspace','focus']){
    const tab=$('layout-'+mode);
    tab.onclick=()=>selectLayout(mode);
    tab.addEventListener('keydown',event=>{
      const other=mode==='workspace'?'focus':'workspace';
      const next={ArrowLeft:other,ArrowRight:other,Home:'workspace',End:'focus'}[event.key];
      if(!next) return;
      event.preventDefault();
      selectLayout(next);
      $('layout-'+next).focus();
    });
  }
  $('layoutToggle').onclick=()=>selectLayout($('app').dataset.layout==='workspace'?'focus':'workspace');

  function filterRooms(){
    const query=$('roomFilter').value.trim().toLowerCase().replace(/^[#@]/,'');
    const matches=convs.filter(c=>[c.name,roomName(c),c.topic].some(s=>s?.toLowerCase().includes(query)));
    const openMatches=matches.filter(isOpen).map(c=>roomButton(c,'room-button')).join('');
    const markup=openMatches+stateGroup('Closed',matches.filter(isClosed),'reopen','Reopen')+
      stateGroup('Archived',matches.filter(isArchived),'unarchive','Unarchive');
    updateRoomButtons('roomResults',markup||'<p class="search-note">No matching conversations.</p>');
  }
  function showChatDialog(section,title){
    for(const id of ['roomPicker','members','commands','gallery']) $(id).hidden=id!==section;
    $('dialogTitle').textContent=title;
    $('chatDialog').showModal();
  }
  function resetMessageSearch(){
    searchRequest=null;
    $('searchStatus').hidden=true;
    $('messageResults').hidden=true;
    $('messageResults').innerHTML='';
  }
  function showPicker(mode){
    pickerMode=mode;
    $('roomFilter').value='';
    $('roomFilter').placeholder=mode==='search'?'Find a conversation or message…':'Find a conversation…';
    $('roomFilter').setAttribute('aria-label',mode==='search'?'Find a conversation or message':'Find a conversation');
    $('searchMessages').hidden=mode!=='search';
    // Message search defaults to the open conversation; the toggle widens it to every readable conversation.
    $('scopeLabel').hidden=mode!=='search';
    $('searchScope').checked=true;
    resetMessageSearch();
    filterRooms();
    showChatDialog('roomPicker',mode==='search'?'Search conversations':'Open a conversation');
    $('roomFilter').focus();
    refreshConvs().catch(()=>{});
  }
  $('roomFilter').addEventListener('input',()=>{
    resetMessageSearch();
    filterRooms();
  });
  $('searchForm').onsubmit=async event=>{
    event.preventDefault();
    if(pickerMode==='browse'){
      $('roomResults').querySelector('button')?.click();
      return;
    }
    const query=$('roomFilter').value.trim();
    if(!query) return;
    const request=Symbol();
    searchRequest=request;
    const status=$('searchStatus'), results=$('messageResults');
    results.hidden=true;
    status.hidden=false;
    status.textContent='Searching messages…';
    try{
      const scoped=$('searchScope').checked;
      const j=await checkedJson('/airc/api/search?q='+encodeURIComponent(query)+(scoped?'&conversation_id='+encodeURIComponent(cur):''),undefined,'Search failed');
      if(searchRequest!==request) return;
      const matches=(j.results||[]).flatMap(m=>{
        const room=convs.find(c=>c.id===m.conversation_id);
        return room?[{message:m,room}]:[];
      });
      status.textContent=matches.length?'Matching messages':'No matching messages.';
      results.innerHTML=matches.map(({message:m,room},i)=>'<button type="button" class="action search-result" data-result="'+i+
        '"><span>'+esc(m.body.slice(0,160)||'Attachment')+'</span><small>'+esc(roomName(room))+' · '+
        esc(m.sender?.display_name||'Unknown member')+'</small></button>').join('');
      results.hidden=!matches.length;
      for(const button of results.querySelectorAll('button')){
        button.onclick=async()=>{
          const {room,message}=matches[button.dataset.result];
          $('chatDialog').close();
          await jumpToMessage(room.id,message.id).catch(()=>{});
        };
      }
    }catch(e){
      if(searchRequest===request) status.textContent=e.message;
    }
  };
  $('chatDialog').addEventListener('close',()=>{
    if($('chatDialog').open) return;
    pickerMode=null;
    resetMessageSearch();
  });
  function renderStateTools(room){
    $('stateTools').hidden=!room;
    if(!room) return;
    const s=convState(room);
    for(const [id,on] of [['stPin',s.pinned],['stMute',s.muted],['stArchive',s.archived],['stClose',s.closed]])
      $(id).setAttribute('aria-pressed',String(!!on));
    const mute=s.muted_indefinitely?'Muted until you unmute.':s.muted_until?'Snoozed until '+
      new Date(s.muted_until).toLocaleTimeString([],{hour:'2-digit',minute:'2-digit'})+'.':'';
    const closedNote=s.archived?'Archived: stays searchable; a new message does not unarchive it.':s.closed?'Closed: a new message reopens it.':'';
    $('stState').textContent=[mute,closedNote,s.unread?s.unread+' unread':''].filter(Boolean).join(' ');
    $('stError').textContent='';
  }
  async function stateAction(cid,action,extra={}){
    try{
      await checkedJson('/airc/api/conversations/'+encodeURIComponent(cid)+'/state',jsonPost({action,...extra}),'Could not update this conversation');
      if(action==='mark_read') unread.delete(cid);
      $('stError').textContent='';
      await refreshConvs();
    }catch(e){$('stError').textContent=e.message||'Could not update this conversation';}
  }
  async function markEverythingRead(){
    try{
      await checkedJson('/airc/api/conversations/read-all',jsonPost({}),'Could not mark everything read');
      unread.clear();
      await refreshConvs();
    }catch(e){$('stError').textContent=e.message||'Could not mark everything read';}
  }
  const stateClick=e=>{const b=e.target.closest('[data-state-action]'); if(b) stateAction(b.dataset.id,b.dataset.stateAction);};
  $('chans').addEventListener('click',stateClick);
  $('roomResults').addEventListener('click',stateClick);
  $('stPin').onclick=()=>{const c=currentRoom(); if(c) stateAction(c.id,convState(c).pinned?'unpin':'pin');};
  $('stMute').onclick=()=>{const c=currentRoom(); if(c) stateAction(c.id,convState(c).muted?'unmute':'mute');};
  $('stSnooze').onclick=()=>stateAction(cur,'snooze',{minutes:60});
  $('stArchive').onclick=()=>{const c=currentRoom(); if(c) stateAction(c.id,convState(c).archived?'unarchive':'archive');};
  $('stClose').onclick=()=>{const c=currentRoom(); if(c) stateAction(c.id,convState(c).closed?'reopen':'close');};
  $('stRead').onclick=()=>stateAction(cur,'mark_read');
  $('markAllRead').onclick=$('pickerMarkAll').onclick=markEverythingRead;
  $('browseBtn').onclick=$('openRoom').onclick=()=>showPicker('browse');
  $('searchBtn').onclick=()=>showPicker('search');
  $('commandsBtn').onclick=()=>showChatDialog('commands','Chat commands');
  $('membersBtn').onclick=()=>{
    showChatDialog('members','Members');
    renderMembers();
  };

  (async()=>{
    me=(await checkedJson('/airc/api/me',undefined,'Could not load your profile')).member;
    $('profile').innerHTML=avatar(me)+'<strong>'+esc(me.display_name)+'</strong><small>@'+esc(me.handle)+'</small>';
    $('profile').hidden=false;
    await refreshConvs();
    if(!convs.some(c=>c.id===cur)&&convs.length) cur=convs[0].id;
    openRooms.add(cur);
    renderChans();
    const cursor=await loadHistory(true);
    const es=new EventSource('/airc/api/stream'+(Number.isSafeInteger(cursor)?'?since_id='+cursor:''));
    $('pushBtn').onclick=async()=>{
      const button=$('pushBtn');button.disabled=true;
      let label;
      try {
        await setupPush({serviceWorker:navigator.serviceWorker,requestPermission:()=>Notification.requestPermission(),request:fetch,decode:atob});
        label='Push notifications enabled';
        sys(label);
      } catch(e) {
        label='Retry push notification setup';
        sys('Push notification setup failed: '+e.message);
      } finally { button.disabled=false; }
      button.title=label;
      button.setAttribute('aria-label',label);
    };
    let lastType=0; $('box').addEventListener('input',()=>{if(Date.now()-lastType>2000){lastType=Date.now();fetch('/airc/api/typing',jsonPost({conversation_id:cur})).catch(()=>{})}});
    es.addEventListener('typing',e=>{const t=JSON.parse(e.data).filter(x=>x.conversation_id===cur);const el=$('typing');if(el)el.textContent=t.length?t.map(x=>x.handle).join(', ')+' typing…':'';});
    es.addEventListener('message',e=>{const m=JSON.parse(e.data); if(seen.has(m.id))return; seen.add(m.id);
      if(m.conversation_id===cur){
        const view=getView(), log=$('log'), follow=atBottom(log);
        if(historyRequest?.view===view) historyRequest.live.set(m.id,m);
        view.rows.set(m.id,m);
        const markup=dayDivider(new Date(m.created_at),view)+line(m);
        if(log.insertAdjacentHTML) log.insertAdjacentHTML('beforeend',markup);
        else log.innerHTML+=markup;
        view.markup=(view.markup||'')+markup;
        if(follow) log.scrollTop=log.scrollHeight||1e9;
      }
      else{
        unread.set(m.conversation_id,(unread.get(m.conversation_id)||0)+1);
        renderChans();
        if(!convs.some(c=>c.id===m.conversation_id)) refreshConvs().catch(()=>{});
      }});
    es.addEventListener('presence',e=>{
      const members=JSON.parse(e.data);
      const identitiesChanged=members.length!==presence?.length||members.some((m,i)=>
        m.handle!==presence[i].handle||m.display_name!==presence[i].display_name||m.type!==presence[i].type);
      presence=members;
      if(identitiesChanged) renderChans();
      renderMembers();
    });
    es.onerror=()=>sys('stream reconnecting…');
    setInterval(loadHistory,30000);
  })().catch(e=>{$('historyStatus').textContent=e.message;});
  $('send').onclick=()=>{
    $('box').focus({preventScroll:true});
    return send();
  };
  $('loadOlder').onclick=loadEarlier;
  $('retrySend').onclick=()=>{
    if(!failedSend||sending) return;
    $('box').focus({preventScroll:true});
    return submitItem(failedSend);
  };
  $('discardSend').onclick=()=>{
    if(sending) return;
    $('box').focus({preventScroll:true});
    showFailed(null);
    setSendStatus('Failed send discarded.');
  };
  $('attachFile').onclick=()=>$('chatFile').click();
  $('chatFile').addEventListener('change',()=>{
    if($('chatFile').files.length) draftFile=$('chatFile').files[0];
    $('chatFile').value='';
    updateAttachment();
  });
  $('clearFile').onclick=()=>{
    draftFile=null;
    $('chatFile').value='';
    $('attachFile').focus();
    updateAttachment();
  };
  $('box').addEventListener('keydown',e=>{
    if(e.isComposing) return;
    if(e.key==='Escape'&&composeMode){e.preventDefault();cancelComposeMode();return;}
    if(e.key==='Enter'&&!e.shiftKey){
      e.preventDefault();
      send();
      return;
    }
    if(e.key!=='Tab'||e.shiftKey||e.ctrlKey||e.altKey||e.metaKey) return;
    const inp=e.target, end=inp.selectionStart??inp.value.length;
    if((inp.selectionEnd??end)!==end) return;
    const before=inp.value.slice(0,end), match=before.match(/(?:^|\s)@([a-z0-9_-]+)$/i);
    if(!match) return;
    const hit=presence?.find(x=>x.handle.startsWith(match[1].toLowerCase()));
    if(!hit||hit.handle===match[1]) return;
    e.preventDefault();
    const start=end-match[1].length-1, completed='@'+hit.handle+' ';
    inp.value=inp.value.slice(0,start)+completed+inp.value.slice(end);
    inp.setSelectionRange?.(start+completed.length,start+completed.length);
  });
}

function icon(name, id = '') {
  return `<svg class="icon" aria-hidden="true"><use ${id ? 'id="' + id + '" ' : ''}href="#i-${name}"/></svg>`;
}

function tool(id, label, symbol, className = '') {
  return `<button id="${id}" class="tool ${className}" aria-label="${label}" title="${label}" type="button">${icon(symbol)}</button>`;
}

export function chatPage() {
  const fileLimits = { image: MAX_IMAGE, video: MAX_VIDEO, file: MAX_FILE };
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover,interactive-widget=resizes-content">
<title>Chat · aiRC</title>
<link rel="manifest" href="/airc/manifest.webmanifest">
<style>${themeCss}${css}</style>
</head>
<body>
${symbols}
<div class="shell chat-shell">
${rail()}
<main class="chat">
  <section id="app" class="app" data-layout="workspace" role="tabpanel" aria-labelledby="layout-workspace">
    <aside class="sidebar" aria-label="Workspace">
      <div class="sidebar-heading"><strong>Chat</strong><button id="markAllRead" class="action" type="button" title="Mark every conversation read">Mark all read</button></div>
      <nav id="chans" class="rooms" aria-label="Conversations"></nav>
      <div id="profile" class="profile" hidden></div>
    </aside>
    <section class="pane" aria-labelledby="channelName">
      <div class="tabs-bar">
        <nav id="openRooms" class="open-tabs" aria-label="Open conversations"></nav>
        ${tool('openRoom', 'Open a conversation', 'plus')}
      </div>
      <header class="channel-header">
        <div class="channel-info" id="topic">
          ${icon('hash', 'channelIcon')}
          <h1 id="channelName">Chat</h1>
          <span id="channelTopic" class="topic"></span>
        </div>
        <div class="header-tools">
          <nav class="chooser" role="tablist" aria-label="App layout">
            <button id="layout-workspace" role="tab" aria-selected="true" aria-controls="app" type="button">${icon('panel')}Workspace</button>
            <button id="layout-focus" role="tab" aria-selected="false" aria-controls="app" tabindex="-1" type="button">${icon('tabs')}Focus</button>
          </nav>
          <button id="browseBtn" class="tool browse" type="button" aria-label="Browse conversations" title="Browse conversations">${icon('chat')}<span id="browseUnread" class="unread" aria-hidden="true" hidden></span></button>
          ${tool('searchBtn', 'Search conversations', 'search')}
          ${tool('galleryBtn', 'Shared files', 'clip')}
          ${tool('pushBtn', 'Enable push notifications', 'bell')}
          <button id="membersBtn" class="members" type="button" aria-label="Show members" title="Show members">${icon('members')}<span id="memberCount" aria-hidden="true"></span></button>
          ${tool('layoutToggle', 'Switch to Focus', 'layout', 'layout-toggle')}
        </div>
      </header>
      <div id="stateTools" class="state-tools" role="toolbar" aria-label="Your view of this conversation" hidden>
        <button id="stPin" type="button" aria-pressed="false">Pin</button>
        <button id="stMute" type="button" aria-pressed="false">Mute</button>
        <button id="stSnooze" type="button">Snooze 1 h</button>
        <button id="stArchive" type="button" aria-pressed="false">Archive</button>
        <button id="stClose" type="button" aria-pressed="false">Close</button>
        <button id="stRead" type="button">Mark read</button>
        <span id="stState" class="meta" role="status"></span>
        <span id="stError" class="meta" role="alert"></span>
      </div>
      <div class="history-tools">
        <button id="loadOlder" class="action" type="button" hidden>Load earlier messages</button>
        <span id="historyStatus" class="meta" role="status"></span>
      </div>
      <div id="log" class="feed" role="log" aria-label="Conversation" tabindex="0"></div>
      <div class="compose-wrap">
        <div id="typing" class="meta" role="status"></div>
        <div id="composeMode" class="compose-mode" role="status" hidden><span id="composeModeText"></span><button id="cancelMode" class="action" type="button">Cancel</button></div>
        <div class="composer">
          <textarea id="box" rows="1" aria-label="Message" autocomplete="off" aria-describedby="composeHelp" maxlength="20000"></textarea>
          <span id="composeHelp" class="sr-only">Press Enter to send or Shift+Enter for a new line.</span>
          <div class="compose-tools">
            <button id="send" class="send" type="button" aria-label="Send message" title="Send message">${icon('send')}</button>
            <input id="chatFile" type="file" aria-label="Attach a file" hidden>
            ${tool('attachFile', 'Attach a file', 'plus')}
            ${tool('commandsBtn', 'Chat commands', 'command')}
            <button id="clearFile" class="attached-file" type="button" aria-label="Remove attachment" title="Remove attachment" hidden><span id="draftFilename"></span>${icon('close')}</button>
          </div>
        </div>
        <div id="sendStatus" class="meta" role="status"></div>
        <div id="failedSend" hidden>
          <p id="failedSendText" aria-label="Failed message" tabindex="0"></p>
          <button id="retrySend" class="action" type="button">Retry failed send</button>
          <button id="discardSend" class="action" type="button">Discard failed send</button>
        </div>
      </div>
    </section>
    <dialog id="chatDialog" aria-labelledby="dialogTitle">
      <div class="dialog-heading">
        <h2 id="dialogTitle"></h2>
        <form method="dialog"><button class="tool" type="submit" aria-label="Close dialog">${icon('close')}</button></form>
      </div>
      <div id="roomPicker" hidden>
        <form id="searchForm" class="search-form">
          <input id="roomFilter" class="search" type="search" aria-label="Find a conversation" placeholder="Find a conversation…" maxlength="100">
          <button id="searchMessages" class="action" type="submit" hidden>Search</button>
        </form>
        <label id="scopeLabel" class="search-scope" hidden><input id="searchScope" type="checkbox" checked> Only this conversation</label>
        <button id="pickerMarkAll" class="action" type="button">Mark all read</button>
        <nav id="roomResults" class="results" aria-label="Matching conversations"></nav>
        <p id="searchStatus" class="search-note" role="status" hidden></p>
        <div id="messageResults" class="results" aria-label="Matching messages" role="group" hidden></div>
      </div>
      <ul id="members" class="roster" hidden></ul>
      <dl id="commands" class="commands" hidden>
        <div><dt><code>/join name</code></dt><dd>Join a channel</dd></div>
        <div><dt><code>/create name</code></dt><dd>Create a channel</dd></div>
        <div><dt><code>/msg handle text</code></dt><dd>Send a direct message</dd></div>
        <div><dt><code>/me action</code></dt><dd>Send an action</dd></div>
        <div><dt><code>/topic text</code></dt><dd>Change the topic</dd></div>
        <div><dt><code>/search query</code></dt><dd>Find messages</dd></div>
      </dl>
      <section id="gallery" aria-label="Shared files" hidden>
        <div class="gallery-controls"><label>Type <select id="galleryKind"><option value="all">All files</option><option value="image">Images</option><option value="video">Video</option><option value="audio">Audio</option><option value="file">Other files</option></select></label></div>
        <ul id="galleryList" class="gallery-list"></ul>
        <p id="galleryStatus" class="meta" role="status"></p>
        <button id="galleryMore" class="action" type="button" hidden>Load more files</button>
      </section>
    </dialog>
  </section>
</main>
</div>
<script>(${chatClient.toString()})(${JSON.stringify(fileLimits)}, ${enableBrowserPush.toString()}, ${agentLook.toString()});</script>
</body>
</html>`;
}
