import type { BenchQuestion } from './agent/bench';
import type { ConnectionConfig, ConnectionOptions, DashboardCard, DashboardScheduleInfo, Memory } from './types';
import type { PipelineInfo } from './pipeline/spec';
import type { ArtifactInfo } from './commands/types';

/**
 * 团队最小闭环的工作区包（docs/28 §E1）：把「口径 + 仪表板 + 题集 + 数据流」打成
 * 一个可以提交 Git、经由 PR 评审的目录/zip。凭据一律不进包：连接只带「需补全」
 * 的标记，流水线凭证只带 id。导出到文件、导入回去时，diff 逐项解决冲突。
 */

export const WORKSPACE_MANIFEST_VERSION = 1 as const;
export const WORKSPACE_MANIFEST_FILE = 'manifest.json';

/** 连接的工作区表示：刻意去掉 secret / ssh 凭据，只保留共享的拓扑描述。 */
export interface WorkspaceConnection {
  key: string;
  name: string;
  engine: ConnectionConfig['engine'];
  color?: ConnectionConfig['color'];
  environment?: ConnectionConfig['environment'];
  groupName?: string;
  host?: string;
  port?: number;
  database?: string;
  username?: string;
  readonly?: boolean;
  note?: string;
  maskColumns?: string[];
  ssh?: { host?: string; port?: number; user?: string; enabled?: boolean };
  /** 源连接上有没有密码/SSH 私钥；导入后需要本地补凭据。 */
  hasPassword?: boolean;
}

export interface WorkspaceSchedule {
  intervalSeconds: number;
  enabled: boolean;
  notifyChannels: string[];
}

export interface WorkspaceBenchScope {
  connectionKey: string;
  database: string;
  questions: BenchQuestion[];
}

/** 数据流上需要重定向的引用：连接 id 在本机是 uuid，换机器不通用。 */
export interface WorkspacePipelineRef {
  connectionKey?: string;
  database?: string;
}

export interface WorkspacePipeline {
  name: string;
  description?: string;
  connectionId?: string;
  connectionKey?: string;
  database?: string;
  spec: unknown;
  enabled?: boolean;
}

export interface WorkspaceAiDb {
  connectionKey: string;
  database?: string;
  content: string;
}

export interface WorkspaceMemory {
  scopeType: Memory['scopeType'];
  scopeKey: string;
  kind: Memory['kind'];
  title: string;
  content: string;
  tags?: string[];
  synonyms?: string[];
  importance?: number;
  confidence?: number;
  pinned?: boolean;
}

/** 工作区包里的仪表板卡：可移植表示，不含 id / 连接 / 运行时字段。
 *  导出时由 DashboardCard 剥掉 runtime；导入时只回填 connectionId/database。
 *  span/source/pinned 由导入端 store 补默认，允许包外写的子集。 */
export type WorkspaceCard = Omit<
  DashboardCard,
  'id' | 'connectionId' | 'span' | 'position' | 'source' | 'pinned' | 'createdAt' | 'updatedAt' | 'lastRunAt' | 'lastStatus' | 'lastError' | 'lastResult' | 'schemaHash'
> & {
  span?: 1 | 2;
  source?: DashboardCard['source'];
  pinned?: boolean;
};

export interface WorkspaceDashboard {
  connectionKey?: string;
  database?: string;
  cards: WorkspaceCard[];
  schedule?: WorkspaceSchedule;
}

export interface WorkspaceManifest {
  version: typeof WORKSPACE_MANIFEST_VERSION;
  exportedAt: string;
  connections: WorkspaceConnection[];
  dashboards: WorkspaceDashboard[];
  benches: WorkspaceBenchScope[];
  pipelines: WorkspacePipeline[];
  memories: WorkspaceMemory[];
  aiDb: WorkspaceAiDb[];
  /** 只存 id 与名称；spec 里的 connectionKey 引用由导入时按 key 解析。 */
  reports: Array<{ id: string; type: string; title: string }>;
}

export type WorkspaceEntityKind =
  | 'connection'
  | 'dashboard'
  | 'bench'
  | 'pipeline'
  | 'memory'
  | 'aiDb'
  | 'report';

export interface WorkspaceDiffItem<T = unknown> {
  kind: WorkspaceEntityKind;
  /** 对象在 manifest 里的定位键（连接名 / scope / id）。 */
  key: string;
  /** 包内新对象（add / replace 时给 UI / CLI 展示）；diff 只读时可能不填充。 */
  incoming?: T;
  /** 本机现有对象（update / merge 时给 UI 展示）。 */
  current?: T;
  status: 'add' | 'update' | 'identical' | 'orphan';
}

export interface WorkspaceDiff {
  items: WorkspaceDiffItem[];
  /** 包引用了本机不存在的连接 key；这些 dashboard/bench/pipeline 会「挂起」等连接导入。 */
  pendingConnections: string[];
  version: number;
  manifest: WorkspaceManifest;
}

export const WORKSPACE_CONFLICT_CHOICES = ['keep', 'replace', 'merge'] as const;
export type WorkspaceConflictChoice = (typeof WORKSPACE_CONFLICT_CHOICES)[number];

export interface WorkspaceImportDecision {
  kind: WorkspaceEntityKind;
  key: string;
  choice: WorkspaceConflictChoice;
}

export interface WorkspaceImportResult {
  applied: Array<{ kind: WorkspaceEntityKind; key: string; action: 'added' | 'updated' | 'merged' | 'skipped' }>;
  skipped: Array<{ key: string; reason: string }>;
  pendingConnections: string[];
}

/** 导出端（gateway）填充完整 manifest。 */
export interface WorkspaceExporter {
  listConnections(): ConnectionConfig[];
  listDashboardCards(connectionId: string, database?: string): DashboardCard[];
  getDashboardSchedule(connectionId: string, database?: string): DashboardScheduleInfo | undefined;
  listArtifacts(): ArtifactInfo[];
  listMemories(kinds: string[]): Memory[];
  listBenchQuestions(connectionId: string, database?: string): BenchQuestion[];
  listPipelines(): PipelineInfo[];
  /** 数据流的文件型 AI_DB.md 内容；找不到返回 undefined。 */
  readAiDbFile(connectionKey: string, database?: string): string | undefined;
}

/** 导入端（gateway）应用 manifest。 */
export interface WorkspaceImporter {
  createConnection(input: Record<string, unknown>): unknown;
  updateConnection(id: string, patch: Record<string, unknown>): unknown;
  deleteConnection(id: string): void;
  findConnectionByName(name: string): ConnectionConfig | undefined;
  findConnectionByKey(key: string): ConnectionConfig | undefined;
  listDashboardCards(connectionId: string, database?: string): DashboardCard[];
  insertDashboardCard(input: Record<string, unknown>): unknown;
  deleteDashboardCard(id: string): void;
  updateDashboardCard(id: string, patch: Record<string, unknown>): unknown;
  setDashboardSchedule(input: Record<string, unknown>): unknown;
  deleteDashboardSchedule(connectionId: string, database?: string): void;
  listBenchQuestions(connectionId: string, database?: string): BenchQuestion[];
  replaceBenchQuestions(connectionId: string, options: { database?: string; questions: unknown[] }): unknown;
  listPipelines(): PipelineInfo[];
  createPipeline(input: Record<string, unknown>): unknown;
  updatePipeline(id: string, patch: Record<string, unknown>): unknown;
  deletePipeline(id: string): void;
  listMemories(kinds: string[]): Memory[];
  upsertMemory(candidate: Record<string, unknown>): unknown;
  deleteMemory(id: string): void;
  writeAiDbFile(connectionKey: string, database: string | undefined, content: string): void;
  removeAiDbFile(connectionKey: string, database?: string): void;
}

/** 连接的稳定工作区密钥：本项目按 name 去重，改名视为冲突需逐项解决。 */
export function connectionKeyOf(connection: { name: string; engine?: string }): string {
  const name = connection.name.trim();
  const engine = connection.engine ? `:${connection.engine}` : '';
  return `${name.toLowerCase()}${engine}`.replace(/[^a-z0-9._-]+/g, '-');
}

export function connectionKeyOfConfig(connection: ConnectionConfig): string {
  return connectionKeyOf({ name: connection.name, engine: connection.engine });
}

/** 把一条 MySQL/PG 风格连接映射到工作区表示；secret 永不进入结果。 */
export function connectionToWorkspace(connection: ConnectionConfig): WorkspaceConnection {
  return {
    key: connectionKeyOfConfig(connection),
    name: connection.name,
    engine: connection.engine,
    color: connection.color,
    environment: connection.environment,
    groupName: connection.groupName,
    host: connection.host,
    port: connection.port,
    database: connection.database,
    username: connection.username,
    readonly: connection.readonly,
    note: connection.note,
    maskColumns: connection.maskColumns,
    ssh: connection.ssh
      ? {
          enabled: connection.ssh.enabled,
          host: connection.ssh.host,
          port: connection.ssh.port,
          user: connection.ssh.user,
          // ssh.password / privateKeyPath / passphrase 不进包。
        }
      : undefined,
    hasPassword: connection.hasPassword,
  };
}

/** 从工作区表示还原 ConnectionInput（不含任何 secret）。 */
export function connectionFromWorkspace(connection: WorkspaceConnection): Record<string, unknown> {
  return {
    name: connection.name,
    engine: connection.engine,
    ...(connection.color ? { color: connection.color } : {}),
    ...(connection.environment ? { environment: connection.environment } : {}),
    ...(connection.groupName ? { groupName: connection.groupName } : {}),
    ...(connection.host ? { host: connection.host } : {}),
    ...(connection.port ? { port: connection.port } : {}),
    ...(connection.database ? { database: connection.database } : {}),
    ...(connection.username ? { username: connection.username } : {}),
    ...(connection.readonly ? { readonly: true } : {}),
    ...(connection.note ? { note: connection.note } : {}),
    ...(connection.maskColumns && connection.maskColumns.length ? { maskColumns: connection.maskColumns } : {}),
    ...(connection.ssh ? { ssh: connection.ssh } : {}),
    // 待补凭据：ui 列表据此显示「需补全」徽标，连接测试前先让用户填。
    imported: true,
    hasPassword: false,
  };
}

/** 确定性导出：数组按 key 排序，丢弃机器相关的时间戳与 id，结果可读、可 diff。 */
export function normalizeManifest(manifest: WorkspaceManifest): WorkspaceManifest {
  const sortByKey = <T extends { key: string }>(items: T[]) => [...items].sort((a, b) => a.key.localeCompare(b.key));
  const sortBench = (items: WorkspaceBenchScope[]) =>
    [...items].sort((a, b) => `${a.connectionKey}/${a.database}`.localeCompare(`${b.connectionKey}/${b.database}`));
  /** WorkspaceCard 已是不含运行时字段的可移植表示，此处挑出全部字段做幂等裁剪（防御输入里带多余字段）。 */
  const withoutRuntime = (card: WorkspaceCard): WorkspaceCard => ({
    title: card.title,
    database: card.database,
    sql: card.sql,
    chartType: card.chartType,
    x: card.x,
    y: card.y,
    timeColumn: card.timeColumn,
    span: card.span,
    source: card.source,
    pinned: card.pinned,
  });
  return {
    ...manifest,
    exportedAt: '',
    connections: sortByKey(manifest.connections).map((connection) => stripConnectionRuntime(connection)),
    dashboards: [...manifest.dashboards]
      .sort((a, b) => `${a.connectionKey ?? ''}/${a.database ?? ''}`.localeCompare(`${b.connectionKey ?? ''}/${b.database ?? ''}`))
      .map((dashboard) => ({
        ...dashboard,
        cards: [...dashboard.cards].map(withoutRuntime).sort((a, b) => a.title.localeCompare(b.title)),
        schedule: dashboard.schedule,
      })),
    benches: sortBench(manifest.benches).map((bench) => ({
      ...bench,
      questions: [...bench.questions].sort((a, b) => a.question.localeCompare(b.question)),
    })),
    pipelines: [...manifest.pipelines]
      .sort((a, b) => (a.name ?? '').localeCompare(b.name ?? ''))
      .map((pipeline) => ({
        ...pipeline,
        spec: redactPipelineSpec(pipeline.spec),
      })),
    memories: [...manifest.memories]
      .sort((a, b) => `${a.scopeType}:${a.scopeKey}:${a.kind}:${a.title}`.localeCompare(`${b.scopeType}:${b.scopeKey}:${b.kind}:${b.title}`))
      .map((memory) => ({ ...memory, importance: 0.5, confidence: 0.7, pinned: false })),
    aiDb: [...manifest.aiDb].sort((a, b) => `${a.connectionKey}/${a.database ?? ''}`.localeCompare(`${b.connectionKey}/${b.database ?? ''}`)),
    reports: [...manifest.reports]
      .sort((a, b) => (a.type + a.title).localeCompare(b.type + b.title))
      .map(({ id: _id, ...report }) => ({ type: report.type, title: report.title }) as WorkspaceManifest['reports'][number]),
  };
}

function stripConnectionRuntime(connection: WorkspaceConnection): WorkspaceConnection {
  return {
    ...connection,
    hasPassword: undefined,
  };
}

/**
 * 流水线 spec 脱敏：db.query 的连接 id 改 key 由导入侧回填，导出侧只剥离内联凭据。
 * 凭证应该走流水线凭证库（spec 只留 id），但历史脚本可能把密钥直接写进 headers/body：
 * 顶层与 https 请求的 headers 里带 auth/token/key/password/secret 的值一律清空。
 */
const CREDENTIAL_FIELD = /auth|token|password|passwd|secret|apikey|api[_-]?key|credential|signature/i;
const CREDENTIAL_KEY = /^(credential|token|password|passwd|secret|apikey|api[_-]?key|authorization|signature)$/i;

export function redactPipelineSpec(spec: unknown): unknown {
  if (!spec || typeof spec !== 'object') return spec;
  if (Array.isArray(spec)) return spec.map(redactPipelineSpec);
  const out: Record<string, unknown> = { ...(spec as Record<string, unknown>) };
  // 顶层直配字段（如 http.fetch 的 credential）按键名清空。
  for (const key of Object.keys(out)) if (CREDENTIAL_KEY.test(key) && typeof out[key] === 'string') out[key] = '';
  // keymap 结构（headers）：值里带认证语义的键清空，其余原样保留。
  if (out.headers && typeof out.headers === 'object' && !Array.isArray(out.headers)) {
    const headers = { ...(out.headers as Record<string, unknown>) };
    for (const key of Object.keys(headers)) if (CREDENTIAL_FIELD.test(key) && typeof headers[key] === 'string') headers[key] = '';
    out.headers = headers;
  }
  if (Array.isArray(out.steps)) out.steps = out.steps.map(redactPipelineSpec);
  return out;
}

/** 把连接 key 冻结在 spec 里，供导入时按 name 找到本机连接。 */
export function annotatePipelineConnections(spec: unknown, connectionKey: string): void {
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) return;
  const obj = spec as Record<string, unknown>;
  if (typeof obj.connectionId === 'string') obj.connectionKey = connectionKey;
  if (Array.isArray(obj.steps)) for (const step of obj.steps) annotatePipelineConnections(step, connectionKey);
}

/** diff：包 manifest 对比本机状态，产出逐项 add/update/identical/orphan。 */
export function diffWorkspace(manifest: WorkspaceManifest, local: WorkspaceImportContext): WorkspaceDiff {
  const items: WorkspaceDiffItem[] = [];
  const pendingConnections = new Set<string>();

  const byKey = new Map(local.connections.map((connection) => [connectionKeyOfConfig(connection), connection]));
  for (const incoming of manifest.connections) {
    const current = byKey.get(incoming.key);
    if (!current) {
      items.push({ kind: 'connection', key: incoming.key, status: 'add', incoming });
    } else if (connectionSame(current, incoming)) {
      items.push({ kind: 'connection', key: incoming.key, status: 'identical', incoming, current: toWorkspaceWithKey(current) });
    } else {
      items.push({ kind: 'connection', key: incoming.key, status: 'update', incoming, current: toWorkspaceWithKey(current) });
    }
  }
  for (const connection of byKey.values()) {
    if (!manifest.connections.some((incoming) => incoming.key === connectionKeyOfConfig(connection))) {
      items.push({ kind: 'connection', key: connectionKeyOfConfig(connection), status: 'orphan', current: toWorkspaceWithKey(connection) });
    }
  }

  for (const dashboard of manifest.dashboards) {
    const key = dashboardKey(dashboard.connectionKey);
    const currentScope = local.dashboards.find((item) => dashboardKey(item.connectionKey) === key);
    if (dashboard.connectionKey && !byKey.has(dashboard.connectionKey)) pendingConnections.add(dashboard.connectionKey);
    const incomingCards = normalizeCards(dashboard.cards);
    const currentCards = currentScope ? normalizeCards(currentScope.cards) : undefined;
    const same = currentCards !== undefined && cardsEqual(incomingCards, currentCards);
    items.push({
      kind: 'dashboard',
      key,
      status: currentScope === undefined ? 'add' : same ? 'identical' : 'update',
      incoming: { cards: incomingCards, schedule: dashboard.schedule },
      current: currentScope ? { cards: currentCards ?? [], schedule: currentScope.schedule } : undefined,
    });
  }

  for (const bench of manifest.benches) {
    const key = `${bench.connectionKey}/${bench.database}`;
    if (!byKey.has(bench.connectionKey)) pendingConnections.add(bench.connectionKey);
    const currentScope = local.benches.find((item) => item.connectionKey === bench.connectionKey && item.database === bench.database);
    const same = currentScope && benchSame(currentScope.questions, bench.questions);
    items.push({
      kind: 'bench',
      key,
      status: currentScope === undefined || !currentScope.questions.length ? 'add' : same ? 'identical' : 'update',
      incoming: bench.questions,
      current: currentScope?.questions,
    });
  }

  for (const pipeline of manifest.pipelines) {
    const key = pipeline.name;
    const current = local.pipelines.find((item) => item.name === pipeline.name);
    if (pipeline.connectionKey && !byKey.has(pipeline.connectionKey)) pendingConnections.add(pipeline.connectionKey);
    const same = current !== undefined && pipelineSpecEqual(current.spec, pipeline.spec);
    items.push({
      kind: 'pipeline',
      key,
      status: current === undefined ? 'add' : same ? 'identical' : 'update',
      incoming: { name: pipeline.name, spec: pipeline.spec, ...(pipeline.connectionKey ? { connectionKey: pipeline.connectionKey } : {}) },
      current: current && { name: current.name, spec: current.spec },
    });
  }

  for (const memory of manifest.memories) {
    const key = `${memory.scopeType}:${memory.scopeKey}:${memory.kind}:${memory.title}`;
    const current = local.memories.find(
      (item) =>
        item.scopeType === memory.scopeType &&
        item.scopeKey === memory.scopeKey &&
        item.kind === memory.kind &&
        item.title === memory.title,
    );
    const same = current !== undefined && current.content === memory.content;
    items.push({
      kind: 'memory',
      key,
      status: current === undefined ? 'add' : same ? 'identical' : 'update',
      incoming: memory,
      current,
    });
  }

  for (const aiDb of manifest.aiDb) {
    const key = `${aiDb.connectionKey}/${aiDb.database ?? ''}`;
    const current = local.aiDb.find((item) => item.connectionKey === aiDb.connectionKey && item.database === aiDb.database);
    const same = current !== undefined && current.content === aiDb.content;
    items.push({
      kind: 'aiDb',
      key,
      status: current === undefined ? 'add' : same ? 'identical' : 'update',
      incoming: aiDb,
      current,
    });
  }

  for (const report of manifest.reports) {
    const current = local.reports.find((item) => item.type === report.type && item.title === report.title);
    items.push({
      kind: 'report',
      key: `${report.type}:${report.title}`,
      status: current === undefined ? 'add' : 'identical',
      incoming: report,
      current: current && { id: current.id, type: current.type, title: current.title },
    });
  }

  return { items, pendingConnections: [...pendingConnections].sort(), version: manifest.version, manifest };
}

/** 本机当前状态快照，供 diffWorkspace 消费。 */
export interface WorkspaceImportContext {
  connections: ConnectionConfig[];
  dashboards: Array<{ connectionKey?: string; database?: string; cards: WorkspaceCard[]; schedule?: DashboardScheduleInfo }>;
  benches: Array<{ connectionKey: string; database: string; questions: BenchQuestion[] }>;
  pipelines: Array<{ name: string; spec: unknown; connectionKey?: string }>;
  memories: Memory[];
  aiDb: Array<{ connectionKey: string; database?: string; content: string }>;
  reports: Array<{ id: string; type: string; title: string }>;
}

function toWorkspaceWithKey(connection: ConnectionConfig): WorkspaceConnection {
  return { ...connectionToWorkspace(connection), key: connectionKeyOfConfig(connection) };
}

function dashboardKey(connectionKey?: string, database?: string): string {
  return `${connectionKey ?? ''}/${database ?? ''}`;
}

function normalizeCards(cards: WorkspaceCard[]): WorkspaceCard[] {
  return [...cards].sort((a, b) => a.title.localeCompare(b.title));
}

function cardsEqual(a: WorkspaceCard[], b: WorkspaceCard[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((left, i) => dashboardCardEqual(left, b[i]));
}

function dashboardCardEqual(a: WorkspaceCard, b: WorkspaceCard): boolean {
  return a.title === b.title && a.sql === b.sql && a.chartType === b.chartType && a.span === b.span && a.pinned === b.pinned;
}

function benchSame(a: BenchQuestion[], b: BenchQuestion[]): boolean {
  const norm = (question: BenchQuestion) =>
    JSON.stringify({ question: question.question, expectedSql: question.expectedSql ?? '', expectedResultHash: question.expectedResultHash ?? '', expectedTables: question.expectedTables ?? [], tags: question.tags ?? [], notes: question.notes ?? '' });
  const left = [...a].map(norm).sort();
  const right = [...b].map(norm).sort();
  return left.join('\u001f') === right.join('\u001f');
}

function pipelineSpecEqual(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

export function connectionSame(left: ConnectionConfig, right: WorkspaceConnection): boolean {
  // 工作区表示不带 options / ssl / ssh 密码：本机连接若配了这些，视为「需要确认」。
  const noLocalExtras = !left.options || JSON.stringify(left.options) === '{}';
  return (
    left.name === right.name &&
    left.host === right.host &&
    left.port === right.port &&
    left.database === right.database &&
    left.username === right.username &&
    left.engine === right.engine &&
    (left.note ?? undefined) === right.note &&
    JSON.stringify(left.maskColumns ?? []) === JSON.stringify(right.maskColumns ?? []) &&
    noLocalExtras
  );
}

/** 导出 manifest 的 JSON 字符串（Git 友好：缩进 + 末尾换行，内容确定性）。 */
export function stringifyManifest(manifest: WorkspaceManifest): string {
  return JSON.stringify(normalizeManifest(manifest), null, 2) + '\n';
}

export function parseWorkspaceManifest(text: string): { manifest?: WorkspaceManifest; error?: string } {
  try {
    const raw: unknown = JSON.parse(text);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { error: 'manifest.json 必须是对象' };
    const manifest = raw as WorkspaceManifest;
    if (manifest.version !== WORKSPACE_MANIFEST_VERSION) return { error: `不支持的 manifest 版本：${manifest.version}` };
    if (!Array.isArray(manifest.connections) || !Array.isArray(manifest.dashboards)) return { error: 'manifest 缺少 connections 或 dashboards' };
    return { manifest };
  } catch {
    return { error: 'manifest.json 不是合法 JSON' };
  }
}
