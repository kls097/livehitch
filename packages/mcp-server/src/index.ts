#!/usr/bin/env node
/**
 * livehitch-mcp 入口（stdio MCP server）。
 *
 * 架构：本进程的生命周期由 MCP 客户端持有——客户端连上后
 * 会一直复用这条 stdio 长连接，直到会话/插件卸载。因此本进程**不得**以"空闲"为由自杀，
 * 也不持有 WebSocket 监听端口（端口由独立的常驻 hub daemon 持有，见 hub.ts）。本进程：
 *  1. 确保 hub daemon 在运行（不在则自动 spawn 一个 detached 子进程）；
 *  2. 作为 client 连到 hub，经 hub 中继与扩展通信；
 *  3. 启动 MCP server 经 stdio 与 MCP 客户端通信。
 */
import { spawn } from 'node:child_process';
import { closeSync, mkdirSync, openSync, statSync, unlinkSync, writeSync } from 'node:fs';
import { WebSocket } from 'ws';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { WsBridge } from './ws-bridge.js';
import { CdpSession } from './cdp-session.js';
import { createMcpServer } from './mcp-server.js';
import { CONFIG_DIR } from './access-control.js';
import { stdioLogger as logger } from './stdio-log.js';

function parseArgs(argv: string[]): { wsPort: number; wsHost?: string; wsAllow: string[] } {
  const args = argv.slice(2);
  let wsPort = 9223;
  let wsHost: string | undefined;
  const wsAllow: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if ((args[i] === '--ws-port' || args[i] === '-p') && args[i + 1]) {
      wsPort = Number.parseInt(args[i + 1], 10);
      i++;
    } else if (args[i] === '--ws-host' && args[i + 1]) {
      wsHost = args[++i];
    } else if (args[i] === '--ws-allow' && args[i + 1]) {
      wsAllow.push(args[++i]);
    }
  }
  return { wsPort, wsHost, wsAllow };
}

/** 探测端口是否已有 hub 在监听（连得上 = 已占用）。 */
function probePort(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = new WebSocket(`ws://127.0.0.1:${port}`);
    const timer = setTimeout(() => {
      try { probe.close(); } catch { /**/ }
      resolve(false);
    }, 400);
    probe.on('open', () => {
      clearTimeout(timer);
      try { probe.close(); } catch { /**/ }
      resolve(true);
    });
    probe.on('error', () => {
      clearTimeout(timer);
      resolve(false);
    });
  });
}

/** 轮询等待端口起来，最多等 timeoutMs。 */
async function waitForPort(port: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await probePort(port)) return true;
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
}

/** hub 启动锁：同一端口同一时刻只允许一个 stdio 进程去 spawn hub。
 *  没有它就是竞态：多个会话同时发现端口空着 → 同时 spawn → 输的那个
 *  EADDRINUSE 崩掉（历史日志里 34 次 hub_fatal 全来自这里）。 */
const SPAWN_LOCK_PATH = join(CONFIG_DIR, 'hub-spawn.lock');
/** 锁过期时间：持锁进程崩了也不会把后续启动永久卡死。 */
const SPAWN_LOCK_TTL_MS = 15_000;

function acquireSpawnLock(): boolean {
  try {
    mkdirSync(CONFIG_DIR, { recursive: true });
    const fd = openSync(SPAWN_LOCK_PATH, 'wx');
    try { writeSync(fd, JSON.stringify({ pid: process.pid, ts: Date.now() })); } finally { closeSync(fd); }
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code !== 'EEXIST') return false;
    try {
      const st = statSync(SPAWN_LOCK_PATH);
      if (Date.now() - st.mtimeMs > SPAWN_LOCK_TTL_MS) {
        unlinkSync(SPAWN_LOCK_PATH);
        return acquireSpawnLock();
      }
    } catch { /* 锁刚被别人释放，交给下一轮探测 */ }
    return false;
  }
}

function releaseSpawnLock(): void {
  try { unlinkSync(SPAWN_LOCK_PATH); } catch { /**/ }
}

/**
 * 确保 hub daemon 在运行。不在则 spawn 一个 detached 子进程当 daemon。
 * detached + stdio:'ignore' + unref → daemon 与本进程完全解耦：
 * 本进程被 MCP 客户端 kill 时，daemon 不受影响，端口持续在线。
 *
 * 并发保护：拿不到启动锁说明别的 stdio 进程正在拉起 hub，这里只等端口，
 * 绝不再 spawn 第二个（否则必然 EADDRINUSE）。
 */
async function ensureHubRunning(port: number, opts: { host?: string; allow?: string[] } = {}): Promise<void> {
  if (await probePort(port)) return; // daemon 已在

  const gotLock = acquireSpawnLock();
  if (!gotLock) {
    const ok = await waitForPort(port, 5000);
    if (!ok) logger.warn('hub_spawn_wait_timeout', { port });
    return;
  }

  try {
    // 二次探测：等锁期间可能已有人把 hub 起好了。
    if (await probePort(port)) return;

    // 定位 hub.js：与 index.js 同目录（dist/ 或 src/ 经 tsx 运行均成立）。
    const here = dirname(fileURLToPath(import.meta.url));
    const hubPath = join(here, 'hub.js');

    const hubArgs = [hubPath, String(port)];
    if (opts.host) hubArgs.push('--host', opts.host);
    for (const rule of opts.allow ?? []) hubArgs.push('--allow', rule);

    console.error(`[livehitch] hub 未运行，自动拉起 daemon (port=${port}${opts.host ? `, host=${opts.host}` : ''})...`);
    logger.info('spawning_hub', { port, host: opts.host, allow: opts.allow ?? [] });
    const child = spawn(process.execPath, hubArgs, {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.unref();

    const ok = await waitForPort(port, 5000);
    if (!ok) {
      console.error('[livehitch] 警告：hub 未在 5s 内就绪，继续尝试作为 client 连接');
      logger.warn('hub_spawn_timeout', { port });
    }
  } finally {
    releaseSpawnLock();
  }
}

async function main() {
  const { wsPort, wsHost, wsAllow } = parseArgs(process.argv);

  // stderr 输出诊断信息（stdout 留给 MCP stdio）。
  console.error(`[livehitch] 启动中，WebSocket 端口 ${wsPort}`);
  logger.info('stdio_started', { pid: process.pid, wsPort, wsHost, wsAllow });

  // 1. 确保 hub daemon 在线（自动拉起）。
  await ensureHubRunning(wsPort, { host: wsHost, allow: wsAllow });

  // 2. 作为 client 连到 hub（hub 负责持有端口 + 路由到扩展）。
  const bridge = new WsBridge(wsPort);
  // hub 崩溃时自动重新拉起（tryReconnect 探测不到 hub 会触发）。
  bridge.setHubOfflineHandler(() => { void ensureHubRunning(wsPort, { host: wsHost, allow: wsAllow }); });
  await bridge.start();

  // 3. CDP 会话
  const cdp = new CdpSession(bridge);
  // 把扩展推送的事件写入会话缓存。
  bridge.onCdpEvent((tabId, method, params) => {
    cdp.pushEvent(tabId, method, params);
  });

  // 4. MCP server + stdio 传输
  const server = createMcpServer(bridge, cdp);
  const transport = new StdioServerTransport();
  await server.connect(transport);

  console.error(`[livehitch] MCP server 已就绪（stdio）。经 hub 中继浏览器扩展 ws://127.0.0.1:${wsPort}`);

  // 优雅退出：注意，本进程退出不影响 hub daemon。
  // 关键：bridge.close() 要及时执行，否则到 hub 的 WS 会变僵尸客户端。
  // 除了 SIGINT/SIGTERM，还要处理：SIGHUP（终端关闭）、stdin 关闭（MCP 协议结束信号）。
  let orphanWatchdog: NodeJS.Timeout | null = null;
  const cleanup = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    logger.info('stdio_stopping', { pid: process.pid });
    if (orphanWatchdog) clearInterval(orphanWatchdog);
    bridge.close();
    process.exit(0);
  };
  let cleanedUp = false;
  process.on('SIGINT', cleanup);
  process.on('SIGTERM', cleanup);
  process.on('SIGHUP', cleanup);
  // MCP stdio 协议：客户端断开时 stdin 会关闭/结束。
  process.stdin.on('end', cleanup);
  process.stdin.on('close', cleanup);

  // ---------- 孤儿进程看门狗（只判"父进程没了"，不判"空闲"） ----------
  // 旧实现：10 分钟没有 MCP 请求就自杀。这是历次"插件断连"的根因——
  // MCP 客户端的连接是长连接，会话空闲 10 分钟是完全正常的状态，
  // 子进程自杀后客户端只能按"connection lost; reconnecting"重连，用户看到的就是断连。
  // 真正的僵尸场景只有一种：父进程崩了而子进程没收到信号（ppid 变成 1）。
  // 所以这里只按父进程存活判定，且连续两次确认才退出，避免瞬态误判。
  const ORPHAN_CHECK_INTERVAL_MS = 30_000;
  let orphanHits = 0;
  orphanWatchdog = setInterval(() => {
    const orphaned = process.ppid === 1;
    orphanHits = orphaned ? orphanHits + 1 : 0;
    if (orphanHits >= 2) {
      console.error('[livehitch] 父进程已退出（ppid=1），判定为孤儿进程，主动退出');
      logger.info('stdio_orphan_exit', { pid: process.pid, ppid: process.ppid });
      cleanup();
    }
  }, ORPHAN_CHECK_INTERVAL_MS);
  orphanWatchdog.unref(); // 不阻止进程因其他原因退出
}

main().catch((err) => {
  console.error('[livehitch] 致命错误:', err);
  process.exit(1);
});
