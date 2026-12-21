const WebSocket = require('ws');
const WS = process.argv[2] || 'ws://127.0.0.1:9223';
const ws = new WebSocket(WS);
let id = 0;
const pending = new Map();
ws.on('open', async () => {
  try {
    console.log('PING', JSON.stringify(await req('ping', {}, 15000)).slice(0, 300));
    const tabs = await req('list_tabs', {}, 20000);
    console.log('TABS', JSON.stringify((tabs||[]).map(t => ({tabId: t.tabId, title: (t.title||'').slice(0,50), url: (t.url||'').slice(0,110)})), null, 1));
  } catch (e) { console.log('ERR', e.message); }
  ws.close(); process.exit(0);
});
ws.on('message', (raw) => {
  let d; try { d = JSON.parse(raw); } catch (e) { return; }
  const m = d.msg || {};
  if (pending.has(m.id)) {
    const { resolve, reject } = pending.get(m.id); pending.delete(m.id);
    if (m.ok === false) reject(new Error(JSON.stringify(m.error))); else resolve(m.result);
  }
});
function req(type, payload, timeout) {
  const my = ++id;
  return new Promise((resolve, reject) => {
    pending.set(my, { resolve, reject });
    ws.send(JSON.stringify({ relay: true, cid: my, msg: { id: my, type, ...payload } }));
    setTimeout(() => { if (pending.has(my)) { pending.delete(my); reject(new Error('timeout ' + type)); } }, timeout || 30000);
  });
}
ws.on('error', e => { console.log('WSERR', e.message); process.exit(1); });
