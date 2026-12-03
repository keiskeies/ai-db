const fs = require('node:fs');
const path = require('node:path');

/**
 * 自定义服务器地址（自行反向代理 / 域名映射）持久化。
 *
 * 历史兼容：旧版「外网访问向导」把地址也存在这个文件里，文件名和格式保持不变，
 * 升级后已保存的地址继续被读取并注入 AIDB_PUBLIC_URL——不会静默丢配置。
 * 只有本文件能写它；界面只能读写，永不直接改环境。先写临时文件再原子 rename。
 */

const CONFIG_FILE = 'remote-access-wizard.json';
const MAX_URL_LENGTH = 2048;

function configPath(userData) {
  return path.join(userData, CONFIG_FILE);
}

/** 读取配置；文件缺失/损坏都按「未配置」处理，绝不抛错污染主进程启动。 */
function readWizardConfig(userData, envPublicUrl) {
  const raw = typeof envPublicUrl === 'string' ? envPublicUrl.trim() : '';
  let persisted = null;
  try {
    const parsed = JSON.parse(fs.readFileSync(configPath(userData), 'utf8'));
    if (parsed && typeof parsed.publicUrl === 'string' && parsed.publicUrl.trim()) {
      persisted = parsed.publicUrl.trim();
    }
  } catch {
    // 文件缺失/损坏：等价于未配置。
  }
  return { publicUrl: raw || persisted || null, persisted: persisted ?? null, env: raw || null };
}

function writeWizardConfig(userData, publicUrl) {
  const normalized = typeof publicUrl === 'string' ? publicUrl.trim() : '';
  if (normalized.length > MAX_URL_LENGTH) {
    throw Object.assign(new Error('地址过长'), { code: 'REMOTE_ACCESS_URL_TOO_LONG' });
  }
  const target = configPath(userData);
  const tmp = `${target}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify({ publicUrl: normalized })}\n`, { mode: 0o600 });
  fs.renameSync(tmp, target);
}

/**
 * 主线程（main.cjs spawn 网关前）把配置翻译成网关环境变量 AIDB_PUBLIC_URL。
 * 环境变量本身优先级最高；只有配置存在才导出，不写空串。
 */
function resolvePublicUrl(userData, envPublicUrl) {
  const { publicUrl } = readWizardConfig(userData, envPublicUrl);
  return publicUrl ?? undefined;
}

/** 清空配置；下次启动 Bridge 不再注入 AIDB_PUBLIC_URL。未配置时返回 false。 */
function clearWizardConfig(userData) {
  try {
    fs.unlinkSync(configPath(userData));
    return true;
  } catch {
    return false;
  }
}

/**
 * 保存前复刻网关 publicUrlOf 的校验（apps/gateway/src/config.ts 是权威）：
 * 只接受合法的 http(s) URL，不允许凭据/查询/片段；非 TLS 的公网地址会被网关拒绝启动，
 * 这里提前拦截。私网/回环/CGNAT(Tailscale) 的 http 允许——那是局域网与反代的合法场景。
 * 注意：这里不做连通性探测——用户的反代链路可能从本机测不通，试连失败不应阻断保存。
 */
function validatePublicUrlPattern(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    return { ok: false, code: 'INVALID_URL', message: '地址不合法：请填写完整的 http(s) URL' };
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { ok: false, code: 'INVALID_PROTOCOL', message: '只支持 http/https 地址' };
  }
  if (url.username || url.password || url.search || url.hash) {
    return { ok: false, code: 'INVALID_URL', message: '地址不能携带凭据、查询或片段' };
  }
  if (url.protocol !== 'http:') return { ok: true };
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return { ok: false, code: 'INVALID_URL', message: '缺少主机名' };
  // 回环 / 局域网 / CGNAT / 链路本地等私网地址允许 http；其余域名视为公网，必须 https。
  if (
    host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')
    || host.endsWith('.internal') || host.endsWith('.lan') || host.endsWith('.home')
    || /^127\.|^10\.|^192\.168\.|^172\.(1[6-9]|2\d|3[01])\.|^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|^169\.254\.|::1$/.test(host)
  ) {
    return { ok: true };
  }
  return { ok: false, code: 'REMOTE_ACCESS_HTTP_PUBLIC_DENIED', message: '公网地址必须使用 HTTPS（http 只允许局域网/Tailscale 私网地址）' };
}

module.exports = {
  CONFIG_FILE,
  MAX_URL_LENGTH,
  readWizardConfig,
  writeWizardConfig,
  resolvePublicUrl,
  clearWizardConfig,
  validatePublicUrlPattern,
};
