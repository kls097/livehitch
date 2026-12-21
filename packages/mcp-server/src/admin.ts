/**
 * hub 内置管理页：HTTP 路由 + 内嵌单页 UI。
 *
 * 与 WS 同端口：hub 用 http.createServer 同时承载
 *  - 普通 HTTP 请求 → 本模块（管理页 + REST API）
 *  - upgrade 请求 → WebSocket（扩展 / 中继客户端，走 IP 白名单）
 * HTTP 请求同样受 IP 白名单保护（回环永远放行）。
 *
 * REST：
 *   GET  /                管理页 HTML
 *   GET  /api/status      hub 实时状态 + 配置
 *   GET  /api/logs        日志查询（?limit=&level=&keyword=&since=）
 *   POST /api/logs/clear  清空日志
 *   GET  /api/config      读取配置
 *   POST /api/config      更新配置（白名单/监听地址；保存即热生效）
 *   POST /api/hub/rebind  在线重绑监听地址（不重启进程，扩展/客户端自动重连）
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { readLogs, clearLogFile } from './logger.js';
import { loadConfig, saveConfig, isValidRule, CONFIG_PATH, type HubConfig } from './access-control.js';

export interface AdminDeps {
  /** hub 实时状态（hub.ts 的 hubStatusPayload）。 */
  getStatus: () => Record<string, unknown>;
  /** 在线重绑监听地址。 */
  rebind: (host: string) => Promise<{ ok: boolean; error?: string }>;
  /** 重载扩展（部署新版扩展后免手动去扩展管理页操作）。 */
  reloadExtension: () => Promise<{ ok: boolean; error?: string; result?: unknown }>;
}

const MAX_BODY_BYTES = 64 * 1024;

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(data);
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new Error('请求体过大');
    chunks.push(chunk as Buffer);
  }
  if (chunks.length === 0) return {};
  return JSON.parse(Buffer.concat(chunks).toString('utf-8')) as Record<string, unknown>;
}

/** 校验并规范化配置更新，返回错误信息（null = 通过）。 */
function validateConfigInput(input: {
  listenHost?: unknown;
  allowedIps?: unknown;
}): { config: Partial<HubConfig>; error?: string } {
  const out: Partial<HubConfig> = {};
  if (input.listenHost !== undefined) {
    if (typeof input.listenHost !== 'string' || !input.listenHost.trim()) {
      return { config: {}, error: 'listenHost 必须是非空字符串（如 127.0.0.1 或 0.0.0.0）' };
    }
    out.listenHost = input.listenHost.trim();
  }
  if (input.allowedIps !== undefined) {
    if (!Array.isArray(input.allowedIps)) {
      return { config: {}, error: 'allowedIps 必须是字符串数组' };
    }
    const rules: string[] = [];
    for (const r of input.allowedIps) {
      if (typeof r !== 'string' || !isValidRule(r)) {
        return { config: {}, error: `白名单规则不合法: "${String(r)}"（支持精确 IP 或 CIDR，如 192.168.1.50 / 10.0.0.0/24）` };
      }
      rules.push(r.trim());
    }
    out.allowedIps = rules;
  }
  return { config: out };
}

export function createAdminHandler(deps: AdminDeps) {
  return async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const path = url.pathname;

    try {
      // ---------- 页面 ----------
      if (req.method === 'GET' && (path === '/' || path === '/index.html' || path === '/admin')) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(ADMIN_HTML);
        return;
      }

      // ---------- 状态 ----------
      if (req.method === 'GET' && path === '/api/status') {
        const { config, warnings } = loadConfig();
        sendJson(res, 200, { hub: deps.getStatus(), config, configWarnings: warnings, configPath: CONFIG_PATH });
        return;
      }

      // ---------- 日志 ----------
      if (req.method === 'GET' && path === '/api/logs') {
        const q = url.searchParams;
        const { entries } = readLogs([], {
          limit: Number(q.get('limit')) || 200,
          level: (q.get('level') || undefined) as never,
          keyword: q.get('keyword') || undefined,
          since: q.get('since') ? Number(q.get('since')) : undefined,
        });
        sendJson(res, 200, { count: entries.length, entries });
        return;
      }
      if (req.method === 'POST' && path === '/api/logs/clear') {
        sendJson(res, 200, { cleared: clearLogFile() });
        return;
      }

      // ---------- 配置 ----------
      if (req.method === 'GET' && path === '/api/config') {
        const { config, warnings } = loadConfig();
        sendJson(res, 200, { config, warnings, configPath: CONFIG_PATH });
        return;
      }
      if (req.method === 'POST' && path === '/api/config') {
        const body = await readJsonBody(req);
        const { config: patch, error } = validateConfigInput(body);
        if (error) { sendJson(res, 400, { error }); return; }
        // 合并现值后整体写回（config.json 是唯一事实源，mtime 变化触发 hub 热加载）。
        const current = loadConfig().config;
        const next: HubConfig = {
          listenHost: patch.listenHost ?? current.listenHost,
          allowedIps: patch.allowedIps ?? current.allowedIps,
        };
        saveConfig(next);
        const needRebind = patch.listenHost !== undefined && patch.listenHost !== current.listenHost;
        sendJson(res, 200, {
          saved: true,
          config: next,
          needRebind,
          hint: needRebind ? '监听地址已保存，需调用 /api/hub/rebind（或页面「重绑生效」按钮）切换绑定' : '已保存并热生效（白名单立即生效，无需重启）',
        });
        return;
      }

      // ---------- 在线重绑 ----------
      if (req.method === 'POST' && path === '/api/hub/rebind') {
        const body = await readJsonBody(req);
        const saved = loadConfig().config;
        const host = typeof body.host === 'string' && body.host.trim() ? body.host.trim() : saved.listenHost;
        if (!/^[\w.:%-]+$/.test(host)) { sendJson(res, 400, { error: `监听地址不合法: ${host}` }); return; }
        // 换绑会销毁所有存量连接（含本请求的长连接），必须先回包再执行，
        // 并用 Connection: close 提示客户端不要复用即将失效的连接。
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          Connection: 'close',
          'Cache-Control': 'no-store',
        });
        res.end(JSON.stringify({ rebound: true, host }));
        setTimeout(() => { void deps.rebind(host); }, 120).unref();
        return;
      }

      // ---------- 重载扩展 ----------
      if (req.method === 'POST' && path === '/api/extension/reload') {
        const r = await deps.reloadExtension();
        sendJson(res, r.ok ? 200 : 400, r.ok ? { reloaded: true, ...(r.result as object) } : { error: r.error });
        return;
      }

      sendJson(res, 404, { error: `未知路径: ${path}` });
    } catch (e) {
      sendJson(res, 500, { error: e instanceof Error ? e.message : String(e) });
    }
  };
}

// ================================ 管理页 UI ================================
// 单文件内嵌，避免构建/静态资源依赖。深色控制台风格。
const ADMIN_HTML = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Livehitch Hub 管理页</title>
<style>
  :root {
    --bg: #0f172a; --panel: #1e293b; --panel2: #273449; --border: #334155;
    --text: #e2e8f0; --dim: #94a3b8; --accent: #38bdf8; --ok: #34d399; --warn: #fbbf24; --err: #f87171;
  }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body { background: var(--bg); color: var(--text); font-family: -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif; font-size: 14px; padding: 20px; }
  .wrap { max-width: 1000px; margin: 0 auto; }
  h1 { font-size: 18px; display: flex; align-items: center; gap: 10px; margin-bottom: 16px; }
  .badge { font-size: 12px; padding: 2px 10px; border-radius: 10px; background: var(--ok); color: #052e1c; }
  .card { background: var(--panel); border: 1px solid var(--border); border-radius: 10px; padding: 14px 16px; margin-bottom: 14px; }
  .card h2 { font-size: 14px; color: var(--accent); margin-bottom: 10px; }
  .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(220px, 1fr)); gap: 6px 18px; }
  .kv { display: flex; justify-content: space-between; padding: 4px 0; border-bottom: 1px dashed rgba(51,65,85,.5); }
  .kv:last-child { border-bottom: none; }
  .kv span { color: var(--dim); }
  .kv b { font-weight: 500; font-family: ui-monospace, Menlo, Consolas, monospace; font-size: 13px; }
  .row { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin: 8px 0; }
  input, select, button { background: var(--panel2); color: var(--text); border: 1px solid var(--border); border-radius: 6px; padding: 6px 10px; font-size: 13px; outline: none; }
  input:focus, select:focus { border-color: var(--accent); }
  input.ip { width: 200px; font-family: ui-monospace, Menlo, Consolas, monospace; }
  button { cursor: pointer; }
  button.primary { background: var(--accent); border-color: var(--accent); color: #082f49; font-weight: 600; }
  button.danger { color: var(--err); }
  button:disabled { opacity: .5; cursor: not-allowed; }
  .hint { font-size: 12px; color: var(--dim); margin-top: 4px; line-height: 1.6; }
  .hint.err { color: var(--err); }
  .hint.ok { color: var(--ok); }
  .chips { display: flex; flex-wrap: wrap; gap: 6px; margin: 6px 0; }
  .chip { display: inline-flex; align-items: center; gap: 6px; background: var(--panel2); border: 1px solid var(--border); border-radius: 14px; padding: 3px 6px 3px 10px; font-family: ui-monospace, Menlo, Consolas, monospace; font-size: 12.5px; }
  .chip button { border: none; background: none; color: var(--dim); padding: 0 4px; font-size: 13px; }
  .chip button:hover { color: var(--err); }
  table { width: 100%; border-collapse: collapse; font-size: 12.5px; }
  th, td { text-align: left; padding: 5px 8px; border-bottom: 1px solid var(--border); vertical-align: top; }
  th { color: var(--dim); font-weight: 500; position: sticky; top: 0; background: var(--panel); }
  td.time, td.role, td.level { white-space: nowrap; font-family: ui-monospace, Menlo, Consolas, monospace; }
  .lv-debug { color: var(--dim); } .lv-info { color: #7dd3fc; } .lv-warn { color: var(--warn); } .lv-error { color: var(--err); }
  td.detail { color: var(--dim); font-family: ui-monospace, Menlo, Consolas, monospace; word-break: break-all; max-width: 520px; }
  td.detail pre { white-space: pre-wrap; margin: 0; }
  .logwrap { max-height: 420px; overflow: auto; border: 1px solid var(--border); border-radius: 8px; }
  .empty { color: var(--dim); text-align: center; padding: 24px 0; }
  label.inline { display: flex; align-items: center; gap: 4px; color: var(--dim); font-size: 12.5px; }
</style>
</head>
<body>
<div class="wrap">
  <h1>Livehitch Hub 管理页 <span class="badge" id="hub-badge">…</span></h1>

  <div class="card">
    <h2>运行状态</h2>
    <div class="grid" id="status-grid"><div class="empty">加载中…</div></div>
    <div class="row">
      <button id="reload-ext" class="primary">重载扩展（部署新版后点这里）</button>
      <span class="hint" id="reload-note"></span>
    </div>
  </div>

  <div class="card">
    <h2>IP 白名单</h2>
    <div class="row">
      <label class="inline">监听地址</label>
      <select id="listen-host">
        <option value="127.0.0.1">127.0.0.1（仅本机）</option>
        <option value="0.0.0.0">0.0.0.0（开放局域网，需白名单）</option>
      </select>
      <span class="hint" id="host-note"></span>
    </div>
    <div class="chips" id="ip-chips"></div>
    <div class="row">
      <input class="ip" id="new-ip" placeholder="IP 或 CIDR，如 192.168.1.50 / 10.0.0.0/24">
      <button class="primary" id="add-ip">添加</button>
      <button id="save-config">保存配置</button>
      <button id="rebind" style="display:none" class="primary">重绑生效</button>
    </div>
    <div class="hint" id="wl-hint">本机（127.0.0.1 / ::1）永远放行，无需配置。保存后白名单立即热生效；监听地址变化需点「重绑生效」。</div>
  </div>

  <div class="card">
    <h2>运行日志</h2>
    <div class="row">
      <select id="log-level">
        <option value="">全部级别</option>
        <option value="info">info+</option>
        <option value="warn">warn+</option>
        <option value="error">error</option>
        <option value="debug">debug+</option>
      </select>
      <input id="log-kw" placeholder="关键字过滤，如 denied / cdp_command" style="width:240px">
      <select id="log-limit"><option value="100">最近 100 条</option><option value="300">300 条</option><option value="1000">1000 条</option></select>
      <button id="log-refresh">刷新</button>
      <label class="inline"><input type="checkbox" id="log-auto" checked> 自动刷新(5s)</label>
      <button class="danger" id="log-clear" style="margin-left:auto">清空日志</button>
    </div>
    <div class="logwrap"><table>
      <thead><tr><th style="width:150px">时间</th><th style="width:52px">级别</th><th style="width:80px">来源</th><th style="width:130px">操作方</th><th style="width:170px">事件</th><th>详情</th></tr></thead>
      <tbody id="log-body"><tr><td colspan="6" class="empty">加载中…</td></tr></tbody>
    </table></div>
    <div class="hint" id="log-hint"></div>
  </div>
</div>

<script>
const $ = (id) => document.getElementById(id);
let pendingIps = null;      // null=未编辑，数组=编辑中的白名单
let pendingHost = null;     // null=未变化
let hostRebindNeeded = false;

function esc(s) { const d = document.createElement('div'); d.textContent = s ?? ''; return d.innerHTML; }
function fmtTime(ts) {
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return p(d.getMonth()+1)+'-'+p(d.getDate())+' '+p(d.getHours())+':'+p(d.getMinutes())+':'+p(d.getSeconds());
}

async function api(path, opts) {
  const r = await fetch(path, opts ? { headers: { 'Content-Type': 'application/json' }, ...opts } : undefined);
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || ('HTTP ' + r.status));
  return j;
}

// ---------- 状态 ----------
$('reload-ext').onclick = async () => {
  $('reload-note').textContent = '重载中…扩展会断开几秒后自动重连';
  try {
    const r = await api('/api/extension/reload', { method: 'POST', body: '{}' });
    $('reload-note').textContent = '已下发重载指令（' + JSON.stringify(r) + '），几秒后重连';
    setTimeout(refreshStatus, 4000);
  } catch (e) {
    $('reload-note').textContent = '重载失败：' + e.message;
  }
};

async function refreshStatus() {
  try {
    const st = await api('/api/status');
    const h = st.hub || {};
    $('hub-badge').textContent = h.pid ? 'hub 运行中 · pid ' + h.pid : 'hub 未运行';
    const rows = [
      ['监听地址', h.boundHost + ':' + h.port],
      ['运行时长', h.uptimeMs != null ? Math.round(h.uptimeMs/1000) + ' 秒' : '—'],
      ['扩展连接', h.extensionConnected ? '已连接（' + (h.extensionIp || '?') + '）' : '未连接'],
      ['中继客户端', h.relayClients ?? '—'],
      ['接受 / 拒绝连接', (h.stats?.acceptedConnections ?? 0) + ' / ' + (h.stats?.deniedConnections ?? 0)],
      ['配置文件', st.configPath || ''],
      ['日志文件', h.logPath || ''],
      ['白名单规则数', (h.allowedIps || []).length + ' 条（回环永远放行）'],
    ];
    $('status-grid').innerHTML = rows.map(([k, v]) => '<div class="kv"><span>' + k + '</span><b>' + esc(String(v)) + '</b></div>').join('');
    // 同步配置区（仅在用户未编辑时）
    if (pendingIps === null) { pendingIps = [...(st.config?.allowedIps || [])]; renderChips(); }
    if (pendingHost === null) { $('listen-host').value = st.config?.listenHost || '127.0.0.1'; }
    $('host-note').textContent = h.boundHost === '127.0.0.1'
      ? '当前仅本机可连' : '当前已开放网络接口，仅白名单 IP 可连';
  } catch (e) {
    $('hub-badge').textContent = 'hub 不可达';
  }
}

// ---------- 白名单 ----------
function renderChips() {
  $('ip-chips').innerHTML = pendingIps.length
    ? pendingIps.map((ip, i) => '<span class="chip">' + esc(ip) + '<button data-i="' + i + '" title="移除">✕</button></span>').join('')
    : '<span class="hint">（空。仅本机可连）</span>';
  $('ip-chips').querySelectorAll('button').forEach((b) => b.onclick = () => { pendingIps.splice(Number(b.dataset.i), 1); renderChips(); });
}
$('add-ip').onclick = () => {
  const v = $('new-ip').value.trim();
  if (!v) return;
  pendingIps.push(v);
  $('new-ip').value = '';
  renderChips();
};
$('new-ip').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('add-ip').click(); });
$('listen-host').onchange = () => { pendingHost = $('listen-host').value; };
$('save-config').onclick = async () => {
  try {
    const body = { allowedIps: pendingIps };
    if (pendingHost) body.listenHost = pendingHost;
    const r = await api('/api/config', { method: 'POST', body: JSON.stringify(body) });
    hostRebindNeeded = r.needRebind;
    $('rebind').style.display = r.needRebind ? '' : 'none';
    setHint('wl-hint', r.hint, 'ok');
    pendingHost = null;
  } catch (e) { setHint('wl-hint', e.message, 'err'); }
};
$('rebind').onclick = async () => {
  try {
    const r = await api('/api/hub/rebind', { method: 'POST', body: '{}' });
    setHint('wl-hint', '已重绑到 ' + r.host + '，扩展/客户端会在几秒内自动重连', 'ok');
    $('rebind').style.display = 'none';
    hostRebindNeeded = false;
  } catch (e) { setHint('wl-hint', '重绑失败：' + e.message, 'err'); }
};

// ---------- 日志 ----------
function setHint(id, text, kind) { const el = $(id); el.textContent = text; el.className = 'hint ' + (kind || ''); }

async function refreshLogs() {
  const q = new URLSearchParams({ limit: $('log-limit').value });
  const lv = $('log-level').value;
  if (lv === 'info' || lv === 'warn' || lv === 'error') q.set('level', lv);
  if ($('log-kw').value.trim()) q.set('keyword', $('log-kw').value.trim());
  try {
    const r = await api('/api/logs?' + q.toString());
    const rows = (r.entries || []).slice().reverse().map((e) => {
      // 操作方：取 data.ip（请求日志=发起客户端 IP；扩展其他日志=扩展连接 IP）。
      // hub/stdio 自身事件无外部操作方，标注为本机，保证每行可见。
      const d = e.data;
      const ip = d && d.ip
        ? String(d.ip)
        : (e.role === 'hub' ? 'hub(本机)' : e.role === 'stdio' ? '127.0.0.1(本机)' : '');
      let detail = '';
      if (d) {
        const parts = [];
        if (d.msg) parts.push(String(d.msg));
        if (d.detail != null) {
          // detail 里若也带 ip（请求上下文），去掉避免与"操作方"列重复
          const dd = d.detail && typeof d.detail === 'object' ? { ...d.detail } : d.detail;
          if (dd && typeof dd === 'object') delete dd.ip;
          parts.push(typeof dd === 'string' ? dd : JSON.stringify(dd));
        }
        if (d.count > 1) parts.push('（重复 ×' + d.count + '）');
        const rest = { ...d }; delete rest.msg; delete rest.detail; delete rest.count; delete rest.ip;
        if (Object.keys(rest).length) parts.push(JSON.stringify(rest));
        detail = parts.join(' ');
      }
      return '<tr><td class="time">' + fmtTime(e.ts) + '</td>'
        + '<td class="level lv-' + (e.level || 'info') + '">' + (e.level || '') + '</td>'
        + '<td class="role">' + esc(e.role || '') + '</td>'
        + '<td class="role">' + esc(ip || '—') + '</td>'
        + '<td>' + esc(e.event || '') + '</td>'
        + '<td class="detail"><pre>' + esc(detail) + '</pre></td></tr>';
    });
    $('log-body').innerHTML = rows.length ? rows.join('') : '<tr><td colspan="6" class="empty">暂无日志</td></tr>';
    $('log-hint').textContent = '共 ' + r.count + ' 条' + (r.source === 'memory' ? '（内存兜底，文件不可用）' : '');
  } catch (e) {
    $('log-body').innerHTML = '<tr><td colspan="6" class="empty">加载失败：' + esc(e.message) + '</td></tr>';
  }
}
$('log-refresh').onclick = refreshLogs;
$('log-clear').onclick = async () => {
  if (!confirm('确定清空日志文件？')) return;
  try { await api('/api/logs/clear', { method: 'POST', body: '{}' }); refreshLogs(); } catch (e) { alert(e.message); }
};

setInterval(() => { if ($('log-auto').checked) refreshLogs(); }, 5000);
refreshStatus();
setInterval(refreshStatus, 5000);
refreshLogs();
</script>
</body>
</html>`;
