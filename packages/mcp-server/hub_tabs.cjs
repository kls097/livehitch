const WebSocket = require('ws');
const ws = new WebSocket('ws://127.0.0.1:9223');
let id = 0; const pending = new Map();
ws.on('open', async () => {
  const tabs = await req('list_tabs', {}, 20000);
  for (const t of (tabs || [])) console.log(t.tabId, '|', (t.url || '').slice(0, 130));
  ws.close(); process.exit(0);
});
ws.on('message', (raw) => {
  let d; try { d = JSON.parse(raw); } catch (e) { return; }
  const m = d.msg || {};
  if (pending.has(m.id)) { const p = pending.get(m.id); pending.delete(m.id); m.ok === false ? p.reject(new Error(JSON.stringify(m.error))) : p.resolve(m.result); }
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
