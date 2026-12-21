/**
 * 通用 CDP 透传工具。
 * 这是"CDP 有什么功能就有什么"的核心兜底层：
 * 任何 CDP domain/method 都能通过 cdp_command 直接调用。
 */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { CdpSession } from '../cdp-session.js';

export function registerCdpRawTools(server: McpServer, cdp: CdpSession) {
  // cdp_command：透传任意 CDP 命令
  server.tool(
    'cdp_command',
    '透传任意 Chrome DevTools Protocol (CDP) 命令到指定标签页。这是底层兜底工具：可调用全部 CDP domain（Page/Runtime/Network/DOM/Emulation/Performance/Security/Target/Input/Log 等）。当没有专门的高层封装时，用它直接发 CDP。方法名如 "Page.navigate"、"Network.enable"、"Runtime.evaluate"。',
    {
      tabId: z.number().int().describe('目标标签页 ID'),
      method: z.string().describe('CDP 方法名，如 "Page.captureScreenshot"'),
      params: z
        .record(z.unknown())
        .optional()
        .describe('CDP 参数对象，结构因 method 而异'),
      timeoutMs: z
        .number()
        .int()
        .positive()
        .optional()
        .describe('可选：超时毫秒数，默认 30000（截图等可调大）'),
    },
    async (args) => {
      const result = await cdp.command(args.tabId, args.method, args.params, args.timeoutMs);
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
    },
  );

  // cdp_subscribe_event：订阅 CDP 事件
  server.tool(
    'cdp_subscribe_event',
    '订阅指定标签页的某个 CDP 事件（如 Network.responseReceived、Page.frameNavigated、Runtime.consoleAPICalled）。订阅后事件会被缓存，用 cdp_consume_events 拉取。',
    {
      tabId: z.number().int(),
      event: z.string().describe('CDP 事件名，如 "Network.responseReceived"'),
    },
    async (args) => {
      const res = await cdp.subscribe(args.tabId, args.event);
      return { content: [{ type: 'text', text: JSON.stringify(res) }] };
    },
  );

  // cdp_unsubscribe_event
  server.tool(
    'cdp_unsubscribe_event',
    '取消订阅某个 CDP 事件并清空其缓存。',
    {
      tabId: z.number().int(),
      event: z.string(),
    },
    async (args) => {
      const res = await cdp.unsubscribe(args.tabId, args.event);
      return { content: [{ type: 'text', text: JSON.stringify(res) }] };
    },
  );

  // cdp_consume_events：拉取并清空缓存事件
  server.tool(
    'cdp_consume_events',
    '拉取并清空某订阅事件自上次拉取以来的全部缓存。返回事件数组。',
    {
      tabId: z.number().int(),
      event: z.string(),
    },
    async (args) => {
      const events = cdp.consumeEvents(args.tabId, args.event);
      return { content: [{ type: 'text', text: JSON.stringify(events, null, 2) }] };
    },
  );

  // cdp_detach：释放调试会话
  server.tool(
    'cdp_detach',
    '释放指定标签页的 CDP 调试会话。调用后浏览器顶部的"正在调试"黄条会消失，该 tab 不再响应 CDP 命令，直到再次 cdp_command（会自动重新 attach）。',
    {
      tabId: z.number().int(),
    },
    async (args) => {
      const res = await cdp.detach(args.tabId);
      return { content: [{ type: 'text', text: JSON.stringify(res) }] };
    },
  );
}
