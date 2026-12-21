import { useRef, useState } from 'react';
import { pendingApprovalCount, useApp } from '../store';
import { t as tr } from '../i18n';

/**
 * U-0：Agent 面板收起时，审批请求不能只活在看不见的弹窗槽位里——回合会一直等，
 * 而界面上毫无动静。这里补一个角落提示卡：只提醒、不拦截，两个出口都保留审批本身。
 *
 * 「稍后」按 approvalId 记账（而不是全局开关）：再次顶出来的卡必然是新审批，
 * 新审批必须重新打扰用户；已被稍过的旧审批在用户处理前不再自己冒出来。
 * 展开面板同样按 id 记 seen：审批弹窗随即在面板里出现，卡片再杵着就是重复提醒。
 */
export function ApprovalNotice() {
  const approval = useApp((s) => s.approval);
  const approvalQueue = useApp((s) => s.approvalQueue);
  const agentOpen = useApp((s) => s.agentOpen);
  const setAgentOpen = useApp((s) => s.setAgentOpen);
  // 会话级记忆即可：刷新后未处理的审批会以同 id 重放，届时重新提醒是正确行为。
  const seen = useRef<Set<string>>(new Set());
  // 计数只用来触发重渲染；抑制名单本体在 seen 里。
  const [, markSeen] = useState(0);

  const dismiss = (id: string) => {
    seen.current.add(id);
    markSeen((n) => n + 1);
  };

  if (!approval || agentOpen || seen.current.has(approval.approvalId)) return null;
  const pending = pendingApprovalCount({ approval, approvalQueue });

  return (
    <div className="approval-notice" role="status">
      <span className="an-text">{tr("有 {0} 项操作等待你审批", [pending])}</span>
      <div className="an-actions">
        <button
          type="button"
          className="btn primary an-btn"
          data-testid="approval-notice-open"
          onClick={() => {
            // 查看 = 展开面板让原生审批弹窗接管；卡片就此让位，不与面板弹窗同屏重复。
            dismiss(approval.approvalId);
            setAgentOpen(true);
          }}
        >
          {tr("查看")}
        </button>
        <button
          type="button"
          className="btn ghost an-btn"
          data-testid="approval-notice-later"
          // 稍后只是收起提醒：审批仍在面板里等待，回合继续挂起——与关掉弹窗同语义。
          onClick={() => dismiss(approval.approvalId)}
        >
          {tr("稍后")}
        </button>
      </div>
    </div>
  );
}
