#!/usr/bin/env node
// D1 预算门：安装包体积与冷启动基线进入 CI 预算。
// 1) docs/d1-budget.json 是唯一预算权威：installerBytes / coldStartMs / per-phase 上限。
// 2) 体积侧只校验「有产物、有记录」，不要求每个平台都本机实测——CI 的 Package 步骤会实测
//    Setup.exe 并写进预算报告，这里对已入档的实测值做上限校验。
// 3) 冷启动报告必须由 scripts/measure-startup.mjs 真实测量生成：measure-startup 输出扁平的
//    顶层字段（totalMs / spawnToLivenessMs / ...）；历史上也接受 coldStartMs 包裹的嵌套形状。
//    两种形状都支持，但报告缺失、字段缺失、负数或两种形状互相矛盾时一律失败（fail-closed），
//    绝不像旧实现那样把缺失当成 0 / undefined 静默通过。
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));

export function checkBudget(budget, report) {
  const failures = [];
  const budgetInstallerBytes = budget?.installerBytes?.budgetBytes;
  const budgetTotalMs = budget?.coldStartMs?.totalMs;
  const budgetTargetMs = budget?.coldStartMs?.targetMs;
  const phases = budget?.coldStartMs?.phases;

  if (!Number.isFinite(budgetInstallerBytes) || budgetInstallerBytes <= 0) {
    failures.push('budget.installerBytes.budgetBytes is not a positive number');
  }
  if (!Number.isFinite(budgetTotalMs) || budgetTotalMs <= 0) {
    failures.push('budget.coldStartMs.totalMs is not a positive number');
  }
  if (!Number.isFinite(budgetTargetMs) || budgetTargetMs <= 0) {
    failures.push('budget.coldStartMs.targetMs is not a positive number');
  }
  const phaseLimits = phases && typeof phases === 'object' && !Array.isArray(phases) ? Object.entries(phases) : [];
  if (phaseLimits.length === 0) {
    failures.push('budget.coldStartMs.phases is missing or empty');
  }
  for (const [phase, limit] of phaseLimits) {
    if (!Number.isFinite(limit) || limit <= 0) {
      failures.push(`budget.coldStartMs.phases.${phase} is not a positive number`);
    }
  }

  if (!report || typeof report !== 'object' || Array.isArray(report)) {
    failures.push('startup report is missing: pass --report <measured start report>; missing measurement never passes');
    return { failures };
  }

  // measure-startup.mjs writes a flat report; older/manual reports may wrap every fields under
  // coldStartMs. Use nested when present, otherwise the top level; conflicting duplicates fail.
  if (report.coldStartMs !== undefined && (!report.coldStartMs || typeof report.coldStartMs !== 'object' || Array.isArray(report.coldStartMs))) {
    failures.push('startup report coldStartMs must be an object when present');
  }
  const nested = report.coldStartMs && typeof report.coldStartMs === 'object' && !Array.isArray(report.coldStartMs) ? report.coldStartMs : undefined;
  const metric = (name) => {
    const hasNested = nested ? Object.prototype.hasOwnProperty.call(nested, name) : false;
    const hasTop = Object.prototype.hasOwnProperty.call(report, name);
    if (hasNested && hasTop && nested[name] !== report[name]) {
      failures.push(`startup report ${name} disagrees between top-level (${JSON.stringify(report[name])}) and coldStartMs (${JSON.stringify(nested[name])})`);
    }
    const value = hasNested ? nested[name] : report[name];
    if (!Number.isFinite(value) || value < 0) {
      failures.push(`startup report ${name} is missing or not a non-negative number`);
      return undefined;
    }
    return value;
  };

  if (report.installers !== undefined) {
    if (!report.installers || typeof report.installers !== 'object' || Array.isArray(report.installers)) {
      failures.push('startup report installers must be an object of byte sizes');
    } else {
      for (const [name, size] of Object.entries(report.installers)) {
        if (!Number.isFinite(size) || size < 0) {
          failures.push(`installer ${name} has a missing or invalid size`);
        } else if (Number.isFinite(budgetInstallerBytes) && budgetInstallerBytes > 0 && size > budgetInstallerBytes) {
          failures.push(`installer ${name} is ${size} bytes > budget ${budgetInstallerBytes}`);
        }
      }
    }
  }

  const total = metric('totalMs');
  if (Number.isFinite(total) && Number.isFinite(budgetTotalMs) && budgetTotalMs > 0 && total > budgetTotalMs) {
    failures.push(`cold start total ${total}ms > budget ${budgetTotalMs}ms`);
  }
  for (const [phase, limit] of phaseLimits) {
    const value = metric(phase);
    if (Number.isFinite(value) && Number.isFinite(limit) && limit > 0 && value > limit) {
      failures.push(`cold start phase ${phase} ${value}ms > budget ${limit}ms`);
    }
  }
  return { failures };
}

function main() {
  const args = process.argv.slice(2);
  const reportFlag = args.indexOf('--report');
  let budget;
  try {
    budget = JSON.parse(readFileSync(resolve(root, 'docs/d1-budget.json'), 'utf8'));
  } catch (err) {
    console.error(`[d1] cannot read docs/d1-budget.json: ${err?.message ?? err}`);
    process.exit(1);
  }
  let report;
  const reportFile = reportFlag >= 0 ? args[reportFlag + 1] : undefined;
  if (reportFlag >= 0 && !reportFile) {
    console.error('[d1] --report requires a file path (the measured startup report)');
    process.exit(1);
  }
  if (reportFile) {
    const reportPath = resolve(root, reportFile);
    if (!existsSync(reportPath)) {
      console.error(`[d1] startup report not found: ${reportFile}`);
      process.exit(1);
    }
    try {
      report = JSON.parse(readFileSync(reportPath, 'utf8'));
    } catch (err) {
      console.error(`[d1] cannot read startup report ${reportFile}: ${err?.message ?? err}`);
      process.exit(1);
    }
  }
  const { failures } = checkBudget(budget, report);
  if (failures.length > 0) {
    for (const line of failures) console.error(`[d1] ✗ ${line}`);
    console.error(`[d1] budget check FAILED (${failures.length})`);
    process.exit(1);
  }
  console.log('[d1] budget check passed (installer size + cold-start baseline within CI budget)');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
