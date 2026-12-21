/**
 * Console 日志捕获 + 性能指标高层工具。
 * 全部原生实现（chrome.scripting 注入），不触发 chrome.debugger，不出调试黄条。
 *
 * console 捕获原理：向页面注入主世界钩子（包装 console.* + window.onerror +
 * unhandledrejection），经 postMessage 跨世界回传 background，再经 WS 推到
 * Server 缓存，console_capture_stop 一次性取回。
 */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { WsBridge } from '../ws-bridge.js';
import { applyContentLimit, MAX_STRUCTURED_CHARS } from './truncate.js';

interface ConsoleEntry {
  level: string;
  ts: number;
  args: unknown[];
}

/** console 事件缓存：tabId -> entries（上限 500/页）。 */
const consoleBuffers = new Map<number, ConsoleEntry[]>();
const BUFFER_CAP = 500;

function appendConsole(tabId: number, entries: ConsoleEntry[]) {
  const arr = consoleBuffers.get(tabId) ?? [];
  arr.push(...entries);
  if (arr.length > BUFFER_CAP) arr.splice(0, arr.length - BUFFER_CAP);
  consoleBuffers.set(tabId, arr);
}

export function registerDiagnosticsTools(server: McpServer, bridge: WsBridge) {
  // 订阅扩展推送的 console 事件（console_on 开启后才有数据）。
  bridge.onConsoleEvent((tabId, entries) => {
    appendConsole(tabId, entries as ConsoleEntry[]);
  });

  // console_capture_start
  server.tool(
    'console_capture_start',
    '开始捕获指定标签页的 console 日志（原生注入钩子：console.log/info/warn/error/debug + window.onerror + unhandledrejection，不出调试黄条）。之后用 console_capture_stop 取回。',
    {
      tabId: z.number().int(),
    },
    async (args) => {
      const res = await bridge.request<{ capturing: boolean; already?: boolean }>('console_on', { tabId: args.tabId });
      if (!res.already) consoleBuffers.set(args.tabId, []);
      return { content: [{ type: 'text', text: JSON.stringify({ capturing: true, tabId: args.tabId }) }] };
    },
  );

  // console_capture_stop
  server.tool(
    'console_capture_stop',
    '停止捕获 console 并返回收集到的日志。可选 level 过滤（log/info/warn/error/debug）。',
    {
      tabId: z.number().int(),
      level: z.enum(['log', 'info', 'warn', 'error', 'debug']).optional(),
    },
    async (args) => {
      await bridge.request('console_off', { tabId: args.tabId }).catch(() => { /* 扩展可能已断连，仍返回缓存 */ });
      const all = consoleBuffers.get(args.tabId) ?? [];
      consoleBuffers.delete(args.tabId);
      const logs = all
        .filter((e) => !args.level || e.level === args.level)
        .map((e) => ({ time: new Date(e.ts).toISOString(), level: e.level, args: e.args }));
      return {
        content: [{ type: 'text', text: applyContentLimit(JSON.stringify({ count: logs.length, logs }, null, 2), { maxLen: MAX_STRUCTURED_CHARS }) }],
      };
    },
  );

  // performance_trace（原生：页面 performance API）
  server.tool(
    'performance_trace',
    '采集一次页面性能指标（原生 performance API，不出调试黄条）：Navigation Timing、Paint、资源统计、JS 堆内存。',
    {
      tabId: z.number().int(),
    },
    async (args) => {
      const result = await bridge.request<Record<string, unknown>>('perf_metrics', { tabId: args.tabId });
      return { content: [{ type: 'text', text: JSON.stringify(result ?? {}, null, 2) }] };
    },
  );
}
