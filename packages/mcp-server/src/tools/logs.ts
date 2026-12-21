/**
 * 运行日志查看 + IP 访问控制状态工具。
 *
 * 日志来源：hub daemon 与 stdio 进程共同写入 ~/.livehitch/logs/bridge.log
 * （JSONL），记录连接建立/断开、白名单拒绝、心跳失败、重连、异常等事件。
 */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { WsBridge } from '../ws-bridge.js';
import { readLogs, clearLogFile, LOG_PATH } from '../logger.js';
import { stdioLogger } from '../stdio-log.js';
import { loadConfig, CONFIG_PATH, isValidRule } from '../access-control.js';

/** hub_status 响应（hub.ts hubStatusPayload 的形状）。 */
interface HubStatus {
  pid: number;
  uptimeMs: number;
  port: number;
  boundHost: string;
  listenHost: string;
  allowedIps: string[];
  loopbackAlwaysAllowed: boolean;
  extensionConnected: boolean;
  extensionIp: string | null;
  relayClients: number;
  stats: { acceptedConnections: number; deniedConnections: number };
  configPath: string;
  logPath: string;
}

export function registerLogsTools(server: McpServer, bridge: WsBridge) {
  // get_logs
  server.tool(
    'get_logs',
    '查看本 MCP 桥接插件的运行日志（hub/stdio 进程的连接、白名单拒绝、心跳失败、重连等事件），用于排查「扩展连不上/工具调用失败」类问题。日志文件为 JSONL，也可直接查看 ~/.livehitch/logs/bridge.log。',
    {
      limit: z.number().int().positive().max(1000).optional().describe('返回最近多少条，默认 100'),
      level: z.enum(['debug', 'info', 'warn', 'error']).optional().describe('最低级别过滤：传 warn 则返回 warn+error'),
      keyword: z.string().optional().describe('事件名/内容关键字过滤，如 "denied"、"reconnect"'),
      since: z.number().int().optional().describe('只返回该毫秒时间戳之后的条目'),
    },
    async (args) => {
      const { entries, source, path } = readLogs(stdioLogger.getRecent(), {
        limit: args.limit,
        level: args.level,
        keyword: args.keyword,
        since: args.since,
      });
      const out = {
        count: entries.length,
        source, // file=共享日志文件（含 hub）；memory=仅本进程内存兜底
        logFile: path,
        entries: entries.map((e) => ({
          time: new Date(e.ts).toISOString(),
          level: e.level,
          role: e.role,
          event: e.event,
          ...(e.data !== undefined ? { data: e.data } : {}),
        })),
      };
      return { content: [{ type: 'text', text: JSON.stringify(out, null, 2) }] };
    },
  );

  // clear_logs
  server.tool(
    'clear_logs',
    '清空运行日志文件（~/.livehitch/logs/bridge.log）。不影响插件运行。',
    {},
    async () => {
      const ok = clearLogFile();
      stdioLogger.clear();
      return { content: [{ type: 'text', text: JSON.stringify({ cleared: ok, logFile: LOG_PATH }) }] };
    },
  );

  // get_access_status
  server.tool(
    'get_access_status',
    '查看 IP 访问控制状态：hub 监听地址、IP 白名单、当前扩展/客户端连接情况、被拒绝的连接统计。白名单配置在 ~/.livehitch/config.json（编辑即热生效；本机 127.0.0.1 永远放行，无需配置）。',
    {},
    async () => {
      let hub: HubStatus | null = null;
      let hubError: string | undefined;
      try {
        hub = await bridge.request<HubStatus>('hub_status', {}, 8000);
      } catch (e) {
        hubError = e instanceof Error ? e.message : String(e);
      }
      // hub 不可达时退回配置文件，保证工具仍能给出可操作信息。
      const { config, warnings } = loadConfig();
      const recentDenied = readLogs(stdioLogger.getRecent(), {
        keyword: 'connection_denied',
        limit: 10,
      }).entries.map((e) => ({ time: new Date(e.ts).toISOString(), ip: e.data?.ip }));
      const result: Record<string, unknown> = {
        hub,
        ...(hubError ? { hubError } : {}),
        configFile: CONFIG_PATH,
        config: {
          listenHost: config.listenHost,
          allowedIps: config.allowedIps,
          invalidRules: config.allowedIps.filter((r) => !isValidRule(r)),
        },
        configWarnings: warnings,
        loopbackAlwaysAllowed: true,
        recentDeniedConnections: recentDenied,
        howToAddWhitelist:
          '编辑 ~/.livehitch/config.json：{"listenHost":"0.0.0.0","allowedIps":["192.168.1.50","10.0.0.0/24"]}。保存即热生效（无需重启 hub）；改 listenHost 需重启 hub（kill 掉 hub 进程后会自动拉起）。',
      };
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
    },
  );
}
