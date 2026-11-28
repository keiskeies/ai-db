import { Router } from 'express';
import {
  FEEDBACK_QUESTION_TAG,
  buildFeedbackAttachment,
  isAnswerFeedbackKind,
  type AnswerFeedback,
  type AnswerFeedbackKind,
  type FeedbackAttachment,
} from '@aidb/core';
import { FEEDBACK_LIMIT } from '../store/feedback';
import { str, obj, num, ah, type ApiDeps } from './shared';

/**
 * 反馈接口（docs/28 C9）：一条被报告的回答 = 一道待评测的题。
 *
 * 两条硬性约定：
 * 1) 附带内容只在用户显式勾选时才有，且脱敏在服务端重做一遍——客户端传来的
 *    原文只当作「取哪条 SQL」的输入，存下来的永远是 buildFeedbackAttachment 的产物。
 * 2) 反馈与附带内容只在本地接口出入，既不自动上传，也不写进审计正文（审计是给
 *    数据库操作记账的，反馈没有碰用户的库）。
 */
export function createFeedbackRouter(deps: ApiDeps): Router {
  const { store } = deps;
  const router = Router();

  const scopeOf = (body: Record<string, unknown>) => {
    const connectionId = str(body.connectionId);
    const conn = connectionId ? store.getConnection(connectionId) : undefined;
    if (!conn) throw Object.assign(new Error('连接不存在'), { code: 'CONNECTION_NOT_FOUND', status: 404 });
    return { conn, database: str(body.database) ?? conn.database };
  };

  /** 只有客户端明确 attach=true 才构造附带内容；未勾选时恒为 undefined。 */
  const attachmentFrom = (body: Record<string, unknown>): FeedbackAttachment | undefined => {
    if (body.attach !== true) return undefined;
    const raw = body.attachment;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
    const input = raw as Record<string, unknown>;
    const sql = str(input.sql);
    if (!sql?.trim()) return undefined;
    const schema = Array.isArray(input.schema)
      ? input.schema
          .map((entry) => {
            if (!entry || typeof entry !== 'object') return undefined;
            const item = entry as Record<string, unknown>;
            const table = str(item.table);
            const columns = Array.isArray(item.columns) ? item.columns.map((c) => String(c)).slice(0, 200) : [];
            return table ? { table, columns } : undefined;
          })
          .filter((entry): entry is { table: string; columns: string[] } => Boolean(entry))
      : undefined;
    return buildFeedbackAttachment({
      sql,
      ...(Array.isArray(input.tables) ? { tables: input.tables.map((t) => String(t)) } : {}),
      ...(Number.isFinite(Number(input.rowCount)) ? { rowCount: Number(input.rowCount) } : {}),
      ...(Number.isFinite(Number(input.durationMs)) ? { durationMs: Number(input.durationMs) } : {}),
      ...(schema?.length ? { schema } : {}),
    });
  };

  router.get(
    '/feedback',
    ah(async (req, res) => {
      const { conn, database } = scopeOf({ connectionId: str(req.query.connectionId), database: str(req.query.database) });
      const rows = store.listFeedback(conn.id, database, {
        limit: num(req.query.limit, 50, 1, FEEDBACK_LIMIT),
        unconvertedOnly: req.query.unconverted === '1',
      });
      res.json({ feedback: rows, limit: FEEDBACK_LIMIT, unconverted: store.countUnconvertedFeedback(conn.id, database) });
    }),
  );

  router.post(
    '/feedback',
    ah(async (req, res) => {
      const body = obj(req.body, 'body');
      const { conn, database } = scopeOf(body);
      const question = (str(body.question) ?? '').trim();
      if (!question) throw Object.assign(new Error('question 必填：反馈要说清是哪一个问题答错了'), { code: 'INVALID_INPUT', status: 400 });
      const kind = str(body.kind);
      if (!isAnswerFeedbackKind(kind)) throw Object.assign(new Error('kind 不在可选范围内'), { code: 'INVALID_INPUT', status: 400 });
      const attachment = attachmentFrom(body);
      const entry = store.addFeedback({
        connectionId: conn.id,
        database,
        ...(str(body.sessionId) ? { sessionId: str(body.sessionId) } : {}),
        ...(str(body.messageId) ? { messageId: str(body.messageId) } : {}),
        question,
        kind: kind as AnswerFeedbackKind,
        ...(str(body.note) ? { note: str(body.note) } : {}),
        ...(attachment ? { attachment } : {}),
      });
      // 遥测只带类型标签：题干、SQL、库名一概不出本机（默认也是本地缓冲，不上传）。
      store.recordTelemetry('answer_feedback', { rating: 'bad', reasonTag: kind });
      res.json({ feedback: entry, unconverted: store.countUnconvertedFeedback(conn.id, database) });
    }),
  );

  /** 一键转评测题：题干沿用被报告的问题，参考答案留空（附带的 SQL 已脱敏，不能当答案）。 */
  router.post(
    '/feedback/convert',
    ah(async (req, res) => {
      const body = obj(req.body, 'body');
      const { conn, database } = scopeOf(body);
      const id = str(body.id);
      if (!id) throw Object.assign(new Error('id 必填'), { code: 'INVALID_INPUT', status: 400 });
      const row = store.listFeedback(conn.id, database, { limit: FEEDBACK_LIMIT }).find((item) => item.id === id);
      if (!row) throw Object.assign(new Error('反馈不存在'), { code: 'FEEDBACK_NOT_FOUND', status: 404 });
      if (row.convertedQuestionId) {
        // 已经转过的反馈不再重复出题——同一道翻车记录变两道题，通过率会被自己稀释。
        res.json({ question: null, feedback: row, questions: store.listBenchQuestions(conn.id, database), duplicated: true });
        return;
      }
      const added = store.addBenchQuestion(conn.id, database, {
        question: row.question,
        tags: [FEEDBACK_QUESTION_TAG],
        // 来源会话链接写进备注：题集里的题从此能追回「哪次翻车转出来的」。
        notes: `来自反馈（${row.kind}）· 会话 ${row.sessionId ?? '未知'}`,
      });
      if (!added) throw Object.assign(new Error('题集已满，无法转为评测题'), { code: 'BENCH_LIMIT', status: 400 });
      store.markFeedbackConverted(row.id, added.id);
      const updated = store.listFeedback(conn.id, database, { limit: FEEDBACK_LIMIT }).find((item) => item.id === row.id);
      res.json({
        question: added,
        feedback: updated,
        questions: store.listBenchQuestions(conn.id, database),
        unconverted: store.countUnconvertedFeedback(conn.id, database),
      });
    }),
  );

  router.post(
    '/feedback/delete',
    ah(async (req, res) => {
      const body = obj(req.body, 'body');
      const { conn, database } = scopeOf(body);
      const ids = Array.isArray(body.ids) ? body.ids.map((id) => String(id)) : [];
      if (!ids.length) throw Object.assign(new Error('ids 必填'), { code: 'INVALID_INPUT', status: 400 });
      const deleted = store.deleteFeedback(conn.id, database, ids);
      res.json({ deleted, feedback: store.listFeedback(conn.id, database), unconverted: store.countUnconvertedFeedback(conn.id, database) });
    }),
  );

  return router;
}
