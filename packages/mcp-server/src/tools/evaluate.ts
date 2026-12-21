/**
 * 执行 JavaScript 高层工具。
 * 原生实现：chrome.scripting.executeScript 注入页面主世界（MAIN）eval，
 * 不触发 chrome.debugger，不出调试黄条。
 * 与 CDP Runtime.evaluate 的差异：受目标页面 CSP 限制（严格站点可能拒绝 eval，
 * 此时错误信息会明确提示，可改用 get_page_content/click 等结构化工具）。
 */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { WsBridge } from '../ws-bridge.js';
import { applyContentLimit, MAX_CONTENT_CHARS } from './truncate.js';

export function registerEvaluateTools(server: McpServer, bridge: WsBridge) {
  server.tool(
    'evaluate_script',
    '在指定标签页的页面上下文中执行任意 JavaScript 表达式并返回结果（原生 chrome.scripting 注入主世界，不出调试黄条）。可用于读取页面变量、调用 API、操作 DOM 等。返回值经 JSON 序列化。结果过大时按 maxLen 截断，可用 offset 翻页。',
    {
      tabId: z.number().int(),
      expression: z.string().describe('要执行的 JS 表达式（不是函数体），在页面主世界 eval'),
      awaitPromise: z.boolean().optional().describe('若结果是 Promise 是否等待 resolve，默认 true'),
      maxLen: z
        .number()
        .int()
        .positive()
        .max(200000)
        .optional()
        .describe(`单次返回字符上限，默认 ${MAX_CONTENT_CHARS}。超长截断并提示。`),
      offset: z.number().int().min(0).optional().describe('分页起始偏移（字符数），默认 0。'),
    },
    async (args) => {
      const res = await bridge.request<{ isError: boolean; error?: string; result?: unknown }>(
        'eval_script',
        {
          tabId: args.tabId,
          expression: args.expression,
          awaitPromise: args.awaitPromise ?? true,
        },
        60_000,
      );
      if (res.isError) {
        return { content: [{ type: 'text', text: `执行出错: ${res.error ?? '未知错误'}` }], isError: true };
      }
      const raw = JSON.stringify(res.result) ?? 'undefined';
      const text = applyContentLimit(raw, { maxLen: args.maxLen, offset: args.offset });
      return { content: [{ type: 'text', text }] };
    },
  );
}
