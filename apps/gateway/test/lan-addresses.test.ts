import assert from 'node:assert/strict';
import { test } from 'node:test';
import { rankLanAddresses, usableLanEntries } from '../src/routes/shared';

// 兼容性底线：
// 1) 虚拟网卡按「接口名特征」识别（三平台），绝不按 IP 段判断；
// 2) 172.16/12 等私有网段可能是企业真实局域网，物理网卡必须保留；
// 3) 过滤后无物理网卡时回退虚拟网卡地址，永不阻塞配对；链路本地地址除外。
test('Windows 命名：vEthernet/WSL/Tailscale 过滤，物理网卡保留', () => {
  const ranked = rankLanAddresses(usableLanEntries([
    { address: '172.31.0.1', iface: 'vEthernet (Default Switch)' },
    { address: '172.31.224.1', iface: 'vEthernet (WSL)' },
    { address: '100.101.102.103', iface: 'Tailscale' },
    { address: '192.168.1.10', iface: '以太网 4' },
    { address: '192.168.31.38', iface: 'WLAN 2' },
    { address: '192.168.31.38', iface: 'WLAN 2' },
  ]));
  assert.deepEqual(ranked, ['192.168.31.38', '192.168.1.10']);
});

test('物理网卡用 172.31.x（企业局域网）必须保留，不按 IP 段误杀', () => {
  const ranked = rankLanAddresses(usableLanEntries([
    { address: '172.31.5.20', iface: '以太网 3' },
    { address: '172.31.6.21', iface: 'WLAN' },
  ]));
  assert.deepEqual(ranked.sort(), ['172.31.5.20', '172.31.6.21'].sort());
  assert.equal(ranked.length, 2);
});

test('macOS/Linux 命名：utun/bridge/vmnet/docker/veth/wg0 过滤，en0 保留', () => {
  const ranked = rankLanAddresses(usableLanEntries([
    { address: '10.8.0.2', iface: 'utun3' },
    { address: '192.168.64.1', iface: 'bridge100' },
    { address: '192.168.1.2', iface: 'vmnet8' },
    { address: '172.17.0.1', iface: 'docker0' },
    { address: '172.18.0.1', iface: 'veth1a2b3c' },
    { address: '10.9.0.2', iface: 'wg0' },
    { address: '192.168.0.9', iface: 'en0' },
  ]));
  assert.deepEqual(ranked, ['192.168.0.9']);
});

test('链路本地 169.254/16 被排除；默认路由地址同级加权靠前', () => {
  const entries = [
    { address: '169.254.17.126', iface: '蓝牙网络连接 2' },
    { address: '192.168.1.10', iface: '以太网 4' },
    { address: '192.168.0.20', iface: '以太网 5' },
  ];
  assert.deepEqual(rankLanAddresses(usableLanEntries(entries), '192.168.0.20'), ['192.168.0.20', '192.168.1.10']);
});

test('只有虚拟网卡时回退返回（不阻塞配对），全链路本地时返回空', () => {
  assert.deepEqual(rankLanAddresses(usableLanEntries([{ address: '172.31.0.1', iface: 'vEthernet (Default Switch)' }])), ['172.31.0.1']);
  assert.deepEqual(rankLanAddresses(usableLanEntries([{ address: '169.254.10.1', iface: '以太网 9' }])), []);
});
