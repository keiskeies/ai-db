import { normalizeBaseUrl } from '@aidb/client';
import type { BridgeConfig } from '../bridge';

/** 改服务器地址：只换 baseUrl，令牌/设备 id 沿用——同一网关换域名映射时无需重新配对。 */
export function nextConfigForServer(config: BridgeConfig, rawUrl: string): BridgeConfig {
  return { ...config, baseUrl: normalizeBaseUrl(rawUrl) };
}

/** 地址格式校验（从宽）：允许省略 scheme，最终必须是 http(s) 且带主机名、无凭据。 */
export function isValidServerUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;
  // 显式写了别的协议（ftp://、file://…）不能靠补 http:// 蒙混过关。
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) && !/^https?:\/\//i.test(trimmed)) return false;
  try {
    const parsed = new URL(normalizeBaseUrl(trimmed));
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && Boolean(parsed.hostname) && !parsed.username && !parsed.password;
  } catch {
    return false;
  }
}
