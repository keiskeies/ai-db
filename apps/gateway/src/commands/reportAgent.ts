import { randomUUID } from 'node:crypto';
import {
  AgentRuntime,
  computeMetricDelta,
  compressSchema,
  createProvider,
  formatBusinessContext,
  formatPeriodForPrompt,
  formatPlanForPrompt,
  getModelProfile,
  getTool,
  maxOutputTokensOf,
  contextLinesForModel,
  promptTokensOf,
  modelResultCharBudget,
  providerTools,
  resolvePeriod,
  type AgentPlanItem,
  type CommandSourceInput,
  type ProviderTool,
  type ReportActionItem,
  type ReportBlock,
  type ReportChartPoint,
  type ReportChartExtraSeries,
  type ReportHeatmap,
  type ReportScatterPoint,
  type ReportExecutive,
  type ReportLayout,
  type ReportMetric,
  type ReportSection,
  type ReportSourceRef,
  type ReportSpec,
  type ResolvedPeriod,
  type ToolCall,
  type ToolDefinition,
  type ToolResult,
  type ReportEvidence,
  checkReportQuality,
  checkReportCoverage,
  buildReportBrief,
  formatReportBriefForPrompt,
  type ReportBrief,
} from '@aidb/core';
import type { ToolExecutor } from '../executor';
import type { ConnectionManager } from '../manager';
import type { Store } from '../store';
import { briefPromptBlock, defaultBriefPath, filterSchemasForContext, loadBrief, readBrief } from '../features/databaseBrief';
import { parseTarget } from '../features/report';
import { evaluateContextGuard, filterDisabledObjects } from '../agentContextGuard';

const REPORT_TOOLS = [
  'inspect_schema',
  'search_objects',
  'run_sql',
  'explain_sql',
  'sample_rows',
  'profile_column',
  'analyze_chart',
  'forecast_chart',
  'render_chart',
  'memory_search',
  'update_plan',
];

/** 数字只能来自这几类工具的结果；结构类工具（schema、搜索）不贡献数字。 */
const NUMERIC_TOOLS = new Set(['run_sql', 'analyze_chart', 'forecast_chart', 'render_chart', 'sample_rows', 'profile_column']);

/** 展示层缩写只做单位换算（百分比 0.1234 -> 12.34%），不做数量级篡改。 */
const PERCENT_SCALE = 100;

const COMPOSE_REPORT: ToolDefinition = {
  name: 'compose_report',
  description:
    'Submit the final report specification. Call exactly once when all numbers are gathered. Every numeric value in metric/chart/table/comparison blocks must be quoted verbatim at full precision from a previous tool result — never calculate, invent, or re-scale it (the app abbreviates large numbers for display on its own). Write for a business reader, not a DBA: fill the executive summary, give each section a conclusion, and use plain business wording in titles.',
  risk: 'read',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    required: ['title', 'layout', 'sections', 'executive'],
    properties: {
      title: { type: 'string', description: 'Business-readable report title, e.g. 「10 月订单与履约月报」. No table or column names.' },
      audience: { type: 'string', enum: ['executive', 'business', 'technical'] },
      layout: { type: 'string', enum: ['sections', 'comparison', 'merged', 'mixed'] },
      executive: {
        type: 'object',
        additionalProperties: false,
        required: ['headline', 'takeaways'],
        properties: {
          headline: { type: 'string', description: 'One sentence: the single most important conclusion, with its number.' },
          takeaways: { type: 'array', items: { type: 'string' }, description: '3–5 conclusions, each carrying one authoritative number.' },
          risks: { type: 'array', items: { type: 'string' }, description: 'Risks or opportunities worth flagging; omit when there are none.' },
        },
      },
      assumptions: {
        type: 'array',
        items: { type: 'string' },
        description: 'Metric definitions you chose: which column, which filters, which time field, currency/unit. Shown as a footnote, never in the body.',
      },
      sections: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['title', 'blocks'],
          properties: {
            id: { type: 'string' },
            title: { type: 'string', description: 'Business wording, no table/column names.' },
            sourceKey: { type: 'string' },
            conclusion: { type: 'string', description: 'One-sentence conclusion for this section, rendered before its data.' },
            blocks: {
              type: 'array',
              description: 'Blocks: narrative/metric/table/chart/comparison/callout/actions. Chart blocks accept chartType bar|line|pie|stacked|scatter|heatmap|radar, series, extraSeries, xLabel, yLabel, stacked, dualAxis, scatter {x,y,label?}[] and heatmap {xLabels,yLabels,values,valueLabel?}. Every numeric payload must come from resultRef/resultRefs.',
              items: { type: 'object', additionalProperties: true },
            },
          },
        },
      },
      notes: { type: 'array', items: { type: 'string' } },
      coverageExceptions: {
        type: 'array',
        items: { type: 'string' },
        description: 'Concrete reasons a planned analysis cannot be produced, e.g. 缺少时间列 / 维度基数为 1. Never use a generic 数据不足.',
      },
    },
  },
  summarize: () => '提交报告规格',
};

const TOOL_DEFS = new Map<string, ToolDefinition>(
  providerTools().filter((tool) => REPORT_TOOLS.includes(tool.name)).map((tool) => [tool.name, getTool(tool.name)!]),
);
TOOL_DEFS.set('compose_report', COMPOSE_REPORT);

function providerToolsForReport(): ProviderTool[] {
  return [...TOOL_DEFS.values()].map((tool) => ({ name: tool.name, description: tool.description, inputSchema: tool.inputSchema }));
}

function collectNumbers(value: unknown, out: Set<number>, depth = 0): void {
  if (depth > 8 || out.size > 5000) return;
  if (typeof value === 'number' && Number.isFinite(value)) {
    out.add(value);
    return;
  }
  if (typeof value === 'string') {
    // 单元格的字符串数字同样权威，但只有「看起来就是一个数」才收录：
    // 否则 "2026-11-01" 之类的日期串会污染数字池。
    const trimmed = value.trim();
    if (/^-?(\d+(\.\d+)?|\.\d+)(e[-+]?\d+)?$/i.test(trimmed)) {
      const parsed = Number(trimmed);
      if (Number.isFinite(parsed)) out.add(parsed);
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectNumbers(item, out, depth + 1);
    return;
  }
  if (value && typeof value === 'object') {
    for (const item of Object.values(value as Record<string, unknown>)) collectNumbers(item, out, depth + 1);
  }
}

function sameNumber(known: number, numeric: number): boolean {
  return Math.abs(known - numeric) <= Math.max(0.000001, Math.abs(known) * 1e-9);
}

/**
 * 数字是否真的来自那次工具结果。
 * 除了原值本身，还接受「同一数字的百分比展示值」（0.1234 -> 12.34）：
 * 展示层需要把比率写成百分数，但这只是单位换算，数量级仍被锁定，模型依然不能凭空造数。
 */
function hasNumber(out: Set<number>, value: unknown): boolean {
  const numeric = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : NaN;
  if (!Number.isFinite(numeric)) return true;
  for (const known of out) {
    if (sameNumber(known, numeric)) return true;
    if (known !== 0 && Math.abs(known) < 1 && sameNumber(known * PERCENT_SCALE, numeric)) return true;
  }
  return false;
}

function refIdsOf(block: { resultRef?: string; resultRefs?: string[] }): string[] {
  const ids = [...(block.resultRefs ?? [])];
  if (block.resultRef) ids.unshift(block.resultRef);
  return [...new Set(ids)];
}

/** 参数摘要：只留读者看得懂、且不含凭据的字段。 */
function evidenceArgs(args: Record<string, unknown>): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {};
  for (const key of ['table', 'column', 'columns', 'limit', 'maxRows', 'interval', 'function', 'method', 'period', 'x', 'y']) {
    const value = args[key];
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') out[key] = value;
  }
  return out;
}

/**
 * 记下这个数字是哪次查询产生的。
 * ref 以前只是校验时用完即弃的 id，报告生成后「这个数字哪来的」就没人能回答了；
 * 存下 SQL / 行数 / 是否截断，读者点开卡片就能自己复核。
 */
function evidenceOf(call: ToolCall, result: ToolResult): ReportEvidence {
  const data = (result.data ?? {}) as Record<string, unknown>;
  const sql = typeof data.sql === 'string' ? data.sql : typeof call.args.sql === 'string' ? call.args.sql : undefined;
  const rowCount = typeof data.rowCount === 'number' ? data.rowCount : Array.isArray(data.rows) ? data.rows.length : undefined;
  const truncated = typeof data.truncated === 'boolean' ? data.truncated : result.meta.truncated;
  const args = evidenceArgs(call.args ?? {});
  return {
    ref: call.id,
    tool: call.name,
    ...(sql ? { sql } : {}),
    ...(Object.keys(args).length ? { args } : {}),
    ...(rowCount === undefined ? {} : { rowCount }),
    ...(truncated === undefined ? {} : { truncated }),
    ...(result.meta.durationMs === undefined ? {} : { durationMs: result.meta.durationMs }),
    ranAt: new Date().toISOString(),
  };
}

function invalid(message: string): ToolResult {
  return { ok: false, summary: '报告规格不合法', error: { code: 'INVALID_REPORT_SPEC', message }, meta: { durationMs: 0 } };
}

function scopeRequired(label: string): { error: string } {
  return { error: `${label} 缺少 resultRef：每个数据块都必须绑定产生它的工具调用 id` };
}

/**
 * 校验并归一化模型提交的块。
 * targetValue 是读者在表单里填的参照值：它是唯一允许不带 resultRef 的数字，
 * 因为它来自用户而不是数据库——但必须与用户填的完全一致，否则照样拒。
 */
export function normalizeReportBlock(
  raw: any,
  numbers: Set<number>,
  refNumbers: Map<string, Set<number>>,
  requireRef: boolean,
  targetValue?: number,
): ReportBlock | { error: string } {
  if (!raw || typeof raw !== 'object') return { error: 'block 必须是对象' };
  const kind = raw.kind;
  const blockRef = typeof raw.resultRef === 'string' ? raw.resultRef : undefined;
  const blockRefs = refIdsOf({ resultRef: blockRef, resultRefs: Array.isArray(raw.resultRefs) ? raw.resultRefs.map(String) : undefined });
  for (const id of blockRefs) {
    if (!refNumbers.has(id)) return { error: `${String(kind)} 的 resultRef 不存在：${id}` };
  }
  /**
   * 校验一个数字归属哪次工具结果。
   * 绑定了具体 ref 时只认那次结果——否则模型可以把 A 查询的数字挂到 B 上；
   * 未绑定（或整块多来源）时退回「本次会话已出现过的数字」池。
   */
  const checkRef = (ref: string | undefined, label: string): Set<number> | { error: string } => {
    if (!ref) {
      if (requireRef) return scopeRequired(label);
      return numbers;
    }
    const refSet = refNumbers.get(ref);
    if (!refSet) return { error: `${label} 的 resultRef 不存在：${ref}` };
    return refSet;
  };
  /**
   * 数据块（表格 / 图表）的数字作用域。
   * 这里以前会在 ref 缺失或未知时退回全局数字池，等于让「必须绑定 resultRef」对表格和图表失效：
   * 模型可以把 A 查询的数字写进标着 B 的图里，校验照样通过。要求 ref 之后仍然只认那次结果。
   */
  const scopeFor = (ref: string | undefined, label: string): Set<number> | { error: string } => {
    if (ref) {
      const set = refNumbers.get(ref);
      return set ?? { error: `${label} 的 resultRef 不存在：${ref}` };
    }
    if (!blockRefs.length) return requireRef ? scopeRequired(label) : numbers;
    const merged = new Set<number>();
    for (const id of blockRefs) {
      const set = refNumbers.get(id);
      if (!set) return { error: `${label} 的 resultRefs 不存在：${id}` };
      for (const value of set) merged.add(value);
    }
    return merged;
  };
  const note = typeof raw.note === 'string' && raw.note.trim() ? raw.note.trim() : undefined;
  if (kind === 'narrative') {
    if (typeof raw.text !== 'string' || !raw.text.trim()) return { error: 'narrative 缺少 text' };
    return { kind, text: raw.text.trim(), ...(note ? { note } : {}) };
  }
  if (kind === 'callout') {
    if (typeof raw.text !== 'string' || !raw.text.trim()) return { error: 'callout 缺少 text' };
    return { kind, text: raw.text.trim(), tone: raw.tone === 'warning' || raw.tone === 'danger' ? raw.tone : 'info', ...(note ? { note } : {}) };
  }
  if (kind === 'actions') {
    const items = Array.isArray(raw.actions) ? raw.actions : [];
    const out: ReportActionItem[] = [];
    for (const item of items) {
      const text = typeof item?.text === 'string' ? item.text.trim() : '';
      if (!text) continue;
      const actionRef = typeof item?.resultRef === 'string' ? item.resultRef : undefined;
      const refSet = checkRef(actionRef ?? blockRef, `建议「${text.slice(0, 16)}」`);
      if ('error' in refSet) return refSet;
      out.push({
        text,
        resultRef: actionRef ?? blockRef,
        ...(typeof item?.impact === 'string' && item.impact.trim() ? { impact: item.impact.trim() } : {}),
        ...(typeof item?.owner === 'string' && item.owner.trim() ? { owner: item.owner.trim() } : {}),
        ...(typeof item?.due === 'string' && item.due.trim() ? { due: item.due.trim() } : {}),
      });
    }
    if (!out.length) return { error: 'actions 缺少有效建议' };
    return { kind, resultRef: blockRef, ...(blockRefs.length > 1 ? { resultRefs: blockRefs } : {}), title: raw.title === undefined ? undefined : String(raw.title), actions: out };
  }
  if (kind === 'metric') {
    const metrics = Array.isArray(raw.metrics) ? raw.metrics : [];
    if (!metrics.length) return { error: 'metric 缺少 metrics' };
    const out: ReportMetric[] = [];
    for (const metric of metrics) {
      const label = String(metric?.label ?? '');
      if (!label) continue;
      const ref = typeof metric?.resultRef === 'string' ? metric.resultRef : blockRef;
      const refSet = checkRef(ref, `指标 ${label}`);
      if ('error' in refSet) return refSet;
      if (!hasNumber(refSet, metric?.value)) return { error: `指标 ${label} 的数字没有对应 resultRef 的来源` };
      const normalized: ReportMetric = {
        label,
        value: metric?.value,
        unit: metric?.unit === undefined ? undefined : String(metric.unit),
        resultRef: ref,
      };
      if (metric?.unit === undefined) delete normalized.unit;
      // 基线同样必须是查出来的数；差值一律由应用计算，模型手写差值等于放行幻觉。
      if (metric?.baseline !== undefined && metric?.baseline !== null && metric.baseline !== '') {
        const baselineRef = typeof metric?.baselineResultRef === 'string' ? metric.baselineResultRef : ref;
        const baselineSet = checkRef(baselineRef, `指标 ${label} 的基线`);
        if ('error' in baselineSet) return baselineSet;
        if (!hasNumber(baselineSet, metric.baseline)) return { error: `指标 ${label} 的基线数字没有对应 resultRef 的来源` };
        const baseline = Number(metric.baseline);
        const value = Number(metric.value);
        normalized.baseline = baseline;
        normalized.baselineResultRef = baselineRef;
        if (typeof metric?.baselineLabel === 'string' && metric.baselineLabel.trim()) normalized.baselineLabel = metric.baselineLabel.trim();
        if (Number.isFinite(value)) normalized.delta = computeMetricDelta(value, baseline);
      }
      if (metric?.goodDirection === 'down' || metric?.goodDirection === 'neutral') normalized.goodDirection = metric.goodDirection;
      // 补充基线（同比 / 前一区间 / 目标）同样要能溯源，差值一律由应用算。
      const rawAlternatives = Array.isArray(metric?.alternativeBaselines) ? metric.alternativeBaselines : [];
      const alternatives: NonNullable<ReportMetric['alternativeBaselines']> = [];
      const metricNumber = Number(metric?.value);
      const altDelta = (baseline: number) => (Number.isFinite(metricNumber) ? computeMetricDelta(metricNumber, baseline) : undefined);
      for (const item of rawAlternatives) {
        const altLabel = String(item?.label ?? '').trim();
        const altValue = Number(item?.value);
        if (!altLabel || !Number.isFinite(altValue)) continue;
        if (altLabel.includes('目标')) {
          // 目标值来自用户输入而非查询结果：允许没有 ref，但必须就是读者填的那个数。
          if (targetValue === undefined || altValue !== targetValue) {
            return { error: `指标 ${label} 的目标值必须是读者填写的参照值${targetValue !== undefined ? `（${targetValue}）` : '（本次没有提供目标值）'}` };
          }
          alternatives.push({ label: altLabel, value: altValue, ...(altDelta(altValue) ? { delta: altDelta(altValue) } : {}) });
          continue;
        }
        const altRef = typeof item?.resultRef === 'string' ? item.resultRef : ref;
        const altSet = checkRef(altRef, `指标 ${label} 的补充基线 ${altLabel}`);
        if ('error' in altSet) return altSet;
        if (!hasNumber(altSet, altValue)) return { error: `指标 ${label} 的补充基线 ${altLabel} 没有对应 resultRef 的来源` };
        alternatives.push({ label: altLabel, value: altValue, resultRef: altRef, ...(altDelta(altValue) ? { delta: altDelta(altValue) } : {}) });
      }
      if (alternatives.length) normalized.alternativeBaselines = alternatives;
      out.push(normalized);
    }
    if (!out.length) return { error: 'metric 缺少有效指标' };
    return { kind, resultRef: blockRef, ...(blockRefs.length > 1 ? { resultRefs: blockRefs } : {}), title: raw.title === undefined ? undefined : String(raw.title), metrics: out, ...(note ? { note } : {}) };
  }
  if (kind === 'table') {
    const refSet = scopeFor(blockRef, '表格');
    if ('error' in refSet) return refSet;
    const rows = Array.isArray(raw.rows) ? raw.rows : [];
    for (const row of rows) {
      if (!Array.isArray(row)) return { error: 'table.rows 必须是数组' };
      for (const cell of row) {
        if (!hasNumber(refSet, cell)) return { error: '表格数字没有对应 resultRef 的来源' };
      }
    }
    const columns = Array.isArray(raw.columns) ? raw.columns.map(String) : [];
    const measureColumns = Array.isArray(raw.measureColumns)
      ? raw.measureColumns.map(String).filter((column: string) => columns.includes(column))
      : [];
    return {
      kind,
      resultRef: blockRef,
      ...(blockRefs.length > 1 ? { resultRefs: blockRefs } : {}),
      title: raw.title === undefined ? undefined : String(raw.title),
      columns,
      rows: rows.map((row: unknown[]) => row.map((cell) => (cell === null || cell === undefined ? null : String(cell)))),
      ...(measureColumns.length ? { measureColumns } : {}),
      ...(note ? { note } : {}),
    };
  }
  if (kind === 'chart') {
    const refSet = scopeFor(blockRef, '图表');
    if ('error' in refSet) return refSet;
    const chartType = (() => {
      const rawType = raw.chartType === undefined || raw.chartType === null || String(raw.chartType).trim() === ''
        ? 'bar'
        : String(raw.chartType).trim();
      if (!['bar', 'line', 'pie', 'stacked', 'scatter', 'heatmap', 'radar'].includes(rawType)) {
        return { error: `报告图表不支持 ${rawType}；可用 bar/line/pie/stacked/scatter/heatmap/radar` } as const;
      }
      return rawType as 'bar' | 'line' | 'pie' | 'stacked' | 'scatter' | 'heatmap' | 'radar';
    })();
    if (typeof chartType !== 'string') return chartType;
    const series = Array.isArray(raw.series) ? raw.series : [];
    const needsSeries = chartType !== 'scatter' && chartType !== 'heatmap';
    if (needsSeries && !series.length) return { error: 'chart 缺少 series' };
    const out: ReportChartPoint[] = [];
    for (const point of series) {
      if (!hasNumber(refSet, point?.value)) return { error: '图表数字没有对应 resultRef 的来源' };
      const value = Number(point?.value);
      if (!Number.isFinite(value)) return { error: '图表 value 必须是有限数字' };
      const chartPoint: ReportChartPoint = { label: String(point?.label ?? ''), value };
      if (point?.baseline !== undefined && point.baseline !== null && point.baseline !== '') {
        const baselineRef = typeof point?.baselineResultRef === 'string' ? point.baselineResultRef : undefined;
        const baselineSet = baselineRef ? checkRef(baselineRef, `图表基线 ${chartPoint.label}`) : refSet;
        if ('error' in baselineSet) return baselineSet;
        if (!hasNumber(baselineSet, point.baseline)) return { error: `图表基线数字没有对应 resultRef 的来源：${chartPoint.label}` };
        const baseline = Number(point.baseline);
        if (!Number.isFinite(baseline)) return { error: '图表 baseline 必须是有限数字' };
        chartPoint.baseline = baseline;
        chartPoint.baselineResultRef = baselineRef;
      }
      out.push(chartPoint);
    }
    if (chartType === 'pie') {
      if (out.length < 3 || out.length > 8) return { error: 'pie 需要 3–8 个切片' };
      if (out.some((point) => point.value < 0)) return { error: 'pie 不支持负值' };
      if (out.some((point) => point.baseline !== undefined)) return { error: 'pie 不支持基线系列' };
    }
    if (chartType === 'radar' && (out.length < 3 || out.length > 8)) return { error: 'radar 需要 3–8 个同单位维度' };

    let scatter: ReportScatterPoint[] | undefined;
    if (chartType === 'scatter') {
      const points = Array.isArray(raw.scatter) ? raw.scatter : [];
      if (points.length < 2) return { error: 'scatter 至少需要 2 个点' };
      scatter = [];
      for (const point of points) {
        if (!hasNumber(refSet, point?.x) || !hasNumber(refSet, point?.y)) return { error: '散点坐标没有对应 resultRef 的来源' };
        const x = Number(point?.x);
        const y = Number(point?.y);
        if (!Number.isFinite(x) || !Number.isFinite(y)) return { error: 'scatter 坐标必须是有限数字' };
        scatter.push({ x, y, ...(point?.label === undefined ? {} : { label: String(point.label) }) });
      }
    }

    let heatmap: ReportHeatmap | undefined;
    if (chartType === 'heatmap') {
      const xLabels = Array.isArray(raw.heatmap?.xLabels) ? raw.heatmap.xLabels.map(String) : [];
      const yLabels = Array.isArray(raw.heatmap?.yLabels) ? raw.heatmap.yLabels.map(String) : [];
      const values = Array.isArray(raw.heatmap?.values) ? raw.heatmap.values : [];
      if (xLabels.length < 2 || yLabels.length < 2 || values.length !== yLabels.length) return { error: 'heatmap 需要完整的二维矩阵' };
      heatmap = { xLabels, yLabels, values: [], ...(typeof raw.heatmap?.valueLabel === 'string' && raw.heatmap.valueLabel.trim() ? { valueLabel: raw.heatmap.valueLabel.trim() } : {}) };
      for (const row of values) {
        if (!Array.isArray(row) || row.length !== xLabels.length) return { error: 'heatmap 每一行必须与 xLabels 等长' };
        const normalized: number[] = [];
        for (const cell of row) {
          if (!hasNumber(refSet, cell)) return { error: '热力矩阵数字没有对应 resultRef 的来源' };
          const value = Number(cell);
          if (!Number.isFinite(value)) return { error: 'heatmap 数值必须是有限数字' };
          normalized.push(value);
        }
        heatmap.values.push(normalized);
      }
    }

    const extraSeries: ReportChartExtraSeries[] = [];
    if (Array.isArray(raw.extraSeries)) {
      if (raw.extraSeries.length > 4) return { error: 'extraSeries 最多 4 个附加系列' };
      for (const item of raw.extraSeries) {
        const name = String(item?.name ?? '').trim();
        const values = Array.isArray(item?.values) ? item.values : [];
        if (!name || values.length !== out.length) return { error: 'extraSeries 必须有名称且与主系列等长' };
        const normalized: number[] = [];
        for (const value of values) {
          if (!hasNumber(refSet, value)) return { error: '附加系列数字没有对应 resultRef 的来源' };
          const numeric = Number(value);
          if (!Number.isFinite(numeric)) return { error: 'extraSeries 数值必须是有限数字' };
          normalized.push(numeric);
        }
        extraSeries.push({ name, values: normalized });
      }
    }
    if (chartType === 'pie' && extraSeries.length) return { error: 'pie 不支持附加系列' };
    if (raw.dualAxis === true && ((chartType !== 'bar' && chartType !== 'line') || extraSeries.length !== 1 || raw.stacked === true || out.some((point) => point.baseline !== undefined))) {
      return { error: 'dualAxis 仅用于一个附加系列的非堆叠柱状/折线图' };
    }
    return {
      kind,
      resultRef: blockRef,
      ...(blockRefs.length > 1 ? { resultRefs: blockRefs } : {}),
      title: raw.title === undefined ? undefined : String(raw.title),
      chartType,
      ...(typeof raw.baselineName === 'string' && raw.baselineName.trim() ? { baselineName: raw.baselineName.trim() } : {}),
      ...(typeof raw.xLabel === 'string' && raw.xLabel.trim() ? { xLabel: raw.xLabel.trim() } : {}),
      ...(typeof raw.yLabel === 'string' && raw.yLabel.trim() ? { yLabel: raw.yLabel.trim() } : {}),
      ...(out.length ? { series: out } : {}),
      ...(extraSeries.length ? { extraSeries } : {}),
      ...(raw.stacked === true || chartType === 'stacked' ? { stacked: true } : {}),
      ...(raw.dualAxis === true ? { dualAxis: true } : {}),
      ...(scatter ? { scatter } : {}),
      ...(heatmap ? { heatmap } : {}),
      ...(note ? { note } : {}),
    };
  }
  if (kind === 'comparison') {
    const left = raw.left ?? {};
    const right = raw.right ?? {};
    const leftRef = typeof left.resultRef === 'string' ? left.resultRef : blockRef;
    const rightRef = typeof right.resultRef === 'string' ? right.resultRef : blockRef;
    const leftSet = checkRef(leftRef, 'comparison.left');
    if ('error' in leftSet) return leftSet;
    const rightSet = checkRef(rightRef, 'comparison.right');
    if ('error' in rightSet) return rightSet;
    if (!hasNumber(leftSet, left.value) || !hasNumber(rightSet, right.value)) {
      return { error: 'comparison 的数字没有对应 resultRef 的来源' };
    }
    const l = Number(left.value);
    const r = Number(right.value);
    // 差值方向沿用「B 相对 A」：absolute = right - left，与确定性对比路径一致。
    const delta = computeMetricDelta(r, l);
    return {
      kind,
      resultRef: blockRef,
      ...(blockRefs.length > 1 ? { resultRefs: blockRefs } : {}),
      title: raw.title === undefined ? undefined : String(raw.title),
      left: { label: String(left.label ?? 'A'), value: l, resultRef: leftRef },
      right: { label: String(right.label ?? 'B'), value: r, resultRef: rightRef },
      delta,
      ...(raw.goodDirection === 'down' || raw.goodDirection === 'neutral' ? { goodDirection: raw.goodDirection } : {}),
      ...(note ? { note } : {}),
    };
  }
  return { error: `不支持的 block kind：${String(kind)}` };
}

export interface AgentReportInput {
  sources: CommandSourceInput[];
  topic: string;
  tables?: string[];
  mode?: 'report' | 'compare';
  leftLabel?: string;
  rightLabel?: string;
  queryA?: string;
  queryB?: string;
  /** 表单里的时间范围槽位；支持文本短语或 {from,to}。 */
  period?: unknown;
  /** 阅读对象，决定信息密度与措辞。 */
  audience?: 'executive' | 'business' | 'technical';
  /** 读者给的参照值（例如「订单量 5000」）：环比与同比回答不了「离计划差多少」。 */
  target?: string;
  /** 用于定位 AI_DB.md（口径来源）；缺省时按连接的默认路径查找。 */
  home?: string;
}

import { REPORT_CRAFT } from './reportCraft';

export async function generateAgentReport(
  store: Store,
  manager: ConnectionManager,
  executor: ToolExecutor,
  input: AgentReportInput,
  signal?: AbortSignal,
  /**
   * 进度上报。两个用途，第二个是硬性的：
   * CommandRunner 用「上次有动静是什么时候」判定运行是否已死（见 runner 的 COMMAND_STALL_MS），
   * 不报进度的话，一份正常跑 20~40 步的报告会因为「一直没消息」被误判成卡死。
   */
  onProgress?: (message: string, current?: number, total?: number) => void,
): Promise<ReportSpec> {
  const settings = store.getSettings();
  if (settings.agent.provider === 'local') throw Object.assign(new Error('本地推理器不生成 Agent 报告'), { code: 'MODEL_REQUIRED', status: 400 });
  const profile = getModelProfile(settings.agent);
  const provider = createProvider(settings.agent);
  const schemas: Array<{ source: CommandSourceInput; connection: any; schemas: any[]; label: string }> = [];
  for (const [index, source] of input.sources.entries()) {
    const connection = store.getConnection(source.connectionId);
    if (!connection) throw Object.assign(new Error(`连接不存在：${source.connectionId}`), { code: 'SOURCE_UNAVAILABLE', status: 404 });
    onProgress?.(`读取 ${connection.name || source.connectionId} 的结构（${index + 1}/${input.sources.length}）`, index + 1, input.sources.length);
    const loaded = await manager.schema(connection.id, source.database, true);
    schemas.push({
      source,
      connection,
      schemas: loaded,
      label: source.label?.trim() || connection.name || `源 ${index + 1}`,
    });
  }
  const sourceRefs: ReportSourceRef[] = schemas.map((item, index) => ({
    key: `s${index + 1}`,
    connectionId: item.connection.id,
    connectionName: item.connection.name,
    database: item.source.database ?? item.connection.database,
    engine: item.connection.engine,
    label: item.label,
  }));
  // 业务上下文（表/列禁用）按源所属库生效：报告里的 schema 说明、业务简报表、字段词表、
  // runtime 结构上下文都必须用同一份裁剪后的 schema，否则禁用表/列仍会从提示词泄漏。
  const scopedSchemas = schemas.map((item) => {
    const database = item.source.database ?? item.connection.database;
    return filterSchemasForContext(item.schemas, store.agentContextBundle(item.connection.id, database));
  });
  // 每个源各自的 brief（含 /init 落盘的表用途分档）：分档决定该源 schema 段每张表的
  // 展开形状。读不到 brief 的源退回无档模式（旧的窗口聚焦逻辑）。
  const home = input.home;
  const briefs = await Promise.all(
    schemas.map(async (item, index) => {
      if (!home) return undefined;
      const database = item.source.database ?? item.connection.database;
      const record = store.getDatabaseBrief(item.connection.id, database);
      const path = record?.path ?? defaultBriefPath(home, item.connection);
      const markdown = await readBrief(path).catch(() => null);
      if (!markdown) return undefined;
      const bundle = store.agentContextBundle(item.connection.id, database);
      return loadBrief(markdown, path, scopedSchemas[index], bundle);
    }),
  );
  const schemaText = schemas
    .map((item, index) => {
      const focus = input.tables?.length ? input.tables : [];
      return `### Source [${item.connection.id}] ${item.label} (${item.connection.engine})\n${compressSchema(scopedSchemas[index], focus, 12, undefined, briefs[index]?.meta.tiers, profile?.contextWindow, maxOutputTokensOf(settings.agent, profile))}`;
    })
    .join('\n\n');
  const connectionsText = sourceRefs
    .map((source) => `- [${source.connectionId}] label=${source.label} engine=${source.engine} database=${source.database ?? ''}`)
    .join('\n');

  const compare = input.mode === 'compare';
  const audience = input.audience ?? 'business';

  // 报告是业务交付物：术语表、反模式、JOIN 关系、标准口径 SQL、AI_DB.md 交接文档
  // 与本轮记忆召回都必须注入，否则模型会按字段名猜业务口径——这正是主 Agent 已经解决的问题。
  const primary = schemas[0];
  const recall = primary
    ? store.recallForTurn(input.topic, { connectionId: primary.connection.id, database: primary.source.database ?? primary.connection.database })
    : { memories: [], glossary: [], sqlExamples: [] };
  const businessContext = primary
    ? store.agentContextBundle(primary.connection.id, primary.source.database ?? primary.connection.database)
    : undefined;
  const business = formatBusinessContext({ context: businessContext, glossary: recall.glossary, sqlExamples: recall.sqlExamples });
  const briefBlock = briefs[0] ? briefPromptBlock(briefs[0]) : '';
  const memoriesBlock = recall.memories.length
    ? `## Memories recalled for this turn\n${recall.memories.map((memory: any) => `- ${memory.title}: ${memory.content}`).join('\n')}`
    : '';

  const period = resolvePeriod({ period: input.period, topic: input.topic });
  const targetNumber = parseTarget(input.target)?.value;
  const reportBrief: ReportBrief = buildReportBrief({
    topic: input.topic,
    audience,
    databases: scopedSchemas.flatMap((item) => item),
    context: businessContext,
    glossary: recall.glossary,
    sqlExamples: recall.sqlExamples,
    focusTables: input.tables,
    compare,
  });
  const reportBriefBlock = formatReportBriefForPrompt(reportBrief);

  // 供质量闸口判断「正文里是否漏出了表名/列名」。分级在 core 里做：
  // 带下划线的标识符漏出来一定是问题，month/status 这种词形列名只能提示不能拒。
  const columnTerms = scopedSchemas
    .flatMap((item) => item)
    .flatMap((database) => database.tables ?? [])
    .flatMap((table: any) => [table.name, ...(table.columns ?? []).map((column: any) => column.name)])
    .filter((name) => Boolean(name));

  const header = compare
    ? `You are AiDB Compare Agent. Compare the two sides using the selected data sources, and write it up for a business reader.
Metric: ${input.topic}
Side A: ${input.leftLabel ?? 'A'}
Side B: ${input.rightLabel ?? 'B'}
${input.queryA ? `Side A SQL (use exactly): ${input.queryA}` : 'Generate a Side A SQL with a single numeric result.'}
${input.queryB ? `Side B SQL (use exactly): ${input.queryB}` : 'Generate a Side B SQL with a single numeric result.'}
${input.tables?.length ? `Focus tables: ${input.tables.join(', ')}` : ''}`
    : `You are AiDB Report Agent. You produce the report a business owner reads: conclusions first, numbers you can defend, plain business wording.
Topic: ${input.topic}
Audience: ${audience}${audience === 'executive' ? ' — one page of decisions and risks; no operational detail.' : audience === 'technical' ? ' — engineering detail (query shape, data quality) is welcome.' : ''}
${input.tables?.length ? `Focus tables: ${input.tables.join(', ')}` : ''}${
  input.target
    ? `
Reader's target: ${input.target} — attach it as an alternative baseline labelled 目标 on the metric it refers to (never on an unrelated one, and never invent the target's value).`
    : ''}`;
  const system = `${header}

${formatPeriodForPrompt(period)}

${reportBriefBlock}

${REPORT_CRAFT}

## Connections
${connectionsText}

## Schema
${schemaText}
${business ? `\n${business}\n` : ''}
${briefBlock ? `\n${briefBlock}\n` : ''}
${memoriesBlock ? `\n${memoriesBlock}\n` : ''}

Rules:
- Use only read-only tools (inspect_schema, search_objects, run_sql, explain_sql, sample_rows, profile_column, analyze_chart, forecast_chart, render_chart, memory_search, update_plan).
- Treat the Report brief schema objects as candidates. Confirm the business-word → table/column mapping, table grain, filters and units before querying. Reuse aliases, glossary definitions and standard SQL; if the candidate is wrong, correct it explicitly. Never invent join keys or join across sources.
- For 3+ steps, call update_plan first using the Report brief analysis plan, including the candidate tables/fields in each step, then call it again after each finished step: mark the step done and the next step doing. Never leave the plan at 0/N while continuing to run tools. Keep the same plan items across updates and only change their statuses; do not replace the plan with a shorter one unless the task scope itself changed.
- Inspect schema before writing SQL when unsure. Keep SQL bounded; use aggregate SQL for summaries.
- Never calculate totals, deltas, ratios or shares by hand. Use one aggregate SQL or analyze_chart; quote its numbers verbatim. The app computes comparison deltas from the submitted left/right values and the metric baseline you supply.
- KPI cards need a reference point: for each headline metric, query its baseline in a second aggregate SQL and submit it as \`baseline\` + \`baselineLabel\` (e.g. 环比 上周 / 同比 去年同期 / 目标). One baseline is not enough to tell a trend from a season: for the headline metric also query 同比 去年同期 (or 环比 前一区间 when the main baseline is already 同比) and submit it in \`alternativeBaselines\` as {label, value} — the app computes its delta. Set \`goodDirection\` to "down" for metrics where a rise is bad (refund rate, complaint rate, latency, cost). The app computes the delta; never submit a delta yourself.
- Numbers must be the exact values returned by a tool. The app abbreviates for display (12,345,678 -> 「1234.57 万」) — never pre-round or re-scale a number yourself, and never write a percentage that was not returned (a 0.1234 ratio stays 0.1234 in the payload).
- Report chart blocks support bar / line / pie / stacked / scatter / heatmap / radar. Choose line for an ordered time axis, bar for category comparisons, stacked for parts-of-a-total across an ordered axis, pie only for 3–8 non-negative parts of one whole, scatter for two numeric variables (at least 2 points), heatmap for one measure across two categorical dimensions, and radar for 3–8 same-unit dimensions. Use extraSeries for multi-series bar/line/stacked/radar; use scatter or heatmap payloads instead of forcing those shapes into series. A report may mix chart types across sections, but every chart must answer a distinct question.
- Analysis depth, in this order: (1) the level, (2) the change vs the baseline, (3) where the change came from — decompose the delta by one main dimension with two same-caliber GROUP BY queries (current vs baseline) and put it in a table block whose columns are 维度/本期/上期/变化, (4) whether the period is anomalous, using analyze_chart on a bucketed series; report an outlier as a fact with its window, not as a cause you invent.
- analyze_chart and forecast_chart are for reading an existing bucketed series (trend direction, volatility, outliers, next-period projection); pass them the series you already queried, and never present a forecast as an observed number — label it 「预测」 in the block note.
- When the current period is partial or the two windows differ in length, do not read the raw total delta as a trend: compare equal-length windows or per-day averages and say which you used in the block note. Put the caveat in executive.risks.
- Time series must be bucketed. Group by a date expression (day / week / month), never by a raw timestamp — one point per row is not a trend.
- Do not join across different sources. Each source is queried separately; if the user asks for a merged total, aggregate per source and label the result.
- ${compare ? 'This is a comparison: use layout comparison and include a comparison block with the two numeric results. Both queries must use the same aggregation and filters; only the compared period/segment may differ.' : 'Choose the layout from the user semantics: sections for per-source sections, comparison for side-by-side comparison, merged for summed totals, mixed for a broad report. Do not ask the user which layout.'}
- The ONLY acceptable completion is a successful compose_report tool call. A plain-text answer is invalid and will be discarded.
- When ready, call compose_report exactly once. Every data block (metric/table/chart/comparison) MUST include resultRef = the tool call id shown in the tool result; every numeric value must come from that referenced result. Use resultRefs when one block draws on several queries. The app rejects missing or wrong references.
- Fill \`executive\` (headline + 3–5 takeaways, each with a real number) and \`assumptions\` (the metric definitions you chose: which time column, which filters, which amount column, units). These are required: a report without a conclusion is a data dump.
- Add one \`actions\` block at the end when the data supports a concrete next step; each action must be executable and verifiable, and must cite the query that justifies it. Omit it when the data does not support a recommendation.
- If the data cannot answer the question, still call compose_report with a narrative-only section that states the concrete missing table/column; do not answer with prose.
- Example KPI block: {"kind":"metric","metrics":[{"label":"订单额","value":1234567.89,"unit":"元","resultRef":"<id>","baseline":1100000.5,"baselineLabel":"环比 上周","baselineResultRef":"<id2>","goodDirection":"up"}]}
- After compose_report succeeds, give one short sentence. Reply in the user's language.`;

  // 开工前的提示词占用基线：没有 runtime 实测值时用它算两条压缩线（docs/32 C1）。
  const reportPromptTokens = promptTokensOf(system, providerToolsForReport());

  let captured: ReportSpec | undefined;
  let composeError = '';
  let rejections = 0;
  let reportStep = 0;
  const knownNumbers = new Set<number>();
  const toolNumbers = new Map<string, Set<number>>();
  const evidence = new Map<string, ReportEvidence>();
  // 实验旋钮 reportMaxSteps（docs/33 G7）优先；未填沿用按会话步数派生的区间。
  const maxReportSteps = settings.agent.reportMaxSteps && settings.agent.reportMaxSteps > 0
    ? Math.max(1, Math.floor(settings.agent.reportMaxSteps))
    : Math.min(40, Math.max(20, (settings.agent.maxSteps || 12) * 2));
  /**
   * 带当前计划的提示词（docs/32 C2）。计划条目挂在 runtime 每步递进来的
   * `context.plan` 上，渲染在提示词末尾，压缩折叠掉 update_plan 往返后模型仍看得见。
   */
  const systemFor = (plan?: AgentPlanItem[]): string => {
    const block = formatPlanForPrompt(plan);
    return block ? [system, block].join('\n\n') : system;
  };
  // 中途压缩的比较值含提示词，所以线要走总占用口径（contextLinesForModel），
  // 否则 runtime 目标预算再减一次提示词 = 同一笔钱扣两遍。
  const reportLines = (measured?: number) => contextLinesForModel({
    contextWindow: profile?.contextWindow,
    maxOutputTokens: maxOutputTokensOf(settings.agent, profile),
    percent: settings.agent.compactionThreshold,
    promptTokens: measured && measured > 0 ? measured : reportPromptTokens,
  });
  const runtime = new AgentRuntime({
    provider,
    maxSteps: maxReportSteps,
    temperature: settings.agent.temperature,
    maxTokens: maxOutputTokensOf(settings.agent, profile),
    resultCharBudget: (pressure) =>
      modelResultCharBudget({
        contextWindow: profile?.contextWindow,
        maxOutputTokens: maxOutputTokensOf(settings.agent, profile),
        usedTokens: pressure.usedTokens,
        promptTokens: pressure.promptTokens,
      }),
    // 报告的提示词是常量字符串，占用直接量出来（约 2k token，写死会低估）。
    // 触发线/目标线同源，与桌面端问数走同一套阈值口径。
    contextTokenBudget: (pressure) => reportLines(pressure.promptTokens).trigger,
    contextTokenTarget: (pressure) => reportLines(pressure.promptTokens).target,
    generateId: () => randomUUID(),
    tools: providerToolsForReport(),
    getTool: (name) => TOOL_DEFS.get(name),
    buildSystem: (run) => systemFor(run.context.plan),
    requestApproval: async () => ({ decision: 'deny', scope: 'once' }),
    emit: (event) => {
      if (event.type === 'tool_result' && event.tool === 'compose_report' && !event.result.ok) {
        composeError = event.result.error?.message ?? event.result.summary;
      }
      // 每一步都上报一次进度：读者看到的是「查数中 · 第 3/24 步 run_sql」，
      // 而不是一个转到底都不动的圈；CommandRunner 也据此判断这次运行还活着。
      if (event.type === 'tool_call') {
        reportStep += 1;
        onProgress?.(`查数中 · 第 ${reportStep} 步 · ${event.tool}`, reportStep, maxReportSteps);
      }
    },
    executeTool: async (call, abort) => {
      if (call.name === 'compose_report') {
        const args = call.args as any;
        const numbers = knownNumbers;
        if (typeof args?.title !== 'string' || !args.title.trim()) return invalid('缺少 title');
        const layout: ReportLayout = ['sections', 'comparison', 'merged', 'mixed'].includes(args.layout) ? args.layout : 'sections';
        if (!Array.isArray(args.sections) || !args.sections.length) return invalid('缺少 sections');
        // 摘要是「给老板看」的那一段：没有结论先行的开头，报告就只是一堆数字。
        const headline = typeof args?.executive?.headline === 'string' ? args.executive.headline.trim() : '';
        const rawTakeaways = Array.isArray(args?.executive?.takeaways) ? args.executive.takeaways : [];
        const takeaways = rawTakeaways.map((item: unknown) => String(item ?? '').trim()).filter(Boolean);
        if (!headline) return invalid('缺少 executive.headline：先用一句话给出最重要的结论');
        if (!takeaways.length) return invalid('缺少 executive.takeaways：至少一条带数字的结论');
        const rawRisks = Array.isArray(args?.executive?.risks) ? args.executive.risks : [];
        const risks = rawRisks.map((item: unknown) => String(item ?? '').trim()).filter(Boolean);
        const executive: ReportExecutive = { headline, takeaways, ...(risks.length ? { risks } : {}) };
        const rawAssumptions = Array.isArray(args?.assumptions) ? args.assumptions : [];
        const assumptions = rawAssumptions.map((item: unknown) => String(item ?? '').trim()).filter(Boolean);
        const coverageExceptions = Array.isArray(args?.coverageExceptions) ? args.coverageExceptions.map((item: unknown) => String(item ?? '').trim()).filter(Boolean) : [];
        const sections: ReportSection[] = [];
        for (const [index, rawSection] of args.sections.slice(0, 30).entries()) {
          const blocks: ReportBlock[] = [];
          for (const rawBlock of Array.isArray(rawSection?.blocks) ? rawSection.blocks.slice(0, 30) : []) {
            const block = normalizeReportBlock(rawBlock, numbers, toolNumbers, true, targetNumber);
            if ('error' in block) return invalid(`第 ${index + 1} 节：${block.error}`);
            blocks.push(block);
          }
          if (!blocks.length) return invalid(`第 ${index + 1} 节没有任何有效内容块`);
          const conclusion = typeof rawSection?.conclusion === 'string' ? rawSection.conclusion.trim() : '';
          sections.push({
            id: String(rawSection?.id ?? `section-${index + 1}`),
            title: String(rawSection?.title ?? `章节 ${index + 1}`),
            sourceKey: rawSection?.sourceKey === undefined ? undefined : String(rawSection.sourceKey),
            ...(conclusion ? { conclusion } : {}),
            blocks,
          });
        }
        const draft: ReportSpec = {
          version: 1,
          title: args.title.trim(),
          layout,
          sources: sourceRefs,
          sections,
          executive,
          meta: {
            intent: input.topic,
            createdAt: new Date().toISOString(),
            audience,
            // 网关生成的 deck / PPTX / Excel 没有 React 的 t() 可用，只能靠正文语言判断标签语言。
            locale: /[一-鿿]/.test(`${args.title}${headline}`) ? 'zh' : 'en',
            period: { from: period.current.from, to: period.current.to, label: period.current.label, grain: period.grain },
            ...(assumptions.length ? { assumptions } : {}),
            notes: [...(Array.isArray(args.notes) ? args.notes.map(String) : []), compare ? '对比由 Agent 查数，差值由应用计算。' : '报告由 Agent 查数并生成。'],
            ...(evidence.size ? { evidence: Object.fromEntries(evidence) } : {}),
            brief: reportBrief,
            ...(coverageExceptions.length ? { coverageExceptions } : {}),
          },
        };
        // 写作质量闸口：硬伤退回重写，软伤记进 meta 让读者知情。
        // 表名/列名从 schema 里取——模型不该在读者看得见的标题与结论里写出它们。
        const quality = checkReportQuality(draft, columnTerms);
        const coverage = checkReportCoverage(draft, reportBrief, coverageExceptions);
        const qualityErrors = [...new Set([...quality.errors, ...coverage.errors])];
        const qualityNotes = [...new Set([...quality.notes, ...coverage.notes])];
        if (qualityErrors.length) {
          rejections += 1;
          // 拒绝要有尽头：否则模型可以反复提交同一份瑕疵稿，把整个预算烧光还什么产物都没有。
          if (rejections >= 3) {
            captured = { ...draft, meta: { ...draft.meta, qualityNotes: [...qualityErrors, ...qualityNotes] } };
            return {
              ok: true,
              summary: `报告规格已提交（有 ${qualityErrors.length} 处质量问题未修正）`,
              data: { title: draft.title, layout, sections: sections.length, quality: qualityErrors },
              meta: { durationMs: 0 },
            };
          }
          return invalid(`质量问题：${qualityErrors.join('；')}`);
        }
        captured = qualityNotes.length ? { ...draft, meta: { ...draft.meta, qualityNotes } } : draft;
        return {
          ok: true,
          summary: `报告规格已提交：${sections.length} 个章节`,
          data: { title: draft.title, layout, sections: sections.length },
          meta: { durationMs: 0 },
        };
      }
      const callConnectionId = typeof call.args.connectionId === 'string' && call.args.connectionId ? call.args.connectionId : primary?.connection.id;
      const callDatabase = typeof call.args.database === 'string' ? call.args.database : undefined;
      const sameConnection = schemas.find((item) => item.connection.id === callConnectionId);
      const matched = (callDatabase
        ? schemas.find((item) => item.connection.id === callConnectionId && (item.source.database ?? item.connection.database ?? '').toLowerCase() === callDatabase.toLowerCase())
        : sameConnection) ?? sameConnection;
      const callConnection = matched?.connection ?? (callConnectionId ? store.getConnection(callConnectionId) : undefined);
      // 上下文以该源声明的目标库为准（含非默认库源）；调用显式换了库时仍用源库规则做 SQL 文本检查，
      // 与主 Agent 一致地仅按目标库决定是否套用对象级禁用（scoped）。
      const contextDatabase = matched ? matched.source.database ?? matched.connection.database : callConnection?.database;
      const contextDb = contextDatabase?.toLowerCase() ?? '';
      const targetDb = String(callDatabase ?? callConnection?.database ?? '').toLowerCase();
      const scoped = !contextDb || !targetDb || targetDb === contextDb;
      const bundle = callConnection ? store.agentContextBundle(callConnection.id, contextDatabase) : undefined;
      const guard = evaluateContextGuard(call, bundle, scoped);
      if (guard.blocked) return guard.blocked;
      const rawResult = await executor.execute(call, {
        sessionId: `report:${input.topic}`,
        connectionId: typeof call.args.connectionId === 'string' ? call.args.connectionId : undefined,
        database: callDatabase,
        disabledTables: guard.disabledTables,
        disabledColumns: guard.disabledColumns,
        signal: abort,
      });
      const result = filterDisabledObjects(call, rawResult, guard.disabledTables, guard.disabledColumns);
      if (result.ok && NUMERIC_TOOLS.has(call.name)) {
        const refSet = new Set<number>();
        collectNumbers(result.data, refSet);
        toolNumbers.set(call.id, refSet);
        for (const value of refSet) knownNumbers.add(value);
        evidence.set(call.id, evidenceOf(call, result));
      }
      return result;
    },
  });

  const result = await runtime.run({
    sessionId: `${compare ? 'compare' : 'report'}:${Date.now()}`,
    userText: input.topic,
    mode: 'readonly',
    environment: 'dev',
    connectionReadonly: false,
    history: [],
    context: {
      connection: schemas[0]?.connection,
      databases: scopedSchemas[0],
      sources: schemas.map((item, index) => ({ connection: item.connection, databases: scopedSchemas[index], label: item.label })),
    },
  });
  if (result.status !== 'done') throw Object.assign(new Error(result.error?.message ?? '报告生成失败'), { code: result.error?.code ?? 'MODEL_REPORT_FAILED', status: 502 });
  if (!captured) throw Object.assign(new Error(`模型没有提交报告规格${composeError ? `：${composeError}` : ''}`), { code: 'MODEL_REPORT_FAILED', status: 502 });
  return captured;
}
