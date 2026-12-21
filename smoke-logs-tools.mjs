/**
 * 冒烟测试：新增 MCP 工具 get_logs / clear_logs / get_access_status。
 * 用隔离 HOME + 独立端口，不碰真实 ~/.livehitch 与 9223 端口。
 */
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execSync } from 'node:child_process';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const PORT = 19321;

/** 清掉端口上的遗留进程（上轮测试 detached 的 hub 会存活 5 分钟空闲期）。 */
function freePort() {
  try {
    const pids = execSync(`lsof -tiTCP:${PORT} -sTCP:LISTEN 2>/dev/null || true`, { shell: '/bin/zsh' }).toString().trim();
    for (const pid of pids.split('\n').filter(Boolean)) {
      try { process.kill(Number(pid), 'SIGKILL'); } catch { /* 已退出 */ }
    }
  } catch { /* lsof 不可用等 */ }
}
freePort();
process.on('exit', freePort);
const HOME = mkdtempSync(join(tmpdir(), 'livehitch-tools-'));
const CFG = join(HOME, '.livehitch', 'config.json');
const LOGF = join(HOME, '.livehitch', 'logs', 'bridge.log');

let failed = 0;
const check = (name, cond, extra = '') => {
  console.log(`${cond ? '✓' : '✗'} ${name}${extra ? ` — ${extra}` : ''}`);
  if (!cond) failed++;
};

const transport = new StdioClientTransport({
  command: process.execPath,
  args: ['packages/mcp-server/dist/index.js', '--ws-port', String(PORT)],
  env: { ...process.env, HOME },
});
const client = new Client({ name: 'smoke-tools', version: '0.0.0' });
await client.connect(transport);
await new Promise((r) => setTimeout(r, 3000)); // 等 index 拉起 hub 并连上

const call = async (name, args = {}) => {
  const r = await client.callTool({ name, arguments: args });
  return JSON.parse(r.content?.[0]?.text ?? '{}');
};

// 1. get_access_status：hub 自动拉起并应答
const st = await call('get_access_status');
check('get_access_status 返回 hub 状态', !!st.hub?.pid, `pid=${st.hub?.pid}`);
check('默认监听 127.0.0.1', st.hub?.listenHost === '127.0.0.1');
check('默认白名单为空', Array.isArray(st.hub?.allowedIps) && st.hub.allowedIps.length === 0);
check('回环永远放行说明存在', st.loopbackAlwaysAllowed === true);

// 2. 白名单配置热加载（hub_status 路径也会触发 mtime 检测）
writeFileSync(CFG, JSON.stringify({ listenHost: '127.0.0.1', allowedIps: ['192.168.31.0/24', '10.1.2.3'] }, null, 2));
await new Promise((r) => setTimeout(r, 120));
const st2 = await call('get_access_status');
check('白名单热加载生效', JSON.stringify(st2.hub?.allowedIps) === JSON.stringify(['192.168.31.0/24', '10.1.2.3']), JSON.stringify(st2.hub?.allowedIps));

// 3. get_logs：文件来源、含启动事件
const logs = await call('get_logs', {});
check('get_logs 来源为 file', logs.source === 'file');
check('日志含 hub_started', logs.entries.some((e) => e.event === 'hub_started'));
check('日志含 stdio_started', logs.entries.some((e) => e.event === 'stdio_started'));
check('返回 logFile 路径', typeof logs.logFile === 'string' && logs.logFile.includes('bridge.log'));

// 4. 过滤参数
const kw = await call('get_logs', { keyword: 'hub_started', limit: 5 });
check('keyword 过滤生效', kw.count > 0 && kw.entries.every((e) => e.event === 'hub_started'), `count=${kw.count}`);
const errOnly = await call('get_logs', { level: 'error' });
check('level 过滤不报错', Array.isArray(errOnly.entries), `count=${errOnly.count}`);

// 5. clear_logs
const cleared = await call('clear_logs', {});
check('clear_logs 成功', cleared.cleared === true);
const after = await call('get_logs', {});
check('清空后日志条数大幅减少', after.count < logs.count, `before=${logs.count} after=${after.count}`);

await client.close();
console.log(failed === 0 ? '\n全部通过 ✅' : `\n${failed} 项失败 ❌`);
process.exit(failed === 0 ? 0 : 1);
