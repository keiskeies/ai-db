import { randomUUID } from 'node:crypto';
import type { BenchQuestion, BenchRunInfo, BenchQuestionInput, BenchRunItem } from '@aidb/core';
import { summarizeBenchRun } from '@aidb/core';
import { StoreDb, iso } from './db';

/** 一个库最多存多少道题：再多就不是「给自己的库建 10 道题」，而是攒 benchmark 了。 */
export const BENCH_QUESTION_LIMIT = 200;
/** 历史运行只留最近若干次：报告只要「与上次对比」，太长也没人翻。 */
const BENCH_RUN_HISTORY = 20;

interface BenchQuestionRow {
  id: string;
  scope_key: string;
  connection_id: string;
  database_name: string;
  question: string;
  expected_sql: string | null;
  expected_result_hash: string | null;
  expected_tables: string | null;
  tags: string | null;
  notes: string | null;
  position: number;
  created_at: string;
  updated_at: string;
}

interface BenchRunRow {
  id: string;
  scope_key: string;
  connection_id: string;
  database_name: string;
  model: string | null;
  status: string;
  total: number;
  passed: number;
  progress: number;
  summary_json: string | null;
  items_json: string | null;
  error: string | null;
  started_at: string;
  finished_at: string | null;
  duration_ms: number | null;
  created_at: string;
}


function parseList(value: string | null): string[] | undefined {
  if (!value) return undefined;
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 按库的评测题集与历史运行（docs/28 C4）。
 *
 * 与仪表板同一套 scope 约定（`connectionId/database`）：换一个库就是另一套题，
 * 因为「这道题的正确答案」本来就是库相关的。题目与结果只落本地 Bridge 元数据库。
 */
export class BenchRepo {
  constructor(private db: StoreDb) {}

  private scopeKey(connectionId: string, database?: string): string {
    return `${connectionId}/${database ?? ''}`;
  }

  private rowToQuestion(row: BenchQuestionRow): BenchQuestion {
    const tags = parseList(row.tags);
    const expectedTables = parseList(row.expected_tables);
    return {
      id: row.id,
      question: row.question,
      ...(row.expected_sql ? { expectedSql: row.expected_sql } : {}),
      ...(row.expected_result_hash ? { expectedResultHash: row.expected_result_hash } : {}),
      ...(expectedTables?.length ? { expectedTables } : {}),
      ...(tags?.length ? { tags } : {}),
      ...(row.notes ? { notes: row.notes } : {}),
    };
  }

  listBenchQuestions(connectionId: string, database?: string): BenchQuestion[] {
    return this.db
      .all<BenchQuestionRow>('SELECT * FROM bench_questions WHERE scope_key = ? ORDER BY position, created_at', [
        this.scopeKey(connectionId, database),
      ])
      .map((row) => this.rowToQuestion(row));
  }

  /**
   * 整批替换某库的题目集（导入 JSON / 在线编辑保存都走这里）。
   * 用事务：半途失败留下半套题集，下一次运行就会给出莫名其妙的通过率。
   */
  replaceBenchQuestions(connectionId: string, database: string | undefined, questions: BenchQuestionInput[]): BenchQuestion[] {
    const scope = this.scopeKey(connectionId, database);
    const now = iso();
    this.db.db.exec('BEGIN');
    try {
      this.db.exec('DELETE FROM bench_questions WHERE scope_key = ?', [scope]);
      questions.slice(0, BENCH_QUESTION_LIMIT).forEach((question, index) => {
        const text = question.question.trim();
        if (!text) return;
        this.db.exec(
          `INSERT INTO bench_questions
           (id,scope_key,connection_id,database_name,question,expected_sql,expected_result_hash,expected_tables,tags,notes,position,created_at,updated_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          [
            question.id?.trim() || randomUUID(),
            scope,
            connectionId,
            database ?? '',
            text.slice(0, 500),
            question.expectedSql?.trim() || null,
            question.expectedResultHash?.trim().toLowerCase() || null,
            question.expectedTables?.length ? JSON.stringify(question.expectedTables) : null,
            question.tags?.length ? JSON.stringify(question.tags) : null,
            question.notes?.trim() || null,
            index + 1,
            now,
            now,
          ],
        );
      });
      this.db.db.exec('COMMIT');
    } catch (err) {
      this.db.db.exec('ROLLBACK');
      throw err;
    }
    return this.listBenchQuestions(connectionId, database);
  }

  /** 追加一题（会话里「把这道题加入评测集」）；返回 null 表示已到上限或题目为空。 */
  addBenchQuestion(connectionId: string, database: string | undefined, question: BenchQuestionInput): BenchQuestion | null {
    const existing = this.listBenchQuestions(connectionId, database);
    if (existing.length >= BENCH_QUESTION_LIMIT) return null;
    const text = question.question.trim();
    if (!text) return null;
    const scope = this.scopeKey(connectionId, database);
    const now = iso();
    const id = question.id?.trim() || randomUUID();
    this.db.exec(
      `INSERT INTO bench_questions
       (id,scope_key,connection_id,database_name,question,expected_sql,expected_result_hash,expected_tables,tags,notes,position,created_at,updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [
        id,
        scope,
        connectionId,
        database ?? '',
        text.slice(0, 500),
        question.expectedSql?.trim() || null,
        question.expectedResultHash?.trim().toLowerCase() || null,
        question.expectedTables?.length ? JSON.stringify(question.expectedTables) : null,
        question.tags?.length ? JSON.stringify(question.tags) : null,
        question.notes?.trim() || null,
        existing.length + 1,
        now,
        now,
      ],
    );
    const row = this.db.one<BenchQuestionRow>('SELECT * FROM bench_questions WHERE scope_key = ? AND id = ?', [scope, id]);
    return row ? this.rowToQuestion(row) : null;
  }

  deleteBenchQuestions(connectionId: string, database: string | undefined, ids: string[]): number {
    const scope = this.scopeKey(connectionId, database);
    let deleted = 0;
    for (const id of ids) deleted += this.db.exec('DELETE FROM bench_questions WHERE scope_key = ? AND id = ?', [scope, id]).changes;
    return deleted;
  }

  /** 记录参考答案与它的结果指纹（「用这条 SQL 当标准答案」按钮）。 */
  setBenchExpected(connectionId: string, database: string | undefined, id: string, expectedSql: string, expectedResultHash?: string): boolean {
    return (
      this.db.exec('UPDATE bench_questions SET expected_sql = ?, expected_result_hash = ?, updated_at = ? WHERE scope_key = ? AND id = ?', [
        expectedSql,
        expectedResultHash?.toLowerCase() ?? null,
        iso(),
        this.scopeKey(connectionId, database),
        id,
      ]).changes > 0
    );
  }

  private rowToRun(row: BenchRunRow): BenchRunInfo {
    let items: BenchRunItem[] = [];
    if (row.items_json) {
      try {
        const parsed = JSON.parse(row.items_json);
        if (Array.isArray(parsed)) items = parsed as BenchRunItem[];
      } catch {
        items = [];
      }
    }
    return {
      id: row.id,
      connectionId: row.connection_id,
      ...(row.database_name ? { database: row.database_name } : {}),
      ...(row.model ? { model: row.model } : {}),
      status: row.status === 'succeeded' || row.status === 'failed' ? row.status : 'running',
      total: row.total,
      passed: row.passed,
      progress: row.progress ?? 0,
      summary: items.length ? summarizeBenchRun(items) : undefined,
      items,
      ...(row.error ? { error: row.error } : {}),
      startedAt: row.started_at,
      ...(row.finished_at ? { finishedAt: row.finished_at } : {}),
      ...(row.duration_ms !== null ? { durationMs: row.duration_ms } : {}),
      createdAt: row.created_at,
    };
  }

  startBenchRun(input: { connectionId: string; database?: string; model?: string; total: number }): BenchRunInfo {
    const now = iso();
    this.db.exec(
      `INSERT INTO bench_runs (id,scope_key,connection_id,database_name,model,status,total,passed,started_at,created_at)
       VALUES (?,?,?,?,?,'running',?,0,?,?)`,
      [randomUUID(), this.scopeKey(input.connectionId, input.database), input.connectionId, input.database ?? '', input.model ?? null, input.total, now, now],
    );
    // 只留最近若干次，跑评测的人一天跑十几轮也不会长胖。
    this.db.exec(
      `DELETE FROM bench_runs WHERE scope_key = ? AND id NOT IN (
         SELECT id FROM bench_runs WHERE scope_key = ? ORDER BY created_at DESC LIMIT ?
       )`,
      [this.scopeKey(input.connectionId, input.database), this.scopeKey(input.connectionId, input.database), BENCH_RUN_HISTORY],
    );
    return this.benchRun(this.latestRunId(this.scopeKey(input.connectionId, input.database))!)!;
  }

  private latestRunId(scope: string): string | undefined {
    return this.db.one<{ id: string }>('SELECT id FROM bench_runs WHERE scope_key = ? ORDER BY created_at DESC, rowid DESC LIMIT 1', [scope])?.id;
  }

  finishBenchRun(
    id: string,
    input: { status: 'succeeded' | 'failed'; items: BenchRunItem[]; error?: string; startedAtMs: number },
  ): BenchRunInfo | undefined {
    const summary = summarizeBenchRun(input.items);
    this.db.exec(
      `UPDATE bench_runs
       SET status = ?, total = ?, passed = ?, progress = ?, summary_json = ?, items_json = ?, error = ?, finished_at = ?, duration_ms = ?
       WHERE id = ?`,
      [
        input.status,
        summary.total,
        summary.passed,
        summary.total,
        JSON.stringify(summary),
        // 单题快照封顶：报告页展示 SQL 与失败原因就够，整页结果集不进元数据库。
        JSON.stringify(input.items.slice(0, BENCH_QUESTION_LIMIT)),
        input.error ?? null,
        iso(),
        Date.now() - input.startedAtMs,
        id,
      ],
    );
    return this.benchRun(id);
  }

  benchRun(id: string): BenchRunInfo | undefined {
    const row = this.db.one<BenchRunRow>('SELECT * FROM bench_runs WHERE id = ?', [id]);
    return row ? this.rowToRun(row) : undefined;
  }

  /**
   * 逐题落进度：跑批是分钟级长任务，界面刷新后要能接着看到「已完成 n/m」，
   * 已判完的题也立刻可查（不必等整轮跑完）。
   */
  progressBenchRun(id: string, progress: number, items: BenchRunItem[]): BenchRunInfo | undefined {
    this.db.exec('UPDATE bench_runs SET progress = ?, passed = ?, items_json = ? WHERE id = ?', [
      progress,
      items.filter((item) => item.ok).length,
      JSON.stringify(items.slice(0, BENCH_QUESTION_LIMIT)),
      id,
    ]);
    return this.benchRun(id);
  }

  /** 当前正在跑的运行：用于「取消评测」与重启后把孤儿 running 落成 failed。 */
  runningBenchRun(connectionId: string, database?: string): BenchRunInfo | undefined {
    const row = this.db.one<BenchRunRow>(
      "SELECT * FROM bench_runs WHERE scope_key = ? AND status = 'running' ORDER BY created_at DESC LIMIT 1",
      [this.scopeKey(connectionId, database)],
    );
    return row ? this.rowToRun(row) : undefined;
  }

  listBenchRuns(connectionId: string, database?: string, limit = 10): BenchRunInfo[] {
    return this.db
      .all<BenchRunRow>('SELECT * FROM bench_runs WHERE scope_key = ? ORDER BY created_at DESC LIMIT ?', [
        this.scopeKey(connectionId, database),
        Math.max(1, Math.min(50, limit)),
      ])
      .map((row) => this.rowToRun(row));
  }

  /** 该连接下存在题目集的全部分组库（含默认分组空串）。工作区导出/导入枚举用。 */
  listBenchDatabases(connectionId: string): string[] {
    return this.db
      .all<{ database_name: string }>('SELECT DISTINCT database_name FROM bench_questions WHERE connection_id = ?', [connectionId])
      .map((row) => row.database_name || '');
  }

  /** 清空某连接（可选某库）的题集与历史；删连接与「重置评测」都走这里。 */
  removeBenchScope(connectionId: string, database?: string): { questions: number; runs: number } {
    const scope = this.scopeKey(connectionId, database);
    const questions = database
      ? this.db.exec('DELETE FROM bench_questions WHERE scope_key = ?', [scope]).changes
      : this.db.exec('DELETE FROM bench_questions WHERE connection_id = ?', [connectionId]).changes;
    const runs = database
      ? this.db.exec('DELETE FROM bench_runs WHERE scope_key = ?', [scope]).changes
      : this.db.exec('DELETE FROM bench_runs WHERE connection_id = ?', [connectionId]).changes;
    return { questions, runs };
  }
}
