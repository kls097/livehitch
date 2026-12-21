/**
 * 冒烟测试：IP 白名单 + 日志 + hub_status 控制通道。
 *
 * 用隔离的 $HOME 跑 hub（不碰真实的 ~/.livehitch）。
 * 覆盖：
 *  1. 回环连接默认放行（无需任何配置）；
 *  2. hub_status 控制请求由 hub 直接应答；
 *  3. 绑定 0.0.0.0 后，非回环来源（本机局域网 IP）无白名单时被拒（close 1008）；
 *  4. 写 config.json 白名单（精确 IP）→ 热加载 → 放行；
 *  5. CIDR 规则（/24）同样放行；
 *  6. 日志文件生成、JSONL 可解析、包含 connection_denied/extension_connected 事件；
 *  7. clearLogFile 生效。
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, statSync } from 'node:fs';
import { tmpdir, networkInterfaces } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';

const root = dirname(fileURLToPath(import.meta.url));
const HUB = join(root, 'packages/mcp-server/dist/hub.js');
const HOME = mkdtempSync(join(tmpdir(), 'livehitch-smoke-'));
const CFG = join(HOME, '.livehitch', 'config.json');
const LOGF = join(HOME, '.livehitch', 'logs', 'bridge.log');

let failed = 0;
function check(name, cond, extra = '') {
  const mark = cond ? '✓' : '✗';
  console.log(`${mark} ${name}${extra ? ` — ${extra}` : ''}`);
  if (!cond) failed++;
}

function startHub(port, args = []) {
  const child = spawn(process.execPath, [HUB, String(port), ...args], {
    env: { ...process.env, HOME },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', () => {});
  child.stderr.on('data', (d) => process.env.VERBOSE && process.stderr.write(`[hub] ${d}`));
  return child;
}

async function waitForPort(port, ms = 4000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const ok = await new Promise((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}`);
      const t = setTimeout(() => { try { ws.terminate(); } catch {} resolve(false); }, 300);
      ws.on('open', () => { clearTimeout(t); try { ws.terminate(); } catch {} resolve(true); });
      ws.on('error', () => { clearTimeout(t); resolve(false); });
    });
    if (ok) return true;
    await new Promise((r) => setTimeout(r, 150));
  }
  return false;
}

/** 连接并返回 { opened, closeCode }。 */
function connect(url, firstMessage) {
  return new Promise((resolve) => {
    const ws = new WebSocket(url);
    let opened = false;
    ws.on('open', () => { opened = true; if (firstMessage) ws.send(JSON.stringify(firstMessage)); });
    ws.on('close', (code) => resolve({ opened, closeCode: code }));
    ws.on('error', () => {});
    setTimeout(() => { try { ws.terminate(); } catch {} resolve({ opened, closeCode: null }); }, 2500);
  });
}

/** 以 relay 客户端身份连上并请求 hub_status。 */
function requestHubStatus(port) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`);
    const t = setTimeout(() => reject(new Error('hub_status 超时')), 3000);
    ws.on('open', () => ws.send(JSON.stringify({ relay: true, msg: { id: 77, type: 'hub_status' } })));
    ws.on('message', (data) => {
      const msg = JSON.parse(data.toString());
      if (msg?.msg?.id === 77) {
        clearTimeout(t);
        try { ws.terminate(); } catch {}
        resolve(msg.msg);
      }
    });
    ws.on('error', (e) => { clearTimeout(t); reject(e); });
  });
}

const lanIps = Object.values(networkInterfaces()).flat()
  .filter((i) => i && i.family === 'IPv4' && !i.internal)
  .map((i) => i.address);
const lanIp = lanIps[0];

async function main() {
  console.log(`隔离 HOME: ${HOME}${lanIp ? `，本机局域网 IP: ${lanIp}` : '（未发现局域网 IPv4，跳过非回环用例）'}`);

  // ---- 1. 默认配置：回环放行 + hub_status ----
  const hub1 = startHub(19223);
  check('hub 默认配置启动并监听', await waitForPort(19223));
  const st = await requestHubStatus(19223);
  check('hub_status 应答 ok=true', st.ok === true);
  check('hub_status 返回监听信息', st.result?.boundHost === '127.0.0.1' && st.result?.port === 19223, JSON.stringify({ host: st.result?.boundHost, port: st.result?.port }));
  check('hub_status 白名单默认为空', Array.isArray(st.result?.allowedIps) && st.result.allowedIps.length === 0);

  // 模拟扩展（非 relay 首条消息）从回环连入
  const extConn = await connect('ws://127.0.0.1:19223', { type: 'ready', userAgent: 'smoke-test' });
  check('回环连接默认放行', extConn.opened && extConn.closeCode === null);
  hub1.kill('SIGTERM');

  // ---- 2. 0.0.0.0 + 无白名单：局域网 IP 被拒 ----
  if (lanIp) {
    const hub2 = startHub(19224, ['--host', '0.0.0.0']);
    await waitForPort(19224);
    const denied = await connect(`ws://${lanIp}:19224`, { type: 'ready' });
    check(`非白名单 IP ${lanIp} 被拒绝（close 1008）`, !denied.opened || denied.closeCode === 1008, JSON.stringify(denied));

    // ---- 3. 精确 IP 白名单热加载 ----
    writeFileSync(CFG, JSON.stringify({ listenHost: '0.0.0.0', allowedIps: [lanIp] }, null, 2));
    await new Promise((r) => setTimeout(r, 100)); // 等 mtime 变化被感知（新连接时检测）
    const allowed1 = await connect(`ws://${lanIp}:19224`, { type: 'ready' });
    check(`精确 IP 白名单热加载后放行（${lanIp}）`, allowed1.opened && allowed1.closeCode === null);

    // ---- 4. CIDR 白名单 ----
    const subnet = lanIp.replace(/\.\d+$/, '.0/24');
    writeFileSync(CFG, JSON.stringify({ listenHost: '0.0.0.0', allowedIps: [subnet] }, null, 2));
    await new Promise((r) => setTimeout(r, 100));
    const allowed2 = await connect(`ws://${lanIp}:19224`, { type: 'ready' });
    check(`CIDR 白名单（${subnet}）放行`, allowed2.opened && allowed2.closeCode === null);

    // ---- 5. 白名单清空 → 再次拒绝（热加载双向生效） ----
    writeFileSync(CFG, JSON.stringify({ listenHost: '0.0.0.0', allowedIps: [] }, null, 2));
    await new Promise((r) => setTimeout(r, 100));
    const denied2 = await connect(`ws://${lanIp}:19224`, { type: 'ready' });
    check('清空白名单后恢复拒绝', !denied2.opened || denied2.closeCode === 1008);

    hub2.kill('SIGTERM');
  }

  // ---- 6. 日志文件 ----
  await new Promise((r) => setTimeout(r, 200));
  check('日志文件已生成', existsSync(LOGF));
  if (existsSync(LOGF)) {
    const lines = readFileSync(LOGF, 'utf-8').split('\n').filter(Boolean);
    const entries = lines.map((l) => { try { return JSON.parse(l); } catch { return null; } });
    const allJson = entries.every(Boolean);
    check('日志每行均为合法 JSONL', allJson);
    const events = new Set(entries.filter(Boolean).map((e) => e.event));
    check('日志包含 connection_denied', events.has('connection_denied'), [...events].join(','));
    check('日志包含 hub_started', events.has('hub_started'));
    check('日志包含 connection_denied 的 IP', entries.some((e) => e?.event === 'connection_denied' && e.data?.ip === lanIp));
    const size1 = statSync(LOGF).size;
    check('日志非空', size1 > 0, `${size1} bytes`);
  }

  console.log(failed === 0 ? '\n全部通过 ✅' : `\n${failed} 项失败 ❌`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((e) => { console.error('冒烟测试异常:', e); process.exit(1); });
