/**
 * Cookie 高层工具（走 chrome.cookies，经扩展转发）。
 */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { WsBridge } from '../ws-bridge.js';
import type { ChromeCookie } from '../protocol.js';

export function registerCookiesTools(server: McpServer, bridge: WsBridge) {
  server.tool(
    'get_cookies',
    '读取指定 URL（或域名）相关的 Cookie 列表。复用浏览器真实登录态。',
    {
      url: z.string().describe('URL 或域名，如 https://example.com 或 example.com'),
    },
    async (args) => {
      const res = await bridge.request<unknown[]>('get_cookies', { url: args.url });
      return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }] };
    },
  );

  server.tool(
    'set_cookie',
    '写入一个 Cookie。',
    {
      cookie: z
        .object({
          url: z.string(),
          name: z.string(),
          value: z.string(),
          domain: z.string().optional(),
          path: z.string().optional(),
          secure: z.boolean().optional(),
          httpOnly: z.boolean().optional(),
          sameSite: z
            .enum(['no_restriction', 'lax', 'strict', 'unspecified'])
            .optional(),
          expirationDate: z.number().optional(),
        })
        .describe('Cookie 对象，至少含 url/name/value'),
    },
    async (args) => {
      const res = await bridge.request('set_cookie', { cookie: args.cookie as ChromeCookie });
      return { content: [{ type: 'text', text: JSON.stringify(res) }] };
    },
  );

  server.tool(
    'clear_cookies',
    '清除指定 URL 相关的所有 Cookie。',
    {
      url: z.string(),
    },
    async (args) => {
      const res = await bridge.request('clear_cookies', { url: args.url });
      return { content: [{ type: 'text', text: JSON.stringify(res) }] };
    },
  );
}
