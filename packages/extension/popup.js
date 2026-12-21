/**
 * Popup 逻辑：状态展示 + 服务器地址配置 + 手动重连 + 运行日志查看。
 */
const badge = document.getElementById('status-badge');
const adminBtn = document.getElementById('open-admin');
const hostInput = document.getElementById('host');
const portInput = document.getElementById('port');
const saveBtn = document.getElementById('save');
const reconnectBtn = document.getElementById('reconnect');
const addrEl = document.getElementById('addr');
const reconnEl = document.getElementById('reconn');
const attachedEl = document.getElementById('attached');
const subsEl = document.getElementById('subs');
const hintEl = document.getElementById('hint');
const logBox = document.getElementById('log-box');
const logCountEl = document.getElementById('log-count');
const clearLogsBtn = document.getElementById('clear-logs');

function setHint(text, kind) {
  hintEl.textContent = text;
  hintEl.className = 'hint' + (kind ? ' ' + kind : '');
}

function renderStatus(status) {
  if (status.connected) {
    badge.textContent = '已连接';
    badge.className = 'badge badge-on';
  } else {
    badge.textContent = '未连接';
    badge.className = 'badge badge-off';
  }
  hostInput.value = status.wsHost || '127.0.0.1';
  portInput.value = status.wsPort;
  addrEl.textContent = `ws://${status.wsHost || '127.0.0.1'}:${status.wsPort}`;
  reconnEl.textContent = status.connected
    ? '正常'
    : (status.offscreenAlive === false ? 'offscreen 未响应' : '重连中（每 3s 自动重试）');
  attachedEl.textContent = status.attachedTabs && status.attachedTabs.length
    ? status.attachedTabs.join(', ')
    : '—';
  subsEl.textContent = status.subscribedCount != null ? status.subscribedCount : '—';
  renderLogs(status.logs || []);
}

/** 渲染运行日志（新在前）。含结构化上下文（detail）与重复计数。 */
function renderLogs(logs) {
  logCountEl.textContent = logs.length;
  if (!logs.length) {
    logBox.innerHTML = '<div class="log-empty">暂无日志</div>';
    return;
  }
  const frag = document.createDocumentFragment();
  for (const e of logs.slice(0, 80)) { // 面板最多渲染 80 条，避免 DOM 过大
    const line = document.createElement('div');
    line.className = 'log-line log-' + (e.level || 'info');
    const t = new Date(e.ts);
    const p = (n) => String(n).padStart(2, '0');
    const time = `${p(t.getHours())}:${p(t.getMinutes())}:${p(t.getSeconds())}`;
    let text = `${time} [${e.level || 'info'}] ${e.msg}`;
    if (e.detail !== undefined && e.detail !== null) {
      const d = typeof e.detail === 'string' ? e.detail : JSON.stringify(e.detail);
      text += `  ·  ${d.length > 160 ? d.slice(0, 160) + '…' : d}`;
    }
    if (e.count > 1) text += `  （×${e.count}）`;
    line.textContent = text;
    frag.appendChild(line);
  }
  logBox.innerHTML = '';
  logBox.appendChild(frag);
}

/** 根据三态（offscreenAlive / connected / lastError）给出可操作的中文提示。 */
function diagnose(status) {
  if (status.connected) return { text: '连接正常', kind: 'ok' };
  // offscreen 进程没响应：最严重，需重建。
  if (status.offscreenAlive === false) {
    return {
      text: '扩展核心进程（offscreen）未响应，看门狗正在自动恢复…若 30s 后仍未恢复，请在浏览器的扩展管理页重载扩展',
      kind: 'error',
    };
  }
  // offscreen 活着，但 WS 没连上：按 lastError 细分。
  const addr = `${status.wsHost || '127.0.0.1'}:${status.wsPort}`;
  if (status.lastError === 'refused') {
    const remote = (status.wsHost || '127.0.0.1') !== '127.0.0.1';
    return {
      text: remote
        ? `无法连到 ${addr}。可能原因：1) 对方 MCP server 未运行；2) 本机 IP 不在对方白名单（在对方管理页或 ~/.livehitch/config.json 添加）。扩展每 3s 自动重试`
        : `MCP server 未在 ${addr} 监听。请确认 MCP 客户端已启动且 MCP server 在运行；管理页地址 http://127.0.0.1:${status.wsPort}/。扩展会每 3s 自动重试`,
      kind: 'error',
    };
  }
  if (status.lastError === 'forbidden') {
    return {
      text: `被服务端拒绝：本机 IP 不在 hub 白名单。请在 hub 机器的 ~/.livehitch/config.json 的 allowedIps 中添加本机 IP（127.0.0.1 无需配置）`,
      kind: 'error',
    };
  }
  if (status.lastError && status.lastError !== 'connect_failed') {
    return {
      text: `连接异常（${status.lastError}），自动重试中。若持续失败请检查 ${addr} 是否可达或防火墙拦截`,
      kind: 'error',
    };
  }
  return { text: '正在连接 MCP server…（自动重试中）', kind: '' };
}

/** 最近一次状态（管理页入口用其地址）。 */
let lastStatus = null;

async function refresh() {
  try {
    const status = await chrome.runtime.sendMessage({ type: 'get_status' });
    if (status) {
      lastStatus = status;
      renderStatus(status);
      const d = diagnose(status);
      setHint(d.text, d.kind);
    }
  } catch (e) {
    setHint('读取状态失败：' + (e.message || e), 'error');
  }
}

/** 打开 hub 管理页（运行日志 / IP 白名单）。地址跟随当前服务器配置。 */
adminBtn.addEventListener('click', () => {
  const host = (lastStatus && lastStatus.wsHost) || '127.0.0.1';
  const port = (lastStatus && lastStatus.wsPort) || 9223;
  chrome.tabs.create({ url: `http://${host}:${port}/` });
});

saveBtn.addEventListener('click', async () => {
  const host = (hostInput.value || '').trim() || '127.0.0.1';
  const port = parseInt(portInput.value, 10);
  if (!/^[a-zA-Z0-9.\-]+$/.test(host)) {
    setHint('服务器地址格式不正确（IP 或主机名）', 'error');
    return;
  }
  if (!port || port < 1024 || port > 65535) {
    setHint('端口范围应为 1024-65535', 'error');
    return;
  }
  try {
    const res = await chrome.runtime.sendMessage({ type: 'update_port', host, port });
    if (res && res.ok) {
      setHint('已保存地址，正在重连…', 'ok');
      setTimeout(refresh, 1500);
    }
  } catch (e) {
    setHint('保存失败：' + (e.message || e), 'error');
  }
});

reconnectBtn.addEventListener('click', async () => {
  try {
    const res = await chrome.runtime.sendMessage({ type: 'reconnect' });
    if (res && res.ok) {
      setHint('已触发重连（已确保核心进程在线）…', '');
    } else {
      setHint('重连失败：' + (res && res.error ? res.error : '未知原因') + '。可在浏览器的扩展管理页重载扩展', 'error');
    }
    setTimeout(refresh, 1200);
  } catch (e) {
    setHint('重连失败：' + (e.message || e), 'error');
  }
});

clearLogsBtn.addEventListener('click', async () => {
  try {
    await chrome.runtime.sendMessage({ type: 'clear_logs' });
    refresh();
  } catch (e) {
    setHint('清空失败：' + (e.message || e), 'error');
  }
});

refresh();
setInterval(refresh, 3000);
