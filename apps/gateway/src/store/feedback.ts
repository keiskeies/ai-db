import { randomUUID } from 'node:crypto';
import type { AnswerFeedback, AnswerFeedbackKind, FeedbackAttachment } from '@aidb/core';
import { StoreDb, iso } from './db';

/** 本机最多留多少条反馈：这是「待评测清单」，不是工单系统，攒太多没人再翻。 */
export const FEEDBACK_LIMIT = 200;

interface FeedbackRow {
  id: string;
  scope_key: string;
  connection_id: string;
  database_name: string;
  session_id: string | null;
  message_id: string | null;
  question: string;
  kind: string;
  note: string | null;
  attachment_json: string | null;
  converted_question_id: string | null;
  created_at: string;
}

function parseAttachment(value: string | null): FeedbackAttachment | undefined {
  if (!value) return undefined;
  try {
    const parsed = JSON.parse(value) as FeedbackAttachment;
    return parsed && typeof parsed.sql === 'string' && Array.isArray(parsed.tables) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 助手回答的反馈（docs/28 C9）：一条被报告的回答 = 一道待评测的题。
 *
 * 与评测集共用 scope 约定（`connectionId/database`），因为「这个数字到底对不对」
 * 只在同一个库里成立。反馈与附带内容只落本地元数据库，永不自动上传。
 */
export class FeedbackRepo {
  constructor(private db: StoreDb) {}

  private scopeKey(connectionId: string, database?: string): string {
    return `${connectionId}/${database ?? ''}`;
  }

  private rowToFeedback(row: FeedbackRow): AnswerFeedback {
    const attachment = parseAttachment(row.attachment_json);
    return {
      id: row.id,
      connectionId: row.connection_id,
      ...(row.database_name ? { database: row.database_name } : {}),
      ...(row.session_id ? { sessionId: row.session_id } : {}),
      ...(row.message_id ? { messageId: row.message_id } : {}),
      question: row.question,
      kind: row.kind as AnswerFeedbackKind,
      ...(row.note ? { note: row.note } : {}),
      ...(attachment ? { attachment } : {}),
      ...(row.converted_question_id ? { convertedQuestionId: row.converted_question_id } : {}),
      createdAt: row.created_at,
    };
  }

  listFeedback(connectionId: string, database?: string, opts: { limit?: number; unconvertedOnly?: boolean } = {}): AnswerFeedback[] {
    const limit = Math.max(1, Math.min(200, opts.limit ?? 50));
    const rows = this.db.all<FeedbackRow>(
      `SELECT * FROM answer_feedback WHERE scope_key = ?${opts.unconvertedOnly ? " AND converted_question_id IS NULL" : ''} ORDER BY created_at DESC LIMIT ?`,
      [this.scopeKey(connectionId, database), limit],
    );
    return rows.map((row) => this.rowToFeedback(row));
  }

  feedback(id: string): AnswerFeedback | undefined {
    const row = this.db.one<FeedbackRow>('SELECT * FROM answer_feedback WHERE id = ?', [id]);
    return row ? this.rowToFeedback(row) : undefined;
  }

  /**
   * 记一条反馈。附带的 attachment 由调用方在用户显式勾选后才传；
   * 这里不做二次脱敏判断——界面没勾就根本没有 attachment 可言。
   */
  addFeedback(input: {
    connectionId: string;
    database?: string;
    sessionId?: string;
    messageId?: string;
    question: string;
    kind: AnswerFeedbackKind;
    note?: string;
    attachment?: FeedbackAttachment;
  }): AnswerFeedback {
    const id = randomUUID();
    const now = iso();
    this.db.exec(
      `INSERT INTO answer_feedback
       (id,scope_key,connection_id,database_name,session_id,message_id,question,kind,note,attachment_json,created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
      [
        id,
        this.scopeKey(input.connectionId, input.database),
        input.connectionId,
        input.database ?? '',
        input.sessionId ?? null,
        input.messageId ?? null,
        input.question.slice(0, 500),
        input.kind,
        input.note?.slice(0, 500) ?? null,
        input.attachment ? JSON.stringify(input.attachment) : null,
        now,
      ],
    );
    // 只留最近若干条，超出的从最旧开始丢（反馈清单是滚动的，不做归档）。
    this.db.pruneTable('answer_feedback', FEEDBACK_LIMIT);
    return this.feedback(id)!;
  }

  /** 转成评测题成功后回写题 id：界面据此收掉按钮，避免同一反馈重复转两道题。 */
  markFeedbackConverted(id: string, questionId: string): boolean {
    return this.db.exec('UPDATE answer_feedback SET converted_question_id = ? WHERE id = ? AND converted_question_id IS NULL', [questionId, id]).changes > 0;
  }

  deleteFeedback(connectionId: string, database: string | undefined, ids: string[]): number {
    const scope = this.scopeKey(connectionId, database);
    let deleted = 0;
    for (const id of ids) deleted += this.db.exec('DELETE FROM answer_feedback WHERE scope_key = ? AND id = ?', [scope, id]).changes;
    return deleted;
  }

  /** 清空某连接（可选某库）的反馈；删连接与「清空待评测」都走这里。 */
  removeFeedbackScope(connectionId: string, database?: string): number {
    return database
      ? this.db.exec('DELETE FROM answer_feedback WHERE scope_key = ?', [this.scopeKey(connectionId, database)]).changes
      : this.db.exec('DELETE FROM answer_feedback WHERE connection_id = ?', [connectionId]).changes;
  }

  countUnconverted(connectionId: string, database?: string): number {
    return (
      this.db.one<{ n: number }>('SELECT COUNT(*) AS n FROM answer_feedback WHERE scope_key = ? AND converted_question_id IS NULL', [
        this.scopeKey(connectionId, database),
      ])?.n ?? 0
    );
  }
}
