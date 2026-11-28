import { randomUUID } from 'node:crypto';
import {
  aggregateEvents,
  redactEvent,
  resolveTelemetryMode,
  optInPromptDue,
  type TelemetryAggregate,
  type TelemetryEvent,
  type TelemetryEventType,
  type TelemetryMode,
} from '@aidb/core';
import { StoreDb, iso } from './db';

interface TelemetryRow {
  id: string;
  type: string;
  payload_json: string;
  created_at: string;
}

/** 本地环形缓冲的落库上限：够算一段窗口内的聚合统计，又不会无限膨胀。 */
const TELEMETRY_LIMIT = 5000;

export interface TelemetryPrefs {
  /** 用户是否显式同意上报（opt-in）。 */
  consent: boolean;
  /** 首次启动第 3 次会话后的 opt-in 说明是否已展示。 */
  optInShown: boolean;
}

const PREFS_KEY = 'telemetryPrefs';

export class TelemetryRepo {
  private constructor(private db: StoreDb) {}

  /**
   * 构造时传入 AIDB_TELEMETRY 的强制策略。`off` 是硬关闭：不记录、不保留、不聚合；
   * `local` 表示「即使用户同意也只留本地」，`upload` 不额外覆盖用户同意。
   */
  static open(db: StoreDb, forced: 'off' | 'local' | 'upload' | null = null): TelemetryRepo {
    const repo = new TelemetryRepo(db);
    repo.forced = forced;
    return repo;
  }

  private forced: 'off' | 'local' | 'upload' | null = null;

  private readPrefs(): TelemetryPrefs {
    const raw = this.db.one<{ value: string }>('SELECT value FROM settings WHERE key = ?', [PREFS_KEY])?.value;
    if (!raw) return { consent: false, optInShown: false };
    try {
      const parsed = JSON.parse(raw) as Partial<TelemetryPrefs>;
      return { consent: parsed.consent === true, optInShown: parsed.optInShown === true };
    } catch {
      return { consent: false, optInShown: false };
    }
  }

  private writePrefs(prefs: TelemetryPrefs): void {
    this.db.exec(
      'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      [PREFS_KEY, JSON.stringify(prefs)],
    );
  }

  getPrefs(): TelemetryPrefs {
    return this.readPrefs();
  }

  /** 用户选择是否上报 / 标记 opt-in 说明已展示。off 强制下 consent 不生效。 */
  setPrefs(patch: Partial<TelemetryPrefs>): TelemetryPrefs {
    const next = { ...this.readPrefs(), ...patch };
    this.writePrefs(next);
    return next;
  }

  /** 有效模式：环境变量/企业策略 > 用户同意。off 是硬关闭。 */
  effectiveMode(): TelemetryMode {
    const prefs = this.readPrefs();
    return resolveTelemetryMode({ forced: this.forced, userConsent: prefs.consent });
  }

  /** opt-in 说明是否该弹一次（第 3 次会话后、尚未展示过）。 */
  promptDue(sessionCount: number): boolean {
    return optInPromptDue(sessionCount, this.readPrefs().optInShown);
  }

  /**
   * 记录一个事件：先经 core 的 redact 收敛到白名单字段（SQL/库名/表名一律进不来），
   * 再落本地库。off 强制下什么都不记，返回 false。
   */
  record(type: TelemetryEventType, raw?: Record<string, unknown>): boolean {
    if (this.forced === 'off') return false;
    const event = redactEvent(type, raw);
    if (!event) return false;
    this.db.exec('INSERT INTO telemetry_events (id, type, payload_json, created_at) VALUES (?,?,?,?)', [
      randomUUID(),
      event.type,
      JSON.stringify(event),
      event.ts,
    ]);
    this.prune();
    return true;
  }

  /** 最近事件（新→旧），仅本地查看用；off 强制下返回空，等价于「从未记录」。 */
  listEvents(limit = 200): TelemetryEvent[] {
    if (this.forced === 'off') return [];
    const rows = this.db.all<TelemetryRow>(
      `SELECT * FROM telemetry_events ORDER BY created_at DESC LIMIT ${Math.min(1000, Math.max(1, limit))}`,
    );
    return rows.map((r) => JSON.parse(r.payload_json) as TelemetryEvent);
  }

  /** 聚合统计：可上报的只有桶/枚举/计数，绝不带任何字符串标识。 */
  aggregate(): TelemetryAggregate | null {
    if (this.forced === 'off') return null;
    const rows = this.db.all<TelemetryRow>('SELECT payload_json FROM telemetry_events');
    const events = rows.map((r) => JSON.parse(r.payload_json) as TelemetryEvent);
    return aggregateEvents(events);
  }

  /** 设置页「查看与清空」：清空本地缓冲。off 强制下本就无数据。 */
  clear(): number {
    const result = this.db.exec('DELETE FROM telemetry_events');
    return result.changes;
  }

  private prune(): void {
    this.db.pruneTable('telemetry_events' as 'audit_log', TELEMETRY_LIMIT);
  }
}
