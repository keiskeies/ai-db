const { contextBridge, ipcRenderer } = require('electron');

let pendingOpen = null;
const listeners = new Set();
const menuListeners = new Set();
const updateListeners = new Set();
const gatewayListeners = new Set();

ipcRenderer.on('update:event', (_event, payload) => {
  for (const listener of updateListeners) listener(payload);
});

// 网关崩溃恢复事件：fatal = 自动重启已达上限，recovered = 崩溃后已恢复。
ipcRenderer.on('gateway:event', (_event, payload) => {
  for (const listener of gatewayListeners) listener(payload);
});

ipcRenderer.on('open-table', (_event, payload) => {
  pendingOpen = payload;
  for (const listener of listeners) listener(payload);
});

ipcRenderer.on('menu:command', (_event, id) => {
  for (const listener of menuListeners) listener(id);
});

contextBridge.exposeInMainWorld('aidbDesktop', {
  platform: process.platform,
  createTableShortcut: (payload) => ipcRenderer.invoke('create-table-shortcut', payload),
  saveExportedFile: (payload) => ipcRenderer.invoke('save-export-file', payload),
  exportPdf: (payload) => ipcRenderer.invoke('export-pdf', payload),
  // 仅请求主进程打开原生选择器并导入；不提供读取任意路径或私钥内容的 IPC。
  importSshPrivateKey: (ui) => ipcRenderer.invoke('ssh:import-private-key', { ui }),
  // 菜单文案跟随界面语言：渲染层把整棵树下发，主进程只做安装
  setApplicationMenu: (spec) => ipcRenderer.invoke('menu:set', spec),
  onMenuCommand: (callback) => {
    menuListeners.add(callback);
    return () => menuListeners.delete(callback);
  },
  // 更新：渲染层只发命令、收事件，主进程负责网络与安装
  updater: {
    status: () => ipcRenderer.invoke('update:status'),
    check: () => ipcRenderer.invoke('update:check'),
    download: () => ipcRenderer.invoke('update:download'),
    install: () => ipcRenderer.invoke('update:install'),
    openDownload: (url) => ipcRenderer.invoke('update:open-download', url),
    onEvent: (callback) => {
      updateListeners.add(callback);
      return () => updateListeners.delete(callback);
    },
  },
  onOpenTable: (callback) => {
    listeners.add(callback);
    if (pendingOpen) callback(pendingOpen);
    return () => listeners.delete(callback);
  },
  // 局域网访问：渲染层只读写模式与拿地址列表，绑定与重启 Bridge 由主进程执行。
  bridgeLan: {
    get: () => ipcRenderer.invoke('bridge:get-lan'),
    set: (mode) => ipcRenderer.invoke('bridge:set-lan', { mode }),
    // 固定端口（下次启动生效）：null = 恢复默认端口。
    setPort: (port) => ipcRenderer.invoke('bridge:set-port', { port }),
  },
  // 自定义服务器地址（反代/域名映射）：读写持久化配置走主进程，渲染层不直接碰 env 或文件。
  remoteAccess: {
    get: () => ipcRenderer.invoke('remote-access:get'),
    set: (publicUrl) => ipcRenderer.invoke('remote-access:set', { publicUrl }),
    clear: () => ipcRenderer.invoke('remote-access:clear'),
  },
  // 重启 Bridge（公网地址保存/撤销后让新 env 生效）。
  bridgeRestart: () => ipcRenderer.invoke('bridge:restart'),
  // 网关生命周期事件（{type:'fatal'|'recovered', message?}），渲染层据此提示崩溃/恢复。
  onGatewayEvent: (callback) => {
    gatewayListeners.add(callback);
    return () => gatewayListeners.delete(callback);
  },
  // 首屏连接列表缓存：主进程从 userData 读取上一轮启动落盘的脱敏连接列表，
  // 让窗口在 gateway 尚在冷启动时就能先画出骨架与连接列表。
  connectionsCache: {
    read: () => ipcRenderer.invoke('connections:cache:read'),
  },
  // U-0 审批提醒：渲染层把「待审批数量」单向报给主进程（fire-and-forget），
  // 主进程据此决定是否 flashFrame / setBadgeCount。渲染层不感知窗口焦点，焦点以主进程为准。
  approvalAttention: (count) => ipcRenderer.send('agent:approval-attention', { count }),
  // 本机 MCP 一键接入：主进程用 admin 主令牌直建设备、落盘 0600 凭据并返回可复制的客户端配置。
  mcp: {
    enableLocal: (payload) => ipcRenderer.invoke('mcp:enable-local', payload),
    disableLocal: () => ipcRenderer.invoke('mcp:disable-local'),
  },
});
