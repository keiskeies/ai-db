/**
 * U-0 审批提醒（渲染层 → Electron 主进程）：把「当前待审批数量」报给主进程，
 * 由主进程结合真实窗口焦点决定任务栏闪烁与 Dock 徽章。
 *
 * 为什么在本模块内做最小形状探测：lib/desktop.ts 的 DesktopBridge 类型归其它任务维护，
 * 这里只声明用到的一个可选方法，读取方式与 lib/desktop.ts 的 window 探测保持一致；
 * 浏览器形态（无 aidbDesktop）静默 no-op。
 */
type ApprovalAttentionBridge = { approvalAttention?: (count: number) => void };

export function reportApprovalAttention(count: number): void {
  // typeof 守卫：store 的订阅者会在纯 node 单测里被 setState 触发，那里没有 window。
  const bridge = typeof window === 'undefined'
    ? undefined
    : (window as unknown as { aidbDesktop?: ApprovalAttentionBridge }).aidbDesktop;
  bridge?.approvalAttention?.(count);
}
