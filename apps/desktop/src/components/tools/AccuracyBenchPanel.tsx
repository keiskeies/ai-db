import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Ban, Check, Copy, Download, Loader2, MessageSquare, Play, RefreshCw, Stethoscope, Trash2, Upload, X } from 'lucide-react';
import {
  BENCH_FAILURE_KINDS,
  compareBenchRuns,
  describeFeedbackAttachment,
  serializeBenchQuestions,
  type AnswerFeedback,
  type BenchFailureKind,
  type BenchQuestion,
  type BenchRunInfo,
} from '@aidb/core';
import { api } from '../../lib/api';
import { feedbackKindLabel } from '../../lib/answerFeedback';
import { useApp } from '../../store';
import { askConfirm } from '../AskDialog';
import { t as tr } from '../../i18n';

/**
 * 「准确率」页（docs/28 C4）：给自己的库攒 10 道题，一键跑出通过率。
 *
 * 页面刻意保持「题目 → 跑 → 报告」三段式：没有参考答案的题也能跑（只判可执行），
 * 但只有带 expectedSql 的题才谈得上「口径对不对」，所以第一屏就要把这点说清楚。
 */

interface ValidateRow {
  questionId: string;
  question: string;
  executable: boolean;
  error?: string;
  resultHash?: string;
  rowCount?: number;
  missingTables: string[];
  missingColumns: string[];
}

const POLL_MS = 2000;

const failureLabel = (kind: BenchFailureKind): string => {
  switch (kind) {
    case 'table_missing':
      return tr("选错表");
    case 'column_missing':
      return tr("选错列");
    case 'not_executable':
      return tr("无法执行");
    case 'timeout':
      return tr("超时");
    case 'no_answer':
      return tr("未作答");
    case 'result_mismatch':
      return tr("口径不符");
    default:
      return kind;
  }
};

export function AccuracyBenchPanel(props: { connectionId: string; database?: string }) {
  const { connectionId, database } = props;
  const notify = useApp((s) => s.notify);
  const openQuery = useApp((s) => s.openQuery);
  const loadAgentSession = useApp((s) => s.loadAgentSession);
  const closeTools = useApp((s) => s.closeTools);

  const [questions, setQuestions] = useState<BenchQuestion[]>([]);
  const [limit, setLimit] = useState(200);
  const [runs, setRuns] = useState<BenchRunInfo[]>([]);
  const [running, setRunning] = useState<string | undefined>();
  const [editorOpen, setEditorOpen] = useState(false);
  const [draftJson, setDraftJson] = useState('');
  const [validating, setValidating] = useState(false);
  const [validation, setValidation] = useState<ValidateRow[] | null>(null);
  const [schemaLoaded, setSchemaLoaded] = useState(true);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [draftQuestion, setDraftQuestion] = useState('');
  const [draftSql, setDraftSql] = useState('');
  const [feedbackRows, setFeedbackRows] = useState<AnswerFeedback[]>([]);
  const [feedbackUnconverted, setFeedbackUnconverted] = useState(0);
  const [feedbackLimit, setFeedbackLimit] = useState(200);
  const [feedbackBusy, setFeedbackBusy] = useState<string | undefined>();
  const [expandedFeedback, setExpandedFeedback] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const scope = useMemo(() => ({ connectionId, database }), [connectionId, database]);

  const stopPolling = useCallback(() => {
    if (timerRef.current) {
      clearInterval(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const loadRuns = useCallback(async () => {
    try {
      const res = await api.benchRuns({ ...scope, limit: 10 });
      setRuns(res.runs);
      setRunning(res.running);
      return res;
    } catch (err: any) {
      notify('error', tr("加载评测历史失败"), err?.message);
      return undefined;
    }
  }, [scope, notify]);

  const loadQuestions = useCallback(async () => {
    if (!connectionId) return;
    try {
      const res = await api.benchQuestions(scope);
      setQuestions(res.questions);
      setLimit(res.limit);
      setDraftJson(res.json);
    } catch (err: any) {
      notify('error', tr("加载题集失败"), err?.message);
    }
  }, [connectionId, scope, notify]);

  // 待评测清单是「报告问题」的收件箱：只在有连接时拉，失败不打扰（清单为空只是少一块面板）。
  const loadFeedback = useCallback(async () => {
    if (!connectionId) return;
    try {
      const res = await api.feedbackList({ ...scope, limit: 50 });
      setFeedbackRows(res.feedback);
      setFeedbackUnconverted(res.unconverted);
      setFeedbackLimit(res.limit);
    } catch {
      /* 静默：反馈是附属能力，加载失败不该弹错误打断评测主流程 */
    }
  }, [connectionId, scope]);

  useEffect(() => {
    setValidation(null);
    setExpanded(null);
    setExpandedFeedback(null);
    void Promise.all([loadQuestions(), loadRuns(), loadFeedback()]);
  }, [loadQuestions, loadRuns, loadFeedback]);

  // 跑批是分钟级任务：有运行在跑就轮询进度，跑完自动停
  useEffect(() => {
    if (!running) {
      stopPolling();
      return;
    }
    if (timerRef.current) return;
    timerRef.current = setInterval(() => {
      void (async () => {
        const res = await loadRuns();
        const current = res?.runs.find((run) => run.id === res.running);
        if (current?.status === 'succeeded') {
          notify('success', tr("评测完成"), tr("通过率 {0}%", [current.summary?.passRate ?? 0]));
        } else if (current?.status === 'failed') {
          notify('error', tr("评测中断"), current.error);
        }
      })();
    }, POLL_MS);
    return stopPolling;
  }, [running, loadRuns, notify, stopPolling]);

  useEffect(() => stopPolling, [stopPolling]);

  const run = runs[0];
  const summary = run?.summary;
  // 与上次运行对比：两次都成功才有可比性；题集变更时只按共同题目算差值。
  const prevRun = runs[1];
  const diff =
    run && prevRun && run.status === 'succeeded' && prevRun.status === 'succeeded'
      ? compareBenchRuns(prevRun.items, run.items)
      : undefined;
  const staleIds = new Set((validation ?? []).filter((row) => row.missingTables.length || row.missingColumns.length).map((row) => row.questionId));
  const failing = run?.items.filter((item) => !item.ok) ?? [];

  const saveJson = () => {
    void (async () => {
      try {
        const res = await api.benchSaveQuestions({ ...scope, json: draftJson });
        setQuestions(res.questions);
        setValidation(null);
        setEditorOpen(false);
        notify('success', tr("题集已保存"), tr("共 {0} 道题", [res.questions.length]));
      } catch (err: any) {
        notify('error', tr("保存失败"), err?.message);
      }
    })();
  };

  const importFile = (file: File) => {
    void (async () => {
      try {
        const text = await file.text();
        const res = await api.benchSaveQuestions({ ...scope, json: text });
        setQuestions(res.questions);
        setDraftJson(res.json);
        notify('success', tr("导入完成"), tr("共 {0} 道题", [res.questions.length]));
      } catch (err: any) {
        notify('error', tr("导入失败"), err?.message);
      }
    })();
  };

  const exportJson = () => {
    const blob = new Blob([serializeBenchQuestions(questions)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `bench-${(database ?? 'db').replace(/[^\w.-]/g, '_')}.json`;
    link.click();
    // 立即 revoke 会让下载来不及发起（桌面端拿到的就是 0 字节的另存为框）。
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  };

  const addQuestion = () => {
    void (async () => {
      try {
        const res = await api.benchAddQuestion({
          ...scope,
          question: draftQuestion.trim(),
          ...(draftSql.trim() ? { expectedSql: draftSql.trim() } : {}),
        });
        setQuestions(res.questions);
        setDraftQuestion('');
        setDraftSql('');
        setAdding(false);
        notify('success', tr("已加入评测集"), res.question.id);
      } catch (err: any) {
        notify('error', tr("加入失败"), err?.message);
      }
    })();
  };

  const removeQuestion = (id: string) => {
    void (async () => {
      try {
        const res = await api.benchDeleteQuestions({ ...scope, ids: [id] });
        setQuestions(res.questions);
      } catch (err: any) {
        notify('error', tr("删除失败"), err?.message);
      }
    })();
  };

  const validate = () => {
    void (async () => {
      setValidating(true);
      try {
        const res = await api.benchValidate(scope);
        setValidation(res.perQuestion);
        setSchemaLoaded(res.schemaLoaded);
        const drifted = res.stale.length;
        const broken = res.notExecutable;
        if (!drifted && !broken) notify('success', tr("题集健康"), tr("题目与当前库结构一致"));
        else notify('warning', tr("题集需要维护"), tr("{0} 道漂移 · {1} 道参考答案跑不通", [drifted, broken]));
      } catch (err: any) {
        notify('error', tr("体检失败"), err?.message);
      } finally {
        setValidating(false);
      }
    })();
  };

  const startRun = () => {
    void (async () => {
      try {
        const res = await api.benchRun(scope);
        setRunning(res.run.id);
        await loadRuns();
      } catch (err: any) {
        if (err?.code === 'BENCH_RUNNING') {
          // 错误信封只带 code，运行 id 从历史接口取——界面照样进入轮询并显示进度。
          notify('warning', tr("评测进行中"), tr("同一连接已有评测在跑"));
          await loadRuns();
          return;
        }
        notify('error', tr("无法开始评测"), err?.message);
      }
    })();
  };

  const cancelRun = () => {
    void (async () => {
      try {
        await api.benchCancelRun(scope);
        notify('info', tr("正在停止评测"), tr("已判完的题目仍会保留结果"));
      } catch (err: any) {
        notify('error', tr("停止失败"), err?.message);
      }
    })();
  };

  const reset = async () => {
    const ok = await askConfirm({
      title: tr("清空该库的评测数据"),
      message: tr("题目与历史运行都会删除，且不可恢复。确定继续吗？"),
      danger: true,
      confirmLabel: tr("清空"),
    });
    if (!ok) return;
    try {
      const res = await api.benchReset(scope);
      setValidation(null);
      setFeedbackRows([]);
      setFeedbackUnconverted(0);
      notify('success', tr("已清空"), tr("删除 {0} 道题、{1} 次运行、{2} 条反馈", [res.questions, res.runs, res.feedback]));
      await Promise.all([loadQuestions(), loadRuns()]);
    } catch (err: any) {
      notify('error', tr("清空失败"), err?.message);
    }
  };

  /** 一键转评测题：题干沿用被报告的问题，转完题集立刻可见（服务端会挡住重复转换）。 */
  const convertFeedback = (row: AnswerFeedback) => {
    void (async () => {
      setFeedbackBusy(row.id);
      try {
        const res = await api.feedbackConvert({ ...scope, id: row.id });
        setQuestions(res.questions);
        setFeedbackUnconverted(res.unconverted);
        if (res.duplicated) {
          notify('info', tr("这条反馈已经转过了"), res.question?.id ?? row.convertedQuestionId);
          await loadFeedback();
          return;
        }
        if (res.feedback) setFeedbackRows((rows) => rows.map((item) => (item.id === res.feedback?.id ? res.feedback! : item)));
        notify('success', tr("已转为评测题"), res.question?.id);
      } catch (err: any) {
        notify('error', tr("转为评测题失败"), err?.message);
      } finally {
        setFeedbackBusy(undefined);
      }
    })();
  };

  const dropFeedback = (row: AnswerFeedback) => {
    void (async () => {
      try {
        const res = await api.feedbackDelete({ ...scope, ids: [row.id] });
        setFeedbackRows(res.feedback);
        setFeedbackUnconverted(res.unconverted);
      } catch (err: any) {
        notify('error', tr("删除反馈失败"), err?.message);
      }
    })();
  };

  /** 回到来源会话：验收要求「保留来源会话链接」，光有会话 id 不算链接。 */
  const openSourceSession = (row: AnswerFeedback) => {
    if (!row.sessionId) return;
    void (async () => {
      const ok = await loadAgentSession(row.sessionId!);
      if (!ok) notify('warning', tr("来源会话已不存在"), tr("可能已被清理"));
      else closeTools();
    })();
  };

  const openSql = (sql?: string) => {
    if (!sql?.trim()) return;
    openQuery(connectionId, sql, tr("评测题目"), database);
  };

  // 题集换了，旧的体检结论就不属于这些题了：新题没有徽标会被误读成「没漂移」。
  const refreshQuestions = () => {
    setValidation(null);
    void loadQuestions();
  };

  return (
    <div className="bench-panel" data-testid="bench-panel">
      <div className="tool-row">
        <span className="badge" data-testid="bench-count">{tr("{0} 道题", [questions.length])}</span>
        {run?.status === 'running' ? (
          <span className="badge" data-testid="bench-status-badge">{tr("评测进行中 {0}/{1}", [run.progress, run.total])}</span>
        ) : summary ? (
          <span className={`badge ${summary.passRate >= 80 ? 'read' : summary.passRate >= 50 ? 'write' : 'destructive'}`} data-testid="bench-pass-rate">
            {tr("通过率 {0}%", [summary.passRate])}
          </span>
        ) : (
          <span className="badge">{tr("尚无运行")}</span>
        )}
        {run?.model ? <span className="badge">{run.model}</span> : null}
        <span className="spacer" />
        <button className="btn small" onClick={() => fileRef.current?.click()}>
          <Upload size={11} /> {tr(" 导入 JSON ")}</button>
        <input
          ref={fileRef}
          type="file"
          accept="application/json,.json"
          style={{ display: 'none' }}
          data-testid="bench-file"
          onChange={(e) => {
            const file = e.target.files?.[0];
            if (file) importFile(file);
            e.target.value = '';
          }}
        />
        <button className="btn small" onClick={exportJson} disabled={!questions.length}>
          <Download size={11} /> {tr(" 导出 ")}</button>
        <button className="btn small" onClick={() => setEditorOpen((v) => !v)} data-testid="bench-edit-toggle">
          <Copy size={11} /> {tr(" 编辑题集 ")}</button>
        {/* 题集可能在别处改过（另一个窗口、导入、Agent 写题）：不给刷新入口就只能重开面板。 */}
        <button className="icon-btn" onClick={refreshQuestions} title={tr("重新载入题集")} data-testid="bench-refresh">
          <RefreshCw size={11} />
        </button>
        <button className="btn small" onClick={validate} disabled={validating || !questions.length} data-testid="bench-validate">
          {validating ? <Loader2 size={11} className="spin" /> : <Stethoscope size={11} />} {tr(" 体检 ")}
        </button>
        {running ? (
          <button className="btn small danger" onClick={cancelRun} data-testid="bench-cancel">
            <Ban size={11} /> {tr(" 停止评测 ")}
          </button>
        ) : (
          <button className="btn small primary" onClick={startRun} disabled={!questions.length} data-testid="bench-run">
            <Play size={11} /> {tr(" 运行评测 ")}
          </button>
        )}
        <button className="icon-btn" onClick={reset} title={tr("清空该库评测数据")} data-testid="bench-reset">
          <Trash2 size={11} />
        </button>
      </div>

      <div className="bench-tip muted">
        {tr("评测以只读模式运行：不会写库、不触发审批。题目与结果只存在本机。")}
      </div>

      {feedbackRows.length ? (
        <div className="fb-section" data-testid="fb-section">
          <div className="fb-head">
            <span className="badge" data-testid="fb-unconverted-count">{tr("待评测 {0} 条", [feedbackUnconverted])}</span>
            <span className="muted" style={{ fontSize: 10.5 }}>{tr("会话里点「报告问题」的回答会汇总到这里，上限 {0} 条；转成题后就能跑批验证。", [feedbackLimit])}</span>
            <span className="spacer" />
            <button className="icon-btn" onClick={() => void loadFeedback()} title={tr("刷新反馈")} data-testid="fb-refresh">
              <RefreshCw size={11} />
            </button>
          </div>
          <div className="fb-list">
            {feedbackRows.map((row) => (
              <div key={row.id} className="fb-row" data-testid={`fb-row-${row.id}`}>
                <div className="fb-row-main">
                  <div className="fb-row-question">{row.question}</div>
                  <div className="fb-row-meta">
                    <span className="fb-chip kind" data-testid={`fb-kind-${row.id}`}>{feedbackKindLabel(row.kind)}</span>
                    {row.attachment ? (
                      <button
                        className="fb-chip attach"
                        data-testid={`fb-attach-chip-${row.id}`}
                        title={tr("查看附带内容")}
                        onClick={() => setExpandedFeedback((cur) => (cur === row.id ? null : row.id))}
                      >
                        {tr("已附带内容")}
                      </button>
                    ) : (
                      <span className="fb-chip">{tr("未附带数据")}</span>
                    )}
                    {row.convertedQuestionId ? <span className="fb-chip done">{tr("已转评测题")}</span> : null}
                    <span>{new Date(row.createdAt).toLocaleString()}</span>
                    {row.note ? <span title={row.note}>{tr("备注：{0}", [row.note])}</span> : null}
                  </div>
                  {expandedFeedback === row.id && row.attachment ? (
                    <ul className="fb-preview" data-testid={`fb-preview-list-${row.id}`}>
                      {describeFeedbackAttachment(row.attachment).map((line, index) => (
                        <li key={`${line.key}-${index}`} data-testid={`fb-line-${line.key}`}>
                          {line.key === 'sql'
                            ? tr("SQL（字面值已替换为 ?）：{0}", [row.attachment?.sql ?? ''])
                            : line.key === 'tables'
                              ? tr("涉及的表：{0}", [line.tables.join('、')])
                              : line.key === 'rowCount'
                                ? tr("返回行数：{0}", [line.rowCount])
                                : line.key === 'durationMs'
                                  ? tr("执行耗时：{0} 毫秒", [line.durationMs])
                                  : tr("字段清单：{0}", [line.tables.map((entry) => `${entry.table}（${tr("{0} 列", [entry.columnCount])}）`).join('、')])}
                        </li>
                      ))}
                    </ul>
                  ) : null}
                </div>
                <div className="fb-row-actions">
                  <button
                    className="btn small primary"
                    disabled={Boolean(row.convertedQuestionId) || feedbackBusy === row.id}
                    onClick={() => convertFeedback(row)}
                    data-testid={`fb-convert-${row.id}`}
                  >
                    {tr("转为评测题")}
                  </button>
                  {row.sessionId ? (
                    <button className="btn small" onClick={() => openSourceSession(row)} title={tr("打开来源会话")} data-testid={`fb-session-${row.id}`}>
                      <MessageSquare size={11} /> {tr(" 会话 ")}
                    </button>
                  ) : null}
                  <button className="icon-btn" onClick={() => dropFeedback(row)} title={tr("删除这条反馈")} data-testid={`fb-delete-${row.id}`}>
                    <Trash2 size={11} />
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      ) : null}

      {editorOpen ? (
        <div className="bench-editor">
          <textarea
            className="input bench-json"
            rows={8}
            spellCheck={false}
            value={draftJson}
            onChange={(e) => setDraftJson(e.target.value)}
            data-testid="bench-json"
          />
          <div className="tool-row">
            <span className="muted" style={{ fontSize: 10.5 }}>{tr("格式：[{ id?, question, expectedSql?, tags?, notes? }]，上限 {0} 题", [limit])}</span>
            <span className="spacer" />
            <button className="btn small" onClick={() => void loadQuestions()}>
              <X size={11} /> {tr(" 放弃修改 ")}
            </button>
            <button className="btn small primary" onClick={saveJson} data-testid="bench-json-save">
              <Check size={11} /> {tr(" 保存 ")}
            </button>
          </div>
        </div>
      ) : null}

      <div className="bench-add">
        <input
          className="input"
          placeholder={tr("把会话里问过的问题粘进来当一道题…")}
          value={draftQuestion}
          onChange={(e) => setDraftQuestion(e.target.value)}
          onFocus={() => setAdding(true)}
          data-testid="bench-add-question"
        />
        {adding ? (
          <>
            <textarea
              className="input bench-sql"
              rows={2}
              placeholder={tr("参考答案 SQL（可留空，留空只判「能否跑通」）")}
              value={draftSql}
              onChange={(e) => setDraftSql(e.target.value)}
              data-testid="bench-add-sql"
            />
            <div className="tool-row">
              <span className="spacer" />
              <button className="btn small" onClick={() => { setAdding(false); setDraftQuestion(''); setDraftSql(''); }}>
                {tr("取消")}
              </button>
              <button className="btn small primary" onClick={addQuestion} disabled={!draftQuestion.trim()} data-testid="bench-add-save">
                {tr("加入评测集")}
              </button>
            </div>
          </>
        ) : null}
      </div>

      {validation && !schemaLoaded ? (
        <div className="bench-warn">{tr("库结构未能读取：漂移检查已跳过，请先在左侧展开该库。")}</div>
      ) : null}

      {editorOpen || questions.length ? null : (
        <div className="dash-empty">
          {tr("还没有题目。最快的方式：在对话里问一个业务问题，得到正确结果后点回答下方的「加入评测集」；或者直接导入 JSON。")}
        </div>
      )}

      {questions.length ? (
        <div className="tool-scroll bench-scroll">
          <table className="ctx-grid" data-testid="bench-question-grid">
            <thead>
              <tr>
                <th style={{ width: 150 }}>{tr("题目")}</th>
                <th style={{ width: 90 }}>{tr("状态")}</th>
                <th>{tr("参考答案")}</th>
                <th style={{ width: 90 }}>{tr("标签")}</th>
                <th style={{ width: 60 }}>{tr("操作")}</th>
              </tr>
            </thead>
            <tbody>
              {questions.map((question) => {
                const issue = validation?.find((row) => row.questionId === question.id);
                const drifted = staleIds.has(question.id);
                const broken = issue ? !issue.executable : false;
                return (
                  <tr key={question.id} className={drifted || broken ? 'bench-stale' : undefined} data-testid={`bench-row-${question.id}`}>
                    <td>
                      <div className="bench-q-text">{question.question}</div>
                      <div className="muted bench-q-id">{question.id}</div>
                    </td>
                    <td>
                      {drifted ? (
                        <span className="bench-chip danger" title={[...(issue?.missingTables ?? []).map((name) => tr("表 {0}", [name])), ...(issue?.missingColumns ?? []).map((name) => tr("列 {0}", [name]))].join('、')}>
                          {tr("schema 漂移")}
                        </span>
                      ) : broken ? (
                        <span className="bench-chip danger" title={issue?.error}>{tr("答案跑不通")}</span>
                      ) : question.expectedSql ? (
                        <span className="bench-chip ok">{tr("可核验")}</span>
                      ) : (
                        <span className="bench-chip">{tr("仅判可执行")}</span>
                      )}
                    </td>
                    <td>
                      {question.expectedSql ? (
                        <button className="link-btn bench-sql-cell" onClick={() => openSql(question.expectedSql)} title={tr("在查询窗口打开")}>
                          {question.expectedSql}
                        </button>
                      ) : (
                        <span className="muted">{tr("未填写")}</span>
                      )}
                    </td>
                    <td className="muted">{question.tags?.join('、') ?? ''}</td>
                    <td>
                      <button className="icon-btn" onClick={() => removeQuestion(question.id)} title={tr("删除")}>
                        <Trash2 size={11} />
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : null}

      {run ? (
        <div className="bench-report" data-testid="bench-report">
          <div className="ctx-section-head">
            {run.status === 'running' ? tr("正在运行") : tr("最近一次运行")}
            <span className="muted" style={{ fontWeight: 400 }}>
              {' '}· {new Date(run.startedAt).toLocaleString()} · {run.total} {tr("题")}
              {summary ? ` · ${tr("均耗时 {0}s", [Math.round((summary.avgDurationMs ?? 0) / 100) / 10])}` : ''}
            </span>
          </div>
          {/* 跑批刚开始还没有任何判定：这时画 0% 的通过率条是在骗人，只报进度。 */}
          {!summary ? (
            <div className="bench-rate-row" data-testid="bench-rate-pending">
              <div className="bench-rate-bar">
                <div className="bench-rate-fill" style={{ width: `${run.total ? Math.round((run.progress / run.total) * 100) : 0}%` }} />
              </div>
              <span className="muted">{tr("已完成 {0}/{1}，通过率跑完才有", [run.progress, run.total])}</span>
            </div>
          ) : (
          <div className="bench-rate-row">
            <div className="bench-rate-bar">
              <div className="bench-rate-fill" style={{ width: `${summary.passRate}%` }} data-testid="bench-rate-fill" />
            </div>
            <strong data-testid="bench-rate-text">{summary.passRate}%</strong>
            <span className="muted">{tr("{0}/{1} 通过", [summary.passed, summary.total])}</span>
            {diff && diff.compared ? (
              <span
                className={`bench-chip ${diff.passRateDelta < 0 ? 'danger' : diff.passRateDelta > 0 ? 'ok' : 'muted'}`}
                data-testid="bench-delta"
                title={
                  diff.regressed.length || diff.improved.length
                    ? `${tr("回归")}：${diff.regressed.join('、') || '—'}\n${tr("转好")}：${diff.improved.join('、') || '—'}`
                    : tr("两次运行结果一致")
                }
              >
                {tr("相比上次 {0}{1} 个百分点", [diff.passRateDelta > 0 ? '+' : '', diff.passRateDelta])}
              </span>
            ) : null}
            {diff && diff.regressed.length ? (
              <span className="bench-chip danger" data-testid="bench-regressed">
                {tr("回归 {0} 题", [diff.regressed.length])}
              </span>
            ) : null}
            {run.error ? <span className="bench-chip danger">{run.error}</span> : null}
          </div>
          )}
          {summary ? (
          <div className="bench-kinds">
            {BENCH_FAILURE_KINDS.filter((kind) => (summary?.byKind?.[kind] ?? 0) > 0).map((kind) => (
              <span key={kind} className="bench-chip danger" data-testid={`bench-kind-${kind}`}>
                {failureLabel(kind)} {summary?.byKind?.[kind]}
              </span>
            ))}
            {summary && (summary.byKind ? BENCH_FAILURE_KINDS.every((kind) => !summary.byKind?.[kind]) : true) ? (
              <span className="bench-chip ok">{tr("全部通过")}</span>
            ) : null}
          </div>
          ) : null}
          {failing.length ? (
            <table className="ctx-grid" data-testid="bench-fail-grid">
              <thead>
                <tr>
                  <th style={{ width: 110 }}>{tr("失败原因")}</th>
                  <th style={{ width: 170 }}>{tr("题目")}</th>
                  <th>{tr("实际 SQL / 说明")}</th>
                  <th style={{ width: 100 }}>{tr("耗时")}</th>
                  <th style={{ width: 70 }}>{tr("操作")}</th>
                </tr>
              </thead>
              <tbody>
                {failing.map((item) => (
                  <tr key={item.questionId}>
                    <td>
                      <span className="bench-chip danger">{item.failure ? failureLabel(item.failure) : tr("未知")}</span>
                    </td>
                    <td>{item.question}</td>
                    <td>
                      {expanded === item.questionId ? (
                        <div className="bench-detail">
                          {item.reason ? <div className="bench-reason">{item.reason}</div> : null}
                          {item.error ? <pre className="ctx-pre bench-error">{item.error}</pre> : null}
                          {item.sql ? <pre className="ctx-pre">{item.sql}</pre> : <span className="muted">{tr("本回合没有跑通 SQL")}</span>}
                        </div>
                      ) : (
                        <button className="link-btn bench-sql-cell" onClick={() => setExpanded(item.questionId)}>
                          {(item.reason ?? item.sql ?? '').slice(0, 90)}
                        </button>
                      )}
                    </td>
                    <td className="muted">{(item.durationMs / 1000).toFixed(1)}s</td>
                    <td>
                      <button className="btn small" onClick={() => openSql(item.sql)} disabled={!item.sql} data-testid={`bench-open-${item.questionId}`}>
                        {tr("打开 SQL")}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : run.status === 'succeeded' ? (
            <div className="bench-empty-ok">{tr("本次没有失败用例。")}</div>
          ) : null}
        </div>
      ) : null}

      {runs.length > 1 ? (
        <div className="bench-history">
          <div className="ctx-section-head">{tr("历史运行")}</div>
          <table className="ctx-grid">
            <thead>
              <tr>
                <th style={{ width: 150 }}>{tr("时间")}</th>
                <th style={{ width: 80 }}>{tr("通过率")}</th>
                <th style={{ width: 110 }}>{tr("模型")}</th>
                <th>{tr("进度 / 状态")}</th>
                <th style={{ width: 70 }}>{tr("操作")}</th>
              </tr>
            </thead>
            <tbody>
              {runs.slice(1).map((item) => (
                <tr key={item.id}>
                  <td>{new Date(item.startedAt).toLocaleString()}</td>
                  <td>{item.summary ? `${item.summary.passRate}%` : '—'}</td>
                  <td className="muted">{item.model ?? '—'}</td>
                  <td className="muted">
                    {item.status === 'running' ? tr("进行中 {0}/{1}", [item.progress, item.total]) : item.status === 'failed' ? (item.error ?? tr("失败")) : tr("{0}/{1} 通过", [item.summary?.passed ?? 0, item.summary?.total ?? item.total])}
                  </td>
                  <td>
                    <button className="icon-btn" onClick={() => void loadRuns()} title={tr("刷新")}>
                      <RefreshCw size={11} />
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
    </div>
  );
}
