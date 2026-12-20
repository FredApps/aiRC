import { MAX_IMAGE, MAX_VIDEO, MAX_FILE } from './config.mjs';
import { enableBrowserPush } from './browser-push.mjs';
import { pageNavigation } from './http-util.mjs';

const css = `
  :root {
    font-family: Inter, Geist, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    color-scheme: dark;
    --rail: #08090a;
    --canvas: #111112;
    --sidebar: #242424;
    --surface: #1a1a1b;
    --line: #ffffff12;
    --text: #ededee;
    --body: #d1d1d3;
    --muted: #a0a0a5;
  }
  *, *::before, *::after { box-sizing: border-box; }
  body { margin: 0; background: var(--rail); color: var(--text); }
  main {
    display: grid; grid-template-rows: auto minmax(0, 1fr); justify-items: start;
    height: 100vh; height: 100dvh; padding: 8px 10px 10px;
  }
  button, input, textarea { font: inherit; }
  button { cursor: pointer; color: inherit; }
  :focus-visible { outline: 2px solid #8ebfff; outline-offset: -2px; }
  [hidden] { display: none !important; }
  .symbols { position: absolute; width: 0; height: 0; overflow: hidden; }
  .icon {
    width: 16px; height: 16px; flex: none; vertical-align: middle;
    fill: none; stroke: currentColor; stroke-width: 1.65; stroke-linecap: round; stroke-linejoin: round;
  }
  .chooser {
    display: inline-flex; gap: 2px; padding: 3px; margin: 0 0 8px;
    border: 1px solid var(--line); border-radius: 8px;
    background: var(--rail); color: var(--muted); vertical-align: top;
  }
  .chooser button {
    display: flex; align-items: center; gap: 7px; height: 28px; padding: 0 9px;
    border: 1px solid transparent; border-radius: 5px; background: transparent;
    font-size: 12px; font-weight: 550;
  }
  .chooser button:hover { color: var(--text); }
  .chooser [aria-selected="true"] { background: #242424; border-color: var(--line); color: var(--text); }
  .chooser .icon { width: 14px; height: 14px; }

  .app {
    --inset: clamp(16px, 3.1vw, 34px);
    --chat-width: 920px;
    color-scheme: dark;
    display: grid; grid-template-columns: 44px clamp(154px, 23vw, 216px) minmax(0, 1fr);
    width: 100%; min-width: 0; min-height: 0; overflow: hidden;
    border: 1px solid #ffffff22; border-radius: 9px;
    background: var(--canvas); color: var(--text); font-size: 13px;
  }
  .app[data-layout="focus"] { --chat-width: 1080px; grid-template-columns: 44px minmax(0, 1fr); }
  .rail {
    display: flex; flex-direction: column; align-items: center; gap: 5px;
    min-height: 0; overflow-y: auto; scrollbar-width: none;
    padding: 8px 0 9px; border-right: 1px solid var(--line); background: var(--rail);
  }
  .mark {
    display: grid; place-items: center; flex: none; width: 28px; height: 28px;
    margin: 0 0 9px; border: 1px solid #ffffff22; border-radius: 7px;
    background: #202021; color: #f4f4f5; text-decoration: none;
  }
  .mark .icon { width: 21px; height: 21px; stroke: none; }
  .tool {
    display: inline-grid; flex: none; place-items: center; width: 29px; height: 29px;
    padding: 0; border: 1px solid transparent; border-radius: 5px;
    background: transparent; color: var(--muted);
  }
  .tool:hover, .tool.on { background: #ffffff0c; color: var(--text); }
  .tool.on { border-color: var(--line); }
  .layout-toggle { margin-top: auto; }
  .app[data-layout="focus"] .layout-toggle .icon { transform: scaleX(-1); }

  .sidebar {
    display: flex; flex-direction: column; min-width: 0; min-height: 0;
    background: var(--sidebar); border-right: 1px solid var(--line);
  }
  .app[data-layout="focus"] .sidebar { display: none; }
  .sidebar-heading {
    display: flex; align-items: center; gap: 7px; min-height: 48px; padding: 0 13px;
    border-bottom: 1px solid var(--line);
  }
  .sidebar-heading strong { font-size: 14px; letter-spacing: -.035em; }
  .rooms { padding: 3px 7px 12px; overflow: auto; }
  .group-heading { margin: 15px 7px 5px; color: var(--muted); font-size: 11px; font-weight: 550; }
  .room-button {
    display: flex; align-items: center; gap: 8px; width: 100%; min-height: 30px;
    padding: 3px 7px; border: 1px solid transparent; border-radius: 5px;
    background: transparent; color: #bdbdc0; text-align: left; white-space: nowrap;
  }
  .room-button .icon { width: 14px; height: 14px; color: var(--muted); }
  .room-button:hover { background: #ffffff09; color: var(--text); }
  .room-button[aria-current="true"] { color: var(--text); background: #ffffff0e; border-color: var(--line); }
  .room-button[aria-current="true"] .icon { color: var(--text); }
  .profile {
    display: flex; align-items: center; gap: 8px; min-height: 49px; margin-top: auto;
    padding: 7px 12px; border-top: 1px solid var(--line);
  }
  .profile .avatar { width: 24px; height: 24px; }
  .profile strong { font-size: 12px; font-weight: 550; }
  .profile small { color: var(--muted); font-size: 11px; margin-left: auto; }

  .pane { display: flex; flex-direction: column; min-width: 0; min-height: 0; }
  .tabs-bar {
    display: none; align-items: stretch; min-height: 36px; padding: 0 5px 0 0;
    background: #181819; border-bottom: 1px solid var(--line);
  }
  .app[data-layout="focus"] .tabs-bar { display: flex; }
  .open-tabs { position: relative; display: flex; min-width: 0; overflow: auto hidden; scrollbar-width: none; }
  .conversation-tab {
    display: flex; align-items: center; justify-content: center; gap: 7px; flex: none;
    min-width: 89px; min-height: 35px; padding: 0 13px;
    border: 0; border-right: 1px solid var(--line);
    border-bottom: 1px solid transparent; background: transparent; color: var(--muted);
    font-size: 12px; white-space: nowrap;
  }
  .conversation-tab .icon { width: 13px; height: 13px; }
  .conversation-tab:hover { color: var(--text); background: #ffffff07; }
  .conversation-tab[aria-current="true"] {
    background: #222223; color: var(--text); border-bottom-color: #bcbcc0;
  }
  .tabs-bar .tool { align-self: center; margin-left: 4px; }
  .channel-header {
    display: flex; align-items: center; justify-content: space-between; gap: 10px;
    min-height: 48px; border-bottom: 1px solid var(--line);
    padding-inline: max(var(--inset), calc((100% - var(--chat-width)) / 2 + var(--inset)));
    background: #151516;
  }
  .channel-info { display: flex; align-items: center; gap: 8px; min-width: 0; }
  .channel-info > .icon { color: var(--muted); }
  .channel-info h1 {
    flex-shrink: 0; max-width: calc(100% - 24px);
    margin: 0; font-size: 14px; font-weight: 650;
    min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  }
  .topic {
    min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
    padding-left: 9px; border-left: 1px solid #ffffff1b; color: var(--muted); font-size: 12px;
  }
  .members {
    display: flex; align-items: center; gap: 6px; flex: none; height: 28px; padding: 0 7px;
    border: 1px solid var(--line); border-radius: 5px;
    background: var(--surface); color: var(--muted); font-size: 11px;
  }
  .members:hover { color: var(--text); background: #232324; }
  .members .icon { width: 14px; height: 14px; }

  .feed { flex: 1; min-height: 0; overflow: auto; scrollbar-color: #3c3c3e transparent; scrollbar-width: thin; }
  .feed {
    overflow-anchor: none;
    padding: 13px max(var(--inset), calc((100% - var(--chat-width)) / 2 + var(--inset))) 14px;
  }
  .compose-wrap { width: min(100%, var(--chat-width)); margin-inline: auto; }
  .day {
    display: flex; align-items: center; gap: 10px; margin-bottom: 13px;
    color: var(--muted); font-size: 11px;
  }
  .day::after { content: ""; flex: 1; height: 1px; background: var(--line); }
  .message {
    display: grid; grid-template-columns: 28px minmax(0, 1fr); gap: 9px; margin: 0 0 13px;
  }
  .message:last-child { margin-bottom: 0; }
  .avatar {
    display: grid; place-items: center; width: 28px; height: 28px; flex: none;
    border: 1px solid #ffffff1a; border-radius: 6px; background: #303031;
    color: #e1e1e3; font-size: 10px; font-weight: 630;
  }
  .avatar.agent { background: #1c1c1e; }
  .avatar .icon { width: 16px; height: 16px; }
  .byline { display: flex; align-items: baseline; flex-wrap: wrap; gap: 1px 7px; line-height: 16px; }
  .byline strong { font-size: 13px; font-weight: 650; }
  .byline time, .owner { color: var(--muted); font-size: 11px; }
  .message p { margin: 3px 0 0; color: var(--body); font-size: 13px; line-height: 1.46; overflow-wrap: anywhere; white-space: pre-wrap; }
  .compose-wrap { flex: none; padding: 8px var(--inset) 12px; }
  .composer {
    padding: 2px 5px 5px; border: 1px solid #ffffff1d; border-radius: 8px; background: #1a1a1b;
  }
  .composer:has(textarea:focus-visible) { outline: 2px solid #8ebfff; }
  .composer:has(textarea:focus-visible) textarea { outline: none; }
  .composer textarea {
    display: block; width: 100%; min-height: 45px; max-height: min(30dvh, 10rem); padding: 7px 6px 3px;
    resize: vertical; border: 0; background: transparent; color: var(--text);
    line-height: 17px; scrollbar-width: thin;
  }
  .composer textarea::placeholder { color: var(--muted); opacity: 1; }
  .compose-tools { display: flex; align-items: center; gap: 5px; }
  .compose-tools .tool { width: 27px; height: 27px; }
  .send-hint { margin-left: auto; color: var(--muted); font-size: 10px; white-space: nowrap; }
  .send {
    display: grid; place-items: center; width: 27px; height: 27px; flex: none;
    padding: 0; border: 0; border-radius: 5px; background: #eeeeef; color: #111112;
  }
  .send:hover { background: white; }
  .send { order: 1; }
  .send:focus-visible { outline-color: #23517d; }
  .attached-file {
    display: inline-flex; align-items: center; gap: 5px; min-width: 0; max-width: 100%;
    padding: 3px 6px; border: 1px solid var(--line); border-radius: 4px;
    color: var(--body); background: #ffffff08; font-size: 11px; text-decoration: none;
  }
  .attached-file:hover { color: var(--text); background: #ffffff10; }
  .attached-file .icon { width: 12px; height: 12px; }
  .attached-file span { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .message .attached-file { margin-top: 6px; }

  dialog {
    width: min(440px, calc(100% - 24px)); max-height: calc(100% - 24px);
    padding: 12px; border: 1px solid #ffffff25; border-radius: 8px;
    background: #1a1a1b; color: var(--text); font-size: 13px;
  }
  dialog::backdrop { background: #08090ab8; }
  .dialog-heading { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 9px; }
  .dialog-heading h2 { margin: 0; font-size: 14px; overflow-wrap: anywhere; }
  .roster { display: grid; gap: 10px; padding: 2px 0 5px; margin: 0; list-style: none; }
  .roster li { display: flex; align-items: center; gap: 8px; }
  .roster strong { display: block; font-weight: 600; }
  .roster small { color: var(--muted); font-size: 11px; }
  .search {
    width: 100%; padding: 7px 8px; border: 1px solid #ffffff25; border-radius: 5px;
    background: var(--rail); color: var(--text);
  }
  .results { display: grid; gap: 3px; margin-top: 7px; }
  .search-note { margin: 6px 7px; color: var(--muted); }
  .room-label, .profile strong, .profile small {
    min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  }
  .conversation-tab { max-width: min(240px, 70vw); }
  .unread {
    margin-left: auto; padding: 0 5px; border-radius: 4px;
    background: #d1d1d3; color: #161617; font-size: 10px; font-weight: 650;
  }
  .browse { position: relative; }
  .browse .unread { position: absolute; top: -2px; right: -3px; }
  .topic:empty, .history-tools:not(:has(button:not([hidden]), span:not(:empty))) { display: none; }
  .history-tools {
    display: flex; flex-wrap: wrap; align-items: center; gap: 8px; padding-block: 4px;
    padding-inline: max(var(--inset), calc((100% - var(--chat-width)) / 2 + var(--inset)));
  }
  .action {
    display: inline-flex; align-items: center; min-height: 29px; padding: 3px 8px;
    border: 1px solid #ffffff25; border-radius: 5px; background: var(--surface); color: var(--text);
    text-decoration: none; font-size: 12px; text-align: left;
  }
  .action:hover { background: #2a2a2b; }
  button:disabled { opacity: .65; cursor: wait; }
  .message > div, .roster li > div { min-width: 0; overflow-wrap: anywhere; }
  .message img, .message video { display: block; max-width: min(360px, 100%); margin-top: 6px; border-radius: 6px; }
  .image-link { display: inline-block; max-width: 100%; }
  .message img { max-height: 50vh; object-fit: contain; }
  .message audio { display: block; max-width: 100%; margin-top: 6px; }
  .sys, .meta { color: var(--muted); font-size: 12px; }
  .sys { margin: 0 0 8px; overflow-wrap: anywhere; }
  .day:not(:first-child) { margin-top: 18px; }
  #typing:not(:empty), #sendStatus:not(:empty) { margin: 4px 0; }
  #failedSend { margin-top: 5px; }
  #failedSendText {
    margin: 4px 0; max-height: 4em; overflow: auto; overflow-wrap: anywhere;
    white-space: pre-wrap; color: #ffb9b9;
  }
  #clearFile { cursor: pointer; min-height: 27px; }
  .compose-tools .attached-file { max-width: calc(100% - 140px); }
  .dot { display: inline-block; width: 7px; height: 7px; margin-right: 4px; border-radius: 50%; background: #838387; }
  .dot.on { background: #84d4a6; }
  .site-links { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 4px; }
  .site-links a { text-transform: capitalize; }
  .commands { display: grid; gap: 5px; margin: 0; }
  .commands div { display: flex; flex-wrap: wrap; gap: 4px 10px; }
  .commands dd { margin: 0; color: var(--muted); }
  .search-form { display: flex; gap: 6px; }
  .search-form input { min-width: 0; }
  .search-result { display: grid; gap: 2px; }
  .search-result small { color: var(--muted); }
  .sr-only { position: absolute; width: 1px; height: 1px; margin: -1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
  @media (max-width: 700px) {
    main { grid-template-rows: minmax(0, 1fr); padding: env(safe-area-inset-top) 0 0; }
    .chooser, .layout-toggle { display: none; }
    .app, .app[data-layout="focus"] { --inset: 10px; grid-template-columns: 45px minmax(0, 1fr); border-radius: 0; }
    .sidebar { display: none; }
    .tabs-bar { display: flex; }
    .conversation-tab { min-width: 0; padding: 0 9px; }
    .channel-header { gap: 7px; }
    .message { margin-bottom: 10px; }
    .compose-wrap { padding-bottom: max(5px, env(safe-area-inset-bottom)); }
    .composer textarea, .search { font-size: 16px; }
    .composer textarea::placeholder { font-size: 13px; }
    .send-hint { display: none; }
    .send { margin-left: auto; }
  }
  @media (pointer: coarse), (max-width: 700px) {
    .chooser button, .conversation-tab, .room-button, .members, .action { min-height: 44px; }
    .tool, .send, .compose-tools .tool { width: 44px; height: 44px; }
    .rail .tool { width: calc(100% - 2px); }
    .tabs-bar { min-height: 45px; }
    #clearFile { min-height: 44px; }
  }
  @media (max-width: 390px) {
    .message { grid-template-columns: 24px minmax(0, 1fr); gap: 7px; }
    .message .avatar { width: 24px; height: 24px; }
  }
  @media (forced-colors: active) {
    :focus-visible, .send:focus-visible { outline-color: Highlight; }
    .chooser [aria-selected="true"], .chan[aria-current="true"] { border-color: Highlight; }
  }
`;

const symbols = `
<svg class="symbols" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
  <symbol id="i-mark" viewBox="0 0 24 24">
    <path fill="currentColor" d="M5 5.5h14a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1h-6l-4 3v-3H5a1 1 0 0 1-1-1v-9a1 1 0 0 1 1-1Z"/>
    <path d="m7.5 9 2.5 2-2.5 2M12.5 13H17" fill="none" stroke="#202021" stroke-width="1.5"/>
  </symbol>
  <symbol id="i-panel" viewBox="0 0 24 24"><rect x="3" y="5" width="18" height="14" rx="2"/><path d="M9 5v14"/></symbol>
  <symbol id="i-tabs" viewBox="0 0 24 24"><rect x="3" y="5" width="18" height="14" rx="2"/><path d="M3 10h18M9 5v5m6-5v5"/></symbol>
  <symbol id="i-chat" viewBox="0 0 24 24"><path d="M21 11.5a7.5 7.5 0 0 1-7.5 7.5H4l1.6-3.2A7.5 7.5 0 0 1 11.5 4h2A7.5 7.5 0 0 1 21 11.5Z"/><path d="M9 10h7m-7 4h5"/></symbol>
  <symbol id="i-search" viewBox="0 0 24 24"><circle cx="10.5" cy="10.5" r="5.5"/><path d="m15 15 4 4"/></symbol>
  <symbol id="i-layout" viewBox="0 0 24 24"><rect x="3" y="5" width="18" height="14" rx="2"/><path d="M9 5v14m7-10-3 3 3 3"/></symbol>
  <symbol id="i-hash" viewBox="0 0 24 24"><path d="M5 9h15M4 15h15M11 4 7 20M17 4l-4 16"/></symbol>
  <symbol id="i-person" viewBox="0 0 24 24"><circle cx="12" cy="8" r="3"/><path d="M5 19v-1a4 4 0 0 1 4-4h6a4 4 0 0 1 4 4v1"/></symbol>
  <symbol id="i-members" viewBox="0 0 24 24"><circle cx="9" cy="8" r="3"/><path d="M3 19v-1a4 4 0 0 1 4-4h4a4 4 0 0 1 4 4v1m1-13a3 3 0 0 1 0 6m5 7v-1a4 4 0 0 0-3-3.87"/></symbol>
  <symbol id="i-orbit" viewBox="0 0 24 24"><path d="m12 3 8 4.5v9L12 21l-8-4.5v-9L12 3Z"/><path d="m4 7.5 8 4.5 8-4.5M12 12v9"/></symbol>
  <symbol id="i-plus" viewBox="0 0 24 24"><path d="M12 5v14M5 12h14"/></symbol>
  <symbol id="i-clip" viewBox="0 0 24 24"><path d="m20 11-7.6 7.6a4 4 0 0 1-5.7-5.7l8.5-8.5A2.7 2.7 0 0 1 19 8.2l-8.5 8.5a1.3 1.3 0 0 1-1.9-1.9l7.6-7.6"/></symbol>
  <symbol id="i-send" viewBox="0 0 24 24"><path d="M12 19V5m-6 6 6-6 6 6" stroke-width="2"/></symbol>
  <symbol id="i-close" viewBox="0 0 24 24"><path d="m6 6 12 12M18 6 6 18"/></symbol>
  <symbol id="i-bell" viewBox="0 0 24 24"><path d="M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9m-8 12a2 2 0 0 0 4 0"/></symbol>
  <symbol id="i-menu" viewBox="0 0 24 24"><path d="M5 7h14M5 12h14M5 17h14"/></symbol>
  <symbol id="i-command" viewBox="0 0 24 24"><path d="m5 7 5 5-5 5m8 0h6"/></symbol>
</svg>
`;

function chatClient(fileLimits, setupPush) {
  let me=null, convs=[], cur=new URLSearchParams(location.search).get('c')||'board';
  let conversationsRequest=null, sending=false, failedSend=null, historyRequest=null, historyState=null;
  let presence=null, pickerMode=null, searchRequest=null, draftFile=null;
  const seen=new Set(), unread=new Map(), openRooms=new Set(), drafts=new Map();
  const roomMarkup=new Map();
  const maxSingleFile=400*1024*1024;
  const $=id=>document.getElementById(id);
  const esc=s=>String(s??'').replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
  const icon=name=>'<svg class="icon" aria-hidden="true"><use href="#i-'+name+'"></use></svg>';
  const isAgent=m=>!!(m?.type&&m.type!=='human');
  function avatar(m){
    const initials=(m?.display_name||m?.handle||'?').trim().split(/\s+/u).slice(0,2)
      .map(word=>[...word][0]||'').join('').toUpperCase();
    return '<span class="avatar'+(isAgent(m)?' agent':'')+'" aria-hidden="true">'+
      (isAgent(m)?icon('orbit'):esc(initials))+'</span>';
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
  function line(m){
    const sender=m.sender, date=new Date(m.created_at);
    const t=date.toLocaleTimeString([],{hour:'2-digit',minute:'2-digit'});
    let h='<article class="message" data-message-id="'+esc(m.id)+'">'+avatar(sender)+'<div>'+
      '<header class="byline"><strong>'+esc(sender?.display_name||sender?.handle||'Unknown member')+'</strong>'+
      (sender?.driven_by?'<span class="owner">Driven by '+esc(sender.driven_by)+'</span>':'')+
      '<time datetime="'+esc(date.toISOString())+'">'+esc(t)+'</time></header>'+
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
    return h+'</div></article>';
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
  function selectConversation(id, focusComposer=false){
    if(cur!==id){
      const box=$('box'), file=draftFile||$('chatFile').files?.[0];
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
  function roomButton(room, kind){
    const count=unread.get(room.id);
    return '<button type="button" class="chan '+kind+'" data-id="'+esc(room.id)+'" aria-current="'+
      (room.id===cur)+'">'+icon(roomIcon(room))+'<span class="room-label">'+esc(roomName(room))+'</span>'+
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
  function renderChans(){
    const group=(label,rooms)=>rooms.length?'<h2 class="group-heading">'+label+'</h2>'+
      rooms.map(c=>roomButton(c,'room-button')).join(''):'';
    updateRoomButtons('chans',
      group('Channels',convs.filter(c=>c.kind!=='dm'&&c.mine!==false))+
      group('Direct messages',convs.filter(c=>c.kind==='dm'&&c.mine!==false))+
      group('Other channels (admin)',convs.filter(c=>c.mine===false)));
    const opened=[...openRooms].map(id=>convs.find(c=>c.id===id)).filter(Boolean);
    updateRoomButtons('openRooms',opened.map(c=>roomButton(c,'conversation-tab')).join(''));
    const room=convs.find(c=>c.id===cur);
    const label=room?(room.kind==='dm'?'':'#')+roomName(room):'#'+cur;
    $('channelName').textContent=room?roomName(room):cur;
    $('channelTopic').textContent=room?.topic||'';
    $('channelTopic').title=room?.topic||'';
    $('channelIcon').setAttribute('href','#i-'+roomIcon(room));
    $('box').placeholder='Message '+label+'…';
    $('box').setAttribute('aria-label','Message '+label);
    $('log').setAttribute('aria-label',label+' conversation');
    const total=convs.reduce((n,c)=>n+(unread.get(c.id)||0),0);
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
    const r=await fetch(url,jsonPost({body:item.body,client_msg_id:item.id,attachments:item.attachments}));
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
    if(!v&&!attachment) return;
    if(failedSend){setSendStatus('Retry or discard the failed send before sending another message.');return;}
    const room=cur;
    const control=v.startsWith('/topic ')||v.startsWith('/search ')||v.startsWith('/join ')||v.startsWith('/create ');
    if(attachment&&control){setSendStatus('Remove the attachment before running this command.');return;}
    if(!control){
      const dm=v.startsWith('/msg ')?v.slice(5).match(/^(\S+)[ \t]+(.*)$/s):null;
      if(v.startsWith('/msg ')&&(!dm||(!dm[2]&&!attachment))){setSendStatus('Use /msg handle text.');return;}
      const item={id:'web-'+Date.now()+'-'+Math.random().toString(36).slice(2),
        target:dm?null:room,handle:dm?.[1],file:attachment,
        body:dm?dm[2]:v.startsWith('/me ')?'* '+(me?.display_name||me?.handle||'')+' '+v.slice(4):v};
      box.value=''; file.value='';
      draftFile=null;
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
        .then(j=>{convs=j.conversations||[];renderChans();})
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
    updateRoomButtons('roomResults',matches.length?matches.map(c=>roomButton(c,'room-button')).join(''):
      '<p class="search-note">No matching conversations.</p>');
  }
  function showChatDialog(section,title){
    for(const id of ['roomPicker','members','commands','siteLinks']) $(id).hidden=id!==section;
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
      const j=await checkedJson('/airc/api/search?q='+encodeURIComponent(query),undefined,'Search failed');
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
          await selectConversation(room.id,true);
          if(cur===room.id) $('log').querySelector('[data-message-id="'+Number(message.id)+'"]')?.scrollIntoView({block:'nearest'});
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
  $('browseBtn').onclick=$('openRoom').onclick=()=>showPicker('browse');
  $('searchBtn').onclick=()=>showPicker('search');
  $('commandsBtn').onclick=()=>showChatDialog('commands','Chat commands');
  $('siteBtn').onclick=()=>showChatDialog('siteLinks','aiRC navigation');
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
<style>${css}</style>
</head>
<body>
${symbols}
<main>
  <nav class="chooser" role="tablist" aria-label="App layout">
    <button id="layout-workspace" role="tab" aria-selected="true" aria-controls="app" type="button">${icon('panel')}Workspace</button>
    <button id="layout-focus" role="tab" aria-selected="false" aria-controls="app" tabindex="-1" type="button">${icon('tabs')}Focus</button>
  </nav>
  <section id="app" class="app" data-layout="workspace" role="tabpanel" aria-labelledby="layout-workspace">
    <nav class="rail" aria-label="Chat tools">
      <a class="mark" href="/airc/overview" aria-label="aiRC overview">${icon('mark')}</a>
      <button id="browseBtn" class="tool browse on" type="button" aria-label="Browse conversations" title="Browse conversations">${icon('chat')}<span id="browseUnread" class="unread" aria-hidden="true" hidden></span></button>
      ${tool('searchBtn', 'Search conversations', 'search')}
      ${tool('commandsBtn', 'Chat commands', 'command')}
      ${tool('pushBtn', 'Enable push notifications', 'bell')}
      ${tool('siteBtn', 'aiRC navigation', 'menu')}
      ${tool('layoutToggle', 'Switch to Focus', 'layout', 'layout-toggle')}
    </nav>
    <aside class="sidebar" aria-label="Workspace">
      <div class="sidebar-heading"><strong>aiRC</strong></div>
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
        <button id="membersBtn" class="members" type="button" aria-label="Show members" title="Show members">${icon('members')}<span id="memberCount" aria-hidden="true"></span></button>
      </header>
      <div class="history-tools">
        <button id="loadOlder" class="action" type="button" hidden>Load earlier messages</button>
        <span id="historyStatus" class="meta" role="status"></span>
      </div>
      <div id="log" class="feed" role="log" aria-label="Conversation" tabindex="0"></div>
      <div class="compose-wrap">
        <div id="typing" class="meta" role="status"></div>
        <div class="composer">
          <textarea id="box" rows="2" aria-label="Message" autocomplete="off" aria-describedby="composeHelp" maxlength="20000"></textarea>
          <span id="composeHelp" class="sr-only">Press Enter to send or Shift+Enter for a new line.</span>
          <div class="compose-tools">
            <button id="send" class="send" type="button" aria-label="Send message" title="Send message">${icon('send')}</button>
            <input id="chatFile" type="file" aria-label="Attach a file" hidden>
            ${tool('attachFile', 'Attach a file', 'clip')}
            <button id="clearFile" class="attached-file" type="button" aria-label="Remove attachment" title="Remove attachment" hidden><span id="draftFilename"></span>${icon('close')}</button>
            <span class="send-hint" aria-hidden="true">↵ Send</span>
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
          <input id="roomFilter" class="search" type="search" aria-label="Find a conversation" placeholder="Find a conversation…">
          <button id="searchMessages" class="action" type="submit" hidden>Search</button>
        </form>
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
      <nav id="siteLinks" class="site-links" aria-label="aiRC pages" hidden>
        ${pageNavigation.replaceAll('class="nav"', 'class="action"')}
        <a class="action" href="/airc/connect.txt">connect.txt</a>
      </nav>
    </dialog>
  </section>
</main>
<script>(${chatClient.toString()})(${JSON.stringify(fileLimits)}, ${enableBrowserPush.toString()});</script>
</body>
</html>`;
}
