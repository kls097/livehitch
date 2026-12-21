const WebSocket = require('ws');
const WS = 'ws://127.0.0.1:9223';
const [tabIdArg, exprArg] = process.argv.slice(2);
const ws = new WebSocket(WS);
let id = 0;
const pending = new Map();
ws.on('open', async () => {
  try {
    const r = await req('cdp_command', { tabId: Number(tabIdArg), method: 'Runtime.evaluate',
      params: { expression: exprArg, returnByValue: true, awaitPromise: true } }, 45000);
    const val = r && r.result ? r.result.value : r;
    console.log('RESULT', typeof val === 'string' ? val : JSON.stringify(val));
    if (r && r.exceptionDetails) console.log('EXC', JSON.stringify(r.exceptionDetails).slice(0, 800));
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
