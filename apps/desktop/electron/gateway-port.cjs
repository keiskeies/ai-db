'use strict';

/**
 * 网关端口优先级：进程内重启沿用 keep → 外部 AIDB_PORT（1..65535）
 * → 界面设置的固定端口 → 产品默认固定端口。
 *
 * 默认就是固定端口：端口每次随机会让手机的配对地址每次开机都变，反代也没有稳定上游。
 * 取值 28787 落在 Windows 动态端口区（49152–65534）与 Linux 临时端口区（32768–60999）
 * 之外，既不会被系统随机分配出去，也避开常用软件端口。默认端口被占用时，调用方
 * 回退一次随机端口并在 Bridge 状态卡提示用户。
 */
const DEFAULT_BRIDGE_PORT = 28787;

function normalizePort(value) {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 && n < 65536 ? n : null;
}

/** `AIDB_PORT=0` 是既有的「就要随机端口」逃生口（网关侧靠内核分配），与「没设」不同。 */
function isExplicitZero(value) {
  return value === 0 || (typeof value === 'string' && value.trim() === '0');
}

/** AIDB_PORT 只要表过态（含 =0），端口就由 env 定，界面设置改了也不生效 → 只读。 */
function isEnvPortOwned(value) {
  return isExplicitZero(value) || Boolean(normalizePort(value));
}

/** settingsPort 为 null/undefined（或非法值）时落到默认固定端口。
 *  fallbackOnBusy：这是「期望的固定端口」，被占时值得回退一次随机端口并提示；
 *  keep 是进程内沿用、random 本来就是随机，两者都不该再回退与提示。
 */
function resolveGatewayPort(keepPort, envPort, settingsPort) {
  const kept = normalizePort(keepPort);
  if (kept) return { port: kept, source: 'keep', fallbackOnBusy: false };
  if (isExplicitZero(envPort)) return { port: null, source: 'random', fallbackOnBusy: false };
  const fixed = normalizePort(envPort);
  if (fixed) return { port: fixed, source: 'env', fallbackOnBusy: true };
  const configured = normalizePort(settingsPort);
  if (configured) return { port: configured, source: 'settings', fallbackOnBusy: true };
  return { port: DEFAULT_BRIDGE_PORT, source: 'default', fallbackOnBusy: true };
}

module.exports = { DEFAULT_BRIDGE_PORT, isEnvPortOwned, isExplicitZero, normalizePort, resolveGatewayPort };
