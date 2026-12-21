import { t as tr } from '../i18n';

/** 原生对话框文案由渲染层给出：主进程只负责展示，语言跟随界面设置。 */
export interface DesktopDialogUi {
  saveTitle: string;
  pdfTitle: string;
  save: string;
  allFiles: string;
  filters: Record<string, string>;
  errors: Record<string, string>;
}

export interface TableShortcutPayload {
  connectionId: string;
  database?: string;
  table: string;
  name?: string;
}

export interface OpenTablePayload {
  connectionId?: string;
  database?: string;
  table: string;
}

export interface SaveExportedFileResult {
  ok: boolean;
  path?: string;
  canceled?: boolean;
  error?: string;
}

export interface SshPrivateKeyImportDialogUi {
  title: string;
  buttonLabel: string;
  privateKeys: string;
  allFiles: string;
}

export type SshPrivateKeyImportErrorCode =
  | 'SSH_KEY_IMPORT_UNAVAILABLE'
  | 'SSH_KEY_DIALOG_FAILED'
  | 'SSH_KEY_READ_FAILED'
  | 'SSH_KEY_SYMLINK_REJECTED'
  | 'SSH_KEY_TOO_LARGE'
  | 'SSH_KEY_STORE_FAILED'
  | 'SSH_KEY_IMPORT_FAILED';

export interface ImportedSshPrivateKey {
  /** 主进程生成的受保护随机文件名。 */
  fileName: string;
  /** 仅用于界面展示的源文件名，不含源绝对路径。 */
  sourceFileName: string;
  path: string;
  sizeBytes: number;
}

export type SshPrivateKeyImportResult =
  | { ok: true; canceled?: false } & ImportedSshPrivateKey
  | { ok: false; canceled?: false; code: SshPrivateKeyImportErrorCode }
  | { ok?: false; canceled: true };

/** 原生菜单描述项：由渲染层按当前语言生成，主进程负责安装（见 electron/menuTemplate.cjs）。 */
export type AppMenuItem =
  | { type: 'separator' }
  | { type: 'role'; role: string; label?: string; accelerator?: string }
  | { type: 'submenu'; label: string; items: AppMenuItem[] }
  | { type: 'command'; id: string; label: string; accelerator?: string }
  | { type: 'open'; label: string; url: string };

/** 更新通道：auto 能自己下载安装；manual 只能提示去发布页。 */
export type UpdateChannel = 'auto' | 'manual';

/** 退化成 manual 的原因，渲染层据此给出不同说明。 */
export type UpdateFallbackReason = 'dev' | 'unsigned' | 'package' | 'platform' | 'fallback' | null;

export interface UpdateStatusInfo {
  mode: UpdateChannel;
  reason: UpdateFallbackReason;
  currentVersion: string;
  platform: string;
  arch: string;
}

export interface UpdateCheckResult {
  status: 'available' | 'latest' | 'error';
  mode: UpdateChannel;
  reason: UpdateFallbackReason;
  currentVersion: string;
  latestVersion?: string | null;
  notes?: string;
  publishedAt?: string | null;
  downloadUrl?: string | null;
  pageUrl?: string | null;
  assetName?: string | null;
  assetSize?: number | null;
  code?: string;
  detail?: string;
}

export interface UpdateEvent {
  type: 'checking' | 'available' | 'latest' | 'progress' | 'downloaded' | 'error';
  mode?: UpdateChannel;
  reason?: UpdateFallbackReason;
  currentVersion?: string;
  latestVersion?: string | null;
  notes?: string;
  percent?: number;
  transferred?: number;
  total?: number;
  bytesPerSecond?: number;
  code?: string;
  detail?: string;
}

export interface DesktopUpdaterBridge {
  status: () => Promise<UpdateStatusInfo>;
  check: () => Promise<UpdateCheckResult>;
  download: () => Promise<{ ok: boolean; code?: string }>;
  install: () => Promise<{ ok: boolean; code?: string }>;
  openDownload: (url?: string | null) => Promise<{ ok: boolean; url?: string }>;
  onEvent: (callback: (event: UpdateEvent) => void) => () => void;
}

/** Bridge 监听范围：loopback 只监听 127.0.0.1，lan 监听所有网卡（手机才能连）。 */
export type BridgeBindMode = 'lan' | 'loopback';

export interface BridgeLanInfo {
  ok: boolean;
  /** false = Bridge 正在重启（换绑定期间），此时没有监听地址可展示。 */
  up?: boolean;
  mode?: BridgeBindMode;
  /** false = AIDB_HOST 由外部环境指定，界面只显示不改。 */
  managed?: boolean;
  host?: string | null;
  /** 当前 Bridge 监听端口（重启前后不变）；尚未启动时为 null。 */
  port?: number | null;
  /** 本机局域网 IPv4，供界面展示与复制；已过滤虚拟网卡/链路本地地址。 */
  addresses?: string[];
  /** true = 只找到虚拟网卡地址（WSL/Hyper-V 等），手机很可能连不上，界面要标注。 */
  addressFallback?: boolean;
  /** 固定端口（AIDB_PORT）被占用后回退随机的记录，界面据此提示实际端口。 */
  portFallback?: { requested: number; port: number } | null;
  /** 界面设置的固定端口；null = 未单独设置，当前用默认固定端口。 */
  settingsPort?: number | null;
  /** 产品默认固定端口（未设置端口时的实际取值）。 */
  defaultPort?: number;
  /** 来自环境变量 AIDB_PORT 的端口（部署方指定，此时端口设置只读）。 */
  envPort?: number | null;
  /** 环境变量 AIDB_PORT 是否表过态（含 =0 的随机端口）——为真时端口设置只读。 */
  envPortManaged?: boolean;
  code?: string;
}

/** 保存固定端口：只落盘，实际生效要等下次启动（换端口等于换掉当前窗口 origin）。 */
export type BridgePortResult =
  | { ok: true; settingsPort: number | null; port: number | null; defaultPort?: number; envPort?: number | null }
  | { ok: false; code: string };

export interface DesktopBridge {
  platform: string;
  createTableShortcut: (payload: TableShortcutPayload & { ui?: DesktopDialogUi }) => Promise<{ ok: boolean; path?: string; error?: string }>;
  saveExportedFile?: (payload: { sourcePath: string; ui?: DesktopDialogUi }) => Promise<SaveExportedFileResult>;
  exportPdf?: (payload: { html: string; name?: string; ui?: DesktopDialogUi }) => Promise<SaveExportedFileResult>;
  importSshPrivateKey?: (ui: SshPrivateKeyImportDialogUi) => Promise<SshPrivateKeyImportResult>;
  setApplicationMenu?: (spec: AppMenuItem[]) => Promise<boolean>;
  onMenuCommand?: (callback: (id: string) => void) => () => void;
  bridgeLan?: {
    get: () => Promise<BridgeLanInfo>;
    set: (mode: BridgeBindMode) => Promise<BridgeLanInfo>;
    setPort?: (port: number | null) => Promise<BridgePortResult>;
  };
  /** 自定义服务器地址（反代/域名映射）：读写持久化 publicUrl，由主进程注入 AIDB_PUBLIC_URL。 */
  remoteAccess?: {
    get: () => Promise<RemoteAccessInfo>;
    set: (publicUrl: string) => Promise<RemoteAccessSetResult>;
    clear: () => Promise<{ ok: boolean }>;
  };
  /** 重启 Bridge：公网地址保存/撤销后让新 env 生效；正在跑的 Agent 回合会中断。 */
  bridgeRestart?: () => Promise<{ ok: boolean; port?: number | null; code?: string; message?: string }>;
  updater?: DesktopUpdaterBridge;
  onOpenTable: (callback: (payload: OpenTablePayload) => void) => () => void;
  /** 首屏连接列表缓存：gateway 未就绪时先从主进程读上一轮落盘的脱敏缓存。 */
  connectionsCache?: {
    read: () => Promise<{ connections: Array<Record<string, unknown>> } | undefined>;
  };
  /** 本机 MCP 一键接入：主进程用 admin 主令牌直建设备、落盘 0600 凭据并返回可复制的客户端配置。 */
  mcp?: {
    enableLocal: (payload: { allowWrite?: boolean }) => Promise<
      | { ok: true; scope: string; deviceId: string; command: string; args: string[]; env: Record<string, string>; configJson: string }
      | { ok: false; code: string }
    >;
    disableLocal: () => Promise<{ ok: boolean; code?: string }>;
  };
}

/** 外网访问向导当前状态：env 与向导持久化都读出来，界面据此决定可否修改。 */
export interface RemoteAccessInfo {
  ok: boolean;
  /** 生效中的自定义服务器地址：env 优先于本地持久化。 */
  publicUrl: string | null;
  /** 本地持久化的地址（旧版「外网访问」向导文件同名，继续兼容读取）；env 给出时以 env 为准。 */
  persisted?: string | null;
  /** 来自进程环境变量 AIDB_PUBLIC_URL 的地址（部署方指定，界面只读）。 */
  env?: string | null;
  code?: string;
}

export type RemoteAccessSetResult =
  | { ok: true; publicUrl: string | null }
  | { ok: false; code: string; message?: string };

// typeof 守卫：本模块的纯逻辑消费方（如 errorConsole）会被 node 单测直接导入，
// 那里没有 window——浏览器语义不变（有 window 时照常取桥）。
export const desktopBridge: DesktopBridge | undefined =
  typeof window === 'undefined' ? undefined : (window as unknown as { aidbDesktop?: DesktopBridge }).aidbDesktop;

export function desktopDialogUi(): DesktopDialogUi {
  return {
    saveTitle: tr('保存导出文件'),
    pdfTitle: tr('导出 PDF'),
    save: tr('保存'),
    allFiles: tr('所有文件'),
    filters: {
      png: tr('PNG 图片'),
      svg: tr('SVG 矢量图'),
      csv: tr('CSV 文件'),
      sql: tr('SQL 脚本'),
      json: tr('JSON 文件'),
      xml: tr('XML 文件'),
      xlsx: tr('Excel 工作簿'),
      pptx: tr('PowerPoint 演示文稿'),
      md: tr('Markdown 文档'),
      pdf: tr('PDF 文档'),
    },
    errors: {
      outside: tr('只允许保存导出目录或 Skill 产物目录中的文件'),
      missing: tr('导出文件不存在，请重试'),
      emptyPdf: tr('导出内容为空'),
      shortcutWindows: tr('仅 Windows 支持 .lnk 快捷方式'),
      shortcutArgs: tr('缺少连接或表名'),
      shortcutWrite: tr('写入快捷方式失败'),
    },
  };
}

/** 桌面端把网关写好的文件交给系统「另存为」；网页端返回 null，由调用方沿用默认导出目录。 */
export async function deliverExportedFile(sourcePath: string): Promise<SaveExportedFileResult | null> {
  if (!desktopBridge?.saveExportedFile) return null;
  try {
    return await desktopBridge.saveExportedFile({ sourcePath, ui: desktopDialogUi() });
  } catch (err: any) {
    return { ok: false, error: String(err?.message ?? err) };
  }
}
