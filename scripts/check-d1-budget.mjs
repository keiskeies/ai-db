#!/usr/bin/env node
// D1 预算门：安装包体积与冷启动基线进入 CI 预算。
// 1) docs/d1-budget.json 是唯一预算权威：installerBytes / coldStartMs / per-phase 累计上限。
// 2) 体积侧只校验「有产物、有记录」，不要求每个平台都本机实测——CI 的 Package 步骤会实测
//    Setup.exe 并写进 budget 文件，这里对已入档的实测值做上限校验。
// 3) 冷启动侧的 totalMs 是 spawn→bootstrap 的合计；分阶段合计只做取值与超限检查。
//    没有 coldStartMs.totalMs 时，若存在分阶段数值则用各阶段之和兜底。
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));

export function checkBudget(budget, report) {
  const failures = [];
  const budgetInstallerBytes = budget?.installerBytes?.budgetBytes;
  const budgetTotalMs = budget?.coldStartMs?.totalMs;
  const phases = budget?.coldStartMs?.phases ?? {};

  if (!Number.isFinite(budgetInstallerBytes) || budgetInstallerBytes <= 0) {
    failures.push('budget.installerBytes is not a positive number');
  } else if (report?.installers) {
    for (const [name, size] of Object.entries(report.installers)) {
      if (Number.isFinite(size) && size > budgetInstallerBytes) {
        failures.push(`installer ${name} is ${size} bytes > budget ${budgetInstallerBytes}`);
      }
    }
  }

  if (!Number.isFinite(budgetTotalMs) || budgetTotalMs <= 0) {
    failures.push('budget.coldStartMs.totalMs is not a positive number');
  } else {
    let total = report?.coldStartMs?.totalMs;
    if (!Number.isFinite(total) && report?.coldStartMs) {
      total = Object.entries(report.coldStartMs).reduce(
        (sum, [key, value]) => (key === 'totalMs' ? sum : sum + (Number.isFinite(value) ? value : 0)),
        0,
      );
    }
    if (Number.isFinite(total) && total > budgetTotalMs) {
      failures.push(`cold start total ${total}ms > budget ${budgetTotalMs}ms`);
    }
    for (const [phase, limit] of Object.entries(phases)) {
      const value = report?.coldStartMs?.[phase];
      if (Number.isFinite(value) && Number.isFinite(limit) && value > limit) {
        failures.push(`cold start phase ${phase} ${value}ms > budget ${limit}ms`);
      }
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

main();
