import test from 'node:test';
import assert from 'node:assert/strict';
import type { ReportSpec } from '../src/commands/report';
import { reportSheets } from '../src/commands/reportRender';

/**
 * 回归：趋势表里 extraSeries / scatter 行曾经比表头多一个空单元格，
 * 导致 x_label、y_label、note、evidence、SQL 全部右移一列（Excel 列错位）。
 * 这里钉住「每一行长度 === 表头长度」以及关键列的下标。
 */
const spec: ReportSpec = {
  version: 1,
  title: '订单报告',
  layout: 'sections',
  sources: [{ key: 's1', connectionId: 'c1', connectionName: 'Demo', database: 'shop', engine: 'sqlite', label: 'Demo' }],
  sections: [
    {
      id: 'rich',
      title: '结构分析',
      blocks: [
        {
          kind: 'chart',
          title: '本期与目标',
          resultRef: 'q1',
          resultRefs: ['q1', 'q2'],
          chartType: 'line',
          xLabel: '月份',
          yLabel: '成交额',
          note: '含去年对照',
          baselineName: '目标',
          series: [
            { label: '8月', value: 100, baseline: 90, baselineResultRef: 'q2' },
            { label: '9月', value: 120, baseline: 110, baselineResultRef: 'q2' },
          ],
          extraSeries: [{ name: '去年', values: [80, 95] }],
        },
        {
          kind: 'chart',
          title: '量价关系',
          chartType: 'scatter',
          resultRef: 'q1',
          resultRefs: ['q1', 'q2'],
          xLabel: '订单量',
          yLabel: '金额',
          note: '单点代表一个客户',
          scatter: [{ label: 'A', x: 1, y: 2 }, { label: 'B', x: 3, y: 4 }],
        },
      ],
    },
  ],
  meta: {
    intent: '订单',
    createdAt: '2026-11-01T00:00:00.000Z',
    evidence: {
      q1: { ref: 'q1', tool: 'run_sql', sql: 'SELECT month, value FROM metrics', ranAt: '2026-11-01T00:00:00.000Z' },
      q2: { ref: 'q2', tool: 'run_sql', sql: 'SELECT month, baseline FROM targets', ranAt: '2026-11-01T00:00:00.000Z' },
    },
  },
};

test('趋势表每行单元格数与表头一致，extraSeries / scatter 的字段不再错列', () => {
  const sheet = reportSheets(spec).find((item) => item.name === '趋势');
  assert.ok(sheet, '应当产出趋势表');
  const width = sheet.columns.length;
  assert.equal(width, 18);
  for (const [index, row] of sheet.rows.entries()) {
    assert.equal(row.length, width, `第 ${index + 1} 行长度应为 ${width}，实际 ${row.length}`);
  }

  const extra = sheet.rows.find((row) => row[6] === 'line' && row[7] === '去年' && row[2] === '9月')!;
  assert.ok(extra, '多系列行应当存在');
  assert.equal(extra[3], 95);
  assert.equal(extra[11], '月份', 'x_label 应在第 12 列');
  assert.equal(extra[12], '成交额', 'y_label 应在第 13 列');
  assert.equal(extra[13], '含去年对照', 'note 应在第 14 列');
  assert.equal(extra[14], 'q1', 'result_ref 应在第 15 列');
  assert.equal(extra[15], 'q1|q2', 'result_refs 应在第 16 列');
  assert.equal(extra[16], '', 'extraSeries 没有 baseline_result_ref');
  assert.equal(extra[17], 'SELECT month, value FROM metrics', 'sql 应在第 18 列');

  const scatter = sheet.rows.find((row) => row[6] === 'scatter' && row[2] === 'A')!;
  assert.ok(scatter, 'scatter 行应当存在');
  assert.equal(scatter[8], 1);
  assert.equal(scatter[9], 2);
  assert.equal(scatter[11], '订单量', 'scatter x_label 应在第 12 列');
  assert.equal(scatter[12], '金额', 'scatter y_label 应在第 13 列');
  assert.equal(scatter[13], '单点代表一个客户', 'scatter note 应在第 14 列');
  assert.equal(scatter[14], 'q1');
  assert.equal(scatter[15], 'q1|q2');
  assert.equal(scatter[16], '');
  assert.equal(scatter[17], 'SELECT month, value FROM metrics');

  const primary = sheet.rows.find((row) => row[6] === 'line' && row[7] === '成交额')!;
  assert.equal(primary.length, width, '主系列行原本正常，不应被这次修改带歪');
  assert.equal(primary[11], '月份');
  assert.equal(primary[12], '成交额');
  assert.equal(primary[14], 'q1');
  assert.equal(primary[15], 'q1|q2');
  assert.equal(primary[16], 'q2');
  assert.equal(primary[17], 'SELECT month, value FROM metrics');
});
