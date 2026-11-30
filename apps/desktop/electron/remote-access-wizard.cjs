const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const https = require('node:https');
const { execFile } = require('node:child_process');

/**
 * 外网访问向导（docs/28 D5）：AIDB_PUBLIC_URL 由桌面端持久化为 userData 下的小文件，
 * 下次拉起 Bridge 时翻译成网关环境变量。只有本文件能写它；界面只能读写，永不直接改环境。
 * 写法与 bridge-lan.cjs 保持一致：先写临时文件再原子 rename，避免升级/崩溃留下半截配置。
 */

const CONFIG_FILE = 'remote-access-wizard.json';
const MAX_URL_LENGTH = 2048;

function configPath(userData) {
  return path.join(userData, CONFIG_FILE);
}

/** 读取向导配置；文件缺失/损坏都按「未配置」处理，绝不抛错污染主进程启动。 */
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
    throw Object.assign(new Error('公网地址过长'), { code: 'REMOTE_ACCESS_URL_TOO_LONG' });
  }
  const target = configPath(userData);
  const tmp = `${target}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify({ publicUrl: normalized })}\n`, { mode: 0o600 });
  fs.renameSync(tmp, target);
}

/**
 * 主线程（main.cjs spawn 网关前）把「向导配置 → AIDB_PUBLIC_URL」翻译成网关环境变量。
 * 只有配置存在才导出；不写空串（网关用空串会得到 undefined 之外的空值）。
 */
function resolvePublicUrl(userData, envPublicUrl) {
  const { publicUrl } = readWizardConfig(userData, envPublicUrl);
  return publicUrl ?? undefined;
}

/**
 * 连通性测试：拿「用户填的公网地址 + 配对码生成的二维码」是否可达。
 * 只请求免鉴权的 /api/health，不携带任何令牌/配对码到公网。
 */
function testPublicReachability(publicUrl, { timeoutMs = 8000 } = {}) {
  return new Promise((resolve) => {
    let url;
    try {
      url = new URL(publicUrl);
    } catch {
      resolve({ ok: false, code: 'INVALID_URL', message: '地址不合法' });
      return;
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      resolve({ ok: false, code: 'INVALID_PROTOCOL', message: '只支持 http/https' });
      return;
    }
    if (url.username || url.password || url.search || url.hash) {
      resolve({ ok: false, code: 'INVALID_URL', message: '地址不能携带凭据、查询或片段' });
      return;
    }
    const healthUrl = new URL('/api/health', url);
    const transport = healthUrl.protocol === 'https:' ? https : http;
    const req = transport.get(healthUrl, { timeout: timeoutMs }, (res) => {
      // 网关 /api/health 在路由白名单里无须鉴权；任何 2xx 都算连通。
      res.resume();
      resolve(res.statusCode >= 200 && res.statusCode < 300 ? { ok: true, status: res.statusCode } : { ok: false, code: `HTTP_${res.statusCode}`, status: res.statusCode });
    });
    req.on('timeout', () => {
      req.destroy(Object.assign(new Error('timeout'), { code: 'REMOTE_ACCESS_TIMEOUT' }));
    });
    req.on('error', (err) => {
      resolve({ ok: false, code: err?.code ?? 'REMOTE_ACCESS_FAILED', message: err?.message ?? String(err) });
    });
  });
}

/** 清空向导配置；下次启动 Bridge 不再注入 AIDB_PUBLIC_URL。未配置时返回 false。 */
function clearWizardConfig(userData) {
  try {
    fs.unlinkSync(configPath(userData));
    return true;
  } catch {
    return false;
  }
}

/**
 * Tailscale 路径（docs/28 D5）：调 `tailscale ip -4` 拿 MagicDNS 地址。不阻塞主进程；
 * Tailscale 没装/未登录/异常都返回 null，界面照常给出手动步骤。
 */
function detectTailscaleIp() {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    let child;
    try {
      child = execFile('tailscale', ['ip', '-4'], { timeout: 5000, windowsHide: true }, (err, stdout) => {
        if (err) return finish(null);
        const ip = String(stdout ?? '').trim().split(/\s+/)[0];
        finish(ip && /^\d{1,3}(\.\d{1,3}){3}$/.test(ip) ? ip : null);
      });
    } catch {
      finish(null);
    }
    setTimeout(() => finish(null), 5200);
  });
}

/**
 * 保存前复刻网关 publicUrlOf 的「非 TLS 公网拒绝」判定（apps/gateway/src/config.ts 是权威，
 * 向导只是提前拦截，避免把会让网关启动失败的地址写盘）。私网/回环/CGNAT(Tailscale) 的
 * http 允许——那是配对二维码与局域网访问的合法场景。
 */
function validatePublicUrlPattern(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    return { ok: false, code: 'INVALID_URL', message: '地址不合法' };
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { ok: false, code: 'INVALID_PROTOCOL', message: '只支持 http/https' };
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
  return { ok: false, code: 'REMOTE_ACCESS_HTTP_PUBLIC_DENIED', message: '公网访问必须使用 HTTPS（http 只允许局域网/Tailscale 私网地址）' };
}

module.exports = {
  CONFIG_FILE,
  MAX_URL_LENGTH,
  readWizardConfig,
  writeWizardConfig,
  resolvePublicUrl,
  testPublicReachability,
  clearWizardConfig,
  detectTailscaleIp,
  validatePublicUrlPattern,
};
