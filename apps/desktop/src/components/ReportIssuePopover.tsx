import { useEffect, useRef, useState } from 'react';
import { AlertTriangle, Check, ShieldCheck } from 'lucide-react';
import { describeFeedbackAttachment, type AnswerFeedbackKind, type FeedbackAttachment } from '@aidb/core';
import { t as tr } from '../i18n';
import { FEEDBACK_KIND_ORDER, feedbackKindLabel } from '../lib/answerFeedback';

/**
 * 「报告问题」弹层（docs/28 C9）。
 *
 * 两条界面约定：
 * 1) 2 次点击内完成——打开弹层是第 1 次，点分类是第 2 次即提交。补充说明与附带
 *    勾选都是可选的，不是必经步骤。
 * 2) 默认不附带任何数据。勾上「附带本次 SQL…」之后，把逐条清单摊开显示（含脱敏
 *    说明），让人在提交前看清将要留下什么，而不是只写一句「附带相关信息」。
 */
export function ReportIssuePopover(props: {
  /** 本轮的问题原文：将来这道题的题干。为空时提示补一句问题。 */
  question: string;
  /** 勾选后将要留下的内容（core 的 buildFeedbackAttachment 产物，与入库时同一算法）。null = 没得附带。 */
  preview: FeedbackAttachment | null;
  onSubmit: (input: { kind: AnswerFeedbackKind; note?: string; attach: boolean }) => Promise<void>;
  onClose: () => void;
}) {
  const { question, preview: attachment, onSubmit, onClose } = props;
  const [attach, setAttach] = useState(false);
  const [note, setNote] = useState('');
  const [noteOpen, setNoteOpen] = useState(false);
  const [busy, setBusy] = useState<AnswerFeedbackKind | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const onPointerDown = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) onClose();
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [onClose]);

  // 有可附带的内容才让勾：没跑过 SQL 的回答勾上也只能附一条空 SQL，那是假选项。
  const canAttach = Boolean(attachment?.sql.trim());
  const preview = attach && attachment ? describeFeedbackAttachment(attachment) : [];

  const pick = (kind: AnswerFeedbackKind) => {
    if (busy) return;
    setBusy(kind);
    void onSubmit({ kind, ...(noteOpen && note.trim() ? { note: note.trim() } : {}), attach: attach && canAttach }).finally(() => setBusy(null));
  };

  return (
    <div className="popover fb-popover" ref={rootRef} data-testid="fb-popover">
      <div className="fb-popover-head">
        <AlertTriangle size={11} /> {tr(" 这条回答哪里不对？")}
        <span className="muted fb-question" title={question}>{tr("问：{0}", [question.length > 40 ? `${question.slice(0, 40)}…` : question])}</span>
      </div>
      <div className="fb-kinds">
        {FEEDBACK_KIND_ORDER.map((kind) => (
          <button
            key={kind}
            className="btn small fb-kind"
            disabled={busy !== null}
            data-testid={`fb-kind-${kind}`}
            onClick={() => pick(kind)}
          >
            {busy === kind ? <Check size={11} /> : null} {feedbackKindLabel(kind)}
          </button>
        ))}
      </div>

      <label className={`fb-attach ${canAttach ? '' : 'is-disabled'}`} data-testid="fb-attach-row">
        <input
          type="checkbox"
          className="fb-attach-input"
          checked={attach}
          disabled={!canAttach}
          data-testid="fb-attach"
          onChange={(e) => setAttach(e.target.checked)}
        />
        <span>{tr("附带本次 SQL、结果摘要与 schema 片段")}</span>
      </label>

      {attach && canAttach ? (
        <ul className="fb-preview" data-testid="fb-preview">
          {preview.map((line, index) => (
            <li key={`${line.key}-${index}`} data-testid={`fb-preview-${line.key}`}>
              {line.key === 'sql'
                ? tr("SQL 语句（数据字面值已替换为 ?，最长 {0} 字符）", [line.maxChars])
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

      {noteOpen ? (
        <input
          className="input fb-note"
          placeholder={tr("补充说明（可选，只在本地保存）")}
          value={note}
          autoFocus
          data-testid="fb-note"
          onChange={(e) => setNote(e.target.value)}
        />
      ) : (
        <button className="link-btn fb-note-toggle" onClick={() => setNoteOpen(true)} data-testid="fb-note-toggle">
          {tr("补充说明")}
        </button>
      )}

      <div className="popover-hint fb-hint">
        <ShieldCheck size={10} /> {tr(" 仅存本机、不自动上传；提交后进入「准确率 → 待评测」，可一键转成评测题")}
      </div>
    </div>
  );
}
