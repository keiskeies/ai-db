import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type {
  BenchQuestion,
  ConnectionConfig,
  DashboardCard,
  DashboardScheduleInfo,
  Memory,
  PipelineInfo,
  PipelineSpec,
} from '@aidb/core';
import {
  annotatePipelineConnections,
  connectionFromWorkspace,
  connectionKeyOfConfig,
  connectionToWorkspace,
  diffWorkspace,
  normalizeManifest,
  parseWorkspaceManifest,
  stringifyManifest,
  type WorkspaceConflictChoice,
  type WorkspaceDiff,
  type WorkspaceImporter,
  type WorkspaceImportDecision,
  type WorkspaceImportResult,
  type WorkspaceManifest,
} from '@aidb/core';
import type { ArtifactInfo } from '@aidb/core';
import type { Store } from '../store';
import type { GatewayConfig } from '../config';
import { briefPathForDatabase } from './databaseBrief';

/**
 * 工作区包（docs/28 E1）的网关执行器：从 store 读出现状组成 manifest，
 * 计算与包内内容的 diff，按逐项决策写入。所有写操作都走 store 服务端，
 * 保证与 REST 相同的边界（含读/写 scope、凭据加密）。
 */

const MEMORY_KINDS = ['glossary', 'sql_example'] as const;

type ScopeType = 'global' | 'connection' | 'database' | 'table';

/** 记忆的 scopeKey 里嵌着连接 id（connection=id，database=id/db，table=id/tbl:col），
 *  换机器不通用。导出时把 id 前缀换成工作区 key，导入时按本地连接 key 换回。 */
export function scopeKeyToWorkspace(scopeType: ScopeType, scopeKey: string, idToKey: Map<string, string>): string {
  if (scopeType === 'global' || !scopeKey) return scopeKey;
  const first = scopeKey.split('/')[0];
  const key = idToKey.get(first);
  if (!key) return scopeKey;
  return scopeKey.replace(first, key);
}

export function scopeKeyFromWorkspace(scopeType: ScopeType, scopeKey: string, keyToId: Map<string, string>): string {
  if (scopeType === 'global' || !scopeKey) return scopeKey;
  const first = scopeKey.split('/')[0];
  const id = keyToId.get(first);
  if (!id) return scopeKey;
  return scopeKey.replace(first, id);
}

function idToKeyMap(store: Store): Map<string, string> {
  return new Map(store.listConnections().map((connection) => [connection.id, connectionKeyOfConfig(connection)]));
}

function keyToIdMap(store: Store): Map<string, string> {
  return new Map(store.listConnections().map((connection) => [connectionKeyOfConfig(connection), connection.id]));
}

function briefPathOf(home: string, connection: ConnectionConfig, database?: string): string {
  // 与 databaseBrief.defaultBriefPath 保持一致：context/<connId>/<db>/AI_DB.md。
  return briefPathForDatabase(home, connection, database ?? connection.database);
}

export function buildWorkspaceManifest(store: Store, config: GatewayConfig): WorkspaceManifest {
  const connections = store.listConnections();
  const connectionById = new Map(connections.map((connection) => [connection.id, connection]));

  const dashboards: WorkspaceManifest['dashboards'] = [];
  for (const connection of connections) {
    const databases = new Set<string>([...store.listDashboardDatabases(connection.id), ...(connection.database ? [connection.database] : [])]);
    for (const database of databases) {
      const cards = store.listDashboardCards(connection.id, database || undefined);
      if (!cards.length) continue;
      dashboards.push({
        connectionKey: connectionKeyOfConfig(connection),
        database: database || '',
        cards,
        schedule: store.getDashboardSchedule(connection.id, database || undefined),
      });
    }
  }

  const benches: WorkspaceManifest['benches'] = [];
  for (const connection of connections) {
    const databases = new Set<string>([...store.listBenchDatabases(connection.id)]);
    for (const database of databases) {
      const questions = store.listBenchQuestions(connection.id, database || undefined);
      if (!questions.length) continue;
      benches.push({ connectionKey: connectionKeyOfConfig(connection), database: database || '', questions });
    }
  }

  const pipelines: WorkspaceManifest['pipelines'] = store.listPipelines().map((pipeline) => {
    const conn = pipeline.connectionId ? connectionById.get(pipeline.connectionId) : undefined;
    return {
      name: pipeline.name,
      description: pipeline.description,
      connectionId: pipeline.connectionId,
      connectionKey: conn ? connectionKeyOfConfig(conn) : undefined,
      database: pipeline.database,
      spec: pipeline.spec,
      enabled: pipeline.enabled,
    };
  });

  const memories: WorkspaceManifest['memories'] = store
    .listMemories({ kinds: [...MEMORY_KINDS] })
    .map((memory) => ({
      scopeType: memory.scopeType,
      scopeKey: scopeKeyToWorkspace(memory.scopeType, memory.scopeKey, idToKeyMap(store)),
      kind: memory.kind,
      title: memory.title,
      content: memory.content,
      tags: memory.tags,
      synonyms: memory.synonyms,
      importance: memory.importance,
      confidence: memory.confidence,
      pinned: memory.pinned,
    }));

  const aiDb: WorkspaceManifest['aiDb'] = [];
  for (const connection of connections) {
    // 一个连接可以有多份 brief（会话切过不同 database）：逐条导出，不能只取默认库那条。
    for (const brief of store.listDatabaseBriefs(connection.id)) {
      try {
        aiDb.push({ connectionKey: connectionKeyOfConfig(connection), database: brief.database, content: readFileSync(brief.path, 'utf8') });
      } catch {
        /* brief 文件缺失时不进包 */
      }
    }
  }

  const reports: WorkspaceManifest['reports'] = store
    .listArtifacts({ type: 'report' })
    .map((artifact: ArtifactInfo) => ({ id: artifact.id, type: artifact.type, title: artifact.title }));

  return normalizeManifest({ version: 1, exportedAt: new Date().toISOString(), connections: connections.map(connectionToWorkspace), dashboards, benches, pipelines, memories, aiDb, reports });
}

export function workspaceDiff(store: Store, config: GatewayConfig, manifest: WorkspaceManifest): WorkspaceDiff {
  const context = buildImportContext(store, config);
  return diffWorkspace(manifest, context);
}

function buildImportContext(store: Store, config: GatewayConfig): Parameters<typeof diffWorkspace>[1] {
  const connections = store.listConnections();
  const connectionById = new Map(connections.map((connection) => [connection.id, connection]));
  const dashboards: Array<{ connectionKey?: string; database?: string; cards: DashboardCard[]; schedule?: DashboardScheduleInfo }> = [];
  for (const connection of connections) {
    const databases = new Set<string>([...store.listDashboardDatabases(connection.id), ...(connection.database ? [connection.database] : [])]);
    for (const database of databases) {
      const cards = store.listDashboardCards(connection.id, database || undefined);
      if (!cards.length) continue;
      dashboards.push({ connectionKey: connectionKeyOfConfig(connection), database: database || '', cards, schedule: store.getDashboardSchedule(connection.id, database || undefined) });
    }
  }
  const benches: Array<{ connectionKey: string; database: string; questions: BenchQuestion[] }> = [];
  for (const connection of connections) {
    const databases = new Set<string>([...store.listBenchDatabases(connection.id)]);
    for (const database of databases) {
      const questions = store.listBenchQuestions(connection.id, database || undefined);
      if (questions.length) benches.push({ connectionKey: connectionKeyOfConfig(connection), database: database || '', questions });
    }
  }
  const pipelines = store.listPipelines().map((pipeline) => {
    const conn = pipeline.connectionId ? connectionById.get(pipeline.connectionId) : undefined;
    return {
      name: pipeline.name,
      spec: pipeline.spec,
      connectionKey: conn ? connectionKeyOfConfig(conn) : undefined,
    };
  });
  const memories = store.listMemories({ kinds: [...MEMORY_KINDS] }).map((memory) => ({
    ...memory,
    scopeKey: scopeKeyToWorkspace(memory.scopeType, memory.scopeKey, idToKeyMap(store)),
  }));
  const aiDb: Array<{ connectionKey: string; database?: string; content: string }> = [];
  for (const connection of connections) {
    for (const brief of store.listDatabaseBriefs(connection.id)) {
      try {
        const content = readFileSync(brief.path, 'utf8');
        aiDb.push({ connectionKey: connectionKeyOfConfig(connection), database: brief.database, content });
      } catch {
        /* brief 文件缺失时跳过 */
      }
    }
  }
  const reports = store.listArtifacts({ type: 'report' }).map((artifact: ArtifactInfo) => ({ id: artifact.id, type: artifact.type, title: artifact.title }));
  return { connections, dashboards, benches, pipelines, memories, aiDb, reports };
}

const importerOf = (store: Store, config: GatewayConfig): WorkspaceImporter => ({
  createConnection: (input) => store.createConnection(input as unknown as Parameters<Store['createConnection']>[0]),
  updateConnection: (id, patch) => store.updateConnection(id, patch as unknown as Parameters<Store['updateConnection']>[1]),
  deleteConnection: (id) => store.deleteConnection(id),
  findConnectionByName: (name) => store.listConnections().find((connection) => connection.name === name),
  findConnectionByKey: (key) => store.listConnections().find((connection) => connectionKeyOfConfig(connection) === key),
  listDashboardCards: (connectionId, database) => store.listDashboardCards(connectionId, database),
  insertDashboardCard: (input) => store.insertDashboardCard(input as unknown as Parameters<Store['insertDashboardCard']>[0]),
  deleteDashboardCard: (id) => store.deleteDashboardCard(id),
  updateDashboardCard: (id, patch) => store.updateDashboardCard(id, patch),
  setDashboardSchedule: (input) => store.setDashboardSchedule(input as Parameters<Store['setDashboardSchedule']>[0]),
  deleteDashboardSchedule: (connectionId, database) => store.removeDashboardSchedule(connectionId, database),
  listBenchQuestions: (connectionId, database) => store.listBenchQuestions(connectionId, database),
  replaceBenchQuestions: (connectionId, { database, questions }) => store.replaceBenchQuestions(connectionId, database, questions as Parameters<Store['replaceBenchQuestions']>[2]),
  listPipelines: () => store.listPipelines(),
  createPipeline: (input) => store.createPipeline(input as Parameters<Store['createPipeline']>[0]),
  updatePipeline: (id, patch) => store.updatePipeline(id, patch as Parameters<Store['updatePipeline']>[1]),
  deletePipeline: (id) => store.deletePipeline(id),
  listMemories: (kinds) => store.listMemories({ kinds: kinds as Memory['kind'][] }),
  upsertMemory: (candidate) => store.upsertMemoryCandidate(candidate as unknown as Parameters<Store['upsertMemoryCandidate']>[0]),
  deleteMemory: (id) => store.deleteMemory(id),
  writeAiDbFile: (connectionKey, database, content) => writeWorkspaceAiDb(store, config, connectionKey, database, content),
  removeAiDbFile: (connectionKey, database) => removeWorkspaceAiDb(store, config, connectionKey, database),
});

function writeWorkspaceAiDb(store: Store, config: GatewayConfig, connectionKey: string, database: string | undefined, content: string): void {
  const connection = store.listConnections().find((item) => connectionKeyOfConfig(item) === connectionKey);
  if (!connection) return;
  const path = briefPathOf(config.home, connection, database);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content, 'utf8');
  store.saveDatabaseBrief({
    connectionId: connection.id,
    database: database ?? connection.database,
    path,
    schemaHash: store.getDatabaseBrief(connection.id, database)?.schemaHash,
    generatedAt: store.getDatabaseBrief(connection.id, database)?.generatedAt ?? new Date().toISOString(),
  });
}

function removeWorkspaceAiDb(store: Store, config: GatewayConfig, connectionKey: string, database: string | undefined): void {
  const connection = store.listConnections().find((item) => connectionKeyOfConfig(item) === connectionKey);
  if (!connection) return;
  const record = store.getDatabaseBrief(connection.id, database);
  if (record) {
    try { rmSync(record.path, { force: true }); } catch { /* 文件已不在：注册记录照样要删 */ }
  }
  store.deleteDatabaseBrief(connection.id, database ?? connection.database);
}

export function applyWorkspaceImport(
  store: Store,
  config: GatewayConfig,
  manifest: WorkspaceManifest,
  decisions: WorkspaceImportDecision[],
): WorkspaceImportResult {
  const importer = importerOf(store, config);
  const decisionMap = new Map(decisions.map((decision) => [`${decision.kind}:${decision.key}`, decision.choice]));

  const choiceFor = (kind: WorkspaceImportDecision['kind'], key: string, fallback: WorkspaceConflictChoice): WorkspaceConflictChoice =>
    decisionMap.get(`${kind}:${key}`) ?? fallback;

  const applied: WorkspaceImportResult['applied'] = [];
  const skipped: WorkspaceImportResult['skipped'] = [];
  const pendingConnections: string[] = [];

  const connectionByKey = new Map(manifest.connections.map((connection) => [connection.key, connection]));
  const ensureConnection = (connectionKey?: string, database?: string): { connectionId?: string; database?: string; skipped?: string } => {
    if (!connectionKey) return {};
    const conn = store.listConnections().find((connection) => connectionKeyOfConfig(connection) === connectionKey);
    if (!conn) {
      pendingConnections.push(connectionKey);
      return { skipped: `连接「${connectionKey}」尚未导入` };
    }
    return { connectionId: conn.id, database: database ?? conn.database };
  };

  // 1) 连接
  for (const incoming of manifest.connections) {
    const choice = choiceFor('connection', incoming.key, 'merge');
    const current = store.listConnections().find((connection) => connectionKeyOfConfig(connection) === incoming.key);
    if (choice === 'keep') {
      if (!current) skipped.push({ key: incoming.key, reason: '保留本地：未创建' });
      continue;
    }
    const payload = connectionFromWorkspace(incoming);
    if (current) {
      if (choice === 'replace') {
        store.updateConnection(current.id, { ...payload, name: incoming.name });
        applied.push({ kind: 'connection', key: incoming.key, action: 'updated' });
      } else {
        // merge：保留本地已有的拓扑细节…
        applied.push({ kind: 'connection', key: incoming.key, action: 'merged' });
      }
    } else {
      store.createConnection(payload as unknown as Parameters<Store['createConnection']>[0]);
      applied.push({ kind: 'connection', key: incoming.key, action: 'added' });
    }
  }

  // 2) 仪表板
  for (const dashboard of manifest.dashboards) {
    const key = `${dashboard.connectionKey ?? ''}/${dashboard.database ?? ''}`;
    const choice = choiceFor('dashboard', key, dashboard.connectionKey && pendingConnections.includes(dashboard.connectionKey) ? 'keep' : 'merge');
    const resolved = ensureConnection(dashboard.connectionKey, dashboard.database);
    if (resolved.skipped) {
      skipped.push({ key, reason: resolved.skipped });
      continue;
    }
    const connectionId = resolved.connectionId!;
    const database = resolved.database!;
    const current = store.listDashboardCards(connectionId, database);
    if (choice === 'keep') {
      if (!current.length) skipped.push({ key, reason: '保留本地：该库无卡片' });
      continue;
    }
    if (choice === 'replace') {
      for (const card of current) store.deleteDashboardCard(card.id);
      for (const card of dashboard.cards) store.insertDashboardCard({ ...card, connectionId, database });
    } else {
      // merge：只新增包里有而本地没有的卡片（按 title 去重）
      const existingTitles = new Set(current.map((card) => card.title));
      for (const card of dashboard.cards) {
        if (!existingTitles.has(card.title)) {
          store.insertDashboardCard({ ...card, connectionId, database });
          existingTitles.add(card.title);
        }
      }
    }
    if (dashboard.schedule) {
      store.setDashboardSchedule({ connectionId, database, ...dashboard.schedule });
    }
    applied.push({ kind: 'dashboard', key, action: choice === 'merge' ? 'merged' : 'updated' });
  }

  // 3) 评测题
  for (const bench of manifest.benches) {
    const key = `${bench.connectionKey}/${bench.database}`;
    const choice = choiceFor('bench', key, 'merge');
    const resolved = ensureConnection(bench.connectionKey, bench.database);
    if (resolved.skipped) {
      skipped.push({ key, reason: resolved.skipped });
      continue;
    }
    const connectionId = resolved.connectionId!;
    const database = resolved.database!;
    if (choice === 'keep') continue;
    if (choice === 'replace') {
      store.replaceBenchQuestions(connectionId, database, bench.questions);
      applied.push({ kind: 'bench', key, action: 'updated' });
    } else {
      // merge：只把包里有而本地没有的题加进去
      const current = store.listBenchQuestions(connectionId, database);
      const existingQuestion = new Set(current.map((question) => question.question));
      const payload = bench.questions.filter((question) => !existingQuestion.has(question.question));
      if (payload.length) {
        store.replaceBenchQuestions(connectionId, database, [...current, ...payload]);
        applied.push({ kind: 'bench', key, action: 'merged' });
      } else {
        applied.push({ kind: 'bench', key, action: 'skipped' });
      }
    }
  }

  // 4) 数据流
  for (const pipeline of manifest.pipelines) {
    const key = pipeline.name;
    const choice = choiceFor('pipeline', key, pipeline.connectionKey && pendingConnections.includes(pipeline.connectionKey) ? 'keep' : 'merge');
    const resolved = ensureConnection(pipeline.connectionKey, pipeline.database);
    if (resolved.skipped) {
      skipped.push({ key, reason: resolved.skipped });
      continue;
    }
    const spec = { ...(pipeline.spec as Record<string, unknown>) };
    if (resolved.connectionId && pipeline.connectionKey) annotatePipelineConnections(spec, pipeline.connectionKey);
    const current = store.listPipelines().find((item) => item.name === pipeline.name);
    if (choice === 'keep') {
      if (!current) skipped.push({ key, reason: '保留本地：未创建' });
      continue;
    }
    if (current) {
      if (choice === 'replace') {
        store.updatePipeline(current.id, {
          name: pipeline.name,
          description: pipeline.description,
          connectionId: resolved.connectionId,
          database: resolved.database,
          spec: spec as unknown as PipelineInfo['spec'],
          enabled: pipeline.enabled,
        });
        applied.push({ kind: 'pipeline', key, action: 'updated' });
      } else {
        applied.push({ kind: 'pipeline', key, action: 'merged' });
      }
    } else {
      store.createPipeline({
        name: pipeline.name,
        description: pipeline.description,
        connectionId: resolved.connectionId,
        database: resolved.database,
        spec: spec as unknown as PipelineSpec,
      });
      applied.push({ kind: 'pipeline', key, action: 'added' });
    }
  }

  // 5) 记忆
  for (const memory of manifest.memories) {
    const key = `${memory.scopeType}:${memory.scopeKey}:${memory.kind}:${memory.title}`;
    const choice = choiceFor('memory', key, 'merge');
    if (choice === 'keep') continue;
    const scopeKey = scopeKeyFromWorkspace(memory.scopeType, memory.scopeKey, keyToIdMap(store));
    const current = store.listMemories({ kinds: [...MEMORY_KINDS] }).find(
      (item) => item.scopeType === memory.scopeType && item.scopeKey === scopeKey && item.kind === memory.kind && item.title === memory.title,
    );
    if (current) {
      if (choice === 'replace') {
        store.updateMemory(current.id, {
          title: memory.title,
          content: memory.content,
          kind: memory.kind,
          tags: memory.tags,
          synonyms: memory.synonyms,
          importance: memory.importance,
          confidence: memory.confidence,
          pinned: memory.pinned,
        });
        applied.push({ kind: 'memory', key, action: 'updated' });
      } else {
        applied.push({ kind: 'memory', key, action: 'merged' });
      }
    } else {
      store.upsertMemoryCandidate({
        scopeType: memory.scopeType,
        scopeKey,
        kind: memory.kind,
        title: memory.title,
        content: memory.content,
        tags: memory.tags,
        synonyms: memory.synonyms,
        importance: memory.importance,
        confidence: memory.confidence,
      });
      applied.push({ kind: 'memory', key, action: 'added' });
    }
  }

  // 6) AI_DB.md：整库覆盖（文件是纯文本，diff 已在前面算过）
  for (const aiDbEntry of manifest.aiDb) {
    const key = `${aiDbEntry.connectionKey}/${aiDbEntry.database ?? ''}`;
    const choice = choiceFor('aiDb', key, 'merge');
    const resolved = ensureConnection(aiDbEntry.connectionKey, aiDbEntry.database);
    if (resolved.skipped) {
      skipped.push({ key, reason: resolved.skipped });
      continue;
    }
    if (choice === 'replace' || choice === 'merge') {
      writeWorkspaceAiDb(store, config, aiDbEntry.connectionKey, aiDbEntry.database, aiDbEntry.content);
      applied.push({ kind: 'aiDb', key, action: 'updated' });
    }
  }

  // 7) 报告：按 type+title 去重
  for (const report of manifest.reports) {
    const key = `${report.type}:${report.title}`;
    const choice = choiceFor('report', key, 'keep');
    if (choice !== 'replace') continue;
    const existing = store.getArtifact(report.id);
    if (existing) continue;
    applied.push({ kind: 'report', key, action: 'skipped' });
  }

  return { applied, skipped, pendingConnections: [...new Set(pendingConnections)].sort() };
}
