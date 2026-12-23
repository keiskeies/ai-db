import type { DataModel, DbObjectKind, DialectId, Engine, QueryLanguage, Transport } from './types';

export type EngineFamily = DialectId | 'mongodb' | 'redis' | 'graph' | 'vector' | 'search' | 'cassandra' | 'timeseries';

export interface EngineCapabilities {
  /** 对象树中该引擎支持的对象类型。 */
  objects: DbObjectKind[];
  ddl: boolean;
  explain: boolean;
  multiStatement: boolean;
  structureSync: boolean;
  dataCompare: boolean;
  backup: 'sql' | 'json' | 'none';
  gridEdit: boolean;
  users: boolean;
  /** 可在对象树里创建并删除集合/索引；只有实现了建删对象的驱动才置真。 */
  objectLifecycle?: boolean;
  /** 可批量写入与删除文档/向量点（驱动实现了 DocumentWriteDriver）。 */
  documentWrite?: boolean;
  /** 可在对象信息面板里创建/删除索引（驱动实现了 CollectionIndexDriver）。 */
  indexManage?: boolean;
  /** 可给已有对象追加字段（ES/OpenSearch 的 mapping、Weaviate 的 property）。 */
  fieldAdd?: boolean;
  /** 结果网格可双击整条记录读取并写回（驱动实现了 DocumentReadDriver）。 */
  recordEdit?: boolean;
  /** 可按时序行协议写入（InfluxDB v3 的 SQL 只读，写入走 /api/v3/write_lp）。 */
  lineProtocolWrite?: boolean;
  /** 支持跨请求事务 begin/commit/rollback（驱动固定一条池内连接）。 */
  transactions?: boolean;
}

export interface EngineMeta {
  id: Engine;
  label: string;
  /** 方言家族；协议别名复用同一家族。 */
  family: EngineFamily;
  model: DataModel;
  /** 用哪个驱动实现。 */
  transport: Transport;
  /** SQL 方言；非 SQL 引擎为空。 */
  dialect?: DialectId;
  languages: QueryLanguage[];
  capabilities: EngineCapabilities;
  defaultPort?: number;
  defaultUsername?: string;
  /** 非关系型引擎的默认数据库/DB 索引。 */
  defaultDatabase?: string;
  fileBased: boolean;
  supportsSsh: boolean;
  supportsSsl: boolean;
  description: string;
  /** 已知限制或连接注意事项，UI 可展示。 */
  notes?: string;
  color: string;
}

function relational(overrides: Partial<EngineCapabilities> = {}): EngineCapabilities {
  return {
    objects: ['table', 'view'],
    ddl: true,
    explain: true,
    multiStatement: true,
    structureSync: true,
    dataCompare: true,
    backup: 'sql',
    gridEdit: true,
    users: true,
    ...overrides,
  };
}

export const ENGINES: EngineMeta[] = [
  {
    id: 'sqlite',
    label: 'SQLite',
    family: 'sqlite',
    model: 'relational',
    transport: 'sqlite-file',
    dialect: 'sqlite',
    languages: ['sql'],
    capabilities: relational({ users: false, transactions: true }),
    fileBased: true,
    supportsSsh: false,
    supportsSsl: false,
    description: '嵌入式文件数据库，零服务端',
    color: '#38BDF8',
  },
  {
    id: 'mysql',
    label: 'MySQL',
    family: 'mysql',
    model: 'relational',
    transport: 'mysql',
    dialect: 'mysql',
    languages: ['sql'],
    capabilities: relational({ transactions: true }),
    defaultPort: 3306,
    defaultUsername: 'root',
    fileBased: false,
    supportsSsh: true,
    supportsSsl: true,
    description: '最流行的开源关系型数据库',
    color: '#F59E0B',
  },
  {
    id: 'mariadb',
    label: 'MariaDB',
    family: 'mysql',
    model: 'relational',
    transport: 'mysql',
    dialect: 'mysql',
    languages: ['sql'],
    capabilities: relational(),
    defaultPort: 3306,
    defaultUsername: 'root',
    fileBased: false,
    supportsSsh: true,
    supportsSsl: true,
    description: 'MySQL 兼容分支，协议一致',
    color: '#22D3EE',
  },
  {
    id: 'postgresql',
    label: 'PostgreSQL',
    family: 'postgres',
    model: 'relational',
    transport: 'postgres',
    dialect: 'postgres',
    languages: ['sql'],
    capabilities: relational({ transactions: true }),
    defaultPort: 5432,
    defaultUsername: 'postgres',
    fileBased: false,
    supportsSsh: true,
    supportsSsl: true,
    description: '功能完备的开源对象关系数据库',
    color: '#60A5FA',
  },
  {
    id: 'cockroachdb',
    label: 'CockroachDB',
    family: 'postgres',
    model: 'relational',
    transport: 'postgres',
    dialect: 'postgres',
    languages: ['sql'],
    capabilities: relational(),
    defaultPort: 26257,
    defaultUsername: 'postgres',
    fileBased: false,
    supportsSsh: true,
    supportsSsl: true,
    description: '云原生分布式 SQL，PG 协议兼容',
    color: '#A78BFA',
  },
  {
    id: 'timescale',
    label: 'TimescaleDB',
    family: 'postgres',
    model: 'relational',
    transport: 'postgres',
    dialect: 'postgres',
    languages: ['sql'],
    capabilities: relational(),
    defaultPort: 5432,
    defaultUsername: 'postgres',
    defaultDatabase: 'postgres',
    fileBased: false,
    supportsSsh: true,
    supportsSsl: true,
    description: 'PostgreSQL 时序扩展，超表自动分片',
    notes: '走 PostgreSQL 协议；对象树会把超表（hypertable）标注 chunk 数，时间聚合与连续聚合按 SQL 使用',
    color: '#2FB8A4',
  },
  {
    id: 'sqlserver',
    label: 'SQL Server',
    family: 'mssql',
    model: 'relational',
    transport: 'tds',
    dialect: 'mssql',
    languages: ['sql'],
    capabilities: relational({ explain: false, transactions: true }),
    defaultPort: 1433,
    defaultUsername: 'sa',
    fileBased: false,
    supportsSsh: true,
    supportsSsl: true,
    description: 'Microsoft 企业级关系数据库',
    color: '#EF4444',
  },
  {
    id: 'oracle',
    label: 'Oracle',
    family: 'oracle',
    model: 'relational',
    transport: 'oracle',
    dialect: 'oracle',
    languages: ['sql'],
    capabilities: relational({ transactions: true }),
    defaultPort: 1521,
    defaultUsername: 'system',
    fileBased: false,
    supportsSsh: true,
    supportsSsl: false,
    description: 'Oracle Database（thin 模式）',
    color: '#FB7185',
  },
  {
    id: 'clickhouse',
    label: 'ClickHouse',
    family: 'clickhouse',
    model: 'relational',
    transport: 'clickhouse-http',
    dialect: 'clickhouse',
    languages: ['sql'],
    capabilities: relational({ structureSync: false, dataCompare: false }),
    defaultPort: 8123,
    defaultUsername: 'default',
    fileBased: false,
    supportsSsh: true,
    supportsSsl: true,
    description: '列式分析型数据库（HTTP 接口）',
    color: '#FACC15',
  },
  {
    id: 'mongodb',
    label: 'MongoDB',
    family: 'mongodb',
    model: 'document',
    transport: 'mongodb',
    languages: ['mql'],
    capabilities: {
      objects: ['collection'],
      ddl: false,
      explain: false,
      multiStatement: false,
      structureSync: false,
      dataCompare: false,
      backup: 'none',
      gridEdit: false,
      users: false,
      documentWrite: true,
      indexManage: true,
      objectLifecycle: true,
      recordEdit: true,
    },
    defaultPort: 27017,
    fileBased: false,
    supportsSsh: true,
    supportsSsl: true,
    description: '文档数据库，支持 JSON 查询与聚合管道',
    notes: '字段结构按采样推断，不保证覆盖所有文档',
    color: '#10B981',
  },
  {
    id: 'redis',
    label: 'Redis',
    family: 'redis',
    model: 'keyvalue',
    transport: 'redis',
    languages: ['redis'],
    capabilities: {
      objects: ['key'],
      ddl: false,
      explain: false,
      multiStatement: false,
      structureSync: false,
      dataCompare: false,
      backup: 'none',
      gridEdit: false,
      users: false,
    },
    defaultPort: 6379,
    defaultUsername: 'default',
    defaultDatabase: '0',
    fileBased: false,
    supportsSsh: true,
    supportsSsl: true,
    description: '内存键值数据库，支持 String/Hash/List/Set/ZSet',
    notes: '对象树按 SCAN 采样，键数量很大时只展示前缀分组',
    color: '#EF4444',
  },
  {
    id: 'neo4j',
    label: 'Neo4j',
    family: 'graph',
    model: 'graph',
    transport: 'bolt',
    languages: ['cypher'],
    capabilities: {
      objects: ['node_label', 'edge_label'],
      ddl: false,
      explain: true,
      multiStatement: false,
      structureSync: false,
      dataCompare: false,
      backup: 'none',
      gridEdit: false,
      users: false,
    },
    defaultPort: 7687,
    defaultUsername: 'neo4j',
    defaultDatabase: 'neo4j',
    fileBased: false,
    supportsSsh: true,
    supportsSsl: true,
    description: '原生图数据库，使用 Cypher 查询',
    notes: '对象树展示节点标签与关系类型；节点/关系/路径结果自动切换到交互式图视图',
    color: '#22C55E',
  },
  {
    id: 'falkordb',
    label: 'FalkorDB',
    family: 'graph',
    model: 'graph',
    transport: 'falkordb',
    languages: ['cypher'],
    capabilities: {
      objects: ['node_label', 'edge_label'],
      ddl: false,
      explain: false,
      multiStatement: false,
      structureSync: false,
      dataCompare: false,
      backup: 'none',
      gridEdit: false,
      users: false,
    },
    defaultPort: 6379,
    defaultDatabase: 'aidb',
    fileBased: false,
    supportsSsh: true,
    supportsSsl: true,
    description: '基于 Redis 的图数据库，兼容 Cypher',
    notes: '走 Redis 协议（GRAPH.QUERY）；对象树展示图名、标签与关系类型，支持基础图视图',
    color: '#F43F5E',
  },
  {
    id: 'memgraph',
    label: 'Memgraph',
    family: 'graph',
    model: 'graph',
    transport: 'bolt',
    languages: ['cypher'],
    capabilities: {
      objects: ['node_label', 'edge_label'],
      ddl: false,
      explain: true,
      multiStatement: false,
      structureSync: false,
      dataCompare: false,
      backup: 'none',
      gridEdit: false,
      users: false,
    },
    defaultPort: 7687,
    defaultDatabase: 'memgraph',
    fileBased: false,
    supportsSsh: true,
    supportsSsl: true,
    description: 'Bolt/Cypher 兼容的内存图数据库',
    notes: '复用 Neo4j Bolt 驱动；多数据库与系统表能力有限',
    color: '#F97316',
  },
  {
    id: 'arangodb',
    label: 'ArangoDB',
    family: 'graph',
    model: 'graph',
    transport: 'arangodb-http',
    languages: ['aql'],
    capabilities: {
      objects: ['collection', 'edge_label'],
      objectLifecycle: true,
      indexManage: true,
      ddl: false,
      explain: false,
      multiStatement: false,
      structureSync: false,
      dataCompare: false,
      backup: 'none',
      gridEdit: false,
      users: false,
      documentWrite: true,
      recordEdit: true,
    },
    defaultPort: 8529,
    defaultUsername: 'root',
    defaultDatabase: '_system',
    fileBased: false,
    supportsSsh: true,
    supportsSsl: true,
    description: '多模型数据库（文档 + 图，AQL 查询）',
    notes: '走 HTTP /_api/cursor 执行 AQL；对象树区分文档集合与边集合，支持图结果视图',
    color: '#16A34A',
  },
  {
    id: 'dm',
    label: '达梦 DM8',
    family: 'dm',
    model: 'relational',
    transport: 'dm',
    dialect: 'dm',
    languages: ['sql'],
    capabilities: relational({ transactions: true }),
    defaultPort: 5236,
    defaultUsername: 'SYSDBA',
    defaultDatabase: 'SYSDBA',
    fileBased: false,
    supportsSsh: true,
    supportsSsl: false,
    description: '国产关系型数据库，Oracle 兼容语法',
    notes: '默认端口 5236；系统表与大小写规则需按实例验证；登录加密默认开启，实例要求非默认加密配置时可在连接设置中关闭（会降低口令传输保护）',
    color: '#B91C1C',
  },
  {
    id: 'qdrant',
    label: 'Qdrant',
    family: 'vector',
    model: 'vector',
    transport: 'qdrant-http',
    languages: ['vector'],
    capabilities: {
      objects: ['vector_collection'],
      ddl: false,
      explain: false,
      multiStatement: false,
      structureSync: false,
      dataCompare: false,
      backup: 'none',
      gridEdit: false,
      users: false,
      documentWrite: true,
      indexManage: true,
      objectLifecycle: true,
      recordEdit: true,
    },
    defaultPort: 6333,
    defaultDatabase: 'default',
    fileBased: false,
    supportsSsh: true,
    supportsSsl: true,
    description: '开源向量数据库（REST API）',
    notes: '对象树展示集合、维度与距离；查询使用 JSON（scroll/search）',
    color: '#14B8A6',
  },
  {
    id: 'milvus',
    label: 'Milvus',
    family: 'vector',
    model: 'vector',
    transport: 'milvus-http',
    languages: ['vector'],
    capabilities: {
      objects: ['vector_collection'],
      ddl: false,
      explain: false,
      multiStatement: false,
      structureSync: false,
      dataCompare: false,
      backup: 'none',
      gridEdit: false,
      users: false,
      documentWrite: true,
    },
    defaultPort: 19530,
    defaultDatabase: 'default',
    fileBased: false,
    supportsSsh: true,
    supportsSsl: true,
    description: '分布式向量数据库（REST API）',
    notes: '对象树展示 collection/schema；查询使用 JSON（query/search）',
    color: '#2563EB',
  },
  {
    id: 'weaviate',
    label: 'Weaviate',
    family: 'vector',
    model: 'vector',
    transport: 'weaviate-http',
    languages: ['vector'],
    capabilities: {
      objects: ['vector_collection'],
      ddl: false,
      explain: false,
      multiStatement: false,
      structureSync: false,
      dataCompare: false,
      backup: 'none',
      gridEdit: false,
      users: false,
      documentWrite: true,
      objectLifecycle: true,
      fieldAdd: true,
      recordEdit: true,
    },
    defaultPort: 8080,
    defaultDatabase: 'default',
    fileBased: false,
    supportsSsh: true,
    supportsSsl: true,
    description: '开源向量数据库（REST/GraphQL）',
    notes: 'API Key 填在密码字段；集合浏览与 nearVector 检索',
    color: '#A855F7',
  },
  {
    id: 'duckdb',
    label: 'DuckDB',
    family: 'sqlite',
    model: 'relational',
    transport: 'duckdb-file',
    dialect: 'sqlite',
    languages: ['sql'],
    capabilities: relational({ ddl: false, explain: true, structureSync: false, users: false }),
    fileBased: true,
    supportsSsh: false,
    supportsSsl: false,
    description: '嵌入式分析型数据库（文件 / 内存）',
    notes: '使用 SQL 工作台；可视化建表暂不开放，可手动执行 DDL',
    color: '#FBBF24',
  },
  {
    id: 'tdengine',
    label: 'TDengine',
    family: 'timeseries',
    model: 'timeseries',
    transport: 'tdengine-http',
    dialect: 'tdengine',
    languages: ['sql'],
    capabilities: {
      objects: ['table'],
      ddl: true,
      explain: true,
      multiStatement: false,
      structureSync: false,
      dataCompare: false,
      backup: 'none',
      gridEdit: false,
      users: false,
    },
    defaultPort: 6041,
    defaultUsername: 'root',
    defaultDatabase: 'power',
    fileBased: false,
    supportsSsh: true,
    supportsSsl: true,
    description: '国产时序数据库（SQL 接口）',
    notes: '走 taosAdapter REST（6041）；对象树区分超级表与子表，写入/查询用 SQL',
    color: '#0EA5E9',
  },
  {
    id: 'influxdb',
    label: 'InfluxDB',
    family: 'timeseries',
    model: 'timeseries',
    transport: 'influxdb-http',
    dialect: 'influxdb',
    languages: ['sql'],
    capabilities: {
      objects: ['table'],
      ddl: false,
      explain: true,
      multiStatement: false,
      structureSync: false,
      dataCompare: false,
      backup: 'none',
      gridEdit: false,
      users: false,
      lineProtocolWrite: true,
    },
    defaultPort: 8086,
    defaultUsername: '',
    defaultDatabase: 'aidb',
    fileBased: false,
    supportsSsh: true,
    supportsSsl: true,
    description: '时序数据库（InfluxDB 3 SQL / HTTP）',
    notes: 'InfluxDB 3 通过 /api/v3/query_sql 走 DataFusion SQL：只读查询与 EXPLAIN；写入走工具栏「写入行协议」或 Agent 的 write_line_protocol',
    color: '#22D3EE',
  },
  {
    id: 'cassandra',
    label: 'Cassandra',
    family: 'cassandra',
    model: 'widecolumn',
    transport: 'cassandra',
    languages: ['cql'],
    capabilities: {
      objects: ['table', 'view'],
      ddl: false,
      explain: false,
      multiStatement: false,
      structureSync: false,
      dataCompare: false,
      backup: 'none',
      gridEdit: false,
      users: false,
    },
    defaultPort: 9042,
    fileBased: false,
    supportsSsh: true,
    supportsSsl: true,
    description: '分布式宽列数据库（CQL）',
    notes: 'CQL 控制台与 keyspace/table 浏览；不支持 JOIN，DDL 设计器关闭',
    color: '#38BDF8',
  },
  {
    id: 'scylla',
    label: 'ScyllaDB',
    family: 'cassandra',
    model: 'widecolumn',
    transport: 'cassandra',
    languages: ['cql'],
    capabilities: {
      objects: ['table', 'view'],
      ddl: false,
      explain: false,
      multiStatement: false,
      structureSync: false,
      dataCompare: false,
      backup: 'none',
      gridEdit: false,
      users: false,
    },
    defaultPort: 9042,
    fileBased: false,
    supportsSsh: true,
    supportsSsl: true,
    description: 'CQL 兼容的高性能宽列数据库',
    notes: '复用 Cassandra 驱动；CQL 控制台与 keyspace/table 浏览',
    color: '#F97316',
  },
  {
    id: 'elasticsearch',
    label: 'Elasticsearch',
    family: 'search',
    model: 'search',
    transport: 'elasticsearch-http',
    languages: ['search'],
    capabilities: {
      objects: ['index'],
      ddl: false,
      explain: false,
      multiStatement: false,
      structureSync: false,
      dataCompare: false,
      backup: 'none',
      gridEdit: false,
      users: false,
      documentWrite: true,
      objectLifecycle: true,
      fieldAdd: true,
      recordEdit: true,
    },
    defaultPort: 9200,
    defaultUsername: 'elastic',
    defaultDatabase: 'default',
    fileBased: false,
    supportsSsh: true,
    supportsSsl: true,
    description: '分布式搜索与分析引擎（JSON DSL）',
    notes: '对象树展示索引与 mapping；查询使用 _search JSON DSL',
    color: '#84CC16',
  },
  {
    id: 'opensearch',
    label: 'OpenSearch',
    family: 'search',
    model: 'search',
    transport: 'elasticsearch-http',
    languages: ['search'],
    capabilities: {
      objects: ['index'],
      ddl: false,
      explain: false,
      multiStatement: false,
      structureSync: false,
      dataCompare: false,
      backup: 'none',
      gridEdit: false,
      users: false,
      documentWrite: true,
      objectLifecycle: true,
      fieldAdd: true,
      recordEdit: true,
    },
    defaultPort: 9200,
    defaultUsername: 'admin',
    defaultDatabase: 'default',
    fileBased: false,
    supportsSsh: true,
    supportsSsl: true,
    description: 'OpenSearch 搜索与分析引擎（JSON DSL）',
    notes: '兼容 Elasticsearch _search DSL；对象树展示索引与 mapping',
    color: '#3B82F6',
  },
  {
    id: 'kingbase',
    label: '人大金仓 KingbaseES',
    family: 'postgres',
    model: 'relational',
    transport: 'postgres',
    dialect: 'postgres',
    languages: ['sql'],
    capabilities: relational(),
    defaultPort: 54321,
    fileBased: false,
    supportsSsh: true,
    supportsSsl: true,
    description: 'PostgreSQL 兼容的国产集中式数据库',
    notes: '走 PG 协议；个别系统函数与大小写规则需按实例验证',
    color: '#2563EB',
  },
  {
    id: 'opengauss',
    label: 'openGauss',
    family: 'postgres',
    model: 'relational',
    transport: 'postgres',
    dialect: 'postgres',
    languages: ['sql'],
    capabilities: relational(),
    defaultPort: 5432,
    fileBased: false,
    supportsSsh: true,
    supportsSsl: true,
    description: '华为开源 PostgreSQL 系数据库',
    notes: 'sha256 / md5sha256 / SM3 认证已内置',
    color: '#0EA5E9',
  },
  {
    id: 'gaussdb',
    label: '华为 GaussDB',
    family: 'postgres',
    model: 'relational',
    transport: 'postgres',
    dialect: 'postgres',
    languages: ['sql'],
    capabilities: relational(),
    defaultPort: 5432,
    fileBased: false,
    supportsSsh: true,
    supportsSsl: true,
    description: '华为商业版分布式/集中式数据库',
    notes: '不同版本认证方式不同；DWS 变体端口与函数存在差异',
    color: '#DC2626',
  },
  {
    id: 'oceanbase',
    label: 'OceanBase',
    family: 'mysql',
    model: 'relational',
    transport: 'mysql',
    dialect: 'mysql',
    languages: ['sql'],
    capabilities: relational(),
    defaultPort: 2881,
    defaultUsername: 'root',
    fileBased: false,
    supportsSsh: true,
    supportsSsl: true,
    description: '蚂蚁集团分布式关系数据库（MySQL 模式）',
    notes: '当前只接 MySQL 模式；Oracle 模式驱动链路需单独验证',
    color: '#0F766E',
  },
  {
    id: 'tidb',
    label: 'TiDB',
    family: 'mysql',
    model: 'relational',
    transport: 'mysql',
    dialect: 'mysql',
    languages: ['sql'],
    capabilities: relational(),
    defaultPort: 4000,
    defaultUsername: 'root',
    fileBased: false,
    supportsSsh: true,
    supportsSsl: true,
    description: '分布式 HTAP 数据库，MySQL 协议兼容',
    notes: '外键与部分 MySQL 函数行为存在差异',
    color: '#E11D48',
  },
  {
    id: 'polardb',
    label: 'PolarDB',
    family: 'mysql',
    model: 'relational',
    transport: 'mysql',
    dialect: 'mysql',
    languages: ['sql'],
    capabilities: relational(),
    defaultPort: 3306,
    defaultUsername: 'root',
    fileBased: false,
    supportsSsh: true,
    supportsSsl: true,
    description: '阿里云 MySQL 兼容云原生数据库',
    color: '#7C3AED',
  },
  {
    id: 'tdsql',
    label: 'TDSQL',
    family: 'mysql',
    model: 'relational',
    transport: 'mysql',
    dialect: 'mysql',
    languages: ['sql'],
    capabilities: relational(),
    defaultPort: 3306,
    defaultUsername: 'root',
    fileBased: false,
    supportsSsh: true,
    supportsSsl: true,
    description: '腾讯分布式数据库，MySQL 协议兼容',
    color: '#0891B2',
  },
  {
    id: 'gbase8a',
    label: 'GBase 8a',
    family: 'mysql',
    model: 'relational',
    transport: 'mysql',
    dialect: 'mysql',
    languages: ['sql'],
    capabilities: relational({ ddl: false, structureSync: false, users: false, backup: 'none' }),
    defaultPort: 5258,
    fileBased: false,
    supportsSsh: true,
    supportsSsl: true,
    description: '南大通用分析型数据库，MySQL 协议兼容',
    notes: 'DDL 与系统表能力弱于 MySQL，设计器功能需按实例验证',
    color: '#65A30D',
  },
  {
    id: 'doris',
    label: 'Apache Doris',
    family: 'mysql',
    model: 'relational',
    transport: 'mysql',
    dialect: 'mysql',
    languages: ['sql'],
    capabilities: relational({ ddl: false, structureSync: false, dataCompare: false, users: false, backup: 'none' }),
    defaultPort: 9030,
    defaultUsername: 'root',
    fileBased: false,
    supportsSsh: true,
    supportsSsl: true,
    description: '实时分析型 MPP 数据库（MySQL FE 协议）',
    notes: '不支持外键与事务型 DML 语义，DDL 有异步生效延迟',
    color: '#F97316',
  },
  {
    id: 'starrocks',
    label: 'StarRocks',
    family: 'mysql',
    model: 'relational',
    transport: 'mysql',
    dialect: 'mysql',
    languages: ['sql'],
    capabilities: relational({ ddl: false, structureSync: false, dataCompare: false, users: false, backup: 'none' }),
    defaultPort: 9030,
    defaultUsername: 'root',
    fileBased: false,
    supportsSsh: true,
    supportsSsl: true,
    description: '高性能分析型数据库（MySQL 协议）',
    notes: '不支持外键与事务型 DML 语义',
    color: '#EAB308',
  },
  {
    id: 'highgo',
    label: '瀚高 HighGo',
    family: 'postgres',
    model: 'relational',
    transport: 'postgres',
    dialect: 'postgres',
    languages: ['sql'],
    capabilities: relational(),
    defaultPort: 5866,
    fileBased: false,
    supportsSsh: true,
    supportsSsl: true,
    description: 'PostgreSQL 系国产数据库',
    color: '#14B8A6',
  },
  {
    id: 'vastbase',
    label: 'Vastbase',
    family: 'postgres',
    model: 'relational',
    transport: 'postgres',
    dialect: 'postgres',
    languages: ['sql'],
    capabilities: relational(),
    defaultPort: 5432,
    fileBased: false,
    supportsSsh: true,
    supportsSsl: true,
    description: '海量数据 PostgreSQL 系数据库',
    notes: '沿用 openGauss 私有 sha256 / SM3 认证，已内置兼容',
    color: '#6366F1',
  },
  {
    id: 'ivorysql',
    label: 'IvorySQL',
    family: 'postgres',
    model: 'relational',
    transport: 'postgres',
    dialect: 'postgres',
    languages: ['sql'],
    capabilities: relational(),
    defaultPort: 5432,
    fileBased: false,
    supportsSsh: true,
    supportsSsl: true,
    description: '兼容 Oracle 的 PostgreSQL 系数据库',
    color: '#0D9488',
  },
  {
    id: 'greatsql',
    label: 'GreatSQL',
    family: 'mysql',
    model: 'relational',
    transport: 'mysql',
    dialect: 'mysql',
    languages: ['sql'],
    capabilities: relational(),
    defaultPort: 3306,
    defaultUsername: 'root',
    fileBased: false,
    supportsSsh: true,
    supportsSsl: true,
    description: 'MySQL 兼容的国产开源数据库',
    color: '#D97706',
  },
  {
    id: 'goldendb',
    label: 'GoldenDB',
    family: 'mysql',
    model: 'relational',
    transport: 'mysql',
    dialect: 'mysql',
    languages: ['sql'],
    capabilities: relational(),
    defaultPort: 3306,
    fileBased: false,
    supportsSsh: true,
    supportsSsl: true,
    description: '中兴通讯分布式数据库，MySQL 协议兼容',
    color: '#BE123C',
  },
];

export function engineMeta(engine: Engine): EngineMeta {
  return ENGINES.find((item) => item.id === engine) ?? ENGINES[0];
}

export function engineDefaultPort(engine: Engine): number | undefined {
  return engineMeta(engine).defaultPort;
}

export const PROBE_RANK: Engine[] = ['mysql', 'postgresql', 'mongodb', 'redis', 'sqlserver', 'clickhouse', 'oracle', 'elasticsearch', 'neo4j'];

/** Port hints narrow the search but never assert an engine; same-port products share a transport. */
export function probeCandidates(port?: number): Engine[] {
  if (port !== undefined) {
    const matched = ENGINES.filter((item) => !item.fileBased && item.defaultPort === port);
    if (matched.length) return matched.map((item) => item.id);
  }
  return [...PROBE_RANK];
}

/** 该引擎能否在对象树中创建并删除集合/索引（驱动实现了对象生命周期）。 */
export function managesObjects(engine: Engine): boolean {
  return engineMeta(engine).capabilities.objectLifecycle === true;
}

/** 该引擎能否批量写入/删除文档或向量点。 */
export function writesDocuments(engine: Engine): boolean {
  return engineMeta(engine).capabilities.documentWrite === true;
}

/** 该引擎能否在对象信息面板里创建/删除索引。 */
export function managesIndexes(engine: Engine): boolean {
  return engineMeta(engine).capabilities.indexManage === true;
}

const ES_FIELD_TYPES = ['text', 'keyword', 'boolean', 'integer', 'long', 'float', 'double', 'date', 'ip', 'nested', 'object'];
const WEAVIATE_FIELD_TYPES = ['text', 'int', 'number', 'boolean', 'date'];

/** 该引擎能否给已有对象追加字段。 */
export function addField(engine: Engine): boolean {
  return engineMeta(engine).capabilities.fieldAdd === true;
}

/**
 * 该引擎能否在对象树中创建/删除/重命名数据库。
 * 与 gateway 的 databaseOps 保持一致：SQL 引擎且非文件型；Oracle 的 CREATE DATABASE
 * 是实例级操作、SQLite/DuckDB 用文件/ATTACH 管理库，都不走 CREATE DATABASE 语句。
 * 重命名只有 PG 系（含国产 PG 兼容库）、SQL Server、ClickHouse 有可用语句。
 */
export function managesDatabases(engine: Engine): { create: boolean; drop: boolean; rename: boolean } {
  const meta = engineMeta(engine);
  const none = { create: false, drop: false, rename: false };
  if (!meta.dialect) return none;
  if (engine === 'sqlite' || engine === 'duckdb' || engine === 'oracle') return none;
  const rename = meta.family === 'postgres' || engine === 'sqlserver' || engine === 'clickhouse';
  return { create: true, drop: true, rename };
}

/** 结果网格能否双击打开整条记录编辑（先读回原文再整体写回）。 */
export function editsRecords(engine: Engine): boolean {
  return engineMeta(engine).capabilities.recordEdit === true;
}

/** 该引擎能否按时序行协议写入（InfluxDB v3 的 SQL 只读）。 */
export function writesLineProtocol(engine: Engine): boolean {
  return engineMeta(engine).capabilities.lineProtocolWrite === true;
}

/** 该引擎是否支持跨请求事务（begin/commit/rollback）。 */
export function supportsTransactions(engine: Engine): boolean {
  return engineMeta(engine).capabilities.transactions === true;
}

/**
 * 内部原子写入 / 一致性快照可按事务会话执行的 MySQL、PostgreSQL 协议兼容别名。
 *
 * 这些引擎复用 MySQL / PostgreSQL 驱动（已实现 TransactionDriver），方言 SQL 也按同一家族生成，
 * 因此「多语句必须一起成功或一起回滚」的内部路径（流水线写入、数据对比快照、传输替换、备份恢复、一致性备份）
 * 可以使用事务。但产品没有逐个实测它们的交互式事务语义（docs/09 §7 已注明协议别名没有独立产品/版本矩阵），
 * 所以不放宽 `capabilities.transactions`：UI 的 /tx/begin 与 Agent 事务工具仍只开放已逐个验证的六个引擎。
 *
 * 放行标准：与 MySQL / PostgreSQL 同协议、复用同一事务驱动、capabilities.ddl 为真（不是只读或分析型兼容库）。
 * 明确排除：
 * - doris、starrocks、gbase8a：MySQL 协议但 capabilities.ddl 为 false（DDL / 事务型 DML 语义弱于 MySQL）；
 * - duckdb：dialect 标记为 sqlite 但 capabilities.ddl 为 false，且驱动未实现 TransactionDriver；
 * - clickhouse、tdengine、influxdb：分析 / 时序型，不提供行级事务；
 * - cockroachdb：PostgreSQL 协议，但默认隔离级别与 PostgreSQL 不同（官方 REPEATABLE READ 默认关闭），需单独验证后再说。
 */
const TRANSACTIONAL_WRITE_ALIASES: ReadonlySet<Engine> = new Set<Engine>([
  // MySQL 协议：复用 MysqlDriver 的事务实现。
  'mariadb', 'oceanbase', 'tidb', 'polardb', 'tdsql', 'greatsql', 'goldendb',
  // PostgreSQL 协议：复用 PostgresDriver 的事务实现。
  'timescale', 'kingbase', 'opengauss', 'gaussdb', 'highgo', 'vastbase', 'ivorysql',
]);

/**
 * 该引擎能否用于内部原子写入 / 一致性快照的事务会话（supportsTransactions 的真子集之外再含 14 个协议别名）。
 * 只供 gateway 内部路径传给 beginTransaction 的 `atomicWrite` 选项使用；不代表 UI / Agent 的跨请求事务可用。
 */
export function supportsTransactionalWrites(engine: Engine): boolean {
  return supportsTransactions(engine) || TRANSACTIONAL_WRITE_ALIASES.has(engine);
}

/** 追加字段时可选的类型；不支持的引擎返回空数组。 */
export function fieldTypeOptions(engine: Engine): string[] {
  if (!addField(engine)) return [];
  return engineMeta(engine).transport === 'weaviate-http' ? [...WEAVIATE_FIELD_TYPES] : [...ES_FIELD_TYPES];
}

export function isEngine(value: unknown): value is Engine {
  return typeof value === 'string' && ENGINES.some((item) => item.id === value);
}

export const ENGINE_IDS: Engine[] = ENGINES.map((item) => item.id);

export function isSqlEngine(engine: Engine): boolean {
  return Boolean(engineMeta(engine).dialect);
}

/** 把产品引擎归一化为 SQL 方言；非 SQL 引擎调用会抛错，避免静默生成错误 SQL。 */
export function dialectOf(engine: Engine): DialectId {
  const dialect = engineMeta(engine).dialect;
  if (!dialect) throw new Error(`${engineMeta(engine).label} 不使用 SQL 方言`);
  return dialect;
}

export function engineUsesSchema(engine: Engine): boolean {
  const dialect = engineMeta(engine).dialect;
  return (
    dialect === 'postgres' ||
    dialect === 'mssql' ||
    dialect === 'oracle' ||
    dialect === 'clickhouse' ||
    dialect === 'dm' ||
    engine === 'cassandra' ||
    engine === 'scylla'
  );
}
