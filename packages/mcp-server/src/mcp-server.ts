/**
 * MCP Server 组装：创建 McpServer 实例，注册全部工具。
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { WsBridge } from './ws-bridge.js';
import type { CdpSession } from './cdp-session.js';
import { registerCdpRawTools } from './tools/cdp-raw.js';
import { registerTabsTools } from './tools/tabs.js';
import { registerPageTools } from './tools/page.js';
import { registerEvaluateTools } from './tools/evaluate.js';
import { registerCookiesTools } from './tools/cookies.js';
import { registerNetworkTools } from './tools/network.js';
import { registerInteractionTools } from './tools/interaction.js';
import { registerDiagnosticsTools } from './tools/diagnostics.js';
import { registerLogsTools } from './tools/logs.js';

export function createMcpServer(bridge: WsBridge, cdp: CdpSession): McpServer {
  const server = new McpServer({
    name: 'livehitch',
    version: '0.1.0',
  });

  // 通用 CDP 透传层
  registerCdpRawTools(server, cdp);
  // 高层封装层（默认原生 API，不触发调试黄条）
  registerTabsTools(server, bridge);
  registerPageTools(server, bridge, cdp); // set_device_metrics / screenshot clip 仍走 CDP
  registerEvaluateTools(server, bridge);
  registerCookiesTools(server, bridge);
  registerNetworkTools(server, bridge);
  registerInteractionTools(server, bridge);
  registerDiagnosticsTools(server, bridge);
  // 运行日志 + IP 访问控制
  registerLogsTools(server, bridge);

  return server;
}
