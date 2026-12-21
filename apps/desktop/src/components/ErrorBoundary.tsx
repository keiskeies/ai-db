import { AlertTriangle, Check, Copy, RotateCcw, X } from 'lucide-react';
import { Component, type ErrorInfo, type ReactNode } from 'react';
import { t as tr } from '../i18n';
import { truncate } from '../lib/format';
import {
  digestError,
  getDiagnosticLog,
  getSharedDiagnosticLog,
} from '../lib/errorConsole';

/**
 * 视图级错误边界（docs/36 §4.1 / U-4）：每个标签页包一层，崩的只是这一页。
 *
 * 崩溃时：把错误以 'render' 来源写入共享诊断缓冲（与全局兜底同一份现场），
 * 面板内给「重试 / 复制诊断 / 关闭标签页」三个动作——不允许把用户留在白屏前。
 * 样式全部复用 .state-block / .state-actions 等既有类，不引入新的颜色或字号。
 */

/** 「已复制」提示的回落时长：与 ui.tsx CopyButton 的 1200ms 保持同一节奏。 */
const COPY_FEEDBACK_MS = 1200;

/**
 * 手动复制文本框的可见行数：12 行。
 * 依据：剪贴板被拒后这是用户拿到诊断的唯一途径，12 行约能直看到两条带栈摘要的记录，
 * 再高会把动作按钮挤出视口；更多内容靠框内滚动。
 */
const MANUAL_TEXTAREA_ROWS = 12;

/** 详情区展示的崩溃摘要上限：400 字符。完整消息在诊断日志里，这里只求肉眼可读。 */
const DETAIL_SUMMARY_CHARS = 400;

/**
 * 组件链保留的帧数：3 帧。
 * 依据：componentStack 描述「崩在哪条组件链」，最近的 3 个组件已足够定位所属视图，
 * 更深处几乎总是同一套应用骨架，列出来只会稀释调用栈信息。
 */
const MAX_OWNER_FRAMES = 3;

/** 把 React 的 componentStack 压成最近 limit 个组件，丢弃数同样用 ASCII 标记 "... +N"。
 * 形参收 `string | null | undefined`：React 的 ErrorInfo.componentStack 在根组件崩溃时为 null。 */
function clipOwnerChain(componentStack: string | null | undefined, limit: number): string {
  if (!componentStack) return '';
  const owners = componentStack.split('\n').map((line) => line.trim()).filter((line) => line.startsWith('in '));
  if (owners.length === 0) return '';
  const kept = owners.slice(0, limit);
  const rest = owners.length - kept.length;
  return rest > 0 ? `${kept.join('\n')}\n... +${rest}` : kept.join('\n');
}

/** 面向用户的崩溃摘要：Error 显示 Name: message，其它抛出物退化为 digestError 的单行文本。 */
function summaryOf(err: unknown): string {
  if (err instanceof Error) {
    try {
      return truncate(`${err.name}: ${err.message}`, DETAIL_SUMMARY_CHARS);
    } catch {
      // message/name 可能被子类 getter 覆盖并抛错：详情区宁可少说也不能再抛。
      return 'Error';
    }
  }
  return truncate(digestError(err).message, DETAIL_SUMMARY_CHARS);
}

interface ErrorBoundaryProps {
  /** 视图名，用于「『某某』出了点问题」标题；由挂载方传入标签页标题。 */
  label?: string;
  /** 提供时才渲染「关闭标签页」；通常传该标签页的 closeTab(id)。 */
  onCloseTab?: () => void;
  children: ReactNode;
}

type CopyPhase = 'idle' | 'copied' | 'manual';

interface ErrorBoundaryState {
  /** 是否处于崩溃态。用独立布尔而非 error 本身：throw null / '' 也必须落到兜底 UI。 */
  crashed: boolean;
  error: unknown;
  copy: CopyPhase;
  /** copy === 'manual' 时展示的完整诊断文本快照。 */
  manualText: string;
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { crashed: false, error: null, copy: 'idle', manualText: '' };

  private copyTimer: ReturnType<typeof setTimeout> | null = null;

  static getDerivedStateFromError(error: unknown): Partial<ErrorBoundaryState> {
    return { crashed: true, error, copy: 'idle', manualText: '' };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    // 崩溃现场进共享诊断缓冲：message 用原始错误文本（开发者语言，不翻译），
    // 栈摘要 + 最近组件链拼在一起，够定位「哪条路径崩在哪个组件」。
    const digest = digestError(error);
    const owners = clipOwnerChain(info.componentStack, MAX_OWNER_FRAMES);
    getSharedDiagnosticLog().record('render', digest.message, [digest.stack, owners].filter(Boolean).join('\n'));
  }

  componentWillUnmount(): void {
    if (this.copyTimer !== null) clearTimeout(this.copyTimer);
  }

  private retry = (): void => {
    // 重试只重挂本标签页子树（重置边界）。确定性崩溃会再次落到这里——
    // 这没问题：每次都会聚合进诊断缓冲，用户始终能改走「复制诊断」。
    this.setState({ crashed: false, error: null, copy: 'idle', manualText: '' });
  };

  private copyDiagnostics = async (): Promise<void> => {
    const text = getDiagnosticLog();
    try {
      await navigator.clipboard.writeText(text);
      this.setState({ copy: 'copied' });
      if (this.copyTimer !== null) clearTimeout(this.copyTimer);
      this.copyTimer = setTimeout(() => this.setState({ copy: 'idle' }), COPY_FEEDBACK_MS);
    } catch {
      // 剪贴板可能被环境拒绝（非安全上下文/权限），必须给出手动复制通道而不是静默失败。
      this.setState({ copy: 'manual', manualText: text });
    }
  };

  private closeTab = (): void => {
    this.props.onCloseTab?.();
  };

  render(): ReactNode {
    if (!this.state.crashed) return this.props.children;
    const label = this.props.label ?? tr('当前视图');
    return (
      <div className="state-block error-state" data-testid="error-boundary">
        <div>
          <div className="icon danger">
            <AlertTriangle size={20} />
          </div>
          <h3>{tr('「{0}」出了点问题', [label])}</h3>
          <p className="mono detail" data-testid="error-boundary-detail">{summaryOf(this.state.error)}</p>
          <p className="hint">{tr('你可以先重试；如果反复出现，请复制诊断日志反馈给我们。')}</p>
          {this.state.copy === 'manual' ? (
            <textarea
              className="textarea mono"
              data-testid="error-boundary-manual-copy"
              readOnly
              rows={MANUAL_TEXTAREA_ROWS}
              value={this.state.manualText}
              // 出现即全选：用户的下一步就是 Ctrl+C，省一次鼠标。
              ref={(el) => {
                if (el) el.select();
              }}
              onFocus={(event) => event.currentTarget.select()}
            />
          ) : null}
          <div className="state-actions">
            <button className="btn primary small" data-testid="error-boundary-retry" onClick={this.retry}>
              <RotateCcw size={12} /> {tr('重试')}
            </button>
            <button className="btn ghost small" data-testid="error-boundary-copy" onClick={() => { void this.copyDiagnostics(); }}>
              {this.state.copy === 'copied' ? <Check size={12} /> : <Copy size={12} />}{' '}
              {this.state.copy === 'copied' ? tr('已复制') : tr('复制诊断')}
            </button>
            {/* 关闭而非重载：重载整个应用会丢掉其它标签页里未保存的草稿 */}
            {this.props.onCloseTab ? (
              <button className="btn ghost small" data-testid="error-boundary-close" onClick={this.closeTab}>
                <X size={12} /> {tr('关闭标签页')}
              </button>
            ) : null}
          </div>
        </div>
      </div>
    );
  }
}

export default ErrorBoundary;
