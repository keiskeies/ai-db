import { useRef, useState } from 'react';
import { Download, FileUp, Loader2, Upload } from 'lucide-react';
import { stringifyManifest, type WorkspaceConflictChoice, type WorkspaceDiffItem, type WorkspaceImportDecision } from '@aidb/core';
import { t as tr } from '../i18n';
import { api } from '../lib/api';
import { useApp } from '../store';
import { Select, Option } from './ui';

/**
 * 工作区包（docs/28 §E1）：「导出」把连接定义、仪表板、口径、题集、数据流打成
 * manifest.json（无明文凭据，可提交 Git）；「导入」先 diff 出逐项差异，
 * 每个冲突可单独选「保留本地 / 使用包内 / 合并」，再一次性应用。
 */
export function WorkspaceTool() {
  const notify = useApp((s) => s.notify);
  const fileRef = useRef<HTMLInputElement>(null);
  const [exporting, setExporting] = useState(false);
  const [file, setFile] = useState<string | null>(null);
  const [diff, setDiff] = useState<WorkspaceDiffItem[] | null>(null);
  const [manifest, setManifest] = useState<unknown>(null);
  const [pending, setPending] = useState<string[]>([]);
  const [choices, setChoices] = useState<Record<string, WorkspaceConflictChoice>>({});
  const [importing, setImporting] = useState(false);
  const [didImport, setDidImport] = useState<{ applied: number; skipped: number } | null>(null);
  const [busy, setBusy] = useState(false);

  const choiceKey = (item: WorkspaceDiffItem) => `${item.kind}:${item.key}`;

  const exportWorkspace = async () => {
    setExporting(true);
    try {
      const { manifest } = await api.workspaceManifest();
      const text = stringifyManifest(manifest);
      const blob = new Blob([text], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'workspace.manifest.json';
      a.click();
      URL.revokeObjectURL(url);
      notify('success', tr('工作区包已导出'));
    } catch (err: any) {
      notify('error', tr('导出失败'), err?.message);
    } finally {
      setExporting(false);
    }
  };

  const onFile = (file: File) => {
    void file.text().then((text) => {
      try {
        const manifest = JSON.parse(text);
        setManifest(manifest);
        setFile(file.name);
        setDiff(null);
        setDidImport(null);
        setPending([]);
        void runDiff(manifest);
      } catch (err: any) {
        notify('error', tr('无法解析工作区包'), err?.message);
      }
    });
  };

  const runDiff = async (manifest: unknown) => {
    setBusy(true);
    try {
      const result = await api.workspaceDiff(manifest as Parameters<typeof api.workspaceDiff>[0]);
      setDiff(result.items ?? []);
      setPending(result.pendingConnections ?? []);
      // 默认：identical → 保留本地；其余取 merge；全是新增项时用 merge 能建连接/卡片
      const defaults: Record<string, WorkspaceConflictChoice> = {};
      for (const item of result.items ?? []) {
        defaults[choiceKey(item)] = item.status === 'identical' ? 'keep' : 'merge';
      }
      setChoices(defaults);
    } catch (err: any) {
      notify('error', tr('工作区差异失败'), err?.message);
      setDiff(null);
    } finally {
      setBusy(false);
    }
  };

  const setChoice = (key: string, choice: WorkspaceConflictChoice) => {
    setChoices((prev) => ({ ...prev, [key]: choice }));
  };

  const runImport = async () => {
    if (!manifest) return;
    setImporting(true);
    try {
      const decisions: WorkspaceImportDecision[] = (diff ?? [])
        .filter((item) => item.status !== 'identical')
        .map((item) => ({ kind: item.kind, key: item.key, choice: choices[choiceKey(item)] ?? 'merge' }))
        .filter((d) => d.choice !== 'keep');
      const result = await api.workspaceImport(manifest as Parameters<typeof api.workspaceImport>[0], decisions);
      setDidImport({ applied: result.applied.length, skipped: result.skipped.length });
      if (result.pendingConnections?.length) setPending(result.pendingConnections);
      notify('success', tr('工作区包已导入'), tr('应用 {0} 项，跳过 {1} 项', [result.applied.length, result.skipped.length]));
    } catch (err: any) {
      notify('error', tr('导入失败'), err?.message);
    } finally {
      setImporting(false);
    }
  };

  const kindLabel = (kind: WorkspaceDiffItem['kind']) =>
    ({ connection: tr('连接'), dashboard: tr('仪表板'), bench: tr('评测题'), pipeline: tr('数据流'), memory: tr('术语/记忆'), aiDb: tr('AI_DB.md'), report: tr('报告') })[kind] ?? kind;

  const itemTitle = (item: WorkspaceDiffItem): string => {
    // dashboard 的 diff 项没有顶层 title，标题应反映里面具体的卡片。
    if (item.kind === 'dashboard') {
      const pick = (side: unknown) => {
        const cards = (side as { cards?: Array<{ title?: string }> } | undefined)?.cards ?? [];
        return cards.map((c) => c.title).filter(Boolean).join('、');
      };
      return pick(item.incoming) || pick(item.current) || item.key;
    }
    const inc = item.incoming as { name?: string; title?: string } | undefined;
    const cur = item.current as { name?: string; title?: string } | undefined;
    return inc?.name ?? inc?.title ?? cur?.name ?? cur?.title ?? item.key;
  };

  const itemDetail = (item: WorkspaceDiffItem): string => {
    if (item.kind === 'dashboard' || item.kind === 'bench' || item.kind === 'aiDb') return item.key;
    if (item.kind === 'memory') {
      const inc = item.incoming as { scopeType?: string; scopeKey?: string; title?: string } | undefined;
      return `${inc?.scopeType ?? ''}:${inc?.scopeKey ?? ''}`;
    }
    return '';
  };

  const conflictItems = (diff ?? []).filter((item) => item.status !== 'identical');
  const identicalCount = (diff ?? []).filter((item) => item.status === 'identical').length;

  return (
    <div className="settings-section" data-testid="workspace-tool">
      <h3>{tr('工作区包')}</h3>
      <p className="hint">{tr('把连接定义（不含密码）、仪表板、口径、评测题与数据流打包成 manifest.json，可提交 Git 评审；另一台机器导入后补齐本地凭据即可。')}</p>

      <div className="row gap-8">
        <button className="btn small" onClick={() => void exportWorkspace()} disabled={exporting} data-testid="workspace-export">
          {exporting ? <Loader2 size={12} className="spin" /> : <Download size={12} />} {tr(' 导出工作区包 ')}
        </button>
        <button className="btn small" onClick={() => fileRef.current?.click()} data-testid="workspace-pick">
          <FileUp size={12} /> {tr(' 导入工作区包 ')}
        </button>
        <input
          ref={fileRef}
          className="file-input"
          type="file"
          accept=".json,application/json"
          data-testid="workspace-file"
          onChange={(e) => {
            const file = e.target.files?.[0];
            if (file) onFile(file);
            e.target.value = '';
          }}
        />
      </div>

      {file ? <p className="hint">{tr('已选择：{0}', [file])}</p> : null}
      {pending.length ? (
        <p className="hint" style={{ color: 'var(--warning)' }}>{tr('包引用了本机缺失的连接（{0}），相关项将「挂起」直到连接先导入。', [pending.join(', ')])}</p>
      ) : null}
      {busy ? <div className="loading-inline"><span className="spinner" /> {tr('正在对比差异…')}</div> : null}

      {diff !== null && !busy ? (
        <>
          <div className="panel" style={{ marginTop: 8 }}>
            <div className="panel-head">
              {tr('差异')}<span className="badge">{conflictItems.length}</span>
              {identicalCount ? <span className="badge read" style={{ marginLeft: 6 }}>{tr('相同 {0}', [identicalCount])}</span> : null}
            </div>
            <div style={{ maxHeight: 260, overflow: 'auto', padding: '4px 0' }}>
              {conflictItems.map((item) => {
                const key = choiceKey(item);
                return (
                  <div key={key} className="row" style={{ padding: '7px 12px', borderBottom: '1px solid var(--border-subtle)', gap: 8 }}>
                    <span className="badge" style={{ flex: '0 0 auto' }}>{kindLabel(item.kind)}</span>
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div style={{ fontSize: 11.5, fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{itemTitle(item)}</div>
                      {itemDetail(item) ? <div className="mono muted" style={{ fontSize: 10, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{itemDetail(item)}</div> : null}
                    </div>
                    <span className={`badge ${item.status === 'add' ? 'read' : item.status === 'update' ? 'write' : 'flagged'}`}>{item.status === 'add' ? tr('新增') : item.status === 'update' ? tr('更新') : tr('孤儿')}</span>
                    <Select
                      style={{ flex: '0 0 auto' }}
                      className="ws-choice"
                      value={choices[key] ?? 'merge'}
                      onChange={(e) => setChoice(key, e.target.value as WorkspaceConflictChoice)}
                      data-testid="workspace-choice"
                    >
                      <Option value="keep">{tr('保留本地')}</Option>
                      <Option value="replace">{tr('使用包内')}</Option>
                      <Option value="merge">{tr('合并')}</Option>
                    </Select>
                  </div>
                );
              })}
              {!conflictItems.length ? <div className="muted" style={{ padding: '8px 12px', fontSize: 11 }}>{tr('没有需要导入的变更。')}</div> : null}
            </div>
          </div>

          {conflictItems.length ? (
            <div className="row gap-8" style={{ marginTop: 8 }}>
              <button className="btn small primary" onClick={() => void runImport()} disabled={importing} data-testid="workspace-import">
                {importing ? <Loader2 size={12} className="spin" /> : <Upload size={12} />} {tr(' 导入所选 ')}
              </button>
            </div>
          ) : null}
          {didImport ? (
            <p className="hint">{tr('导入完成：应用 {0} 项，跳过 {1} 项。', [didImport.applied, didImport.skipped])}</p>
          ) : null}
        </>
      ) : null}
    </div>
  );
}
