import { Router } from 'express';
import {
  findStaleBenchQuestions,
  hashBenchResult,
  parseBenchQuestions,
  serializeBenchQuestions,
  type BenchQuestion,
} from '@aidb/core';
import { BENCH_QUESTION_LIMIT } from '../store/bench';
import { dashboardSupported } from '../features/dashboards';
import {
  beginBenchRun,
  buildBenchReport,
  endBenchRun,
  peekBenchRun,
  runBenchQuestions,
  runBenchRead,
  validateBenchQuestions,
} from '../features/accuracyBench';
import { ah, obj, str, num, type ApiDeps } from './shared';

/** 同一 scope 的取消句柄：进程内状态，与 accuracyBench 的互斥锁同生命周期。 */
const cancellations = new Map<string, AbortController>();

export function createBenchRouter(deps: ApiDeps): Router {
  const { store, manager, host } = deps;
  const router = Router();

  const benchScopeOf = (body: Record<string, unknown>) => {
    const connectionId = str(body.connectionId);
    const conn = connectionId ? store.getConnection(connectionId) : undefined;
    if (!conn) throw Object.assign(new Error('连接不存在'), { code: 'CONNECTION_NOT_FOUND', status: 404 });
    if (!dashboardSupported(conn.engine)) {
      throw Object.assign(new Error(`${conn.engine} 不支持准确率评测：题目需要跑 SQL`), { code: 'BENCH_UNSUPPORTED', status: 400 });
    }
    return { conn, database: str(body.database) ?? conn.database };
  };

  const questionList = (value: unknown): BenchQuestion[] => {
    if (!Array.isArray(value)) throw Object.assign(new Error('questions 必须是数组'), { code: 'INVALID_INPUT', status: 400 });
    const questions = parseBenchQuestions(JSON.stringify(value));
    if (questions.error) throw Object.assign(new Error(questions.error), { code: 'INVALID_INPUT', status: 400 });
    return questions.questions;
  };

  const schemaForStale = async (connectionId: string, database?: string) => {
    try {
      const schemas = await manager.schema(connectionId, database);
      return { tables: schemas.flatMap((entry) => entry.tables ?? []) };
    } catch {
      return undefined;
    }
  };

  router.get(
    '/bench/questions',
    ah(async (req, res) => {
      const { conn, database } = benchScopeOf({ connectionId: str(req.query.connectionId), database: str(req.query.database) });
      const questions = store.listBenchQuestions(conn.id, database);
      res.json({ questions, limit: BENCH_QUESTION_LIMIT, json: serializeBenchQuestions(questions) });
    }),
  );

  /** 导入 JSON / 在线编辑保存：整批替换该库的题集。 */
  router.post(
    '/bench/questions',
    ah(async (req, res) => {
      const body = obj(req.body, 'body');
      const { conn, database } = benchScopeOf(body);
      const rawJson = str(body.json);
      let questions: BenchQuestion[];
      if (rawJson && rawJson.trim()) {
        const parsed = parseBenchQuestions(rawJson);
        if (parsed.error) throw Object.assign(new Error(parsed.error), { code: 'INVALID_INPUT', status: 400 });
        questions = parsed.questions;
      } else {
        questions = questionList(body.questions);
      }
      if (questions.length > BENCH_QUESTION_LIMIT) {
        throw Object.assign(new Error(`一个库最多 ${BENCH_QUESTION_LIMIT} 道题`), { code: 'BENCH_LIMIT', status: 400 });
      }
      const saved = store.replaceBenchQuestions(conn.id, database, questions);
      res.json({ questions: saved, json: serializeBenchQuestions(saved) });
    }),
  );

  /** 会话里「把这道题加入评测集」：追加一题，可带上刚跑通的 SQL 当参考答案。 */
  router.post(
    '/bench/questions/add',
    ah(async (req, res) => {
      const body = obj(req.body, 'body');
      const { conn, database } = benchScopeOf(body);
      const text = (str(body.question) ?? '').trim();
      if (!text) throw Object.assign(new Error('question 必填'), { code: 'INVALID_INPUT', status: 400 });
      const expectedSql = str(body.expectedSql)?.trim();
      const added = store.addBenchQuestion(conn.id, database, {
        question: text,
        ...(expectedSql ? { expectedSql } : {}),
        ...(str(body.expectedResultHash) ? { expectedResultHash: str(body.expectedResultHash) } : {}),
        ...(Array.isArray(body.expectedTables) ? { expectedTables: body.expectedTables.map((item) => String(item)) } : {}),
        ...(Array.isArray(body.tags) ? { tags: body.tags.map((item) => String(item)).slice(0, 8) } : {}),
        ...(str(body.notes) ? { notes: str(body.notes) } : {}),
      });
      if (!added) throw Object.assign(new Error(`题集已满（上限 ${BENCH_QUESTION_LIMIT} 道）`), { code: 'BENCH_LIMIT', status: 400 });
      res.json({ question: added, questions: store.listBenchQuestions(conn.id, database) });
    }),
  );

  router.post(
    '/bench/questions/delete',
    ah(async (req, res) => {
      const body = obj(req.body, 'body');
      const { conn, database } = benchScopeOf(body);
      const ids = Array.isArray(body.ids) ? body.ids.map((id) => String(id)) : [];
      if (!ids.length) throw Object.assign(new Error('ids 必填'), { code: 'INVALID_INPUT', status: 400 });
      const deleted = store.deleteBenchQuestions(conn.id, database, ids);
      res.json({ deleted, questions: store.listBenchQuestions(conn.id, database) });
    }),
  );

  /** 把某条 SQL 立为标准答案：顺手在只读路径上跑一遍，把结果指纹一起写回。 */
  router.post(
    '/bench/expected',
    ah(async (req, res) => {
      const body = obj(req.body, 'body');
      const { conn, database } = benchScopeOf(body);
      const id = str(body.id);
      const expectedSql = (str(body.expectedSql) ?? '').trim();
      if (!id || !expectedSql) throw Object.assign(new Error('id 与 expectedSql 必填'), { code: 'INVALID_INPUT', status: 400 });
      const read = await runBenchRead({ store, manager, connectionId: conn.id, database, sql: expectedSql });
      if (read.error) throw Object.assign(new Error(read.error), { code: 'BENCH_EXPECTED_NOT_READABLE', status: 400 });
      store.setBenchExpected(conn.id, database, id, expectedSql, hashBenchResult(read.rows));
      res.json({ questions: store.listBenchQuestions(conn.id, database), rowCount: read.rowCount });
    }),
  );

  /** 免费体检：不调模型，只看题目与当前 schema/参考答案还相不相符。 */
  router.post(
    '/bench/validate',
    ah(async (req, res) => {
      const body = obj(req.body ?? {}, 'body');
      const { conn, database } = benchScopeOf(body);
      const questions = store.listBenchQuestions(conn.id, database);
      if (!questions.length) throw Object.assign(new Error('题集为空：先添加或导入题目'), { code: 'BENCH_EMPTY', status: 400 });
      const result = await validateBenchQuestions({ store, manager, connectionId: conn.id, database, questions });
      res.json(result);
    }),
  );

  /**
   * 运行评测：立即返回运行记录，结果靠轮询 GET /bench/runs 取。
   * 一次运行是分钟级长任务，做成同步请求会让前端在 SSE/HTTP 超时里猜它到底死没死。
   */
  router.post(
    '/bench/run',
    ah(async (req, res) => {
      const body = obj(req.body ?? {}, 'body');
      const { conn, database } = benchScopeOf(body);
      const scope = `${conn.id}/${database ?? ''}`;
      const questions = store.listBenchQuestions(conn.id, database);
      if (!questions.length) throw Object.assign(new Error('题集为空：先添加或导入题目'), { code: 'BENCH_EMPTY', status: 400 });
      const settings = store.getSettings();
      // 互斥检查放在建记录之前：先建后拒会在历史里留下一条「失败」运行，
      // 用户看到的是自己没跑过的红行，而界面其实已经弹了「评测进行中」。
      // 两段之间没有 await，单线程下检查与占位是原子的。
      const busy = peekBenchRun(scope);
      if (busy !== undefined) {
        // 走统一错误信封：前端靠 error.code 区分「已经在跑」和真的失败了。
        throw Object.assign(new Error('同一连接已有评测在跑'), { code: 'BENCH_RUNNING', status: 409 });
      }
      const run = store.startBenchRun({
        connectionId: conn.id,
        database,
        model: `${settings.agent.provider}:${settings.agent.model}`,
        total: questions.length,
      });
      beginBenchRun(scope, run.id);
      const controller = new AbortController();
      cancellations.set(scope, controller);
      const startedAt = Date.now();
      res.json({ run });
      void runBenchQuestions({
        store,
        manager,
        host,
        connectionId: conn.id,
        database,
        questions,
        signal: controller.signal,
        onProgress: (done, _total, items) => store.progressBenchRun(run.id, done, items),
      })
        .then((outcome) => {
          store.finishBenchRun(run.id, {
            status: outcome.items.length ? 'succeeded' : 'failed',
            items: outcome.items,
            ...(outcome.error ? { error: outcome.error } : {}),
            startedAtMs: startedAt,
          });
          store.addAudit({
            actor: 'user',
            connectionId: conn.id,
            database,
            tool: 'bench_run',
            risk: 'read',
            approval: 'manual',
            status: outcome.items.length ? 'ok' : 'error',
            durationMs: Date.now() - startedAt,
            // 隐私优先：审计只记题数与通过数，不记题干与 SQL。
            meta: { total: outcome.items.length, passed: outcome.items.filter((item) => item.ok).length },
          });
          store.recordTelemetry('bench_run', { total: outcome.items.length, passed: outcome.items.filter((item) => item.ok).length });
        })
        .catch((err: unknown) => {
          store.finishBenchRun(run.id, {
            status: 'failed',
            items: [],
            error: err instanceof Error ? err.message : String(err),
            startedAtMs: startedAt,
          });
        })
        .finally(() => {
          endBenchRun(scope, run.id);
          if (cancellations.get(scope) === controller) cancellations.delete(scope);
        });
    }),
  );

  router.post(
    '/bench/run/cancel',
    ah(async (req, res) => {
      const body = obj(req.body ?? {}, 'body');
      const { conn, database } = benchScopeOf(body);
      const scope = `${conn.id}/${database ?? ''}`;
      cancellations.get(scope)?.abort();
      res.json({ cancelled: cancellations.has(scope) });
    }),
  );

  router.get(
    '/bench/runs',
    ah(async (req, res) => {
      const { conn, database } = benchScopeOf({ connectionId: str(req.query.connectionId), database: str(req.query.database) });
      const runs = store.listBenchRuns(conn.id, database, num(req.query.limit, 10, 1, 20));
      res.json({ runs, running: store.runningBenchRun(conn.id, database)?.id });
    }),
  );

  /** 报告：本次 + 上次对比 + schema 漂移（漂移在这里现算，报告页不用先点体检）。 */
  router.get(
    '/bench/report',
    ah(async (req, res) => {
      const connectionId = str(req.query.connectionId);
      const conn = connectionId ? store.getConnection(connectionId) : undefined;
      if (!conn) throw Object.assign(new Error('连接不存在'), { code: 'CONNECTION_NOT_FOUND', status: 404 });
      const database = str(req.query.database) ?? conn.database;
      const questions = store.listBenchQuestions(conn.id, database);
      const stale = findStaleBenchQuestions(questions, await schemaForStale(conn.id, database));
      res.json({
        ...buildBenchReport({ store, connectionId: conn.id, database, runId: str(req.query.runId), stale }),
        questions,
        staleOnly: questions.filter((question) => stale.some((issue) => issue.questionId === question.id)),
      });
    }),
  );

  router.post(
    '/bench/reset',
    ah(async (req, res) => {
      const body = obj(req.body ?? {}, 'body');
      const { conn, database } = benchScopeOf(body);
      // 清空是「这个库的评测痕迹全没」：待评测清单留着会变成转不出去的孤儿反馈。
      const feedback = store.removeFeedbackScope(conn.id, database);
      res.json({ ...store.removeBenchScope(conn.id, database), feedback });
    }),
  );

  return router;
}
