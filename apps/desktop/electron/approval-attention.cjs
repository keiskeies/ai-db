'use strict';

/**
 * U-0 审批提醒：渲染层上报「待审批数量」后，主进程该做什么的纯决策逻辑。
 * 从 main.cjs 抽出来是为了能用 node --test 直接覆盖分支，不需要真的开窗口。
 * 调用方（main.cjs）负责读取真实的 isFocused()，并把结果落到 flashFrame / setBadgeCount。
 */

// 徽章显示上限：Dock 徽章读数两位以内可读性最好，再多一位的实际信息量与 99 没有区别，
// 而且几十上百条待审批本身就说明用户需要回到界面处理，数字精确没有意义。
const MAX_BADGE_COUNT = 99;

/** 归一化渲染层上报值：非负整数；非法值按 0 处理（等同「没有审批」，走清除路径）。 */
function normalizePendingCount(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  const int = Math.trunc(n);
  if (int <= 0) return 0;
  return Math.min(int, MAX_BADGE_COUNT);
}

/**
 * 由「待审批数量 + 窗口焦点」决定任务栏闪烁与 Dock 徽章。
 * - 窗口有焦点：用户就在这扇窗口前，不闪也不挂徽章（闪无意义，徽章也只会碍事）。
 * - 无焦点且待审批 > 0：闪烁任务栏，徽章挂上待审批条数（封顶 MAX_BADGE_COUNT）。
 * - 待审批为 0：一律 flash=false / badge=0，负责清除旧状态。
 *
 * 平台差异：app.setBadgeCount 只在 macOS/Linux 生效，Windows 返回 false——自然退化，
 * 不需要 overlay icon 兜底：Windows/Linux 由 flashFrame 的任务栏闪烁承担主提醒。
 */
function planAttention({ pendingCount, focused } = {}) {
  const count = normalizePendingCount(pendingCount);
  if (count === 0 || focused) return { flash: false, badgeCount: 0 };
  return { flash: true, badgeCount: count };
}

module.exports = { MAX_BADGE_COUNT, normalizePendingCount, planAttention };
