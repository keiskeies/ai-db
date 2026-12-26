// --mcp：以纯 Node 方式跑 stdio MCP Server，不初始化窗口/单实例锁/菜单。
if (process.argv.includes('--mcp')) {
  require('./mcp/server.cjs').run({ allowWrite: process.argv.includes('--allow-write') });
  return; // CommonJS 模块顶层 return 终止本模块，后续 GUI 逻辑不执行
}

const { app, BrowserWindow, dialog, ipcMain, shell, session } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { backupBeforeUpgrade, markVersion } = require('./upgrade.cjs');
const { installMenu, configureAboutPanel } = require('./menu.cjs');
const bridgeLan = require('./bridge-lan.cjs');
const gatewayPort = require('./gateway-port.cjs');
const remoteAccessWizard = require('./remote-access-wizard.cjs');
const updater = require('./updater.cjs');
const sshKeyImport = require('./ssh-key-import.cjs');
const { SshKeyImportError, addPrivateKeyDirectory } = sshKeyImport;
// 本机 MCP 凭据读写：主进程写本机设备凭据（0600），server.cjs 运行时读它。
const mcpCredentials = require('./mcp/credentials.cjs');
// 审批可见性提醒：待审批数 → 任务栏闪烁/徽标数的纯决策（approval-attention.cjs 可单测）。
const { planAttention } = require('./approval-attention.cjs');

let gatewayProcess = null;
let mainWindow = null;
// 网关端口/token 由主进程持有；token 只经现有 preload 的 gateway:event 通道送入渲染层内存，
// 不放进页面 URL、localStorage 或 sessionStorage。窗口重载时由 dom-ready 重新交付。
let gatewayInfo = null;
// 固定端口（AIDB_PORT）被占用时回退随机端口的记录，供 Bridge 状态卡展示；
// null = 未发生回退。不改配置文件、不改协议，只影响本次进程的提示。
let gatewayPortFallback = null;
// 启动互斥：崩溃自动重启与手动重启并发时只跑一轮，避免固定端口冲突时双 spawn。
let gatewayStartup = null;
// 主动退出（before-quit）置位：exit 回调据此区分「用户 quitting」与「意外崩溃」。
let quitting = false;
let restartTimer = null;
let restartDelay = 1000;
let restartTimestamps = [];
const RESTART_WINDOW_MS = 10 * 60_000;
const RESTART_MAX = 5;
const RESTART_DELAY_CAP_MS = 30_000;

/**
 * 开发态窗口会沿用 electron.exe 自身的图标（标题栏、任务栏都是 Electron 的默认图标），
 * 而打包配置里的 icon 只写进 exe / .app 的资源，运行时不会自己加载。
 * 这里给未打包的场景补一个显式路径；打包态交给 exe 资源，不再重复覆盖。
 */
const DEV_ICON = path.join(__dirname, '..', 'build', 'icon.png');
const windowIcon = !app.isPackaged && fs.existsSync(DEV_ICON) ? DEV_ICON : undefined;

// 只放行应用自己展示的 HTTPS 外链。搜索/模型文本里的URL也走这里，不能借此打开任意协议或站点。
const EXTERNAL_HTTPS_HOSTS = new Set([
  'github.com',
  'api.github.com',
  'platform.deepseek.com',
  'console.anthropic.com',
  'platform.openai.com',
  'api.openai.com',
  'api.search.brave.com',
  'app.tavily.com',
  'serper.dev',
  'www.mojeek.com',
]);

function isAllowedExternalUrl(target) {
  try {
    const url = new URL(target);
    return url.protocol === 'https:'
      && !url.username
      && !url.password
      && (!url.port || url.port === '443')
      && EXTERNAL_HTTPS_HOSTS.has(url.hostname.toLowerCase());
  } catch {
    return false;
  }
}

function openAllowedExternalUrl(target) {
  if (!isAllowedExternalUrl(target)) return false;
  try {
    void Promise.resolve(shell.openExternal(target)).catch(() => undefined);
    return true;
  } catch {
    return false;
  }
}

// 主框架只允许留在启动时确定的本地应用 origin（开发态为 Vite origin）。
// 外链仍只经 setWindowOpenHandler 交给系统浏览器，重定向/脚本跳转不能替换整个应用。
function isTrustedAppUrl(target, trustedOrigin) {
  try {
    const url = new URL(target, trustedOrigin);
    return (url.protocol === 'http:' || url.protocol === 'https:')
      && !url.username
      && !url.password
      && url.origin === trustedOrigin;
  } catch {
    return false;
  }
}

function guardMainFrameNavigation(event, target, trustedOrigin) {
  if (isTrustedAppUrl(target, trustedOrigin)) return true;
  event.preventDefault();
  return false;
}

function readOpenTableArg(argv = process.argv) {
  const arg = argv.find((item) => item.startsWith('--open-table='));
  if (!arg) return null;
  try {
    return JSON.parse(Buffer.from(arg.slice('--open-table='.length), 'base64').toString('utf8'));
  } catch {
    return null;
  }
}

// Windows 不实现 POSIX mode。私钥目录/文件必须显式移除继承，只保留当前用户、SYSTEM
// 和 Administrators；随后用 Get-Acl 复核 owner、ACE 集合、继承标志与权限，失败即拒绝导入。
const WINDOWS_ACL_TIMEOUT_MS = 10_000;
const WINDOWS_ACL_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$target = $env:AIDB_SSH_ACL_TARGET
$kind = $env:AIDB_SSH_ACL_KIND
if ([string]::IsNullOrWhiteSpace($target)) { throw 'missing ACL target' }
$identity = [System.Security.Principal.WindowsIdentity]::GetCurrent()
$userSid = $identity.User.Value
$inheritance = [System.Security.AccessControl.InheritanceFlags]::None
if ($kind -eq 'Directory') {
  $security = New-Object System.Security.AccessControl.DirectorySecurity
  $inheritance = [System.Security.AccessControl.InheritanceFlags]::ObjectInherit -bor [System.Security.AccessControl.InheritanceFlags]::ContainerInherit
} elseif ($kind -eq 'File') {
  $security = New-Object System.Security.AccessControl.FileSecurity
} else {
  throw 'invalid ACL kind'
}
$security.SetOwner($identity.User)
$security.SetAccessRuleProtection($true, $false)
$rights = [System.Security.AccessControl.FileSystemRights]::FullControl
foreach ($sid in @($userSid, 'S-1-5-18', 'S-1-5-32-544')) {
  $rule = [System.Security.AccessControl.FileSystemAccessRule]::new([System.Security.Principal.SecurityIdentifier]$sid, $rights, $inheritance, [System.Security.AccessControl.PropagationFlags]::None, [System.Security.AccessControl.AccessControlType]::Allow)
  $security.AddAccessRule($rule)
}
Set-Acl -LiteralPath $target -AclObject $security
$actual = Get-Acl -LiteralPath $target
if (-not $actual.AreAccessRulesProtected) { throw 'ACL inheritance is not blocked' }
$owner = $actual.GetOwner([System.Security.Principal.SecurityIdentifier])
if ($owner.Value -ne $userSid) { throw 'unexpected ACL owner' }
$rules = @($actual.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier]))
$actualSids = @($rules | ForEach-Object { $_.IdentityReference.Value } | Sort-Object)
$expectedSids = @(@($userSid, 'S-1-5-18', 'S-1-5-32-544') | Sort-Object)
if (($actualSids -join '|') -ne ($expectedSids -join '|')) { throw 'unexpected ACL principals' }
foreach ($rule in $rules) {
  if ($rule.IsInherited -or $rule.AccessControlType -ne [System.Security.AccessControl.AccessControlType]::Allow -or $rule.FileSystemRights -ne $rights -or $rule.InheritanceFlags -ne $inheritance -or $rule.PropagationFlags -ne [System.Security.AccessControl.PropagationFlags]::None) { throw 'unexpected ACL rule' }
}
`;

function runWindowsAcl(target, kind) {
  return new Promise((resolve) => {
    let settled = false;
    let outputBytes = 0;
    const systemRoot = process.env.SystemRoot || 'C:\\Windows';
    const executable = path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(ok);
    };
    const countOutput = (chunk) => {
      outputBytes += chunk.length;
      if (outputBytes > 64 * 1024) {
        child.kill();
        finish(false);
      }
    };
    let child;
    try {
      child = spawn(executable, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', WINDOWS_ACL_SCRIPT], {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
          SystemRoot: systemRoot,
          WINDIR: process.env.WINDIR || systemRoot,
          PATH: process.env.PATH,
          AIDB_SSH_ACL_TARGET: target,
          AIDB_SSH_ACL_KIND: kind,
        },
      });
    } catch {
      resolve(false);
      return;
    }
    const timer = setTimeout(() => {
      child.kill();
      finish(false);
    }, WINDOWS_ACL_TIMEOUT_MS);
    child.stdout?.on('data', countOutput);
    child.stderr?.on('data', countOutput);
    child.on('error', () => finish(false));
    child.on('close', (code) => finish(code === 0));
  });
}

async function hardenWindowsPrivateKeyPath(target, kind) {
  if (process.platform !== 'win32') return;
  if (typeof target !== 'string' || !target || !['File', 'Directory'].includes(kind)) {
    throw new SshKeyImportError('SSH_KEY_STORE_FAILED');
  }
  if (!await runWindowsAcl(target, kind)) {
    // 不记录命令输出：其中可能包含本机路径/账户信息；调用方只会看到固定错误码。
    throw new SshKeyImportError('SSH_KEY_ACL_UNAVAILABLE');
  }
}

async function ensurePrivateKeyDirectory(userData) {
  const directory = await sshKeyImport.ensurePrivateKeyDirectory(userData);
  await hardenWindowsPrivateKeyPath(directory, 'Directory');
  return directory;
}

async function hardenExistingPrivateKeys(directory) {
  if (process.platform !== 'win32') return;
  let entries;
  try {
    entries = await fs.promises.readdir(directory, { withFileTypes: true });
  } catch {
    throw new SshKeyImportError('SSH_KEY_STORE_FAILED');
  }
  for (const entry of entries) {
    if (!entry.name.endsWith('.key')) continue;
    const file = path.join(directory, entry.name);
    let info;
    try {
      info = await fs.promises.lstat(file);
    } catch {
      throw new SshKeyImportError('SSH_KEY_STORE_FAILED');
    }
    if (info.isSymbolicLink() || !info.isFile()) {
      throw new SshKeyImportError('SSH_KEY_STORE_FAILED');
    }
    await hardenWindowsPrivateKeyPath(file, 'File');
  }
}

async function importPrivateKeyFile(sourcePath, userData) {
  const directory = await ensurePrivateKeyDirectory(userData);
  await hardenExistingPrivateKeys(directory);
  let imported;
  try {
    imported = await sshKeyImport.importPrivateKeyFile(sourcePath, userData);
    // 目录 ACL 先收紧，新文件继承受限权限；写入完成后再显式验证文件 ACL。
    await hardenWindowsPrivateKeyPath(imported.path, 'File');
    return imported;
  } catch (err) {
    // ACL 工具不可用/超时时不能留下一个权限未确认的私钥副本。
    if (typeof imported?.path === 'string') {
      await fs.promises.unlink(imported.path).catch(() => undefined);
    }
    throw err;
  }
}

// 渲染层生成菜单树后经 IPC 下发；语言变更时重发一次即可整体重建。
ipcMain.handle('menu:set', (event, spec) => {
  if (!isTrustedRenderer(event)) return false;
  try {
    return installMenu(spec);
  } catch (err) {
    console.error('[desktop] install menu failed', err);
    return false;
  }
});

function sshImportDialogText(value, fallback) {
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, 120) : fallback;
}

// IPC 只接受主窗口主 frame 的请求：同进程里的其它 webContents（webview guest / 弹窗 / 意外加载的页面）
// 以及子 iframe 都不允许触发主进程的写操作与设置读写。mainWindow 为空或已销毁时一律拒绝。
function isTrustedRenderer(event) {
  if (!mainWindow || mainWindow.isDestroyed()) return false;
  const contents = mainWindow.webContents;
  if (!contents || event?.sender !== contents) return false;
  // 真实 IPC 事件都带 senderFrame（frame 导航/销毁后可能读到 null，此时一律拒绝，只放行主 frame）。
  // 单测里的 fake event 只有 sender、没有该字段，按 sender 相等判定即可。
  if (!event || !('senderFrame' in event)) return true;
  return Boolean(event.senderFrame && contents.mainFrame && event.senderFrame === contents.mainFrame);
}

function sshKeyImportFailure(err) {
  const code = err instanceof SshKeyImportError ? err.code : 'SSH_KEY_IMPORT_FAILED';
  // 只记错误码：绝不把所选路径、私钥内容或任何密码写进日志。
  console.error('[desktop] SSH private-key import failed:', code);
  return { ok: false, code };
}

// 渲染层只能请求“打开选择器并导入”，不能指定要读取的路径。选择结果只留在主进程。
ipcMain.handle('ssh:import-private-key', async (event, payload) => {
  if (!isTrustedRenderer(event)) {
    return { ok: false, code: 'SSH_KEY_IMPORT_UNAVAILABLE' };
  }
  const ui = payload?.ui;
  let selection;
  try {
    selection = await dialog.showOpenDialog(mainWindow, {
      title: sshImportDialogText(ui?.title, 'Import SSH private key'),
      buttonLabel: sshImportDialogText(ui?.buttonLabel, 'Import'),
      defaultPath: path.join(app.getPath('home'), '.ssh'),
      properties: ['openFile'],
      filters: [
        { name: sshImportDialogText(ui?.privateKeys, 'SSH private keys'), extensions: ['pem', 'key', 'ppk'] },
        { name: sshImportDialogText(ui?.allFiles, 'All files'), extensions: ['*'] },
      ],
    });
  } catch {
    console.error('[desktop] SSH private-key picker failed');
    return { ok: false, code: 'SSH_KEY_DIALOG_FAILED' };
  }
  if (selection.canceled || !Array.isArray(selection.filePaths) || !selection.filePaths[0]) {
    return { canceled: true };
  }
  try {
    const imported = await importPrivateKeyFile(selection.filePaths[0], app.getPath('userData'));
    return { ok: true, ...imported };
  } catch (err) {
    return sshKeyImportFailure(err);
  }
});

// Bridge 的监听范围：读取当前模式 / 切换模式。改绑定必须重启 Bridge，且它会放开本机网络，
// 所以只接受主窗口的请求，并且只在界面确认后执行。
ipcMain.handle('bridge:get-lan', async (event) => {
  if (!isTrustedRenderer(event)) {
    return { ok: false, code: 'BRIDGE_LAN_UNAVAILABLE' };
  }
  const lan = bridgeLan.resolveBridgeHost(app.getPath('userData'), process.env.AIDB_HOST);
  // env 指定的地址由部署方负责，而且可能是个外部域名：主进程不该为它发探测请求。
  // 自己拉起的 Bridge 只会是回环或通配，用回环探活即可。换绑定期间（含 spawn 后尚未 listen
  // 的几百毫秒）不报地址，否则界面会把一个还连不上的 0.0.0.0 当成已开放，用户照扫码必然失败。
  const port = gatewayInfo?.port ?? null;
  const up = lan.managed ? await bridgeListening(port) : true;
  const addressReport = up ? bridgeLan.hostAddressReport() : { addresses: [], fallback: false };
  return {
    ok: true,
    up,
    mode: lan.mode,
    managed: lan.managed,
    host: up ? lan.host : null,
    port,
    addresses: addressReport.addresses,
    // true = 只找到虚拟网卡地址（WSL/Hyper-V 等），界面要提示手机可能连不上。
    addressFallback: addressReport.fallback,
    // 固定端口被占回退随机的记录（{requested, port}），状态卡据此提示。
    portFallback: gatewayPortFallback,
    // 端口来源：界面展示「设置的端口 / 默认端口 / env 只读」需要区分这三者。
    settingsPort: lan.port,
    defaultPort: gatewayPort.DEFAULT_BRIDGE_PORT,
    envPort: gatewayPort.normalizePort(process.env.AIDB_PORT),
    // AIDB_PORT 只要表过态（含 =0 的随机端口）端口设置就是只读，否则改了也不生效。
    envPortManaged: gatewayPort.isEnvPortOwned(process.env.AIDB_PORT),
  };
});

ipcMain.handle('bridge:set-lan', async (event, payload) => {
  if (!isTrustedRenderer(event)) {
    return { ok: false, code: 'BRIDGE_LAN_UNAVAILABLE' };
  }
  const mode = payload?.mode === bridgeLan.LAN ? bridgeLan.LAN : bridgeLan.LOOPBACK;
  const userData = app.getPath('userData');
  const current = bridgeLan.resolveBridgeHost(userData, process.env.AIDB_HOST);
  if (!current.managed) return { ok: false, code: 'BRIDGE_LAN_MANAGED_BY_ENV' };
  if (current.mode === mode) {
    const sameReport = bridgeLan.hostAddressReport();
    return {
      ok: true,
      mode,
      managed: current.managed,
      host: current.host,
      up: true,
      port: gatewayInfo?.port ?? null,
      addresses: sameReport.addresses,
      addressFallback: sameReport.fallback,
      portFallback: gatewayPortFallback,
    };
  }
  const previous = gatewayInfo;
  try {
    bridgeLan.writeMode(userData, mode);
  } catch {
    return { ok: false, code: 'BRIDGE_LAN_PERSIST_FAILED' };
  }
  try {
    await restartGatewayForBinding(previous);
  } catch (err) {
    // 重启失败不能留下「界面显示已开放、实际没监听」的状态：写回原模式再拉一次。
    console.error('[desktop] bridge binding restart failed', err?.code ?? err);
    bridgeLan.writeMode(userData, current.mode);
    try {
      await restartGatewayForBinding(gatewayInfo);
    } catch {
      /* 两轮都失败：交给既有的崩溃恢复与启动失败对话框处理。 */
    }
    return { ok: false, code: 'BRIDGE_LAN_RESTART_FAILED' };
  }
  // host/port 一起回给界面：监听地址只能由主进程定，界面自己猜会出现「说开着、地址还是回环」。
  // up 恒为 true：能走到这里说明 restart 已探活通过，不带上它界面会一直停在「重启中」。
  const next = bridgeLan.resolveBridgeHost(userData, process.env.AIDB_HOST);
  const nextReport = bridgeLan.hostAddressReport();
  return {
    ok: true,
    mode: next.mode,
    managed: next.managed,
    host: next.host,
    up: true,
    port: gatewayInfo?.port ?? null,
    addresses: nextReport.addresses,
    addressFallback: nextReport.fallback,
    portFallback: gatewayPortFallback,
  };
});

// 固定端口：写进 bridge-lan.json，下次拉起 Bridge 时由端口解析器读取。
// 只保存、不原地重启 —— 应用页面本身就由 Bridge 提供，换端口等于换掉当前窗口的
// origin（origin 守卫会拦掉同源请求），所以端口变更统一按「下次启动生效」处理。
ipcMain.handle('bridge:set-port', async (event, payload) => {
  if (!isTrustedRenderer(event)) {
    return { ok: false, code: 'BRIDGE_PORT_UNAVAILABLE' };
  }
  if (gatewayPort.isExplicitZero(process.env.AIDB_PORT) || gatewayPort.normalizePort(process.env.AIDB_PORT)) {
    return { ok: false, code: 'BRIDGE_PORT_MANAGED_BY_ENV' };
  }
  // null = 恢复默认固定端口；其余必须是注册端口以上，避免抢占 1024 以下的系统端口。
  const raw = payload?.port;
  const next = raw === null || raw === '' ? null : gatewayPort.normalizePort(raw);
  if (raw !== null && raw !== '' && (next === null || next < 1024)) {
    return { ok: false, code: 'BRIDGE_PORT_INVALID' };
  }
  const userData = app.getPath('userData');
  if (bridgeLan.readPort(userData) === next) {
    return { ok: true, settingsPort: next, port: gatewayInfo?.port ?? null, defaultPort: gatewayPort.DEFAULT_BRIDGE_PORT, envPort: null };
  }
  try {
    bridgeLan.writePort(userData, next);
  } catch {
    return { ok: false, code: 'BRIDGE_PORT_PERSIST_FAILED' };
  }
  return { ok: true, settingsPort: next, port: gatewayInfo?.port ?? null, defaultPort: gatewayPort.DEFAULT_BRIDGE_PORT, envPort: null };
});

// 自定义服务器地址（反代/域名映射）：读当前配置（env 优先）、写配置、清空撤销。
// 只做格式/策略校验，不试连——用户的反代链路可能从本机测不通，试连失败不应阻断保存。
// 写入/重启必须由主窗口发起——改地址等于改变配对二维码指向的地址，不能让任意子窗口改。
ipcMain.handle('remote-access:get', async (event) => {
  if (!isTrustedRenderer(event)) {
    return { ok: false, code: 'REMOTE_ACCESS_UNAVAILABLE' };
  }
  const { publicUrl, persisted, env } = remoteAccessWizard.readWizardConfig(app.getPath('userData'), process.env.AIDB_PUBLIC_URL);
  return { ok: true, publicUrl, persisted, env };
});

ipcMain.handle('remote-access:set', async (event, payload) => {
  if (!isTrustedRenderer(event)) {
    return { ok: false, code: 'REMOTE_ACCESS_UNAVAILABLE' };
  }
  const value = String(payload?.publicUrl ?? '').trim();
  if (value && value.length > remoteAccessWizard.MAX_URL_LENGTH) {
    return { ok: false, code: 'REMOTE_ACCESS_URL_TOO_LONG' };
  }
  if (value) {
    // 复刻网关 publicUrlOf 的校验（含非 TLS 公网拒绝）：写盘会让网关下次启动失败。
    const pattern = remoteAccessWizard.validatePublicUrlPattern(value);
    if (!pattern.ok) {
      return { ok: false, code: pattern.code, message: pattern.message };
    }
  }
  try {
    if (value) remoteAccessWizard.writeWizardConfig(app.getPath('userData'), value);
    else remoteAccessWizard.clearWizardConfig(app.getPath('userData'));
  } catch (err) {
    return { ok: false, code: 'REMOTE_ACCESS_PERSIST_FAILED' };
  }
  const { publicUrl } = remoteAccessWizard.readWizardConfig(app.getPath('userData'), process.env.AIDB_PUBLIC_URL);
  return { ok: true, publicUrl };
});

ipcMain.handle('remote-access:clear', async (event) => {
  if (!isTrustedRenderer(event)) {
    return { ok: false, code: 'REMOTE_ACCESS_UNAVAILABLE' };
  }
  remoteAccessWizard.clearWizardConfig(app.getPath('userData'));
  return { ok: true };
});

// 重启 Bridge（自定义地址保存/撤销后让新 env 生效）：端口与令牌沿用，代价是正在跑的 Agent 回合中断。
ipcMain.handle('bridge:restart', async (event) => {
  if (!isTrustedRenderer(event)) {
    return { ok: false, code: 'BRIDGE_RESTART_UNAVAILABLE' };
  }
  try {
    await restartGatewayForBinding(gatewayInfo);
    return { ok: true, port: gatewayInfo?.port ?? null };
  } catch (err) {
    return { ok: false, code: 'BRIDGE_RESTART_FAILED', message: err?.message ?? String(err) };
  }
});

// 本机 MCP 客户端配置（run-as-node 形态，见 src/lib/mcpLocal.ts 与 R5）：
// 打包态 entryPath 指到 asar 外的 resources/electron/mcp/serve-entry.cjs（extraFiles 产物），
// dev 态没有 resources 目录，回落仓库内真实路径，让 ELECTRON_RUN_AS_NODE 拉起的纯 Node 能加载。
function resolveMcpEntryPath() {
  return app.isPackaged
    ? path.join(process.resourcesPath, 'electron', 'mcp', 'serve-entry.cjs')
    : path.join(__dirname, 'mcp', 'serve-entry.cjs');
}

// 本机 MCP 一键接入：主进程用自身 admin 主令牌直建设备、落盘凭据、返回客户端配置。
// 重新生成时先吊销旧 MCP 设备，避免设备堆积。凭据写入走 credentials.cjs 的 0600 原子写。
ipcMain.handle('mcp:enable-local', async (event, payload) => {
  if (!isTrustedRenderer(event)) {
    return { ok: false, code: 'MCP_UNAVAILABLE' };
  }
  if (!gatewayInfo) return { ok: false, code: 'MCP_BRIDGE_NOT_READY' };
  const allowWrite = payload?.allowWrite === true;
  const userData = app.getPath('userData');
  // 重新生成：先吊销旧 MCP 设备（若存在）。吊销失败不阻断建新的。
  try {
    const old = mcpCredentials.readCredentials(userData);
    if (old.deviceId) {
      await fetch(`http://127.0.0.1:${gatewayInfo.port}/api/devices/${encodeURIComponent(old.deviceId)}`, {
        method: 'DELETE',
        headers: { authorization: `Bearer ${gatewayInfo.token}` },
      }).catch(() => {});
    }
  } catch { /* 无旧凭据，忽略 */ }
  let response;
  try {
    response = await fetch(`http://127.0.0.1:${gatewayInfo.port}/api/devices/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${gatewayInfo.token}` },
      body: JSON.stringify({ allowWrite }),
    });
  } catch {
    // 网关在 gatewayInfo 检查之后掉线：回报错误码，别让渲染层收到裸的 IPC 异常。
    return { ok: false, code: 'MCP_BRIDGE_NOT_READY' };
  }
  const body = await response.json().catch(() => ({}));
  if (!response.ok || !body?.token) return { ok: false, code: body?.error?.code ?? 'MCP_CREATE_FAILED' };
  const scope = body.device?.scope ?? 'mcp:readonly';
  mcpCredentials.writeCredentials(
    { url: `http://127.0.0.1:${gatewayInfo.port}`, token: body.token, deviceId: body.device?.id ?? '', pairedAt: new Date().toISOString(), scope },
    userData,
  );
  // run-as-node：command 用 process.execPath（打包态即真实 exe），args 指到 serve-entry.cjs，
  // 写模式追加 --allow-write；ELECTRON_RUN_AS_NODE=1 让 exe 以纯 Node 运行入口。
  const entryPath = resolveMcpEntryPath();
  const args = allowWrite ? [entryPath, '--allow-write'] : [entryPath];
  const configJson = JSON.stringify(
    { mcpServers: { aidb: { command: process.execPath, args, env: { ELECTRON_RUN_AS_NODE: '1' } } } },
    null,
    2,
  );
  return { ok: true, scope, deviceId: body.device?.id ?? '', command: process.execPath, args, env: { ELECTRON_RUN_AS_NODE: '1' }, configJson };
});

ipcMain.handle('mcp:disable-local', async (event) => {
  if (!isTrustedRenderer(event)) return { ok: false };
  let old;
  try {
    old = mcpCredentials.readCredentials(app.getPath('userData'));
  } catch {
    return { ok: true }; // 本来就没有本机凭据
  }
  if (!gatewayInfo) return { ok: false, code: 'MCP_BRIDGE_NOT_READY' };
  // 吊销失败必须照实回报：静默成功会让界面清空配置，而设备与凭据其实还活着。
  try {
    if (old.deviceId) {
      const response = await fetch(`http://127.0.0.1:${gatewayInfo.port}/api/devices/${encodeURIComponent(old.deviceId)}`, {
        method: 'DELETE',
        headers: { authorization: `Bearer ${gatewayInfo.token}` },
      });
      if (!response.ok && response.status !== 404) return { ok: false, code: 'MCP_REVOKE_FAILED' };
    }
  } catch {
    return { ok: false, code: 'MCP_REVOKE_FAILED' };
  }
  mcpCredentials.clearCredentials(app.getPath('userData'));
  return { ok: true };
});

// 更新：检查 / 下载 / 安装都由主进程执行，进度通过 update:event 推给渲染层。
// 通道判定（能不能自动装）在 updater.cjs 里按平台决定，渲染层只显示结果。
ipcMain.handle('update:status', (event) => {
  if (!isTrustedRenderer(event)) {
    return { mode: 'manual', reason: 'fallback', currentVersion: '', platform: process.platform, arch: process.arch };
  }
  return updater.status();
});
ipcMain.handle('update:check', (event) => {
  if (!isTrustedRenderer(event)) {
    return { status: 'error', code: 'unauthorized', detail: 'IPC request rejected: untrusted sender', mode: 'manual', reason: 'fallback', currentVersion: '' };
  }
  return updater.check();
});
ipcMain.handle('update:download', (event) => (isTrustedRenderer(event) ? updater.download() : { ok: false, code: 'unauthorized' }));
ipcMain.handle('update:install', (event) => (isTrustedRenderer(event) ? updater.install() : { ok: false, code: 'unauthorized' }));
ipcMain.handle('update:open-download', (event, url) => (isTrustedRenderer(event) ? updater.openDownload(url) : { ok: false }));
updater.onEvent((event) => {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('update:event', event);
});

ipcMain.handle('create-table-shortcut', async (event, payload) => {
  if (!isTrustedRenderer(event)) return { ok: false, error: 'UNAUTHORIZED_IPC_SENDER' };
  const errors = payload?.ui?.errors ?? {};
  if (process.platform !== 'win32') return { ok: false, error: errors.shortcutWindows ?? '仅 Windows 支持 .lnk 快捷方式' };
  const connectionId = String(payload?.connectionId ?? '');
  const table = String(payload?.table ?? '');
  if (!connectionId || !table) return { ok: false, error: errors.shortcutArgs ?? '缺少连接或表名' };
  const safeName = String(payload?.name || table).replace(/[\/:*?"<>|]+/g, '_').slice(0, 60) || 'AiDB';
  const file = path.join(app.getPath('desktop'), `${safeName}.lnk`);
  const args = `--open-table=${Buffer.from(JSON.stringify({ connectionId, table, database: payload?.database })).toString('base64')}`;
  try {
    const ok = shell.writeShortcutLink(file, fs.existsSync(file) ? 'update' : 'create', {
      target: process.execPath,
      args,
      description: `AiDB Studio · ${table}`,
      icon: process.execPath,
      iconIndex: 0,
    });
    return ok ? { ok: true, path: file } : { ok: false, error: errors.shortcutWrite ?? '写入快捷方式失败' };
  } catch (err) {
    return { ok: false, error: String(err?.message ?? err) };
  }
});

const EXPORT_FILTERS = {
  png: { name: 'PNG 图片', extensions: ['png'] },
  svg: { name: 'SVG 矢量图', extensions: ['svg'] },
  csv: { name: 'CSV 文件', extensions: ['csv'] },
  sql: { name: 'SQL 脚本', extensions: ['sql'] },
  json: { name: 'JSON 文件', extensions: ['json'] },
  xml: { name: 'XML 文件', extensions: ['xml'] },
  xlsx: { name: 'Excel 工作簿', extensions: ['xlsx'] },
  pptx: { name: 'PowerPoint 演示文稿', extensions: ['pptx'] },
  md: { name: 'Markdown 文档', extensions: ['md'] },
};

// 数据导出由网关直接写进 userData/exports，Skill Worker 产物在 userData/skill-runs；
// 桌面端在这里补系统「另存为」：只允许搬运这两个目录内的文件，用户取消时原文件保留。
ipcMain.handle('save-export-file', async (event, payload) => {
  if (!isTrustedRenderer(event)) return { ok: false, error: 'UNAUTHORIZED_IPC_SENDER' };
  const ui = payload?.ui ?? {};
  const errors = ui.errors ?? {};
  const labels = ui.filters ?? {};
  const allFiles = ui.allFiles ?? '所有文件';
  const source = path.resolve(String(payload?.sourcePath ?? ''));
  const userData = app.getPath('userData');
  const inside = (root) => {
    const rel = path.relative(root, source);
    return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
  };
  if (!inside(path.join(userData, 'exports')) && !inside(path.join(userData, 'skill-runs'))) {
    return { ok: false, error: errors.outside ?? '只允许保存导出目录或 Skill 产物目录中的文件' };
  }
  try {
    await fs.promises.access(source, fs.constants.R_OK);
  } catch {
    return { ok: false, error: errors.missing ?? '导出文件不存在，请重试' };
  }
  const name = path.basename(source);
  const kind = path.extname(name).slice(1).toLowerCase();
  const base = EXPORT_FILTERS[kind];
  const filter = base ? { ...base, name: labels[kind] ?? base.name } : undefined;
  const options = {
    title: ui.saveTitle ?? '保存导出文件',
    buttonLabel: ui.save ?? '保存',
    defaultPath: path.join(app.getPath('downloads'), name),
    filters: filter ? [filter, { name: allFiles, extensions: ['*'] }] : [{ name: allFiles, extensions: ['*'] }],
  };
  const result = mainWindow ? await dialog.showSaveDialog(mainWindow, options) : await dialog.showSaveDialog(options);
  if (result.canceled || !result.filePath) return { ok: false, canceled: true };
  if (path.resolve(result.filePath) === source) return { ok: true, path: result.filePath };
  try {
    await fs.promises.copyFile(source, result.filePath);
    return { ok: true, path: result.filePath };
  } catch (err) {
    return { ok: false, error: String(err?.message ?? err) };
  }
});

// 回答导出 PDF：主进程渲染 HTML 后打印为 PDF，避免新窗口被 windowOpenHandler 拦截。
// 隐藏窗口渲染不受用户控制，loadURL/printToPDF 任一环节挂起都会让 IPC 永久 pending，
// 因此整体限时 60s，到期销毁窗口并 reject；HTML 超过 5MB 直接拒绝，避免 data URL 撑爆渲染进程。
const PDF_HTML_MAX_BYTES = 5 * 1024 * 1024;
const PDF_TIMEOUT_MS = 60_000;
ipcMain.handle('export-pdf', async (event, payload) => {
  if (!isTrustedRenderer(event)) return { ok: false, error: 'UNAUTHORIZED_IPC_SENDER' };
  const ui = payload?.ui ?? {};
  const errors = ui.errors ?? {};
  const labels = ui.filters ?? {};
  const html = String(payload?.html ?? '');
  if (!html) return { ok: false, error: errors.emptyPdf ?? '导出内容为空' };
  if (Buffer.byteLength(html, 'utf8') > PDF_HTML_MAX_BYTES) {
    return { ok: false, error: errors.pdfTooLarge ?? '导出内容过大（上限 5MB），请精简后重试' };
  }
  const safeName = String(payload?.name ?? 'aidb-answer.pdf').replace(/[^\w.\-一-鿿]+/g, '_');
  const options = {
    title: ui.pdfTitle ?? '导出 PDF',
    buttonLabel: ui.save ?? '保存',
    defaultPath: path.join(app.getPath('downloads'), safeName),
    filters: [{ name: labels.pdf ?? 'PDF 文档', extensions: ['pdf'] }],
  };
  const result = mainWindow ? await dialog.showSaveDialog(mainWindow, options) : await dialog.showSaveDialog(options);
  if (result.canceled || !result.filePath) return { ok: false, canceled: true };
  const win = new BrowserWindow({ show: false, webPreferences: { sandbox: true } });
  let timer;
  try {
    const timeout = new Promise((_resolve, reject) => {
      timer = setTimeout(() => {
        // 到期先销毁窗口：挂起的 loadURL/printToPDF 会随渲染进程终止而 settle，
        // Promise.race 已订阅两条分支，迟到的 rejection 不会变成 unhandledRejection。
        if (!win.isDestroyed()) win.destroy();
        reject(new Error(errors.pdfTimeout ?? '导出 PDF 超时（60 秒），请重试'));
      }, PDF_TIMEOUT_MS);
    });
    const render = (async () => {
      await win.loadURL(`data:text/html;base64,${Buffer.from(html, 'utf8').toString('base64')}`);
      return win.webContents.printToPDF({ printBackground: true, pageSize: 'A4' });
    })();
    const pdf = await Promise.race([timeout, render]);
    await fs.promises.writeFile(result.filePath, pdf);
    return { ok: true, path: result.filePath };
  } catch (err) {
    return { ok: false, error: String(err?.message ?? err) };
  } finally {
    clearTimeout(timer);
    if (!win.isDestroyed()) win.destroy();
  }
});

// 首屏连接列表缓存：主进程从 userData 读取上一轮启动由 gateway 落盘的脱敏连接列表。
// 渲染层在 gateway 尚未就绪时即可先画出骨架与连接列表；缓存不含主机/账号/密钥。
ipcMain.handle('connections:cache:read', (event) => {
  if (!isTrustedRenderer(event)) return { connections: [] };
  try {
    const raw = fs.readFileSync(path.join(app.getPath('userData'), 'connections-cache.json'), 'utf8');
    const parsed = JSON.parse(raw);
    const connections = Array.isArray(parsed?.connections) ? parsed.connections : [];
    return { connections };
  } catch {
    return { connections: [] };
  }
});

// 审批可见性（docs/36 §6.6）：渲染层审批队列长度变化时上报；主进程决定是否闪烁
// 任务栏与设置徽标数。窗口聚焦且未最小化视为「用户在场」，不打扰。
ipcMain.on('agent:approval-attention', (event, payload) => {
  if (!isTrustedRenderer(event)) return;
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const raw = Number((payload && payload.count) ?? 0);
  const focused = mainWindow.isFocused() && !mainWindow.isMinimized();
  const plan = planAttention({ pendingCount: raw, focused });
  mainWindow.flashFrame(plan.flash);
  // Windows 上 setBadgeCount 返回 false（平台无此 API）属自然退化；macOS/Linux 生效。
  app.setBadgeCount(plan.badgeCount);
});

// 图表 PNG、ERD SVG、审计 CSV 这类导出在桌面端一律走原生「另存为」。Electron 不挂
// 这个处理器时也会弹框，但没有类型过滤器，用户存出来的文件可能丢扩展名。
function registerExportDialogs() {
  session.defaultSession.on('will-download', (_event, item) => {
    const filename = item.getFilename() || 'export';
    const filter = EXPORT_FILTERS[filename.split('.').pop().toLowerCase()];
    item.setSaveDialogOptions({
      defaultPath: filename,
      buttonLabel: '保存',
      ...(filter ? { filters: [filter, { name: '所有文件', extensions: ['*'] }] } : {}),
    });
  });
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      server.close(() => resolve(port));
    });
  });
}

function waitForBridgeReady(port, token, timeoutMs = 25000) {
  if (!Number.isInteger(port) || port < 1 || port > 65535
    || typeof token !== 'string' || !token
    || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return Promise.reject(new Error('Bridge readiness credentials are invalid'));
  }
  const url = `http://127.0.0.1:${port}/api/health/ready`;
  const started = Date.now();
  return new Promise((resolve, reject) => {
    let settled = false;
    let retryTimer = null;
    let request = null;
    const clearDeadline = () => clearTimeout(deadline);
    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearDeadline();
      if (retryTimer) clearTimeout(retryTimer);
      if (request && !request.destroyed) request.destroy();
      if (error) reject(error);
      else resolve();
    };
    // 总时限同时覆盖重试间隔和单次请求；错误不携带 URL、响应或 token。
    const deadline = setTimeout(() => {
      finish(new Error('Bridge did not become authenticated ready'));
    }, timeoutMs);
    const retry = () => {
      if (settled || retryTimer) return;
      const remaining = timeoutMs - (Date.now() - started);
      if (remaining <= 0) return finish(new Error('Bridge did not become authenticated ready'));
      retryTimer = setTimeout(() => {
        retryTimer = null;
        attempt();
      }, Math.min(250, remaining));
    };
    const attempt = () => {
      if (settled) return;
      const remaining = timeoutMs - (Date.now() - started);
      if (remaining <= 0) return finish(new Error('Bridge did not become authenticated ready'));
      let currentRequest;
      try {
        currentRequest = http.get(url, {
          agent: false,
          headers: {
            accept: 'application/json',
            authorization: `Bearer ${token}`,
            'cache-control': 'no-store',
          },
        }, (res) => {
          res.on('error', retry);
          res.on('aborted', retry);
          // /api/health 是公开 liveness；只有带本地凭据的 readiness 2xx 才算就绪。
          // 还必须校验响应体：端口被别的服务占用时，任意 200 不能冒充我们的 Bridge，
          // 否则固定端口冲突会被误判为启动成功（回退逻辑也就永远不触发）。
          let body = '';
          res.setEncoding('utf8');
          res.on('data', (chunk) => {
            if (body.length < 4096) body += chunk;
          });
          res.on('end', () => {
            if (res.statusCode !== 200) {
              retry();
              return;
            }
            try {
              const payload = JSON.parse(body);
              if (payload && payload.ok === true) finish();
              else retry();
            } catch {
              retry();
            }
          });
        });
      } catch {
        finish(new Error('Bridge did not become authenticated ready'));
        return;
      }
      request = currentRequest;
      currentRequest.on('error', retry);
      currentRequest.setTimeout(Math.min(1200, remaining), () => {
        currentRequest.destroy();
        retry();
      });
    };
    attempt();
  });
}

// spawnSync 探测 node 会阻塞主进程（Windows 上 where/which 可能数百毫秒，node -v 挂起直接冻住 UI），
// 改异步 spawn + 5s 看门狗：探测失败/超时一律返回空串，交给下一个候选。
function captureCommand(command, args, timeoutMs = 5000) {
  return new Promise((resolve) => {
    let stdout = '';
    let settled = false;
    const child = spawn(command, args, { windowsHide: true });
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => {
      child.kill();
      finish('');
    }, timeoutMs);
    child.stdout?.on('data', (chunk) => {
      stdout += chunk;
    });
    child.on('error', () => finish(''));
    child.on('close', () => finish(stdout));
  });
}

// 一次应用运行期间 node 版本不会变，但每次拉起 Bridge 都要重新问一遍：崩溃恢复与换绑定
// 重启会把 where + node -v 两次子进程再走一遍（Windows 上近 1s）。缓存查找结果，重启只做真正的工作。
let systemNodeLookup = null;
function findSystemNode() {
  systemNodeLookup = systemNodeLookup ?? locateSystemNode().catch(() => undefined);
  return systemNodeLookup;
}

async function locateSystemNode() {
  const configured = process.env.AIDB_NODE_BIN;
  const candidates = [];
  if (configured) candidates.push(configured);
  const where = await captureCommand(process.platform === 'win32' ? 'where' : 'which', ['node']);
  for (const line of String(where).split(/\r?\n/)) if (line.trim()) candidates.push(line.trim());
  for (const candidate of candidates) {
    try {
      if (!fs.existsSync(candidate)) continue;
      const version = (await captureCommand(candidate, ['-v'])).trim();
      const [major, minor] = version.replace(/^v/, '').split('.').map(Number);
      // node:sqlite 从 22.13 / 23.4 起才不需要 --experimental-sqlite；更早的 22.x 会让 Bridge 启动失败。
      const sqliteReady = major >= 24 || (major === 22 && minor >= 13) || (major === 23 && minor >= 4);
      if (sqliteReady) return candidate;
    } catch {
      /* try next candidate */
    }
  }
  return undefined;
}

function gatewayAlive() {
  return Boolean(gatewayProcess && gatewayProcess.exitCode === null && !gatewayProcess.killed);
}

function notifyGatewayFatal(message) {
  console.error('[desktop] gateway fatal:', message);
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('gateway:event', { type: 'fatal', message });
  } else {
    // macOS 可能所有窗口都关了：没有渲染层可通知时用系统对话框兜底。
    dialog.showErrorBox('AiDB Studio', message);
  }
}

function sendSessionToken(token) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.webContents.send('gateway:event', { type: 'token', token });
}

function scheduleGatewayRestart() {
  if (quitting || restartTimer) return;
  const now = Date.now();
  restartTimestamps = restartTimestamps.filter((t) => now - t < RESTART_WINDOW_MS);
  if (restartTimestamps.length >= RESTART_MAX) {
    notifyGatewayFatal('本地服务（Bridge）反复崩溃，已达自动重启上限（10 分钟内 5 次）。请重启应用；若仍失败请检查数据目录权限或反馈日志。');
    return;
  }
  const delay = restartDelay;
  restartDelay = Math.min(restartDelay * 2, RESTART_DELAY_CAP_MS);
  console.log(`[desktop] gateway will restart in ${delay}ms`);
  restartTimer = setTimeout(() => {
    restartTimer = null;
    void attemptGatewayRestart();
  }, delay);
}

async function attemptGatewayRestart() {
  if (quitting) return;
  restartTimestamps.push(Date.now());
  try {
    const info = await startEmbeddedGateway();
    sendSessionToken(info.token);
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('gateway:event', { type: 'recovered' });
  } catch (err) {
    console.error('[desktop] gateway restart failed', err);
    // 健康检查失败时 startEmbeddedGateway 已杀掉半死进程，继续按退避节奏重试。
    scheduleGatewayRestart();
  }
}

/** 杀掉当前 Bridge 并等它真正退出：没退出就端口仍被占用，重绑必然 EADDRINUSE。 */
function stopGatewayProcess(child, timeoutMs = 3000) {
  return new Promise((resolve) => {
    if (!child || child.exitCode !== null || child.killed) return resolve();
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      done();
    }, timeoutMs);
    child.once('exit', done);
    child.kill();
  });
}

function isPortFree(port) {
  return new Promise((resolve) => {
    const probe = net.createServer();
    probe.unref();
    probe.once('error', () => resolve(false));
    probe.listen(port, bridgeLan.LOOPBACK_HOST, () => {
      probe.close(() => resolve(true));
    });
  });
}

/**
 * 本机 Bridge 是否已在回答请求。不能拿占端口当探活：那样会抢走一个连接位，正在跑的查询可能被误伤。
 * /api/health 免鉴权，用它做一次 1s 内的短探，只回答「现在能不能连」。
 * 通配绑定在回环上同样可连，所以固定探 127.0.0.1。
 */
function bridgeListening(port) {
  if (!Number.isInteger(port) || port < 1) return Promise.resolve(false);
  return new Promise((resolve) => {
    const req = http.get({ host: bridgeLan.LOOPBACK_HOST, port, path: '/api/health', timeout: 1000 }, (res) => {
      res.resume();
      resolve(true);
    });
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
    req.on('error', () => resolve(false));
  });
}

async function waitForPortRelease(port, attempts = 20) {
  for (let i = 0; i < attempts; i += 1) {
    if (await isPortFree(port)) return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return false;
}

/**
 * 换绑定范围只能重启 Bridge：监听地址是 spawn 时定死的。
 * 端口与令牌沿用上一次，窗口 origin 与同源请求不受影响；代价是当前正在跑的
 * Agent 回合会被打断（与崩溃恢复同一种打断），所以界面要先征得同意。
 */
async function restartGatewayForBinding(previous) {
  if (previous && Number.isInteger(previous.port) && previous.port > 0) {
    const child = gatewayProcess;
    gatewayProcess = null;
    gatewayInfo = null;
    await stopGatewayProcess(child);
    if (!(await waitForPortRelease(previous.port))) {
      throw Object.assign(new Error(`端口 ${previous.port} 未能释放`), { code: 'PORT_NOT_RELEASED' });
    }
    return startEmbeddedGateway({ port: previous.port, token: previous.token });
  }
  return startEmbeddedGateway();
}

async function startEmbeddedGateway(keep = {}) {
  if (gatewayStartup) return gatewayStartup;
  gatewayStartup = startEmbeddedGatewayInner(keep).finally(() => {
    gatewayStartup = null;
  });
  return gatewayStartup;
}

async function startEmbeddedGatewayInner(keep = {}) {
  // macOS 关窗不退出应用，再激活时旧网关往往还活着：复用当前进程（端口/token 不变），
  // 杜绝重复 spawn 造成的孤儿进程。健康检查不过才杀掉重建。
  if (gatewayAlive() && gatewayInfo) {
    try {
      await waitForBridgeReady(gatewayInfo.port, gatewayInfo.token);
      return gatewayInfo;
    } catch {
      const stale = gatewayProcess;
      gatewayProcess = null;
      gatewayInfo = null;
      stale.kill();
    }
  }
  const userData = app.getPath('userData');
  // 局域网开关决定 Bridge 绑到回环还是所有网卡；env 显式给了 AIDB_HOST 时以 env 为准。
  const lan = bridgeLan.resolveBridgeHost(userData, process.env.AIDB_HOST);
  // 端口优先级：进程内重启沿用 keep（绑定切换/网关重启）→ 外部固定端口 AIDB_PORT
  // （1..65535，反向代理要稳定上游）→ 界面设置的固定端口 → 默认固定端口 28787。
  // 默认固定端口让手机配对地址与反代上游都不会每次启动变化。
  const resolved = gatewayPort.resolveGatewayPort(keep.port, process.env.AIDB_PORT, lan.port);
  let port = resolved.port ?? (await getFreePort());
  const token = typeof keep.token === 'string' && keep.token ? keep.token : crypto.randomBytes(24).toString('hex');
  const gatewayEntry = app.isPackaged
    ? path.join(process.resourcesPath, 'gateway', 'index.js')
    : path.join(__dirname, '..', '..', 'gateway', 'dist', 'index.js');
  const staticDir = app.isPackaged ? path.join(process.resourcesPath, 'desktop') : path.join(__dirname, '..', 'dist');
  if (app.isPackaged) {
    const { backupDir } = await backupBeforeUpgrade({ home: app.getPath('userData'), version: app.getVersion() });
    if (backupDir) console.log('[desktop] pre-upgrade backup:', backupDir);
  }
  // dmdb 需要 --openssl-legacy-provider，而 Electron 内置 Node 不接受该参数；
  // 有系统 Node（>=22.13）时优先用它启动 Bridge，否则回退到 Electron Node（达梦连接会给出明确提示）。
  const nodeBin = await findSystemNode();
  // 导入目录必须先存在且权限受控，网关启动时即可读取后续导入的私钥，无需重启。
  // Windows 同时复核旧版本已生成的 .key，避免升级后继续使用未显式加固的副本。
  const privateKeyDir = await ensurePrivateKeyDirectory(userData);
  await hardenExistingPrivateKeys(privateKeyDir);
  const defaultKnownHosts = path.join(app.getPath('home'), '.ssh', 'known_hosts');
  // AIDB_PORT 按每次尝试的端口注入（固定端口被占回退时要换值），其余环境变量固定。
  const baseEnv = addPrivateKeyDirectory({
    ...process.env,
    NODE_ENV: 'production',
    AIDB_HOME: userData,
    AIDB_HOST: lan.host,
    AIDB_TOKEN: token,
    AIDB_STATIC_DIR: staticDir,
    AIDB_ALLOW_LOCAL_KEY: '1',
    // 外网访问向导（docs/28 D5）：写了公网地址就作为 publicUrl 注入网关，
    // 配对二维码/反向代理 CORS 都固定指向它；环境变量本身永远优先于向导配置。
    AIDB_PUBLIC_URL: remoteAccessWizard.resolvePublicUrl(userData, process.env.AIDB_PUBLIC_URL),
  }, userData);
  // 复用用户已有的 OpenSSH 信任库；文件不存在时保持未知主机拒绝，绝不自动信任。
  if (!baseEnv.AIDB_SSH_KNOWN_HOSTS_FILE && fs.existsSync(defaultKnownHosts)) {
    baseEnv.AIDB_SSH_KNOWN_HOSTS_FILE = defaultKnownHosts;
  }

  const spawnBridge = (bindPort) => {
    const env = { ...baseEnv, AIDB_PORT: String(bindPort) };
    if (nodeBin) {
      delete env.ELECTRON_RUN_AS_NODE;
    } else {
      env.ELECTRON_RUN_AS_NODE = '1';
    }
    gatewayProcess = spawn(nodeBin ?? process.execPath, nodeBin ? ['--openssl-legacy-provider', gatewayEntry] : [gatewayEntry], {
      env,
      stdio: 'ignore',
      windowsHide: true,
    });
    const child = gatewayProcess;
    gatewayInfo = { port: bindPort, token };
    const onGone = (reason) => {
      // 只处理当前引用进程的退出：被替换的旧进程迟到的 exit 不能再触发一轮重启。
      if (quitting || gatewayProcess !== child) return;
      console.error('[desktop] gateway gone:', reason);
      gatewayProcess = null;
      scheduleGatewayRestart();
    };
    child.on('exit', (code, signal) => onGone(`exit code=${code} signal=${signal}`));
    child.on('error', (err) => onGone(`error ${err?.message ?? err}`));
    return child;
  };

  // 端口被占时网关会很快退出（EADDRINUSE）：进程一退立刻失败，而不是等满 25s 探活超时。
  const waitReadyOrExit = (child, bindPort) => new Promise((resolve, reject) => {
    let settled = false;
    const onExit = (code, signal) => {
      if (settled) return;
      settled = true;
      reject(Object.assign(new Error(`gateway exited before ready (code=${code} signal=${signal})`), { code: 'GATEWAY_EXITED' }));
    };
    child.once('exit', onExit);
    waitForBridgeReady(bindPort, token).then((info) => {
      if (settled) return;
      settled = true;
      child.removeListener('exit', onExit);
      resolve(info);
    }, (err) => {
      if (settled) return;
      settled = true;
      child.removeListener('exit', onExit);
      reject(err);
    });
  });

  const discardChild = (child) => {
    if (gatewayProcess !== child) return;
    gatewayProcess = null;
    gatewayInfo = null;
    child.kill();
  };

  let child = spawnBridge(port);
  try {
    await waitReadyOrExit(child, port);
  } catch (err) {
    // 半启动进程不能继续占用端口或携带未交付的 token 进入下一轮复用。
    discardChild(child);
    // 固定端口被占不能拖垮启动：回退一次随机端口，并在 Bridge 状态卡上明示。
    if (resolved.fallbackOnBusy) {
      const requested = port;
      const fallbackPort = await getFreePort();
      console.error(`[desktop] fixed gateway port ${requested} unavailable, falling back to ${fallbackPort}:`, err?.message ?? err);
      gatewayPortFallback = { requested, port: fallbackPort };
      port = fallbackPort;
      child = spawnBridge(port);
      try {
        await waitReadyOrExit(child, port);
      } catch (fallbackErr) {
        discardChild(child);
        throw fallbackErr;
      }
    } else {
      throw err;
    }
  }
  // 固定端口这次真正可用时清掉历史回退提示；keep 重启沿用现状。
  if (resolved.fallbackOnBusy && !gatewayPortFallback) gatewayPortFallback = null;
  // 恢复健康后退避复位：下一次意外崩溃从 1s 重新开始。
  restartDelay = 1000;
  if (app.isPackaged) markVersion(app.getPath('userData'), app.getVersion());
  return { port, token };
}

async function createWindow() {
  let appUrl;
  let trustedOrigin;
  let sessionToken = 'dev-token';
  let shellUrl = null;
  if (process.env.VITE_DEV_SERVER_URL) {
    const devUrl = new URL(process.env.VITE_DEV_SERVER_URL);
    if (!['http:', 'https:'].includes(devUrl.protocol) || devUrl.username || devUrl.password) {
      throw new Error('Invalid VITE_DEV_SERVER_URL');
    }
    appUrl = `${process.env.VITE_DEV_SERVER_URL.replace(/\/$/, '')}/`;
    trustedOrigin = devUrl.origin;
  } else {
    // 生产方式：先让 shell 立即渲染（秒出骨架 + 缓存连接列表），网关在后台冷启动；
    // 就绪后主进程再发「ready」事件把窗口导航到应用同源地址。网关加载 18MB bundle
    // 要 ~2s，窗口不必等它。
    const staticDir = app.isPackaged ? path.join(process.resourcesPath, 'desktop') : path.join(__dirname, '..', 'dist');
    const bootFile = path.join(staticDir, 'boot.html');
    if (fs.existsSync(bootFile)) {
      shellUrl = `file://${bootFile.replace(/\\/g, '/')}`;
    } else {
      // boot.html 缺失（老构建/异常拷贝）时退回旧路径：先等网关再开窗。
      const { port, token } = await startEmbeddedGateway();
      appUrl = `http://127.0.0.1:${port}/`;
      trustedOrigin = new URL(appUrl).origin;
      sessionToken = token;
    }
  }
  mainWindow = new BrowserWindow({
    width: 1480,
    height: 920,
    minWidth: 1024,
    minHeight: 640,
    backgroundColor: '#090a09',
    title: 'AiDB Studio',
    icon: windowIcon,
    // 菜单栏跟随窗口显示：Windows / Linux 直接排在原生标题栏下方（与 Navicat 同形），
    // macOS 走屏幕顶部的系统菜单栏，这个选项无效但也无害。
    autoHideMenuBar: false,
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      preload: path.join(__dirname, 'preload.cjs'),
    },
  });
  const deliverToken = () => sendSessionToken(sessionToken);
  // preload 在 dom-ready 前已注册监听；每次重载都重新交付，令牌仍只存在于当前渲染层内存。
  mainWindow.webContents.on('dom-ready', deliverToken);
  // 首轮 loadURL 前装好守卫：同 origin 的开发热更新/应用内跳转不受影响，外部重定向与
  // javascript/data/file 跳转一律拦截。外链只从下面的新窗口处理器交给系统浏览器。
  mainWindow.webContents.on('will-navigate', (event, target) => {
    guardMainFrameNavigation(event, target, trustedOrigin);
  });
  mainWindow.webContents.on('will-redirect', (event, target) => {
    guardMainFrameNavigation(event, target, trustedOrigin);
  });
  mainWindow.webContents.on('will-attach-webview', (event) => event.preventDefault());
  mainWindow.webContents.setWindowOpenHandler(({ url: target }) => {
    openAllowedExternalUrl(target);
    return { action: 'deny' };
  });
  mainWindow.on('closed', () => {
    mainWindow = null;
  });
  // 用户回到窗口即视为已知晓：停止闪烁并清徽标（审批可见性提醒的解除路径，docs/36 §6.6）。
  mainWindow.on('focus', () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    app.setBadgeCount(0);
    mainWindow.flashFrame(false);
  });
  // 应用首屏加载完成后处理 --open-table 之类的启动参数（shell 页也会触发一次，
  // 但 shell 没有 onOpenTable 监听器，事件被 preload 缓存到真实应用挂载后再投递）。
  mainWindow.webContents.on('did-finish-load', () => {
    const openTable = readOpenTableArg();
    if (openTable && mainWindow && !mainWindow.isDestroyed()) mainWindow?.webContents.send('open-table', openTable);
  });

  // 先渲染即时 shell（file://，秒出），gateway 倾启动完成后导航到应用。
  if (shellUrl) {
    // shell 阶段不传 token（壳无 API 调用）；「ready」事件在网关就绪后发出。
    mainWindow.webContents.once('ready-to-show', () => mainWindow?.show());
    await mainWindow.loadURL(shellUrl);
    const { port, token } = await startEmbeddedGateway();
    sessionToken = token;
    trustedOrigin = new URL(`http://127.0.0.1:${port}/`).origin;
    appUrl = `http://127.0.0.1:${port}/`;
    deliverToken();
    mainWindow.webContents.send('gateway:event', { type: 'ready', url: appUrl });
    return;
  }

  await mainWindow.loadURL(appUrl);
}

// 启动健康检查超时不再静默 app.quit：给用户重试/退出的选择。
// 重试重新走 createWindow（startEmbeddedGateway 会先杀掉半死进程再重建）。
async function bootstrapWindow() {
  try {
    await createWindow();
  } catch (err) {
    console.error('[desktop] failed to start', err);
    const { response } = await dialog.showMessageBox({
      type: 'error',
      title: 'AiDB Studio 启动失败',
      message: '本地服务（Bridge）未能在限时内就绪。',
      detail: `${String(err?.message ?? err)}${err?.code ? `\n(${err.code})` : ''}`,
      buttons: ['重试', '退出'],
      defaultId: 0,
      cancelId: 1,
      noLink: true,
    });
    if (response === 0 && mainWindow && !mainWindow.isDestroyed()) {
      // 壳还在显示：不重建窗口，让网关在后台重新启动并再次尝试导航。
      const { port, token } = await startEmbeddedGateway().catch(() => { throw err; });
      mainWindow.webContents.send('gateway:event', { type: 'ready', url: `http://127.0.0.1:${port}/` });
      sendSessionToken(token);
      return;
    }
    if (response === 0) return bootstrapWindow();
    app.quit();
  }
}

const hasSingleInstanceLock = app.requestSingleInstanceLock();
if (!hasSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', (_event, argv) => {
    const payload = readOpenTableArg(argv);
    if (!mainWindow) {
      void bootstrapWindow();
      return;
    }
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
    if (payload) mainWindow.webContents.send('open-table', payload);
  });

  app.whenReady().then(() => {
    configureAboutPanel();
    // Windows 的任务栏分组、通知来源都靠 AppUserModelId；与 electron-builder 的 appId 保持一致。
    if (process.platform === 'win32') app.setAppUserModelId('top.keiskei.aidb');
    // macOS 开发态的 Dock 图标同样来自 Electron.app，未打包时手动换成产品图标。
    if (!app.isPackaged && process.platform === 'darwin' && windowIcon && app.dock) app.dock.setIcon(windowIcon);
    registerExportDialogs();
    return bootstrapWindow();
  }).catch((err) => {
    console.error('[desktop] failed to start', err);
    app.quit();
  });

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) void bootstrapWindow();
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
}

app.on('before-quit', () => {
  // 主动退出必须先置位：exit 回调据此跳过自动重启，否则会把刚杀掉的网关又拉起来。
  quitting = true;
  if (restartTimer) {
    clearTimeout(restartTimer);
    restartTimer = null;
  }
  if (gatewayProcess) {
    gatewayProcess.kill();
    gatewayProcess = null;
  }
});
