#!/usr/bin/env node
/**
 * 连接层回归测试（断连治理专用）。
 *
 * 覆盖的是历次"插件断连"事故里真正出问题的四条链路语义：
 *  1. 多客户端响应隔离：两个 stdio 进程同时用 id=1 发请求，不能串包；
 *  2. 扩展离线：请求必须立刻拿到"未连接"错误（而不是干等 30s 超时）；
 *  3. hub 生命周期：扩展在线时，空闲多久都不能退出；扩展离线且无客户端才允许退出；
 *  4. MCP stdio 进程生命周期：没有 MCP 请求也不能自杀，stdin 关闭才退出。
 *
 * 用隔离目录（LIVEHITCH_HOME）+ 独立端口跑，不影响本机正在使用的 9223 hub。
 *
 * 运行：node scripts/e2e-connection.mjs
 */
import { WebSocket } from 'ws';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const distDir = join(root, 'packages/mcp-server', 'dist');
const PORT = Number(process.env.E2E_PORT ?? 9399);

const home = mkdtempSync(join(tmpdir(), 'livehitch-e2e-'));
const childEnv = {
  ...process.env,
  LIVEHITCH_HOME: home,
  // 让空闲判定在测试里几秒内可观测：1.2s 空闲阈值 + 300ms 检查周期。
  LIVEHITCH_HUB_IDLE_MS: '1200',
  LIVEHITCH_IDLE_CHECK_MS: '300',
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    results.push(`  ✓ ${name}`);
    console.log(`✓ ${name}`);
  } catch (e) {
    failed++;
    results.push(`  ✗ ${name}\n      ${e && e.message ? e.message : e}`);
    console.error(`✗ ${name}\n   ${e && e.stack ? e.stack.split('\n').slice(0, 3).join('\n   ') : e}`);
  }
}

function connect(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const timer = setTimeout(() => reject(new Error(`连接超时：${url}`)), 3000);
    ws.once('open', () => { clearTimeout(timer); resolve(ws); });
    ws.once('error', (e) => { clearTimeout(timer); reject(e); });
  });
}

async function waitPort(port, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const ws = await connect(`ws://127.0.0.1:${port}`);
      ws.close();
      return true;
    } catch { /* retry */ }
    await sleep(150);
  }
  return false;
}

/** 假扩展：收到 ready 后应答 hub 心跳；业务请求原样回显 marker。 */
function fakeExtension(port) {
  const state = { pongs: 0, ws: null };
  const ws = new WebSocket(`ws://127.0.0.1:${port}`);
  state.ws = ws;
  ws.on('open', () => ws.send(JSON.stringify({ type: 'ready', userAgent: 'e2e-fake' })));
  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }
    if (msg.type === 'pong') { state.pongs++; return; }
    // hub 心跳 ping（id 在 10_000_000+）
    if (typeof msg.id === 'number' && msg.type === 'ping') {
      ws.send(JSON.stringify({ id: msg.id, ok: true, result: { pong: true } }));
      return;
    }
    // 业务请求：回显 marker，用于验证响应只回到发起方。
    // marker=A 时故意晚 300ms 回，制造"乱序响应"——旧实现把所有响应广播给所有客户端，
    // 这种情况下 A 会拿到 B 的结果（串包），测试必须能抓住。
    if (typeof msg.id === 'number' && typeof msg.type === 'string') {
      const delay = msg.marker === 'A' ? 300 : 0;
      setTimeout(() => {
        try {
          ws.send(JSON.stringify({
            id: msg.id,
            ok: true,
            result: { echo: msg.type, marker: msg.marker ?? null, operator: msg.operator ?? null },
          }));
        } catch { /* ignore */ }
      }, delay);
    }
  });
  return state;
}

/** 假 stdio 中继客户端：说 relay 协议，记录 pending。 */
class RelayClient {
  constructor(port) {
    this.port = port;
    this.ws = null;
    this.pending = new Map();
    this.nextId = 1;
    this.received = [];
  }

  async open() {
    this.ws = await connect(`ws://127.0.0.1:${this.port}`);
    this.ws.on('message', (raw) => {
      let push;
      try { push = JSON.parse(raw.toString()); } catch { return; }
      if (!push || push.relay !== true || !push.msg) return;
      const msg = push.msg;
      this.received.push(msg);
      if (msg.type === 'pong') return;
      if (typeof msg.id === 'number' && 'ok' in msg && this.pending.has(msg.id)) {
        const resolve = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        resolve(msg);
      }
    });
    return this;
  }

  request(type, payload = {}, timeoutMs = 3000) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`客户端请求超时（${timeoutMs}ms）：${type}`));
      }, timeoutMs);
      this.pending.set(id, (msg) => { clearTimeout(timer); resolve(msg); });
      this.ws.send(JSON.stringify({ relay: true, cid: id, msg: { id, type, ...payload } }));
    });
  }

  close() {
    try { this.ws.close(); } catch { /* ignore */ }
  }
}

function alive(proc) {
  return proc.exitCode === null && proc.signalCode === null;
}

// ---------- 主流程 ----------
let hub = null;
let mcp = null;
const cleanups = [];

try {
  console.log(`隔离目录：${home}\n端口：${PORT}\n`);

  hub = spawn(process.execPath, [join(distDir, 'hub.js'), String(PORT)], {
    env: childEnv,
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  hub.stderr.on('data', () => {});
  cleanups.push(() => { try { hub.kill('SIGKILL'); } catch { /* ignore */ } });

  await test('hub 能启动并监听端口', async () => {
    const ok = await waitPort(PORT);
    assert.equal(ok, true, 'hub 端口未就绪');
  });

  await test('扩展 ready 后 hub 记录为在线', async () => {
    const ext = fakeExtension(PORT);
    cleanups.push(() => { try { ext.ws.close(); } catch { /* ignore */ } });
    globalThis.__ext = ext;
    await sleep(250);
    const probe = await new RelayClient(PORT).open();
    cleanups.push(() => probe.close());
    const st = await probe.request('extension_status');
    assert.equal(st.ok, true, 'extension_status 调用失败');
    assert.equal(st.result.connected, true, 'hub 未把假扩展识别为在线');
    probe.close();
  });

  await test('两个客户端同 id 请求不会串包（响应按 cid 隔离）', async () => {
    const a = await new RelayClient(PORT).open();
    const b = await new RelayClient(PORT).open();
    cleanups.push(() => a.close(), () => b.close());
    const [ra, rb] = await Promise.all([
      a.request('list_tabs', { marker: 'A' }),
      b.request('list_tabs', { marker: 'B' }),
    ]);
    assert.equal(ra.id, 1, 'A 的响应 id 应还原为 1');
    assert.equal(rb.id, 1, 'B 的响应 id 应还原为 1');
    assert.equal(ra.result.marker, 'A', `A 收到了别人的响应：${JSON.stringify(ra.result)}`);
    assert.equal(rb.result.marker, 'B', `B 收到了别人的响应：${JSON.stringify(rb.result)}`);
    a.close(); b.close();
  });

  await test('扩展离线时请求立刻回「未连接」而不是等超时', async () => {
    globalThis.__ext.ws.close();
    await sleep(200);
    const c = await new RelayClient(PORT).open();
    cleanups.push(() => c.close());
    const t0 = Date.now();
    const res = await c.request('list_tabs', {}, 5000);
    const ms = Date.now() - t0;
    assert.equal(res.ok, false, '扩展离线时不应返回成功');
    assert.match(String(res.error), /未连接/, `错误信息应该说明未连接：${res.error}`);
    assert.ok(ms < 1500, `应快速失败，实际耗时 ${ms}ms`);
    c.close();
  });

  await test('扩展重连后业务恢复 + 扩展应用层心跳能得到 pong', async () => {
    const ext = fakeExtension(PORT);
    globalThis.__ext = ext;
    cleanups.push(() => { try { ext.ws.close(); } catch { /* ignore */ } });
    await sleep(300);
    const c = await new RelayClient(PORT).open();
    cleanups.push(() => c.close());
    const res = await c.request('list_tabs', { marker: 'after-reconnect' });
    assert.equal(res.ok, true, '扩展重连后请求仍失败');
    assert.equal(res.result.marker, 'after-reconnect');
    ext.ws.send(JSON.stringify({ type: 'ping', from: 'extension', ts: Date.now() }));
    await sleep(200);
    assert.ok(ext.pongs >= 1, '扩展应用层 ping 没有收到 pong');
    c.close();
  });

  await test('MCP stdio 进程：无请求不自退，stdin 关闭才退出', async () => {
    mcp = spawn(process.execPath, [join(distDir, 'index.js'), '--ws-port', String(PORT)], {
      env: childEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stderr = '';
    mcp.stderr.on('data', (d) => { stderr += d.toString(); });
    cleanups.push(() => { try { mcp.kill('SIGKILL'); } catch { /* ignore */ } });
    await sleep(2500); // 旧实现里这是"空闲"，新实现必须仍然存活
    assert.equal(alive(mcp), true, `stdio 进程提前退出：${stderr.slice(-400)}`);
    mcp.stdin.end();
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline && alive(mcp)) await sleep(100);
    assert.equal(alive(mcp), false, 'stdin 关闭后 stdio 进程未退出');
  });

  await test('hub 在扩展在线时永不因空闲退出', async () => {
    // 这期间没有任何 relay client，空闲阈值 1.2s 早已超过。
    await sleep(2500);
    assert.equal(alive(hub), true, 'hub 在扩展在线时错误地自退了');
    const probe = await new RelayClient(PORT).open();
    const st = await probe.request('hub_status');
    probe.close();
    assert.equal(st.ok, true, 'hub 已不可用');
  });

  await test('扩展离线 + 无客户端时 hub 才自动退出', async () => {
    globalThis.__ext.ws.close();
    const deadline = Date.now() + 6000;
    while (Date.now() < deadline && alive(hub)) await sleep(200);
    assert.equal(alive(hub), false, '扩展离线且空闲后 hub 仍未退出');
  });
} finally {
  for (const fn of cleanups.reverse()) {
    try { fn(); } catch { /* ignore */ }
  }
  try { hub && hub.kill('SIGKILL'); } catch { /* ignore */ }
  try { mcp && mcp.kill('SIGKILL'); } catch { /* ignore */ }
  await sleep(200);
  try { rmSync(home, { recursive: true, force: true }); } catch { /* ignore */ }
}

console.log('\n---------------- 结果 ----------------');
console.log(results.join('\n'));
console.log('--------------------------------------');
if (failed > 0) {
  console.error(`\n${failed} 个用例失败`);
  process.exit(1);
}
console.log('\n全部通过 ✓');
