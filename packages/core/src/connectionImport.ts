import type { Engine, SshConfig } from './types';

/**
 * 连接导入（docs/28 §A5 / 工作流 D）：把外部工具导出的连接配置迁移进来。
 * 第一优先是 DBeaver 的 data-sources.json——结构化、解析成本最低。
 *
 * 隐私红线：解析只产出「需要补凭据」的标记，绝不把明文密码带进 AiDB；
 * 导入后由用户在首次连接时补密码。这是「迁移连接」而非「窃取凭据」。
 */

/** DBeaver data-sources.json 里一条数据源的原始形状。 */
export interface DBeaverDataSource {
  type?: unknown;
  name?: unknown;
  description?: unknown;
  properties?: Record<string, unknown>;
}

/** 解析出的一条可导入候选：字段已映射到 AiDB，密码被剥离。 */
export interface ConnectionImportItem {
  name: string;
  engine: Engine;
  host?: string;
  port?: number;
  database?: string;
  username?: string;
  ssh?: SshConfig;
  /** 源里带过密码（或 SSH 密码）：导入后标记「需补全凭据」。 */
  needsCredentials: boolean;
  /** 去重用：文件型用路径，网络型用 host|port|database|username。 */
  dedupKey: string;
}

/** 解析结果：能导的候选 + 被跳过的原因。 */
export interface ConnectionImportResult {
  items: ConnectionImportItem[];
  skipped: Array<{ name: string; reason: string }>;
}

/** DBeaver 引擎标识 → AiDB 引擎。未收录的进 unsupported 兜底。 */
const DBEAVER_ENGINE_MAP: Record<string, Engine> = {
  mysql: 'mysql',
  mariadb: 'mariadb',
  postgresql: 'postgresql',
  pgsql: 'postgresql',
  sqlite: 'sqlite',
  duckdb: 'duckdb',
  sqlserver: 'sqlserver',
  mssql: 'sqlserver',
  oracle: 'oracle',
  clickhouse: 'clickhouse',
  mongo: 'mongodb',
  mongodb: 'mongodb',
  redis: 'redis',
  neo4j: 'neo4j',
  cassandra: 'cassandra',
  elasticsearch: 'elasticsearch',
  opensearch: 'opensearch',
};

/** 文件型引擎：DBeaver 把路径放在 properties.path（或 url），映射到 AiDB 的 database。 */
const FILE_ENGINES: ReadonlySet<Engine> = new Set<Engine>(['sqlite', 'duckdb']);

function asString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const out = value.trim();
  return out ? out : undefined;
}

/** DBeaver 的 port 常是字符串；转数字并校验范围，坏值当没填。 */
function asPort(value: unknown): number | undefined {
  const n = typeof value === 'string' ? Number(value) : typeof value === 'number' ? value : NaN;
  if (!Number.isInteger(n) || n < 1 || n > 65535) return undefined;
  return n;
}

function firstString(...values: unknown[]): string | undefined {
  for (const v of values) {
    const s = asString(v);
    if (s) return s;
  }
  return undefined;
}

/** 文件型引擎的路径：优先 properties.path，其次 url。 */
function filePathOf(props: Record<string, unknown>): string | undefined {
  return firstString(props.path, props.url);
}

/**
 * 从 properties 里抽出 SSH 隧道配置；没有 sshHost 就返回 undefined。
 * 密码/私钥一律不进 AiDB，只留「需要补全」的开关与已知的 host/port/user。
 */
function sshFrom(props: Record<string, unknown>): SshConfig | undefined {
  const host = asString(props.sshHost);
  if (!host) return undefined;
  return {
    enabled: true,
    host,
    port: asPort(props.sshPort) ?? 22,
    user: asString(props.sshUser) ?? 'root',
    // 明文的 SSH 密码/私钥不进 AiDB，只留「已配 SSH、需补全」的骨架。
    authMethod: 'password',
  };
}

/**
 * 解析 DBeaver data-sources.json（可以是字符串或已解析的数组）。
 * - 不识别的引擎进 skipped，不静默丢弃。
 * - 同 dedupKey 重复默认只留第一条。
 */
export function importDBeaverConnections(input: string | DBeaverDataSource[] | unknown): ConnectionImportResult {
  let raw: unknown = input;
  if (typeof input === 'string') {
    try {
      raw = JSON.parse(input);
    } catch {
      return { items: [], skipped: [{ name: '', reason: 'JSON 无法解析' }] };
    }
  }
  const list = Array.isArray(raw) ? raw : [];

  const result: ConnectionImportResult = { items: [], skipped: [] };
  const seen = new Set<string>();

  for (const entry of list) {
    if (!entry || typeof entry !== 'object') continue;
    const source = entry as DBeaverDataSource;
    const name = asString(source.name) ?? '(未命名)';
    const engine = DBEAVER_ENGINE_MAP[String(source.type ?? '').toLowerCase()];

    if (!engine) {
      result.skipped.push({ name, reason: `不支持的引擎类型：${String(source.type ?? '?')}` });
      continue;
    }

    const props = source.properties ?? {};
    const item: ConnectionImportItem = {
      name,
      engine,
      needsCredentials: false,
      dedupKey: '',
    };

    if (FILE_ENGINES.has(engine)) {
      const path = filePathOf(props);
      if (!path) {
        result.skipped.push({ name, reason: '文件型连接缺少文件路径' });
        continue;
      }
      item.database = path;
      item.dedupKey = `file:${engine}:${path}`;
    } else {
      item.host = firstString(props.host, props.hostname);
      item.port = asPort(props.port);
      // DBeaver 的 database 有时叫 schema，两者都兜一下。
      item.database = firstString(props.database, props.schema);
      item.username = firstString(props.username, props.user);
      item.dedupKey = `net:${engine}:${item.host ?? ''}:${item.port ?? ''}:${item.database ?? ''}:${item.username ?? ''}`;
    }

    const password = firstString(props.password, props.userPassword);
    const sshPassword = firstString(props.sshPassword, props.sshUserPassword);
    item.needsCredentials = Boolean(password || sshPassword);
    const ssh = sshFrom(props);
    if (ssh) item.ssh = ssh;

    if (seen.has(item.dedupKey)) {
      result.skipped.push({ name, reason: '与已导入连接重复（同 host/port/库/用户）' });
      continue;
    }
    seen.add(item.dedupKey);
    result.items.push(item);
  }

  return result;
}

/**
 * 把一条候选映射成 AiDB 的 ConnectionInput 形状（供网关 / 桌面端建连接用）。
 * 刻意不带 password/sshPassword：明文凭据不进 AiDB，由 hasPassword 标记待补全。
 */
export function importItemToPayload(item: ConnectionImportItem): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    name: item.name,
    engine: item.engine,
    imported: true,
  };
  if (item.host !== undefined) payload.host = item.host;
  if (item.port !== undefined) payload.port = item.port;
  if (item.database !== undefined) payload.database = item.database;
  if (item.username !== undefined) payload.username = item.username;
  if (item.ssh) {
    payload.ssh = { ...item.ssh, password: undefined, privateKeyPath: undefined };
  }
  // 标记「需要补凭据」：让 UI 列表带「待补全」徽标。
  if (item.needsCredentials) payload.hasPassword = false;
  payload.imported = true;
  return payload;
}
