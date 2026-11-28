import { useRef, useState } from 'react';
import { Check, FileUp, Loader2, X } from 'lucide-react';
import { importDBeaverConnections, importItemToPayload, type ConnectionImportItem } from '@aidb/core';
import { t as tr } from '../i18n';
import { api } from '../lib/api';
import { useApp } from '../store';

/**
 * 连接导入（docs/28 §A5 / 工作流 D）：设置 → 数据里选一份 DBeaver
 * data-sources.json，预览映射结果（引擎/主机/库/用户 + 「需补全凭据」徽标），
 * 勾选后逐条建连接。明文密码绝不进 AiDB，导入的连接统一带「待补全」标记。
 */
export function ConnectionImportCard() {
  const notify = useApp((s) => s.notify);
  const fileRef = useRef<HTMLInputElement>(null);
  const [items, setItems] = useState<ConnectionImportItem[]>([]);
  const [skipped, setSkipped] = useState<Array<{ name: string; reason: string }>>([]);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [didImport, setDidImport] = useState(0);

  const onFile = (file: File) => {
    void file.text().then((text) => {
      const parsed = importDBeaverConnections(text);
      setItems(parsed.items);
      setSkipped(parsed.skipped);
      setDidImport(0);
      // 默认全部勾选；去重键相同的只会留一条（解析器已保证）。
      setSelected(new Set(parsed.items.map((item) => item.dedupKey)));
    });
  };

  const toggle = (key: string, on: boolean) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (on) next.add(key);
      else next.delete(key);
      return next;
    });
  };

  const runImport = async () => {
    const chosen = items.filter((item) => selected.has(item.dedupKey));
    if (!chosen.length) return;
    setBusy(true);
    let ok = 0;
    for (const item of chosen) {
      try {
        await api.createConnection(importItemToPayload(item));
        ok += 1;
      } catch (err: unknown) {
        notify('error', tr('导入连接'), `${item.name}：${(err as Error)?.message ?? ''}`);
      }
    }
    setBusy(false);
    setDidImport(ok);
    if (ok) notify('success', tr('已导入连接'), `${ok}/${chosen.length}`);
  };

  const hasData = items.length > 0 || skipped.length > 0;

  return (
    <div className="settings-section" data-testid="connection-import">
      <h3>{tr('导入连接')}</h3>
      <p className="hint">{tr('从 DBeaver 的 data-sources.json 导入连接。不写入明文密码，导入后带「需补全凭据」标记。')}</p>
      <input
        ref={fileRef}
        className="file-input"
        type="file"
        accept=".json,application/json"
        data-testid="conn-import-file"
        onChange={(e) => {
          const file = e.target.files?.[0];
          if (file) onFile(file);
          e.target.value = '';
        }}
      />
      <div className="row gap-8">
        <button className="btn small" onClick={() => fileRef.current?.click()} data-testid="conn-import-pick">
          <FileUp size={12} /> {tr(' 选择 data-sources.json ')}
        </button>
        {items.length ? (
          <button className="btn small primary" onClick={() => void runImport()} disabled={busy || didImport > 0} data-testid="conn-import-run">
            {busy ? <Loader2 size={12} className="spin" /> : <Check size={12} />} {tr(' 导入所选 ')}
          </button>
        ) : null}
      </div>

      {didImport > 0 ? <p className="hint">{tr('{0} 条已导入，连接列表已刷新。', [didImport])}</p> : null}

      {hasData ? (
        <>
          {items.length ? (
            <div className="panel">
              <div className="panel-head">{tr('可导入')}<span className="badge">{items.length}</span></div>
              <div style={{ maxHeight: 240, overflow: 'auto' }}>
                {items.map((item) => {
                  const key = item.dedupKey;
                  return (
                    <label key={key} className="row" style={{ padding: '7px 12px', borderBottom: '1px solid var(--border-subtle)' }}>
                      <input
                        type="checkbox"
                        style={{ margin: 0, marginRight: 8 }}
                        checked={selected.has(key)}
                        onChange={(e) => toggle(key, e.target.checked)}
                        data-testid="conn-import-check"
                      />
                      <span style={{ fontWeight: 600, fontSize: 11.5, minWidth: 90, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{item.name}</span>
                      <span className="badge" style={{ height: 16, fontSize: 9.5 }}>{item.engine}</span>
                      <span className="mono muted" style={{ fontSize: 10, flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        {item.host ? `${item.host}:${item.port ?? ''} / ${item.database ?? ''}` : item.database ?? ''}
                      </span>
                      {item.needsCredentials ? <span className="badge write">{tr('需补全')}</span> : null}
                      {item.ssh ? <span className="badge read">{tr('SSH')}</span> : null}
                    </label>
                  );
                })}
              </div>
            </div>
          ) : null}
          {skipped.length ? (
            <div className="panel" style={{ marginTop: 8 }}>
              <div className="panel-head">{tr('跳过')}<span className="badge">{skipped.length}</span></div>
              <div style={{ maxHeight: 160, overflow: 'auto' }}>
                {skipped.map((entry, i) => (
                  <div key={i} className="row" style={{ padding: '6px 12px', borderBottom: '1px solid var(--border-subtle)', fontSize: 10.5 }}>
                    <X size={11} style={{ color: 'var(--danger)', flex: '0 0 auto', marginTop: 1 }} />
                    <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {entry.name ? `${entry.name} · ` : ''}{entry.reason}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          ) : null}
        </>
      ) : null}
    </div>
  );
}
