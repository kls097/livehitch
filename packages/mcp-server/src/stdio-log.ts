/**
 * stdio 进程共享的 Logger 单例。
 * index.ts / ws-bridge.ts / tools 写同一条 ring，get_logs 在日志文件
 * 不可用时用它兜底。
 */
import { Logger } from './logger.js';

export const stdioLogger = new Logger('stdio');
