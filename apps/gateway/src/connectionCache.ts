import { mkdirSync, readFileSync, rmSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ConnectionConfig } from '@aidb/core';
import type { GatewayConfig } from './config';
import { connectionPublicView } from './routes/shared';

/**
 * 首屏连接列表缓存：桌面端图形界面在 gateway 未就绪时也能先画出骨架与连接列表，
 * 不用等 /bootstrap 返回。存储的永远只是脱敏后的公共视图（无 host/账号/SSH/options），
 * 所以这份缓存可以安全落在用户目录的普通 JSON 文件里。
 */

/** 客户端渲染连接列表所需的全部字段，与 routes.ts 的 device 视图一致。 */
export interface CachedConnection {
  id: string;
  name: string;
  engine: string;
  color: string;
  environment?: string;
  groupName?: string;
  database?: string;
  readonly?: boolean;
  hasPassword?: boolean;
  createdAt: string;
  updatedAt: string;
  lastUsedAt?: string;
}

export interface ConnectionsCachePayload {
  version: string;
  updatedAt: number;
  connections: CachedConnection[];
}

const MAX_CACHE_BYTES = 512 * 1024;
const MAX_CONNECTIONS = 500;

export function connectionCachePath(config: GatewayConfig): string {
  return join(config.home, 'connections-cache.json');
}

/** 只允许展示需要的字段穿越 IPC / 落盘；其余（host、账号、SSH、options）一律剥离。 */
export function toCachedConnection(connection: ConnectionConfig): CachedConnection {
  return connectionPublicView(connection) as unknown as CachedConnection;
}

export function readConnectionsCache(config: GatewayConfig): CachedConnection[] {
  try {
    const raw = JSON.parse(readFileSync(connectionCachePath(config), 'utf8'));
    if (!raw || typeof raw !== 'object') return [];
    const connections = Array.isArray((raw as ConnectionsCachePayload).connections) ? (raw as ConnectionsCachePayload).connections : [];
    return connections
      .filter((item): item is CachedConnection => Boolean(item) && typeof item === 'object' && typeof item.id === 'string' && typeof item.name === 'string')
      .slice(0, MAX_CONNECTIONS);
  } catch {
    return [];
  }
}

export function writeConnectionsCache(config: GatewayConfig, connections: ConnectionConfig[]): void {
  try {
    const payload: ConnectionsCachePayload = {
      version: config.version,
      updatedAt: Date.now(),
      connections: connections.map(toCachedConnection).slice(0, MAX_CONNECTIONS),
    };
    const serialized = JSON.stringify(payload);
    if (Buffer.byteLength(serialized, 'utf8') > MAX_CACHE_BYTES) return;
    const target = connectionCachePath(config);
    mkdirSync(config.home, { recursive: true });
    // 写临时文件再原子改名：崩溃/中断也不会留下半截 JSON。
    const temp = `${target}.tmp`;
    writeFileSync(temp, serialized, { mode: 0o600 });
    renameSync(temp, target);
  } catch {
    /* 缓存失败不影响启动；下次成功写回即可 */
  }
}

export function clearConnectionsCache(config: GatewayConfig): void {
  try {
    rmSync(connectionCachePath(config), { force: true });
  } catch {
    /* ignore */
  }
}
