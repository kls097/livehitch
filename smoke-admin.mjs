/**
 * 冒烟测试：hub 内置管理页（HTTP API + 同端口 WS + 在线重绑）。
 * 隔离 HOME，不碰真实 ~/.livehitch 与 9223 端口。
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';

const root = dirname(fileURLToPath(import.meta.url));
const HUB = join(root, 'packages/mcp-server/dist/hub.js');
const HOME = mkdtempSync(join(tmpdir(), 'livehitch-admin-'));
const PORT = 19410;
const BASE = `http://127.0.0.1:${PORT}`;
const CFG = join(HOME, '.livehitch', 'config.json');

let failed = 0;
const check = (name, cond, extra = '') => {
  console.log(`${cond ? '✓' : '✗'} ${name}${extra ? ` — ${extra}` : ''}`);
  if (!cond) failed++;
};

const hub = spawn(process.execPath, [HUB, String(PORT)], {
  env: { ...process.env, HOME },
  stdio: ['ignore', 'pipe', 'pipe'],
});
hub.stderr.on('data', (d) => process.env.VERBOSE && process.stderr.write(`[hub] ${d}`));

async function waitUp() {
  for (let i = 0; i < 25; i++) {
    try {
      const r = await fetch(`${BASE}/api/status`);
      if (r.ok) return true;
    } catch { /* not yet */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
}

async function get(path) {
  const r = await fetch(BASE + path);
  return { status: r.status, body: await r.json().catch(() => null) };
}
async function post(path, body) {
  const r = await fetch(BASE + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return { status: r.status, body: await r.json().catch(() => null) };
}

async function main() {
  console.log(`隔离 HOME: ${HOME}`);
  check('hub 启动并响应 HTTP', await waitUp());

  // 1. 管理页 HTML
  const page = await fetch(`${BASE}/`);
  const html = await page.text();
  check('GET / 返回管理页 HTML', page.status === 200 && html.includes('Livehitch Hub 管理页') && html.includes('api/logs'));

  // 2. 状态接口
  const st = await get('/api/status');
  check('GET /api/status 返回 hub 状态', st.status === 200 && st.body.hub?.pid === hub.pid, `pid=${st.body?.hub?.pid}`);
  check('状态含 adminUrl', typeof st.body.hub?.adminUrl === 'string');

  // 3. 配置读写
  const cfg1 = await get('/api/config');
  check('GET /api/config 默认仅本机', cfg1.status === 200 && cfg1.body.config?.listenHost === '127.0.0.1');

  const bad = await post('/api/config', { allowedIps: ['not-an-ip'] });
  check('非法白名单规则被拒绝（400）', bad.status === 400 && /不合法/.test(bad.body?.error ?? ''));

  const good = await post('/api/config', { allowedIps: ['192.168.114.250', '10.0.0.0/24'] });
  check('合法白名单保存成功', good.status === 200 && good.body.saved === true);
  const onDisk = JSON.parse(readFileSync(CFG, 'utf-8'));
  check('配置已落盘', JSON.stringify(onDisk.allowedIps) === JSON.stringify(['192.168.114.250', '10.0.0.0/24']));

  // 热加载：下一个请求即生效
  const st2 = await get('/api/status');
  check('白名单热生效（状态接口反映）', st2.body.hub?.allowedIps?.length === 2);

  // 4. 日志接口
  const logs = await get('/api/logs?limit=50');
  check('GET /api/logs 返回日志', logs.status === 200 && logs.body.count > 0 && logs.body.entries?.length > 0);
  check('日志含 hub_started', logs.body.entries.some((e) => e.event === 'hub_started'));
  const kw = await get('/api/logs?keyword=hub_started');
  check('日志 keyword 过滤', kw.body.count > 0 && kw.body.entries.every((e) => e.event === 'hub_started'));

  // 5. 清空日志
  const cleared = await post('/api/logs/clear', {});
  check('POST /api/logs/clear', cleared.status === 200 && cleared.body.cleared === true);
  const after = await get('/api/logs');
  check('清空后日志近零', after.body.count < logs.body.count);

  // 6. 同端口 WS 仍可用（回环放行）
  const wsOk = await new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}`);
    const t = setTimeout(() => resolve(false), 2000);
    ws.on('open', () => { clearTimeout(t); try { ws.terminate(); } catch {} resolve(true); });
    ws.on('error', () => { clearTimeout(t); resolve(false); });
  });
  check('同端口 WS（回环）可连接', wsOk);

  // 7. 在线重绑 0.0.0.0 → 回环仍可访问（且配置同步写盘）
  // rebind 是"先回包后换绑"，这里轮询等待实际生效（同时容忍长连接失效带来的首次失败）。
  const rb = await post('/api/hub/rebind', {});
  check('POST /api/hub/rebind（按配置文件 host）', rb.status === 200);
  await post('/api/config', { listenHost: '0.0.0.0' });
  const rb2 = await post('/api/hub/rebind', {});
  check('重绑到 0.0.0.0 请求受理', rb2.status === 200 && rb2.body.host === '0.0.0.0');

  const pollStatus = async (pred, ms = 3000) => {
    const deadline = Date.now() + ms;
    let last = null;
    while (Date.now() < deadline) {
      try {
        last = await get('/api/status');
        if (pred(last)) return last;
      } catch (e) { /* 换绑瞬间的连接抖动，重试 */ }
      await new Promise((r) => setTimeout(r, 200));
    }
    return last;
  };
  const st3 = await pollStatus((s) => s.status === 200 && s.body?.hub?.boundHost === '0.0.0.0');
  check('重绑后 HTTP 仍可用且监听已切换为 0.0.0.0', st3?.status === 200 && st3?.body?.hub?.boundHost === '0.0.0.0');
  // 回绑回 127.0.0.1，验证可逆
  await post('/api/config', { listenHost: '127.0.0.1' });
  const rb3 = await post('/api/hub/rebind', {});
  check('重绑回 127.0.0.1 请求受理', rb3.status === 200);
  const st5 = await pollStatus((s) => s.body?.hub?.boundHost === '127.0.0.1');
  check('重绑回 127.0.0.1 可逆', st5?.body?.hub?.boundHost === '127.0.0.1');

  // 8. 未知路径 404
  const nf = await get('/api/nope');
  check('未知路径返回 404', nf.status === 404);

  hub.kill('SIGTERM');
  console.log(failed === 0 ? '\n全部通过 ✅' : `\n${failed} 项失败 ❌`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((e) => { console.error('冒烟测试异常:', e); hub.kill('SIGTERM'); process.exit(1); });
