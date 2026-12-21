/**
 * IP 访问控制 + 运行配置。
 *
 * 需求：hub 默认只监听 127.0.0.1（本机访问天然安全）；用户想让局域网/远程机器
 * 的浏览器扩展也连上时，需要 1) 把监听地址改为 0.0.0.0，2) 用 IP 白名单限制
 * 谁能连。本机回环地址（127.0.0.0/8、::1）永远放行，无需配置。
 *
 * 配置文件：~/.livehitch/config.json
 *   { "listenHost": "127.0.0.1", "allowedIps": ["192.168.1.50", "10.0.0.0/24"] }
 *
 * 规则支持：精确 IP、IPv4/IPv6 CIDR（如 192.168.1.0/24）。编辑文件即生效
 * （hub 在每个新连接到来时检测 mtime 并热加载，无需重启）。
 */
import { readFileSync, writeFileSync, statSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { isIP } from 'node:net';

export interface HubConfig {
  /** WS 监听地址。默认 127.0.0.1；要让局域网访问需改为 0.0.0.0。 */
  listenHost: string;
  /** IP 白名单：精确 IP 或 CIDR。回环地址不需要写，永远放行。 */
  allowedIps: string[];
}

/**
 * 配置/日志根目录。默认 ~/.livehitch。
 * LIVEHITCH_HOME 可覆盖（回归测试用隔离目录，多实例部署也可用）。
 */
export const CONFIG_DIR = process.env.LIVEHITCH_HOME?.trim() || join(homedir(), '.livehitch');
export const CONFIG_PATH = join(CONFIG_DIR, 'config.json');

export const DEFAULT_CONFIG: HubConfig = {
  listenHost: '127.0.0.1',
  allowedIps: [],
};

/** 规范化 IP：去掉 IPv4-mapped IPv6 前缀（::ffff:127.0.0.1 -> 127.0.0.1）。 */
export function normalizeIp(ip: string): string {
  if (!ip) return ip;
  if (ip.startsWith('::ffff:') && isIP(ip.slice(7)) === 4) return ip.slice(7);
  return ip;
}

/** 是否本机回环：127.0.0.0/8 或 ::1。 */
export function isLoopbackIp(ip: string): boolean {
  const n = normalizeIp(ip);
  if (n === '::1' || n === 'localhost') return true;
  return /^127\.\d+\.\d+\.\d+$/.test(n);
}

/** IP(v4/v6) -> BigInt，便于前缀比较。非法返回 null。 */
function ipToBigInt(ip: string): bigint | null {
  if (isIP(ip) === 4) {
    const parts = ip.split('.').map(Number);
    // eslint-disable-next-line no-bitwise
    return (BigInt(parts[0]) << 24n) | (BigInt(parts[1]) << 16n) | (BigInt(parts[2]) << 8n) | BigInt(parts[3]);
  }
  if (isIP(ip) === 6) {
    // 展开 :: 简写。仅用于比较，不考虑 IPv4-mapped 展开差异（已在 normalize 处理）。
    const [head, tail = ''] = ip.split('::');
    const headParts = head ? head.split(':') : [];
    const tailParts = tail ? tail.split(':') : [];
    const missing = 8 - headParts.length - tailParts.length;
    const groups = [...headParts, ...Array(missing).fill('0'), ...tailParts];
    if (groups.length !== 8) return null;
    let v = 0n;
    for (const g of groups) {
      const n = Number.parseInt(g, 16);
      if (Number.isNaN(n)) return null;
      v = (v << 16n) | BigInt(n);
    }
    return v;
  }
  return null;
}

/** 判断规则是否合法（用于配置校验提示）。 */
export function isValidRule(rule: string): boolean {
  const r = rule.trim();
  if (!r) return false;
  if (!r.includes('/')) return isIP(normalizeIp(r)) !== 0;
  const [base, prefixStr] = r.split('/');
  const prefix = Number.parseInt(prefixStr, 10);
  if (!Number.isInteger(prefix) || prefix < 0) return false;
  const family = isIP(normalizeIp(base));
  if (family === 4) return prefix <= 32;
  if (family === 6) return prefix <= 128;
  return false;
}

/** 单条规则匹配：精确 IP 或 CIDR。大小写无关（IPv6 字母）。 */
export function ipMatchesRule(ip: string, rule: string): boolean {
  const target = normalizeIp(ip).toLowerCase();
  const r = rule.trim().toLowerCase();
  if (!r) return false;

  if (!r.includes('/')) {
    return normalizeIp(r) === target;
  }
  // CIDR
  const [base, prefixStr] = r.split('/');
  const prefix = Number.parseInt(prefixStr, 10);
  const targetV = ipToBigInt(target);
  const baseV = ipToBigInt(normalizeIp(base));
  if (targetV === null || baseV === null) return false;
  // IPv4 与 IPv6 地址族不匹配（除非一边是 mapped，已在 normalize 拉平）。
  const targetIsV4 = isIP(target) === 4;
  const baseIsV4 = isIP(normalizeIp(base)) === 4;
  if (targetIsV4 !== baseIsV4) return false;
  const maxBits = targetIsV4 ? 32n : 128n;
  const p = BigInt(prefix);
  if (p > maxBits) return false;
  const shift = maxBits - p;
  return (targetV >> shift) === (baseV >> shift);
}

/** 白名单判定：回环永远放行；其余必须命中任一规则。 */
export function isAllowedIp(ip: string, allowedIps: string[]): boolean {
  if (isLoopbackIp(ip)) return true;
  return allowedIps.some((rule) => ipMatchesRule(ip, rule));
}

// ---------- 配置文件读写 ----------

function parseConfig(raw: string): { config: HubConfig; warnings: string[] } {
  const warnings: string[] = [];
  let parsed: Partial<HubConfig> = {};
  try {
    parsed = JSON.parse(raw) as Partial<HubConfig>;
  } catch (e) {
    return { config: { ...DEFAULT_CONFIG }, warnings: [`config.json 解析失败（${e instanceof Error ? e.message : e}），使用默认配置`] };
  }
  const config: HubConfig = {
    listenHost: typeof parsed.listenHost === 'string' && parsed.listenHost ? parsed.listenHost : DEFAULT_CONFIG.listenHost,
    allowedIps: Array.isArray(parsed.allowedIps) ? parsed.allowedIps.filter((x): x is string => typeof x === 'string') : [],
  };
  for (const rule of config.allowedIps) {
    if (!isValidRule(rule)) warnings.push(`白名单规则不合法，已忽略: "${rule}"（支持精确 IP 或 CIDR，如 192.168.1.50 / 10.0.0.0/24）`);
  }
  if (config.allowedIps.length > 0 && config.listenHost === '127.0.0.1') {
    warnings.push('配置了白名单但监听地址仍是 127.0.0.1（仅本机可连）。如需局域网访问，把 listenHost 改为 "0.0.0.0"');
  }
  return { config, warnings };
}

/** 读取配置文件。不存在则返回默认值。 */
export function loadConfig(): { config: HubConfig; warnings: string[] } {
  try {
    const raw = readFileSync(CONFIG_PATH, 'utf-8');
    return parseConfig(raw);
  } catch {
    return { config: { ...DEFAULT_CONFIG }, warnings: [] };
  }
}

/** 写配置文件（会创建目录）。 */
export function saveConfig(config: HubConfig): void {
  mkdirSync(CONFIG_DIR, { recursive: true });
  writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2) + '\n', 'utf-8');
}

/**
 * 带热加载的配置获取器：mtime 变了自动重读。
 * hub 在每个新连接到来时调用，编辑 config.json 即生效，无需重启。
 * 返回 warnings 仅在（重）加载发生时非空，调用方可用于记日志。
 */
export class ConfigProvider {
  private cached: HubConfig = { ...DEFAULT_CONFIG };
  private mtimeMs = 0;
  private loaded = false;

  /** 获取当前配置（检测文件变化，变化则重载）。 */
  get(): { config: HubConfig; warnings: string[] } {
    let mtime = 0;
    try {
      mtime = statSync(CONFIG_PATH).mtimeMs;
    } catch {
      mtime = 0; // 文件不存在
    }
    if (!this.loaded || mtime !== this.mtimeMs) {
      const firstLoad = !this.loaded;
      this.loaded = true;
      this.mtimeMs = mtime;
      const prev = this.cached;
      const { config, warnings } = loadConfig();
      this.cached = config;
      if (!firstLoad && (config.listenHost !== prev.listenHost || JSON.stringify(config.allowedIps) !== JSON.stringify(prev.allowedIps))) {
        warnings.unshift(`config.json 已重新加载：listenHost=${config.listenHost}，allowedIps=[${config.allowedIps.join(', ')}]`);
      }
      return { config: { ...this.cached, allowedIps: [...this.cached.allowedIps] }, warnings };
    }
    return { config: { ...this.cached, allowedIps: [...this.cached.allowedIps] }, warnings: [] };
  }
}
