'use strict';

/**
 * 网关端口优先级：进程内重启沿用 keep → 外部固定端口 AIDB_PORT（1..65535）→ 内核随机分配。
 * 固定端口的价值是让反向代理/隧道有稳定的上游地址；被占用时调用方回退随机端口并提示用户。
 */
function normalizePort(value) {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 && n < 65536 ? n : null;
}

function resolveGatewayPort(keepPort, envPort) {
  const kept = normalizePort(keepPort);
  if (kept) return { port: kept, source: 'keep' };
  const fixed = normalizePort(envPort);
  if (fixed) return { port: fixed, source: 'env' };
  return { port: null, source: 'random' };
}

module.exports = { normalizePort, resolveGatewayPort };
