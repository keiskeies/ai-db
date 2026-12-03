/**
 * 连接目标校验：不能只看 HTTP 200——反代/域名可能指向任意返回 200 的站点。
 * 健康检查必须带 AiDB 的版本字段；bootstrap 必须是带 connections/settings.agent 的对象。
 */
export function isBridgeHealth(payload: unknown): payload is { ok: boolean; version: string } {
  return Boolean(payload) && typeof payload === 'object' && !Array.isArray(payload)
    && (payload as { ok?: unknown }).ok === true
    && typeof (payload as { version?: unknown }).version === 'string'
    && ((payload as { version: string }).version.length > 0);
}

export function isBridgeBootstrap(payload: unknown): boolean {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return false;
  const record = payload as { connections?: unknown; settings?: unknown };
  if (!Array.isArray(record.connections)) return false;
  const settings = record.settings as { agent?: unknown } | undefined;
  return Boolean(settings) && typeof settings === 'object' && Boolean(settings.agent) && typeof settings.agent === 'object';
}
