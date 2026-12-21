const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const dgram = require('node:dgram');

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

function readSettings(userData) {
  try {
    const raw = JSON.parse(fs.readFileSync(settingsPath(userData), 'utf8'));
    return raw && typeof raw === 'object' ? raw : {};
  } catch {
    // 文件缺失/损坏都按默认处理，绝不因为配置读不出来阻塞启动。
    return {};
  }
}

// 缺失/损坏都按最保守的回环处理，绝不误开放局域网。
function readMode(userData) {
  return readSettings(userData).mode === LAN ? LAN : LOOPBACK;
}

/** 界面设置的固定端口；未设置过返回 null，由端口解析器落到默认固定端口。 */
function readPort(userData) {
  const value = readSettings(userData).port;
  return value === undefined ? null : value;
}

function writeSettings(userData, next) {
  const target = settingsPath(userData);
  const tmp = `${target}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(next)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, target);
}

function writeMode(userData, mode) {
  writeSettings(userData, { mode: mode === LAN ? LAN : LOOPBACK, port: readPort(userData) });
}

function writePort(userData, port) {
  writeSettings(userData, { mode: readMode(userData), port });
}

/**
 * env 里显式给了 AIDB_HOST 时以 env 为准（Docker、反向代理、e2e 都靠它），
 * 界面开关此时只读——否则会出现「界面说开着，实际监听由别人定」的假状态。
 */
function resolveBridgeHost(userData, envHost) {
  const explicit = typeof envHost === 'string' ? envHost.trim() : '';
  if (explicit) return { host: explicit, managed: false, mode: readMode(userData), port: readPort(userData) };
  const mode = readMode(userData);
  return { host: mode === LAN ? WILDCARD_HOST : LOOPBACK_HOST, managed: true, mode, port: readPort(userData) };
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

function isVirtualInterface(name) {
  const n = String(name).toLowerCase();
  // Linux WireGuard 接口按 wg0/wg1 命名，单独用前缀判定，避免宽泛子串误伤。
  if (/^wg\d*$/.test(n)) return true;
  return VIRTUAL_INTERFACE_HINTS.some((hint) => n.includes(hint));
}

/**
 * 链路本地（169.254/16，RFC 3927 APIPA）不是私有网段，而是「没有 DHCP 时自动生成、
 * 不能跨网段路由」的地址，任何平台都不可能被手机访问。这是协议级判定，不是按段猜网卡。
 */
function isUnreachableLinkLocal(address) {
  return String(address).startsWith('169.254.');
}

/** 无线优先只做排序提示（各平台命名不同，识别不到就当有线，稳定排序兜底）。 */
function isWirelessInterface(name) {
  const n = String(name).toLowerCase();
  return n.includes('wlan') || n.includes('wi-fi') || n.includes('wifi') || n.includes('无线') || n.includes('airport');
}

/** 默认路由出口地址：UDP connect 不发包，只让内核选出口网卡（三平台一致）。 */
function defaultRouteAddress() {
  try {
    const socket = dgram.createSocket('udp4');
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
 * 退回非链路本地的全部地址（含虚拟网卡），保证二维码/展示永远有兜底、不阻塞配对。
 */
function usableHostEntries(entries) {
  const physical = entries.filter((entry) => !isVirtualInterface(entry.iface) && !isUnreachableLinkLocal(entry.address));
  if (physical.length) return physical;
  return entries.filter((entry) => !isUnreachableLinkLocal(entry.address));
}

/** 纯排序：无线优先、默认路由加权；同分按地址稳定排序（不按网段判断）。 */
function addressScore(address, iface, defaultAddress) {
  const rank = isWirelessInterface(iface) ? 0 : 100;
  return rank + (defaultAddress && address === defaultAddress ? -20 : 0);
}

/** 纯排序便于测试：按“手机最可能连通”的顺序返回去重后的地址（入参应已过滤）。 */
function rankHostAddresses(entries, defaultAddress) {
  return entries
    .slice()
    .sort((x, y) => addressScore(x.address, x.iface, defaultAddress) - addressScore(y.address, y.iface, defaultAddress) || x.address.localeCompare(y.address))
    .map((entry) => entry.address)
    .filter((address, index, all) => all.indexOf(address) === index);
}

function collectEntries() {
  const entries = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const net of list ?? []) {
      if (net.family === 'IPv4' && !net.internal) entries.push({ address: net.address, iface: name });
    }
  }
  return entries;
}

/**
 * 展示用报告：fallback=true 表示只找到虚拟网卡地址（界面要标注“手机可能连不上”）。
 * 任何过滤异常都退回原始候选，绝不因为识别逻辑阻塞配对。
 */
function hostAddressReport() {
  const entries = collectEntries();
  try {
    const usable = usableHostEntries(entries);
    const fallback = entries.length > 0 && usable.every((entry) => isVirtualInterface(entry.iface));
    return { addresses: rankHostAddresses(usable, defaultRouteAddress()), fallback };
  } catch {
    return { addresses: rankHostAddresses(entries), fallback: false };
  }
}

/** 本机非回环 IPv4：确认框要用它提醒「手机连这个地址」，界面也拿它做展示。 */
function hostAddresses() {
  return hostAddressReport().addresses;
}

module.exports = {
  LAN,
  LOOPBACK,
  WILDCARD_HOST,
  LOOPBACK_HOST,
  readMode,
  writeMode,
  readPort,
  writePort,
  resolveBridgeHost,
  hostAddresses,
  hostAddressReport,
  rankHostAddresses,
  usableHostEntries,
};
