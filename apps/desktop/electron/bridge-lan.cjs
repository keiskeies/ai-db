const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

/**
 * Bridge 的监听范围只由这里决定：桌面端把开关状态写成 userData 下的小文件，
 * 下次拉起 Bridge 时翻译成 AIDB_HOST。放在主进程而不是界面设置里，是因为绑定地址
 * 必须在 spawn 之前定下来，而界面设置存在 Bridge 自己的库里（谁都不该依赖谁）。
 */
const SETTINGS_FILE = 'bridge-lan.json';
const LAN = 'lan';
const LOOPBACK = 'loopback';
// 通配地址：所有网卡都能连进来，含局域网；回环只允许本机。
const WILDCARD_HOST = '0.0.0.0';
const LOOPBACK_HOST = '127.0.0.1';

function settingsPath(userData) {
  return path.join(userData, SETTINGS_FILE);
}

function readMode(userData) {
  try {
    const raw = JSON.parse(fs.readFileSync(settingsPath(userData), 'utf8'));
    return raw && raw.mode === LAN ? LAN : LOOPBACK;
  } catch {
    // 文件缺失/损坏都按最保守的回环处理，绝不误开放局域网。
    return LOOPBACK;
  }
}

function writeMode(userData, mode) {
  const target = settingsPath(userData);
  const tmp = `${target}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify({ mode: mode === LAN ? LAN : LOOPBACK })}\n`, { mode: 0o600 });
  fs.renameSync(tmp, target);
}

/**
 * env 里显式给了 AIDB_HOST 时以 env 为准（Docker、反向代理、e2e 都靠它），
 * 界面开关此时只读——否则会出现「界面说开着，实际监听由别人定」的假状态。
 */
function resolveBridgeHost(userData, envHost) {
  const explicit = typeof envHost === 'string' ? envHost.trim() : '';
  if (explicit) return { host: explicit, managed: false, mode: readMode(userData) };
  const mode = readMode(userData);
  return { host: mode === LAN ? WILDCARD_HOST : LOOPBACK_HOST, managed: true, mode };
}

/** 本机非回环 IPv4：确认框要用它提醒「手机连这个地址」，界面也拿它做展示。 */
function hostAddresses() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const net of list ?? []) {
      if (net.family === 'IPv4' && !net.internal && !out.includes(net.address)) out.push(net.address);
    }
  }
  return out.sort();
}

module.exports = {
  LAN,
  LOOPBACK,
  WILDCARD_HOST,
  LOOPBACK_HOST,
  readMode,
  writeMode,
  resolveBridgeHost,
  hostAddresses,
};
