import { useEffect, useMemo, useState } from 'react';
import { Braces, Play } from 'lucide-react';
import type { TableInfo } from '@aidb/core';
import { useApp } from '../../store';
import { DatabaseSelect, useDatabaseTables } from '../DatabaseSelect';
import { Select, Option } from '../ui';
import { t as tr } from '../../i18n';

function quote(name: string, engine: string): string {
  if (engine === 'mysql' || engine === 'mariadb' || engine === 'clickhouse') return '`' + name.replace(/`/g, '``') + '`';
  if (engine === 'sqlserver') return '[' + name.replace(/]/g, ']]') + ']';
  return '"' + name.replace(/"/g, '""') + '"';
}

/** 列选项的稳定键：用 JSON 编码，表名/列名含点号（或任何分隔符）都不会被拆错（F-CMP-7）。 */
function columnKey(table: string, column: string): string {
  return JSON.stringify([table, column]);
}

export function QueryBuilderTool() {
  const activeConnectionId = useApp((s) => s.activeConnectionId);
  const connections = useApp((s) => s.connections);
  const openQuery = useApp((s) => s.openQuery);
  const closeTools = useApp((s) => s.closeTools);
  const notify = useApp((s) => s.notify);
  const conn = connections.find((c) => c.id === activeConnectionId);
  const [database, setDatabase] = useState('');
  const tables = useDatabaseTables(activeConnectionId, database);
  const [t1, setT1] = useState('');
  const [t2, setT2] = useState('');
  const [joinType, setJoinType] = useState<'INNER' | 'LEFT'>('LEFT');
  const [joinLeft, setJoinLeft] = useState('');
  const [joinRight, setJoinRight] = useState('');
  // 复合外键在首列之外还需要匹配的列对；全部用 columnKey 表达，绝不按 `.` 拆字符串。
  const [joinExtras, setJoinExtras] = useState<Array<{ left: string; right: string }>>([]);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [where, setWhere] = useState('');
  const [orderBy, setOrderBy] = useState('');
  const [direction, setDirection] = useState<'ASC' | 'DESC'>('DESC');
  const [limit, setLimit] = useState(100);

  const table1 = tables.find((table) => table.name === t1);
  const table2 = tables.find((table) => table.name === t2);
  const engine = conn?.engine ?? 'sqlite';

  useEffect(() => {
    if (!tables.length) return;
    if (!t1 || !tables.some((table) => table.name === t1)) {
      const first = tables[0];
      setT1(first.name);
      setSelected(new Set(first.columns?.slice(0, 5).map((column) => columnKey(first.name, column.name)) ?? []));
    }
  }, [tables, t1]);

  useEffect(() => {
    if (!table1 || !table2) {
      setJoinLeft('');
      setJoinRight('');
      setJoinExtras([]);
      return;
    }
    const fk = (table1.foreignKeys ?? []).find(
      (item) => item.refTable.toLowerCase() === table2.name.toLowerCase() && item.columns.length > 0 && item.refColumns.length > 0,
    );
    if (fk) {
      setJoinLeft(columnKey(table1.name, fk.columns[0]));
      setJoinRight(columnKey(table2.name, fk.refColumns[0]));
      // 复合外键：按全部列自动生成 AND 连接条件，而不是只用第一列（F-CMP-7）。
      const count = Math.min(fk.columns.length, fk.refColumns.length);
      setJoinExtras(
        Array.from({ length: Math.max(0, count - 1) }, (_, index) => ({
          left: columnKey(table1.name, fk.columns[index + 1]),
          right: columnKey(table2.name, fk.refColumns[index + 1]),
        })),
      );
    } else {
      // 无外键时的兜底：优先两侧同名的 id 列，其次各自第一列；仍找不到就留空让用户选择。
      const leftColumns = table1.columns ?? [];
      const rightColumns = table2.columns ?? [];
      const idLeft = leftColumns.find((column) => column.name.toLowerCase() === 'id');
      const idRight = rightColumns.find((column) => column.name.toLowerCase() === 'id');
      const firstLeft = idLeft ?? leftColumns[0];
      const sameName = firstLeft ? rightColumns.find((column) => column.name.toLowerCase() === firstLeft.name.toLowerCase()) : undefined;
      const firstRight = idLeft && idRight ? idRight : (sameName ?? rightColumns[0]);
      if (firstLeft && firstRight) {
        setJoinLeft(columnKey(table1.name, firstLeft.name));
        setJoinRight(columnKey(table2.name, firstRight.name));
      } else {
        setJoinLeft('');
        setJoinRight('');
      }
      setJoinExtras([]);
    }
  }, [table1?.name, table2?.name]);

  const columnOptions = useMemo(() => {
    const options: Array<{ key: string; table: string; column: string; type: string }> = [];
    for (const table of [table1, table2].filter(Boolean) as TableInfo[]) {
      for (const column of table.columns ?? []) {
        options.push({ key: columnKey(table.name, column.name), table: table.name, column: column.name, type: column.type });
      }
    }
    return options;
  }, [table1, table2]);

  const sql = useMemo(() => {
    if (!table1) return '';
    const chosen = columnOptions.filter((option) => selected.has(option.key));
    const byKey = (key: string) => columnOptions.find((option) => option.key === key);
    const selectList = chosen.length
      ? chosen.map((option) => `${quote(option.table, engine)}.${quote(option.column, engine)} AS ${quote(`${option.table}_${option.column}`, engine)}`).join(', ')
      : '*';
    let query = `SELECT ${selectList}\nFROM ${quote(table1.name, engine)}`;
    if (table2) {
      const conditions = [{ left: joinLeft, right: joinRight }, ...joinExtras]
        .map((pair) => {
          const left = byKey(pair.left);
          const right = byKey(pair.right);
          if (!left || !right) return '';
          return `${quote(left.table, engine)}.${quote(left.column, engine)} = ${quote(right.table, engine)}.${quote(right.column, engine)}`;
        })
        .filter(Boolean);
      if (conditions.length) query += `\n${joinType} JOIN ${quote(table2.name, engine)} ON ${conditions.join(' AND ')}`;
    }
    if (where.trim()) query += `\nWHERE ${where.trim()}`;
    if (orderBy) {
      const order = byKey(orderBy);
      if (order) query += `\nORDER BY ${quote(order.table, engine)}.${quote(order.column, engine)} ${direction}`;
    }
    query += `\nLIMIT ${Math.max(1, Math.min(10000, limit))};`;
    return query;
  }, [table1, table2, joinType, joinLeft, joinRight, joinExtras, selected, where, orderBy, direction, limit, engine, columnOptions]);

  if (!conn) return <div className="dash-empty">{tr("请选择一个连接。")}</div>;

  return (
    <div className="tool-pane">
      <div className="tool-pane-head">
        <Braces size={15} /> {tr(" 查询构建器 ")}<span className="muted">{conn.name} · {tables.length}{tr(" 张表")}</span>
      </div>
      <div className="tool-row">
        <DatabaseSelect
          connectionId={activeConnectionId}
          value={database}
          onChange={(value) => { setDatabase(value); setT1(''); setT2(''); setSelected(new Set()); }}
          testId="builder-db"
        />
      </div>
      <div className="builder-grid">
        <div className="builder-form">
          <div className="form-grid" style={{ gap: 8 }}>
            <div className="field">
              <label>{tr("主表")}</label>
              <Select className="select" value={t1} onChange={(e) => { setT1(e.target.value); setSelected(new Set()); }}>
                {tables.map((table) => <Option key={table.name} value={table.name}>{table.name}</Option>)}
              </Select>
            </div>
            <div className="field">
              <label>{tr("连接表（可选）")}</label>
              <Select className="select" value={t2} onChange={(e) => setT2(e.target.value)}>
                <Option value="">{tr("— 不连接 —")}</Option>
                {tables.filter((table) => table.name !== t1).map((table) => <Option key={table.name} value={table.name}>{table.name}</Option>)}
              </Select>
            </div>
            {table2 ? (
              <>
                <div className="field">
                  <label>{tr("连接类型")}</label>
                  <Select className="select" value={joinType} onChange={(e) => setJoinType(e.target.value as 'INNER' | 'LEFT')}>
                    <Option value="LEFT">LEFT JOIN</Option>
                    <Option value="INNER">INNER JOIN</Option>
                  </Select>
                </div>
                <div className="field">
                  <label>{tr("连接条件")}</label>
                  <div className="row gap-4">
                    <Select className="select" value={joinLeft} onChange={(e) => setJoinLeft(e.target.value)} style={{ flex: 1 }}>
                      {columnOptions.filter((option) => option.table === t1).map((option) => <Option key={option.key} value={option.key}>{option.table}.{option.column}</Option>)}
                    </Select>
                    <span className="muted">=</span>
                    <Select className="select" value={joinRight} onChange={(e) => setJoinRight(e.target.value)} style={{ flex: 1 }}>
                      {columnOptions.filter((option) => option.table === t2).map((option) => <Option key={option.key} value={option.key}>{option.table}.{option.column}</Option>)}
                    </Select>
                  </div>
                  {joinExtras.length ? (
                    <div className="row" style={{ flexDirection: 'column', alignItems: 'stretch', gap: 4, marginTop: 4 }}>
                      {joinExtras.map((pair, index) => {
                        const left = columnOptions.find((option) => option.key === pair.left);
                        const right = columnOptions.find((option) => option.key === pair.right);
                        return (
                          <div key={index} className="row gap-4">
                            <span className="mono muted" style={{ flex: 1, fontSize: 11 }}>
                              {left ? `${left.table}.${left.column}` : '?'} = {right ? `${right.table}.${right.column}` : '?'}
                            </span>
                            <button
                              type="button"
                              className="btn ghost"
                              style={{ padding: '2px 6px' }}
                              onClick={() => setJoinExtras(joinExtras.filter((_, i) => i !== index))}
                            >
                              {tr("移除")}
                            </button>
                          </div>
                        );
                      })}
                      <span className="muted" style={{ fontSize: 10 }}>{tr("复合外键：按全部列匹配，条件之间用 AND")}</span>
                    </div>
                  ) : null}
                </div>
              </>
            ) : null}
            <div className="field full">
              <label>{tr("WHERE（可选）")}</label>
              <input className="input mono" value={where} onChange={(e) => setWhere(e.target.value)} placeholder="status = 'completed' AND total_cents > 1000" />
            </div>
            <div className="field">
              <label>{tr("排序")}</label>
              <Select className="select" value={orderBy} onChange={(e) => setOrderBy(e.target.value)}>
                <Option value="">{tr("— 不排序 —")}</Option>
                {columnOptions.map((option) => <Option key={option.key} value={option.key}>{option.table}.{option.column}</Option>)}
              </Select>
            </div>
            <div className="field">
              <label>{tr("方向 / 行数")}</label>
              <div className="row gap-4">
                <Select className="select" value={direction} onChange={(e) => setDirection(e.target.value as 'ASC' | 'DESC')} style={{ width: 80 }}>
                  <Option value="DESC">DESC</Option>
                  <Option value="ASC">ASC</Option>
                </Select>
                <input className="input" type="number" min={1} max={10000} value={limit} onChange={(e) => setLimit(Number(e.target.value))} />
              </div>
            </div>
          </div>

          <div className="field" style={{ marginTop: 8 }}>
            <label>{tr("选择列（")}{selected.size} / {columnOptions.length}）</label>
            <div className="column-picker">
              {columnOptions.map((option) => (
                <label key={option.key} className="column-chip">
                  <input
                    type="checkbox"
                    checked={selected.has(option.key)}
                    onChange={(e) => {
                      const next = new Set(selected);
                      if (e.target.checked) next.add(option.key);
                      else next.delete(option.key);
                      setSelected(next);
                    }}
                  />
                  <span className="mono">{option.column}</span>
                  <em>{option.type}</em>
                </label>
              ))}
            </div>
          </div>
        </div>

        <div className="builder-preview">
          <div className="tool-section-title">{tr("生成 SQL")}</div>
          <pre className="sql-block" style={{ minHeight: 180, whiteSpace: 'pre-wrap' }}>{sql || `-- ${tr('选择表和列')}`}</pre>
          <div className="row" style={{ justifyContent: 'flex-end', marginTop: 8 }}>
            <button
              className="btn primary"
              onClick={() => {
                if (!sql) {
                  notify('warning', tr("请先选择表"));
                  return;
                }
                openQuery(activeConnectionId ?? undefined, sql, undefined, database || undefined);
                closeTools();
              }}
            >
              <Play size={12} /> {tr(" 在编辑器打开 ")}</button>
          </div>
          <p className="hint">{tr("支持两表连接、列选择、WHERE、排序与行数。更复杂的查询可直接在 SQL 编辑器或让 Agent 完成。")}</p>
        </div>
      </div>
    </div>
  );
}
