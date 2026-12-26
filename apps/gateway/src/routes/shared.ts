import { randomUUID } from 'node:crypto';
import { createSocket } from 'node:dgram';
import { networkInterfaces } from 'node:os';
import type { NextFunction, Request, Response } from 'express';
import { classifySql, engineMeta, engineUsesSchema, isSqlEngine, type ConnectionConfig, type Engine } from '@aidb/core';
import type { GatewayEvents } from '../events';
import type { GatewayConfig } from '../config';
import type { ConnectionManager } from '../manager';
import type { Store } from '../store';
import type { AgentHost } from '../agentHost';
import type { ToolExecutor } from '../executor';
import type { SkillStore } from '../skills';
import type { SkillWorker } from '../skillWorker';
import type { SkillRunner } from '../skillRunner';
import type { CommandRunner } from '../commands/runner';
import type { JobScheduler } from '../scheduler';
import type { GatewayMetrics } from '../observability';

/** 网关自身的监听地址（不读请求 Host）：MCP CLI 跑在本机，要的是能连上 gateway 的地址，
 *  不能被 Vite 代理带过来的前端 Host（如 localhost:5180）干扰。
 *  端口取内核实际分配的 localPort，兼容 AIDB_PORT=0 的动态端口场景。 */
export function mcpBridgeAddress(req: Request, config: GatewayConfig): { url: string; host: string; port: number } {
  const host = config.host === '0.0.0.0' || config.host === '::' ? '127.0.0.1' : config.host;
  const port = Number(req.socket.localPort) || config.port;
  return { url: `http://${host}:${port}`, host, port };
}

export interface ApiDeps {
  config: GatewayConfig;
  store: Store;
  manager: ConnectionManager;
  host: AgentHost;
  executor: ToolExecutor;
  skills: SkillStore;
  skillWorker: SkillWorker;
  skillRunner: SkillRunner;
  pairCodes: Map<string, { expiresAt: number }>;
  /** MCP 配对专用码池，与移动端 pairCodes 完全隔离，防止跨端点铸造凭据。 */
  mcpPairCodes: Map<string, { expiresAt: number }>;
  /** CLI 配对专用码池，与移动端/MCP 码池隔离；scope 由服务端固定为 cli:readonly。 */
  cliPairCodes: Map<string, { expiresAt: number }>;
  scheduler: JobScheduler;
  events: GatewayEvents;
  commands: CommandRunner;
  metrics: GatewayMetrics;
  startedAt: number;
}

export const ah =
  (fn: (req: Request, res: Response, next: NextFunction) => Promise<unknown>) =>
  (req: Request, res: Response, next: NextFunction): void => {
    fn(req, res, next).catch(next);
  };

export function requestExecution(manager: ConnectionManager, res: Response) {
  const controller = new AbortController();
  const executionId = randomUUID();
  const onAbort = () => manager.cancelExecution(executionId);
  controller.signal.addEventListener('abort', onAbort, { once: true });
  const onClose = () => {
    if (!res.writableEnded) controller.abort();
  };
  res.once('close', onClose);
  return {
    executionId,
    signal: controller.signal,
    release: () => {
      res.removeListener('close', onClose);
      controller.signal.removeEventListener('abort', onAbort);
      manager.releaseExecution(executionId);
    },
  };
}

/**
 * SSE 背压护栏（G5）：write() 返回 false 说明缓冲区已满，不读流的慢客户端会让
 * 事件在网关内存里无限积压，超过 1MB 直接断开，由各处已有的 close 清理接管
 * （agent 回合中止、事件流退订）。未超阈值时保留连接，等 drain 自然恢复。
 */
const SSE_MAX_BUFFERED_BYTES = 1024 * 1024;
export function sseWrite(res: Response, chunk: string): void {
  if (res.writableEnded || res.destroyed) return;
  const ok = res.write(chunk);
  if (!ok && res.writableLength > SSE_MAX_BUFFERED_BYTES) res.destroy();
}

/** K5：导出下载 URL。path 在 GET /export/file 里必须通过 exportDir 内的 resolve 校验。 */
export function exportDownloadUrl(filePath: string): string {
  return `/api/export/file?path=${encodeURIComponent(filePath)}`;
}

export function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.length ? value : undefined;
}

export function obj(value: unknown, name: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${name} 必须是对象`);
  return value as Record<string, unknown>;
}

export function num(value: unknown, fallback: number, min: number, max: number): number {  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

/** 部署形态参数只接受白名单字段；其余一律丢弃，避免把任意 JSON 写进连接配置。 */
export function connectionOptions(value: unknown): ConnectionConfig['options'] | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  const out: NonNullable<ConnectionConfig['options']> = {};
  if (typeof raw.replicaSet === 'string' && raw.replicaSet.trim()) out.replicaSet = raw.replicaSet.trim();
  if (typeof raw.authSource === 'string' && raw.authSource.trim()) out.authSource = raw.authSource.trim();
  if (typeof raw.directConnection === 'boolean') out.directConnection = raw.directConnection;
  if (raw.redisMode === 'cluster' || raw.redisMode === 'standalone') out.redisMode = raw.redisMode;
  // 达梦登录加密逃生门开关（docs/37 WP-B）：只认显式布尔；undefined 保持缺省（加密）行为。
  if (typeof raw.dmLoginEncrypt === 'boolean') out.dmLoginEncrypt = raw.dmLoginEncrypt;
  return out;
}

export function bearer(req: Request): string {
  const header = req.headers.authorization ?? '';
  return header.startsWith('Bearer ') ? header.slice(7) : '';
}

/**
 * 设备/缓存视角的连接视图：只暴露展示与选择所需字段。主机、账号、SSH、认证
 * 与 options 一律不出现，连接列表缓存才能安全落在桌面端本地文件里。
 */
export function connectionPublicView(connection: ConnectionConfig) {
  return {
    id: connection.id,
    name: connection.name,
    engine: connection.engine,
    color: connection.color,
    environment: connection.environment,
    groupName: connection.groupName,
    database: connection.database,
    readonly: connection.readonly,
    hasPassword: connection.hasPassword,
    createdAt: connection.createdAt,
    updatedAt: connection.updatedAt,
    lastUsedAt: connection.lastUsedAt,
  };
}

/** 通配绑定（0.0.0.0 / ::）意味着本机所有网卡都在监听，回环地址只是其中一种可能。 */
export function isWildcardHost(host: string): boolean {
  return host === '0.0.0.0' || host === '::' || host === '[::]';
}

export function localIp(): string {
  return lanAddresses()[0] ?? '127.0.0.1';
}

/**
 * 虚拟网卡按「接口名特征」识别，绝不按 IP 段判断——172.16/12 等私有网段
 * 完全可能是企业真实局域网。各平台命名差异大，这里合并常见特征：
 * - Windows: vEthernet (Hyper-V/WSL)、Tailscale、TAP、Npcap…
 * - macOS: utun/awdl/llw/bridge/vmnet/vmenet/anpi/gif/stf…
 * - Linux: docker0/veth/br-/virbr/cni/vnet/wg0/tun0/tap0/tailscale0…
 */
const VIRTUAL_INTERFACE_HINTS = [
  'vethernet', 'hyper-v', 'wsl',
  'docker', 'veth', 'br-', 'bridge', 'virbr', 'cni', 'flannel', 'kube', 'vnet',
  'vmware', 'virtualbox', 'vbox', 'vmnet', 'vmenet',
  'tun', 'tap', 'wintun', 'npcap',
  'tailscale', 'wireguard', 'zerotier', 'openvpn', 'clash', 'vpn',
  'utun', 'awdl', 'llw', 'anpi', 'gif', 'stf',
  'loopback', 'virtual',
];

function isVirtualInterface(name: string): boolean {
  const n = name.toLowerCase();
  // Linux WireGuard 接口按 wg0/wg1 命名，单独用前缀判定，避免宽泛子串误伤。
  if (/^wg\d*$/.test(n)) return true;
  return VIRTUAL_INTERFACE_HINTS.some((hint) => n.includes(hint));
}

/**
 * 链路本地（169.254/16，RFC 3927 APIPA）不是私有网段，而是「没有 DHCP 时自动生成、
 * 不能跨网段路由」的地址，任何平台都不可能被手机访问。协议级判定，不按段猜网卡。
 */
function isUnreachableLinkLocal(address: string): boolean {
  return address.startsWith('169.254.');
}

/** 无线优先只做排序提示（各平台命名不同，识别不到就当有线，稳定排序兜底）。 */
function isWirelessInterface(name: string): boolean {
  const n = name.toLowerCase();
  return n.includes('wlan') || n.includes('wi-fi') || n.includes('wifi') || n.includes('无线') || n.includes('airport');
}

/** 默认路由出口地址：UDP connect 不发包，只让内核选出口网卡（三平台一致）。 */
function defaultRouteAddress(): string | undefined {
  try {
    const socket = createSocket('udp4');
    try {
      socket.connect(53, '8.8.8.8');
      return socket.address().address;
    } finally {
      socket.close();
    }
  } catch {
    return undefined;
  }
}

/**
 * 候选过滤：先排除虚拟网卡与链路本地地址；若一个物理网卡都不剩，
 * 退回非链路本地的全部地址（含虚拟网卡），保证二维码永远能生成、不阻塞配对。
 */
export function usableLanEntries(entries: Array<{ address: string; iface: string }>): Array<{ address: string; iface: string }> {
  const physical = entries.filter((entry) => !isVirtualInterface(entry.iface) && !isUnreachableLinkLocal(entry.address));
  if (physical.length) return physical;
  return entries.filter((entry) => !isUnreachableLinkLocal(entry.address));
}

/** 纯排序：无线优先、默认路由加权；同分按地址稳定排序（不按网段判断）。 */
function addressScore(address: string, iface: string, defaultAddress?: string): number {
  const rank = isWirelessInterface(iface) ? 0 : 100;
  return rank + (defaultAddress && address === defaultAddress ? -20 : 0);
}

/** 纯排序便于测试：按“手机最可能连通”的顺序返回去重后的地址（入参应已过滤）。 */
export function rankLanAddresses(entries: Array<{ address: string; iface: string }>, defaultAddress?: string): string[] {
  return entries
    .slice()
    .sort((x, y) => addressScore(x.address, x.iface, defaultAddress) - addressScore(y.address, y.iface, defaultAddress) || x.address.localeCompare(y.address))
    .map((entry) => entry.address)
    .filter((address, index, all) => all.indexOf(address) === index);
}

/** 本机所有非回环 IPv4，按“手机最可能连通”的顺序返回；多网卡（有线 + 无线）时二维码与提示拿第一个。 */
export function lanAddresses(): string[] {
  const nets = networkInterfaces() as Record<string, Array<{ family: string; internal: boolean; address: string }> | undefined>;
  const entries: Array<{ address: string; iface: string }> = [];
  for (const [name, list] of Object.entries(nets)) {
    for (const net of list ?? []) {
      if (net.family === 'IPv4' && !net.internal) entries.push({ address: net.address, iface: name });
    }
  }
  // networkInterfaces() 的顺序随网卡枚举变化，排序后二维码与界面提示不会莫名换地址；
  // 识别逻辑抛错时退回原始候选，绝不阻塞配对二维码生成。
  try {
    return rankLanAddresses(usableLanEntries(entries), defaultRouteAddress());
  } catch {
    return rankLanAddresses(entries);
  }
}

/**
 * 配对二维码与移动端提示要使用“客户端实际访问到的地址”。
 * 反代场景优先读取 Host / X-Forwarded-Proto；显式配置 AIDB_PUBLIC_URL 时以其为准。
 * 通配绑定时不能照抄 Host：桌面端就是从 127.0.0.1 请求配对的，那样生成的二维码
 * 手机照样连不上——这正是「局域网开着却只给回环地址」的由来。
 */
export function pairingOrigin(req: Request, config: GatewayConfig): { url: string; host: string; port: number } {
  if (isWildcardHost(config.host) && !config.publicUrl) {
    const host = lanAddresses()[0];
    if (host) {
      const port = Number(req.socket.localPort) || config.port;
      return { url: `http://${host}:${port}`, host, port };
    }
  }
  const fallbackHost = isWildcardHost(config.host) ? localIp() : config.host;
  const publicHost = req.get('x-forwarded-host') ?? req.get('host') ?? `${fallbackHost}:${config.port}`;
  const raw = config.publicUrl ?? `${req.protocol}://${publicHost}`;
  const parsed = new URL(raw);
  const port = Number(parsed.port || (parsed.protocol === 'https:' ? 443 : 80));
  return { url: parsed.origin, host: parsed.hostname, port };
}

export function defaultSchema(conn: ConnectionConfig): string | undefined {
  if (!engineUsesSchema(conn.engine)) return undefined;
  if (conn.engine === 'sqlserver') return 'dbo';
  if (conn.engine === 'oracle') return (conn.username ?? '').toUpperCase();
  if (conn.engine === 'dm') return (conn.username ?? 'SYSDBA').toUpperCase();
  if (conn.engine === 'cassandra' || conn.engine === 'scylla') return conn.database || 'system';
  if (conn.engine === 'clickhouse') return conn.database ?? 'default';
  return 'public';
}

export function assertSqlEngine(conn: ConnectionConfig): void {
  if (isSqlEngine(conn.engine)) return;
  throw Object.assign(new Error(`${engineMeta(conn.engine).label} 不支持该功能`), {
    code: 'UNSUPPORTED_ENGINE',
    status: 400,
    hint: conn.engine === 'mongodb' ? 'MongoDB 请使用查询窗口的 MQL 或 Agent 的 run_mql' : 'Redis 请使用命令窗口或 Agent 的 run_redis',
  });
}

/** 审计记录的风险分级；必须传入连接的 engine：方言可执行注释（MySQL 的 `/*!` 注释）等语法依赖方言。 */
export function classifyForAudit(sql: string, engine?: Engine) {
  try {
    return classifySql(sql, engine).risk;
  } catch {
    return undefined;
  }
}
