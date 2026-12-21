/**
 * 结构化运行日志（JSONL）。
 *
 * 目标：让用户能"查看日志"排查问题——hub daemon、stdio MCP 进程各自把
 * 关键事件（连接建立/断开、白名单拒绝、心跳失败、请求异常、重连等）写成
 * 统一格式，落到共享文件 ~/.livehitch/logs/bridge.log。
 *
 * 设计：
 *  - JSONL：每行 { ts, level, role, event, data }，人和程序都好读；
 *  - hub 与 stdio 两个进程共同 append（小行写入在 O_APPEND 下足够原子）；
 *  - 超过 5MB 自动截断保留尾部 1MB（简单轮转，无需外部依赖）；
 *  - 每进程另持内存 ring buffer 兜底（文件不可写时仍可读最近日志）。
 *
 * 读取方：MCP 工具 get_logs（stdio 进程读文件即可拿到所有进程的日志）。
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, truncateSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CONFIG_DIR } from './access-control.js';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface LogEntry {
  ts: number;
  level: LogLevel;
  role: string;
  event: string;
  data?: Record<string, unknown>;
}

export const LOG_DIR = join(CONFIG_DIR, 'logs');
export const LOG_PATH = join(LOG_DIR, 'bridge.log');

/** 文件超过该大小触发截断。 */
const MAX_FILE_BYTES = 5 * 1024 * 1024;
/** 截断后保留的尾部大小。 */
const KEEP_TAIL_BYTES = 1024 * 1024;
/** 内存 ring buffer 容量（每进程）。 */
const RING_SIZE = 500;
/** 每写多少条检查一次文件大小。 */
const ROTATE_CHECK_EVERY = 100;

const LEVEL_ORDER: Record<LogLevel, number> = { debug: 0, info: 1, warn: 2, error: 3 };

export class Logger {
  private ring: LogEntry[] = [];
  private writeCount = 0;
  private fileWritable = true;

  constructor(private role: string) {}

  debug(event: string, data?: Record<string, unknown>) { this.write('debug', event, data); }
  info(event: string, data?: Record<string, unknown>) { this.write('info', event, data); }
  warn(event: string, data?: Record<string, unknown>) { this.write('warn', event, data); }
  error(event: string, data?: Record<string, unknown>) { this.write('error', event, data); }

  private write(level: LogLevel, event: string, data?: Record<string, unknown>) {
    const entry: LogEntry = { ts: Date.now(), level, role: this.role, event, ...(data !== undefined ? { data } : {}) };
    // ring 兜底
    this.ring.push(entry);
    if (this.ring.length > RING_SIZE) this.ring.splice(0, this.ring.length - RING_SIZE);
    // 控制台（hub/stdio 原本就走 console.error，保持习惯）
    const line = this.formatHuman(entry);
    if (level === 'error' || level === 'warn') console.error(line);
    // 文件
    this.appendFile(entry);
  }

  private formatHuman(e: LogEntry): string {
    const t = new Date(e.ts).toISOString();
    const d = e.data ? ` ${JSON.stringify(e.data)}` : '';
    return `[${t}] [${e.level}] [${e.role}] ${e.event}${d}`;
  }

  private appendFile(entry: LogEntry) {
    if (!this.fileWritable) return;
    try {
      mkdirSync(LOG_DIR, { recursive: true });
      appendFileSync(LOG_PATH, JSON.stringify(entry) + '\n', 'utf-8');
      this.writeCount++;
      if (this.writeCount % ROTATE_CHECK_EVERY === 0) this.maybeRotate();
    } catch {
      // 目录不可写等：停用文件输出，ring 仍可用。
      this.fileWritable = false;
    }
  }

  /** 超限截断：保留尾部 KEEP_TAIL_BYTES，行首对齐。 */
  private maybeRotate() {
    try {
      const size = statSync(LOG_PATH).size;
      if (size <= MAX_FILE_BYTES) return;
      const buf = readFileSync(LOG_PATH);
      const start = Math.max(0, buf.length - KEEP_TAIL_BYTES);
      let cut = buf.indexOf(0x0a, start); // 对齐到下一行行首
      if (cut < 0) cut = start;
      const tail = buf.subarray(cut + 1);
      writeFileSync(LOG_PATH, tail);
    } catch {
      /* 轮转失败不影响主流程 */
    }
  }

  /** 本进程内存中的最近日志（文件不可用时的兜底）。 */
  getRecent(): LogEntry[] {
    return [...this.ring];
  }

  /** 清空本进程内存日志。 */
  clear(): void {
    this.ring = [];
  }

  isFileWritable(): boolean {
    return this.fileWritable;
  }
}

export interface LogFilter {
  /** 最低级别：传 'warn' 则返回 warn+error。默认全部。 */
  level?: LogLevel;
  /** 事件名/内容关键字（对 event 与 JSON 序列化后的 data 做包含匹配）。 */
  keyword?: string;
  /** 只返回该时间戳（毫秒）之后的条目。 */
  since?: number;
  /** 返回最近多少条，默认 100，上限 1000。 */
  limit?: number;
}

export function filterLogs(entries: LogEntry[], filter: LogFilter = {}): LogEntry[] {
  const minLevel = filter.level ? LEVEL_ORDER[filter.level] : 0;
  const kw = filter.keyword?.toLowerCase();
  let out = entries.filter((e) => {
    if (LEVEL_ORDER[e.level] < minLevel) return false;
    if (filter.since !== undefined && e.ts < filter.since) return false;
    if (kw) {
      const hay = `${e.event} ${e.data ? JSON.stringify(e.data) : ''}`.toLowerCase();
      if (!hay.includes(kw)) return false;
    }
    return true;
  });
  const limit = Math.min(Math.max(filter.limit ?? 100, 1), 1000);
  if (out.length > limit) out = out.slice(out.length - limit);
  return out;
}

/**
 * 读取日志：优先读共享文件（含所有进程的记录），文件不存在时退回 ring。
 */
export function readLogs(localFallback: LogEntry[], filter: LogFilter = {}): { entries: LogEntry[]; source: 'file' | 'memory'; path: string } {
  let entries: LogEntry[] = [];
  let source: 'file' | 'memory' = 'memory';
  if (existsSync(LOG_PATH)) {
    try {
      const raw = readFileSync(LOG_PATH, 'utf-8');
      for (const line of raw.split('\n')) {
        const l = line.trim();
        if (!l) continue;
        try { entries.push(JSON.parse(l) as LogEntry); } catch { /* 跳过残行 */ }
      }
      source = 'file';
    } catch {
      entries = [];
    }
  }
  if (source === 'memory') entries = localFallback;
  return { entries: filterLogs(entries, filter), source, path: LOG_PATH };
}

/** 清空日志文件（ring 由各进程自行覆盖，不跨进程清）。 */
export function clearLogFile(): boolean {
  try {
    mkdirSync(LOG_DIR, { recursive: true });
    if (existsSync(LOG_PATH)) truncateSync(LOG_PATH);
    return true;
  } catch {
    return false;
  }
}
