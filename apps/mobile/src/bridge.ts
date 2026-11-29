import * as SecureStore from 'expo-secure-store';
import { Platform } from 'react-native';
import { TransportError, normalizeBaseUrl, request as sharedRequest } from '@aidb/client';
import type {
  AgentMessage,
  AgentSessionMeta,
  AppSettings,
  ArtifactRunInfo,
  CommandDefinition,
  CommandRunInfo,
  CommandRunInput,
  ConnectionConfig,
  DatabaseSchema,
  DeviceInfo,
  Memory,
  PermissionMode,
  PipelineInfo,
  PipelineRunInfo,
  QueryBatchResult,
  QuestionSuggestion,
  ToolResult,
} from '@aidb/core';

export interface BridgeConfig {
  baseUrl: string;
  token: string;
  /** 配对成功时下发的设备 id，用于在设备列表标记「当前设备」并防止误吊销。 */
  deviceId?: string;
}

export interface BootstrapData {
  version: string;
  platform: string;
  bridgeHost: string;
  bridgePort: number;
  connections: ConnectionConfig[];
  settings: AppSettings;
  sessions: AgentSessionMeta[];
  tools: Array<{ name: string; description: string; risk: string }>;
}

export interface SessionDetail {
  session: AgentSessionMeta;
  messages: AgentMessage[];
}

export interface DataPage {
  batch: QueryBatchResult;
  table: string;
  total: number;
  limit: number;
  offset: number;
  sql: string;
}

const KEY = 'aidb.bridge.v1';
// Web 没有 SecureStore：bearer token 仅跟随当前页面实例，刷新/重开即失效。
let webBridgeConfig: BridgeConfig | null = null;

const removeLegacyWebConfig = (): void => {
  try {
    globalThis.localStorage?.removeItem(KEY);
  } catch {
    /* 隐私模式可能禁用 Storage；内存配置仍可使用。 */
  }
};

export async function loadBridgeConfig(): Promise<BridgeConfig | null> {
  try {
    if (Platform.OS === 'web') {
      removeLegacyWebConfig();
      return webBridgeConfig ? { ...webBridgeConfig } : null;
    }
    const raw = await SecureStore.getItemAsync(KEY);
    return raw ? (JSON.parse(raw) as BridgeConfig) : null;
  } catch {
    return null;
  }
}

export async function saveBridgeConfig(config: BridgeConfig): Promise<void> {
  try {
    if (Platform.OS === 'web') {
      webBridgeConfig = { ...config };
      removeLegacyWebConfig();
      return;
    }
    await SecureStore.setItemAsync(KEY, JSON.stringify(config));
  } catch {
    /* ignore */
  }
}

export async function clearBridgeConfig(): Promise<void> {
  try {
    if (Platform.OS === 'web') {
      webBridgeConfig = null;
      removeLegacyWebConfig();
    } else {
      await SecureStore.deleteItemAsync(KEY);
    }
  } catch {
    /* ignore */
  }
}

export { normalizeBaseUrl };

export class BridgeError extends TransportError {
  constructor(message: string, code = 'BRIDGE_ERROR', status = 0) {
    super(message, { code, status });
  }
}

export type RequestOptions = Pick<RequestInit, 'signal'>;

/** 同时支持调用方取消和超时；即使底层 request 未及时响应 AbortSignal，也能释放调用方锁。 */
export async function requestWithTimeout<T>(
  request: (signal: AbortSignal) => Promise<T>,
  timeoutMs = 15_000,
  timeoutMessage = '请求超时，请重试。',
  controller = new AbortController(),
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let rejectAbort!: (reason: unknown) => void;
  const aborted = new Promise<never>((_, reject) => { rejectAbort = reject; });
  const onAbort = () => rejectAbort(controller.signal.reason ?? new Error(timeoutMessage));
  controller.signal.addEventListener('abort', onAbort, { once: true });
  if (controller.signal.aborted) onAbort();
  timer = setTimeout(() => controller.abort(new Error(timeoutMessage)), timeoutMs);
  try {
    return await Promise.race([
      Promise.resolve().then(() => request(controller.signal)),
      aborted,
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    controller.signal.removeEventListener('abort', onAbort);
  }
}

export class BridgeClient {
  constructor(public config: BridgeConfig) {}

  get wsUrl(): string {
    return `${this.config.baseUrl.replace(/^http/i, 'ws')}/ws?token=${encodeURIComponent(this.config.token)}`;
  }

  async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    // mobile 现状逐项注入：无超时、204 回 null、HTTP 错误兜底 BRIDGE_HTTP、网络异常裸抛、硬编码中文文案。
    return sharedRequest<T>(path, init, 0, {
      baseUrl: this.config.baseUrl,
      getToken: () => this.config.token,
      noContent: 'null',
      httpFallbackCode: 'BRIDGE_HTTP',
      makeError: (message, opts) => new BridgeError(message, opts?.code, opts?.status),
    });
  }

  health() {
    return this.request<{ ok: boolean; version: string; demoReady: boolean }>('/health');
  }

  bootstrap() {
    return this.request<BootstrapData>('/bootstrap');
  }

  sessions(archived = false) {
    return this.request<{ sessions: AgentSessionMeta[] }>(`/agent/sessions${archived ? '?archived=1' : ''}`);
  }

  updateSettings(patch: Partial<AppSettings>) {
    return this.request<{ settings: AppSettings }>('/settings', { method: 'PUT', body: JSON.stringify(patch) });
  }

  renameSession(id: string, title: string) {
    return this.request<{ session: AgentSessionMeta }>(`/agent/sessions/${id}`, { method: 'PATCH', body: JSON.stringify({ title }) });
  }

  session(id: string, options?: RequestOptions) {
    return this.request<SessionDetail>(`/agent/sessions/${id}`, options);
  }

  createSession(body: { connectionId?: string; database?: string; permissionMode?: PermissionMode; title?: string }, options?: RequestOptions) {
    return this.request<{ session: AgentSessionMeta }>('/agent/sessions', { ...options, method: 'POST', body: JSON.stringify(body) });
  }

  deleteSession(id: string, options?: RequestOptions) {
    return this.request<void>(`/agent/sessions/${id}`, { ...options, method: 'DELETE' });
  }

  databases(connectionId: string) {
    return this.request<{ databases: string[] }>(`/connections/${connectionId}/databases`);
  }

  schema(connectionId: string, database?: string) {
    const query = database ? `?database=${encodeURIComponent(database)}` : '';
    return this.request<{ schemas: DatabaseSchema[] }>(`/connections/${connectionId}/schema${query}`);
  }

  monitor(connectionId: string) {
    return this.request<{ monitor: { engine: string; version?: string; sections: Array<{ title: string; items: Array<{ label: string; value: string }>; error?: string }> } }>(`/monitor?connectionId=${encodeURIComponent(connectionId)}`);
  }

  commands() {
    return this.request<{ commands: CommandDefinition[] }>('/commands');
  }

  startCommand(id: string, input: CommandRunInput, saveAs?: { title?: string }) {
    return this.request<{ run: CommandRunInfo }>(`/commands/${encodeURIComponent(id)}/runs`, {
      method: 'POST',
      body: JSON.stringify({ input, saveAs }),
    });
  }

  commandRun(id: string) {
    return this.request<{ run: CommandRunInfo }>(`/commands/runs/${encodeURIComponent(id)}`);
  }

  artifactRuns(id: string, limit = 1) {
    return this.request<{ runs: ArtifactRunInfo[] }>(`/artifacts/${encodeURIComponent(id)}/runs?limit=${limit}`);
  }

  data(connectionId: string, table: string, limit = 50, offset = 0, database?: string) {
    const params = new URLSearchParams({ connectionId, table, limit: String(limit), offset: String(offset) });
    if (database) params.set('database', database);
    return this.request<DataPage>(`/data?${params.toString()}`);
  }

  query(connectionId: string, sql: string, database?: string, allowMulti = false, limit?: number) {
    return this.request<{ batch: QueryBatchResult }>('/query', {
      method: 'POST',
      body: JSON.stringify({ connectionId, sql, database, allowMulti, ...(limit ? { limit } : {}) }),
    });
  }

  rows(connectionId: string, table: string, op: 'insert' | 'insertMany' | 'update' | 'delete' | 'deleteMany', body: Record<string, unknown>, database?: string) {
    return this.request<{ result: { affected?: number; lastInsertId?: number } }>('/rows', {
      method: 'POST',
      body: JSON.stringify({ connectionId, table, op, database, ...body }),
    });
  }

  execDdl(connectionId: string, sql: string, database?: string) {
    return this.request<{ batch: QueryBatchResult }>('/ddl/execute', { method: 'POST', body: JSON.stringify({ connectionId, database, statements: [sql] }) });
  }

  tableOp(connectionId: string, table: string, op: string, extra: Record<string, unknown> = {}, database?: string) {
    return this.request<{ statements?: string[]; batch?: QueryBatchResult; message?: string }>('/tables/ops', {
      method: 'POST',
      body: JSON.stringify({ connectionId, table, op, database, ...extra }),
    });
  }

  importCsv(connectionId: string, table: string, csv: string, database?: string) {
    return this.request<{ result: { inserted: number; skipped: number; errors: string[] } }>('/import', {
      method: 'POST',
      body: JSON.stringify({ connectionId, table, csv, hasHeader: true, database }),
    });
  }

  exportInline(body: { connectionId: string; format: string; sql?: string; table?: string; database?: string; limit?: number }) {
    return this.request<{ file: { path: string; bytes: number; rows: number }; format: string; content: string; encoding: 'base64' }>('/export', {
      method: 'POST',
      body: JSON.stringify({ ...body, inline: true }),
    });
  }

  backups(connectionId: string) {
    return this.request<{ backups: Array<{ id: string; path: string; bytes: number; label?: string; createdAt: string; format: string }> }>(`/backups?connectionId=${encodeURIComponent(connectionId)}`);
  }

  createBackup(connectionId: string, label?: string, database?: string) {
    return this.request<{ backup: { id: string; path: string; bytes: number; tables: number; rows: number } }>('/backups', {
      method: 'POST',
      body: JSON.stringify({ connectionId, label, database }),
    });
  }

  restoreBackup(id: string) {
    return this.request<{ batch: QueryBatchResult }>(`/backups/${id}/restore`, { method: 'POST' });
  }

  dashboardCards(connectionId: string, database?: string) {
    const params = new URLSearchParams({ connectionId });
    if (database) params.set('database', database);
    return this.request<{ supported: boolean; cards: Array<{ id: string; title: string; sql: string; chartType: string; span: number }> }>(`/dashboards/cards?${params.toString()}`);
  }

  createDashboardCard(body: { connectionId: string; database?: string; title: string; sql: string; chartType?: string }) {
    return this.request<{ card: { id: string } }>('/dashboards/cards', { method: 'POST', body: JSON.stringify(body) });
  }

  deleteDashboardCard(id: string) {
    return this.request<{ cards: unknown[] }>(`/dashboards/cards/${id}`, { method: 'DELETE' });
  }

  refreshDashboards(connectionId: string, database?: string) {
    return this.request<{ results: Array<{ cardId: string; status: 'ok' | 'error'; columns: Array<{ name: string }>; rows: unknown[][]; error?: string }> }>('/dashboards/refresh', {
      method: 'POST',
      body: JSON.stringify({ connectionId, database }),
    });
  }

  skills(includeDisabled = true) {
    return this.request<{ skills: Array<{ id: string; name: string; description: string; enabled: boolean; version?: string; builtin?: boolean }> }>(`/skills?includeDisabled=${includeDisabled ? 1 : 0}`);
  }

  toggleSkill(id: string, enabled: boolean) {
    return this.request<{ skill: unknown }>(`/skills/${id}/enable`, { method: 'POST', body: JSON.stringify({ enabled }) });
  }

  mcpServers() {
    return this.request<{ servers: Array<{ id: string; name: string; command: string; enabled: boolean; builtin?: boolean }> }>('/mcp/servers');
  }

  toggleMcp(id: string, enabled: boolean) {
    return this.request<{ server: unknown }>(`/mcp/servers/${id}`, { method: 'PUT', body: JSON.stringify({ enabled }) });
  }

  uploadAttachment(base64: string, mime: string) {
    return this.request<{ attachment: { id: string; mime: string; bytes: number } }>('/agent/attachments', { method: 'POST', body: JSON.stringify({ base64, mime }) });
  }

  users(connectionId: string) {
    return this.request<{ supported: boolean; users: Array<{ name: string; host?: string; attributes: string[]; superuser?: boolean; login?: boolean; disabled?: boolean }>; note?: string }>(`/users?connectionId=${encodeURIComponent(connectionId)}`);
  }

  userAction(connectionId: string, action: 'create' | 'drop' | 'grant', payload: Record<string, unknown>) {
    return this.request<{ result: { sql: string[] } }>('/users/action', {
      method: 'POST',
      body: JSON.stringify({ connectionId, action, ...payload }),
    });
  }

  search(connectionId: string, query: string, scope: 'objects' | 'data' | 'all', database?: string) {
    return this.request<{ query: string; scope: string; objects: Array<{ kind: string; table: string; column?: string; detail?: string }>; data: Array<{ table: string; columns: string[]; rows: unknown[][] }>; scannedTables?: number }>('/search', {
      method: 'POST',
      body: JSON.stringify({ connectionId, query, scope, database }),
    });
  }

  dictionary(connectionId: string, database?: string) {
    const params = new URLSearchParams({ connectionId });
    if (database) params.set('database', database);
    return this.request<{ dictionary: { tableCount: number; columnCount: number; markdown: string } }>(`/dictionary?${params.toString()}`);
  }

  memories(q = '') {
    return this.request<{ memories: Memory[] }>(`/agent/memories?q=${encodeURIComponent(q)}&limit=100`);
  }

  updateMemory(id: string, patch: Record<string, unknown>) {
    return this.request<{ memory: Memory }>(`/agent/memories/${id}`, { method: 'PUT', body: JSON.stringify(patch) });
  }

  createMemory(body: { kind: string; title: string; content: string }) {
    return this.request<{ memory: Memory }>('/agent/memories', { method: 'POST', body: JSON.stringify(body) });
  }

  deleteMemory(id: string) {
    return this.request<void>(`/agent/memories/${id}`, { method: 'DELETE' });
  }

  /** 图表一键解读/预测：与桌面同一端点，执行器权威统计，不经过模型。 */
  chartInsight(body: { connectionId: string; database?: string; sql: string; x?: string; y?: string; mode: 'analyze' | 'forecast'; periods?: number; method?: 'linear' | 'moving_average' | 'auto' }) {
    return this.request<{ result: ToolResult }>('/agent/chart-insight', { method: 'POST', body: JSON.stringify(body) });
  }

  suggest(params: { connectionId: string; database?: string; limit?: number; locale?: string; sessionId?: string; exclude?: string[] }) {
    const q = new URLSearchParams({ connectionId: params.connectionId });
    if (params.database) q.set('database', params.database);
    if (params.limit) q.set('limit', String(params.limit));
    if (params.sessionId) q.set('sessionId', params.sessionId);
    for (const p of params.exclude ?? []) q.append('exclude', p);
    q.set('locale', params.locale ?? 'en');
    return this.request<{ suggestions: QuestionSuggestion[] }>(`/agent/suggest?${q.toString()}`);
  }

  approve(id: string, decision: 'allow' | 'deny', scope: 'once' | 'session' | 'always') {
    return this.request<{ ok: boolean }>(`/agent/approvals/${id}`, { method: 'POST', body: JSON.stringify({ decision, scope }) });
  }

  /**
   * 口径澄清答复（docs/28 C2）。取消 = 三个字段都不给，与网关 POST /agent/clarifications/:id 同约定；
   * 走独立通道而不是复用 approve，否则一次口径选择在 audit 里会记成「允许执行某工具」。
   */
  resolveClarification(id: string, body: { optionId?: string; text?: string; remember?: boolean }) {
    return this.request<{ ok: boolean }>(`/agent/clarifications/${encodeURIComponent(id)}`, { method: 'POST', body: JSON.stringify(body) });
  }

  abort(sessionId: string, timeoutMs = 0) {
    const controller = new AbortController();
    const timer = timeoutMs > 0 ? setTimeout(() => controller.abort(), timeoutMs) : undefined;
    return this.request<{ ok: boolean }>(`/agent/sessions/${sessionId}/abort`, { method: 'POST', signal: controller.signal }).finally(() => {
      if (timer) clearTimeout(timer);
    });
  }

  async attachmentImageSource(id: string): Promise<{ url: string; revoke: () => void }> {
    const res = await fetch(`${this.config.baseUrl}/api/agent/attachments/${encodeURIComponent(id)}`, {
      headers: { authorization: `Bearer ${this.config.token}` },
    });
    if (!res.ok) throw new BridgeError(`图片读取失败（${res.status}）`, 'ATTACHMENT_ERROR', res.status);
    if (Platform.OS === 'web') {
      const url = URL.createObjectURL(await res.blob());
      return { url, revoke: () => URL.revokeObjectURL(url) };
    }
    const bytes = new Uint8Array(await res.arrayBuffer());
    let binary = '';
    for (let offset = 0; offset < bytes.length; offset += 0x8000) {
      binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
    }
    return { url: `data:${res.headers.get('content-type') ?? 'image/jpeg'};base64,${btoa(binary)}`, revoke: () => undefined };
  }

  devices() {
    return this.request<{ devices: DeviceInfo[] }>('/devices');
  }

  revokeDevice(id: string) {
    return this.request<void>(`/devices/${id}`, { method: 'DELETE' });
  }

  history(connectionId?: string, search?: string, limit = 100) {
    const params = new URLSearchParams({ limit: String(limit) });
    if (connectionId) params.set('connectionId', connectionId);
    if (search) params.set('search', search);
    return this.request<{ items: Array<{ id: string; sql: string; status: 'ok' | 'error'; durationMs?: number; rowCount?: number; favorite?: boolean; createdAt: string; database?: string }> }>(`/history?${params.toString()}`);
  }

  favoriteHistory(id: string, favorite: boolean) {
    return this.request<{ id: string; favorite: boolean }>(`/history/${id}/favorite`, { method: 'POST', body: JSON.stringify({ favorite }) });
  }

  audit(connectionId?: string, limit = 100) {
    const params = new URLSearchParams({ limit: String(limit) });
    if (connectionId) params.set('connectionId', connectionId);
    return this.request<{ entries: Array<{ id: string; actor: string; tool?: string; sql?: string; status: string; createdAt: string; database?: string }> }>(`/audit?${params.toString()}`);
  }

  artifacts(limit = 50) {
    return this.request<{ artifacts: Array<{ id: string; type: string; title: string; status: string; updatedAt: string }> }>(`/artifacts?limit=${limit}`);
  }

  artifactDetail(id: string) {
    return this.request<{ artifact: { id: string; type: string; title: string; status: string; spec: unknown } }>(`/artifacts/${id}`);
  }

  exportArtifact(id: string, format: 'xlsx' | 'pptx') {
    return this.request<{ path: string; bytes: number; rows?: number; format: string; content?: string; encoding?: string }>(`/artifacts/${id}/export?format=${format}&inline=1`);
  }

  deleteArtifact(id: string) {
    return this.request<void>(`/artifacts/${id}`, { method: 'DELETE' });
  }

  // 数据流处理：移动端只看、只跑、只看历史；编辑与凭证管理留在桌面。
  pipelines() {
    return this.request<{ pipelines: PipelineInfo[] }>('/pipelines');
  }

  pipelineRuns(id: string, limit = 10) {
    return this.request<{ runs: PipelineRunInfo[] }>(`/pipelines/${encodeURIComponent(id)}/runs?limit=${limit}`);
  }

  runPipeline(id: string) {
    return this.request<{ run: PipelineRunInfo }>(`/pipelines/${encodeURIComponent(id)}/run`, { method: 'POST', body: JSON.stringify({}) });
  }

  resetPipelineState(id: string) {
    return this.request<{ pipeline: PipelineInfo }>(`/pipelines/${encodeURIComponent(id)}/state/reset`, { method: 'POST' });
  }

  updateSession(id: string, patch: { title?: string; archived?: boolean }, options?: RequestOptions) {
    return this.request<{ session: AgentSessionMeta }>(`/agent/sessions/${id}`, { ...options, method: 'PATCH', body: JSON.stringify(patch) });
  }
}

export async function claimPairing(baseUrl: string, code: string, platform: string): Promise<{ token: string; device?: { id: string }; bridge: { host: string; port: number; version: string } }> {
  const res = await fetch(`${normalizeBaseUrl(baseUrl)}/api/pair/claim`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code, deviceName: 'AiDB Mobile', platform }),
  });
  const payload = await res.json().catch(() => ({}));
  if (!res.ok) throw new BridgeError(payload?.error?.message ?? '配对失败', payload?.error?.code ?? 'PAIR_FAILED', res.status);
  return payload;
}
