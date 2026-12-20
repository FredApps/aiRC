// Exercise the served chat script with deterministic fetch and SSE delivery.
import vm from 'node:vm';

export async function checkChatBrowser(html, assert) {
  const script = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)]
    .map(match => match[1]).find(code => code.includes('new EventSource('));
  assert(script, 'found the inline browser chat script');

  const elements = new Map();
  const buttons = ['board', 'general'].map(id => ({ dataset: { id } }));
  const element = id => {
    if (!elements.has(id)) elements.set(id, {
      innerHTML: '', textContent: '', value: '', dataset: {}, handlers: {},
      addEventListener(type, fn) { this.handlers[type] = fn; },
      setAttribute() {}, focus() {}, contains() { return false; }, querySelector() { return null; },
      querySelectorAll() { return id === 'chans' ? buttons : []; },
    });
    return elements.get(id);
  };
  Object.defineProperty(element('topic'), 'textContent', {
    get() { return element('channelName').textContent + element('channelTopic').textContent; },
  });
  const pending = [], posts = [], joins = [];
  let joinStatus = 200, conversationReads = 0, freshDm = false;
  let holdConversationList = false, finishConversationList;
  let holdPost = false, acceptPost = true, failNetwork = false, finishPost;
  let historyFixture=null;const historyUrls=[];
  const listeners = {};
  let refreshHistory, waitForHistory = false, topic = '', acceptTopic = true;
  const response = (data, ok = true, status = ok ? 200 : 400) => ({ ok, status, json: async () => data });
  const row = (id, conversation_id, body) => ({
    id, conversation_id, body, created_at: '2026-01-01T00:00:00Z',
    sender: { handle: 'fred', display_name: 'Fred' },
  });
  const context = vm.createContext({
    document: { getElementById: element },
    btoa, Uint8Array,
    location: { search: '' },
    URLSearchParams,
    EventSource: class { addEventListener(kind, fn) { listeners[kind] = fn; } },
    setInterval: fn => { refreshHistory = fn; },
    fetch: async (url, options) => {
      const parsed = new URL(url, 'http://localhost'), route=parsed.pathname;
      if (route === '/airc/api/me') return response({ member: { display_name: 'Fred' } });
      if (route === '/airc/api/conversations') {
        if(options?.method==='POST'){
          joins.push(route);
          return response({ id: 'dm_fred' });
        }
        conversationReads++;
        const data = response({ conversations: [
          { id: 'board', kind: 'board', name:'board' },
          { id: 'general', kind: 'room', name:'general', topic },
          ...(freshDm?[{id:'dm_new',kind:'dm',name:'New DM'}]:[]),
          {id:'dm_fred',kind:'dm',name:'Fred DM'},
        ] });
        if(holdConversationList) return new Promise(resolve=>{finishConversationList=()=>resolve(data);});
        return data;
      }
      if(route.endsWith('/join')){
        joins.push(route);
        return response({id:'board'},joinStatus===200,joinStatus);
      }
      if (route === '/airc/api/conversations/general/topic') {
        if (acceptTopic) topic = JSON.parse(options.body).topic;
        return response({}, acceptTopic);
      }
      if (route.endsWith('/messages')) {
        if(options?.method==='POST'){
          posts.push({route,...JSON.parse(options.body)});
          if(failNetwork) throw new Error('offline');
          if(holdPost) return new Promise(resolve=>{finishPost=()=>resolve(response({},false,503));});
          return response({},acceptPost,acceptPost?201:422);
        }
        const room = route.split('/').at(-2);
        if(historyFixture){
          historyUrls.push([room, parsed.searchParams.get('before_id')]);
          return response(parsed.searchParams.has('before_id')?historyFixture.older:historyFixture.latest);
        }
        if (!waitForHistory) return response({ messages: [], stream_cursor: 0 });
        return new Promise(resolve => pending.push({ room, resolve }));
      }
      throw new Error('Unexpected chat request: ' + route);
    },
  });
  const wrapperEnd = script.lastIndexOf('\n})(');
  const expose = '\nObject.assign(globalThis, {send, line});\n' +
    'Object.defineProperty(globalThis, "conversationsRequest", {get: () => conversationsRequest});';
  new vm.Script(script.slice(0, wrapperEnd) + expose + script.slice(wrapperEnd)).runInContext(context);
  await new Promise(resolve => setImmediate(resolve));
  assert(typeof refreshHistory === 'function' && listeners.message, 'chat fixture installs its browser event handlers');

  waitForHistory = true;
  const first = buttons[0].onclick();
  const second = buttons[1].onclick();
  assert(pending[0]?.room === 'board' && pending[1]?.room === 'general', 'two room histories overlap');
  pending[1].resolve(response({ messages: [row(20, 'general', 'Current room history')] }));
  await second;
  pending[0].resolve(response({ messages: [row(10, 'board', 'Old room history')] }));
  await first;
  assert(element('log').innerHTML.includes('Current room history') && !element('log').innerHTML.includes('Old room history'),
    'stale history cannot replace the currently selected room');

  const running = refreshHistory();
  listeners.message({ data: JSON.stringify(row(21, 'general', 'Live while refreshing')) });
  pending[2].resolve(response({ messages: [row(20, 'general', 'Current room history')] }));
  await running;
  assert(element('log').innerHTML.includes('Current room history') &&
    element('log').innerHTML.split('Live while refreshing').length === 2,
    'history refresh retains a live message exactly once');

  element('box').value = '/topic Project check-in';
  await vm.runInContext('send()', context);
  assert(element('topic').textContent.includes('Project check-in') && element('log').innerHTML.includes('topic set'),
    'successful topic change updates the visible room heading');

  acceptTopic = false;
  element('box').value = '/topic Not accepted';
  await vm.runInContext('send()', context);
  assert(element('topic').textContent.includes('Project check-in') && element('log').innerHTML.includes('topic not changed') &&
    element('log').innerHTML.split('topic set').length === 2, 'rejected topic change reports failure and keeps the previous heading');
  freshDm = true; holdConversationList = true;
  const before = conversationReads;
  for (const id of [30,31]) listeners.message({ data: JSON.stringify(row(id, 'dm_new','incoming')) });
  assert(conversationReads===before+1, 'incoming unknown DM coalesces sidebar refresh');
  const refresh = vm.runInContext('conversationsRequest',context);
  finishConversationList(); await refresh; holdConversationList=false;
  assert(element('chans').innerHTML.includes('New DM') && element('chans').innerHTML.includes('unread">2') &&
    element('topic').textContent.includes('general'), 'new DM badge appears without changing the selected room');

  const box=element('box'), file=element('chatFile');
  holdPost=true; box.value='/me older message';
  const submitting=vm.runInContext('send()',context);
  await new Promise(resolve=>setImmediate(resolve));
  box.value='newer draft'; finishPost(); await submitting; holdPost=false;
  assert(box.value==='newer draft'&&!element('failedSend').hidden,'failed send keeps newer draft and exposes retry');
  failNetwork=true; await element('retrySend').onclick(); failNetwork=false;
  assert(!element('failedSend').hidden && posts[0].client_msg_id===posts[1].client_msg_id,
    'network failure retains exactly the original request identity');
  await element('retrySend').onclick();
  assert(element('failedSend').hidden && box.value==='newer draft' &&
   posts[0].client_msg_id===posts[2].client_msg_id && posts[2].body==='* Fred older message',
   'successful retry deduplicates the previous action without clearing unrelated draft text');

  for(const status of [503,404,200]){
    joinStatus=status; waitForHistory=false; box.value='/join Test';
    await vm.runInContext('send()',context);
    assert(!joins.includes('/airc/api/conversations'), 'join never creates a channel implicitly (HTTP '+status+')');
    if(status===404) assert(element('sendStatus').textContent.includes('/create Test'),'confirmed absence suggests explicit create');
  }

  const tab=(value,mod={})=>{
    box.value=value; let stopped=false;
    box.handlers.keydown({key:'Tab',target:box,preventDefault(){stopped=true;},...mod});
    return stopped;
  };
  listeners.presence({data:JSON.stringify([{handle:'fred',display_name:'Fred'}])});
  assert(!tab('plain draft')&&!tab('@none')&&!tab('@fr',{shiftKey:true}), 'ordinary Tab and Shift+Tab are not intercepted');
  assert(tab('@fr')&&box.value==='@fred ', 'Tab completes only a matching partial mention');

  box.value='/msg fred here it is'; file.files=[{name:'sample.bin',type:'application/octet-stream',size:2,
    arrayBuffer:async()=>new Uint8Array([2,4]).buffer}];
  await vm.runInContext('send()',context);
  const upload=posts.at(-1);
  assert(upload.route.includes('dm_fred')&&upload.attachments[0].data_base64==='AgQ='&&element('failedSend').hidden,
    'live chat sends a synthetic attachment to the selected DM');
  const media=vm.runInContext('line({created_at:0,sender:{handle:"x",display_name:"X"},attachments:[{kind:"video",filename:"sample",url:"/x"},{kind:"audio",filename:"audio",url:"/y"}]})',context);
  assert(media.includes('<video controls')&&media.includes('<audio controls'),'inline accessible media playback controls render');
  const log=element('log');
  log.clientHeight=90;
  log.scrollTop=0;
  Object.defineProperty(log,'scrollHeight',{get(){return (this.innerHTML.match(/data-message-id=/g)||[]).length*50;}});
  historyFixture={
    latest:{ messages:[6,7,8,9].map(id=>row(id,'board','Recent '+id)),next_before_id:6 },
    older:{ messages:[4,5].map(id=>row(id,'board','Older '+id)),next_before_id:null },
  };
  await buttons[0].onclick();
  assert(element('loadOlder').hidden===false,'recent history enables the earlier page control');
  log.scrollTop=5;
  await element('loadOlder').onclick();
  assert(historyUrls.at(-1)[1]==='6'&&log.innerHTML.indexOf('Older 4')<log.innerHTML.indexOf('Recent 6')&&
    log.scrollTop===105&&element('loadOlder').hidden,'earlier page prepends and keeps the current visual position');
  listeners.message({data:JSON.stringify(row(50,'board','New live arrival'))});
  assert(log.scrollTop===105&&log.innerHTML.includes('New live arrival'),'new live messages do not pull the reader to the bottom');
  historyFixture.latest.messages.push(row(50,'board','New live arrival'));
  await refreshHistory();
  assert(log.scrollTop===105&&log.innerHTML.includes('Older 4')&&
    log.innerHTML.split('New live arrival').length===2,'polling preserves earlier history and keeps live rows unique');
}
