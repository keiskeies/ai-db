import { t as tr } from '../i18n';

/**
 * 工具失败的分类与下一步（docs/28 C6）。
 *
 * 过去失败只有一行红字，用户得自己从「no such table」里猜该做什么。这里按错误码
 * 把失败分成几类，每类给一句可执行的下一步；未知错误码兜底转述模型给的 hint。
 * 分类只影响文案，不改变任何执行语义。
 */

export type FailureKind = 'permission' | 'readonly' | 'timeout' | 'connection' | 'arguments' | 'tool_error';

export interface ToolErrorLike {
  message?: string;
  code?: string;
  hint?: string;
}

export function failureKindOf(code?: string): FailureKind {
  if (!code) return 'tool_error';
  if (code === 'PERMISSION_DENIED' || code === 'APPROVAL_DENIED') return 'permission';
  // §6.5：只读是策略层先 deny（policy.ts 早于模式判定），切权限模式无效，
  // 必须单独成类——并进 permission 就会给出「切模式重试」这条误导指引。
  if (code === 'READONLY' || code === 'EXPLAIN_SQL_NOT_READONLY') return 'readonly';
  if (code === 'TIMEOUT' || code === 'PROVIDER_TIMEOUT' || code === 'ABORTED') return 'timeout';
  if (code === 'NO_CONNECTION' || code === 'CONNECTION_NOT_FOUND' || code === 'UNSUPPORTED_ENGINE') return 'connection';
  if (code === 'INVALID_ARGS' || code === 'UNKNOWN_TOOL' || code === 'FEATURE_DISABLED') return 'arguments';
  return 'tool_error';
}

/** 一句话的下一步建议；没有把握时宁可转述 hint，也不编造原因。 */
export function toolFailureGuidance(error?: ToolErrorLike): string {
  if (!error) return '';
  const kind = failureKindOf(error.code);
  if (kind === 'permission') {
    // 老数据 / 服务端直抛的只读错误码可能不是 READONLY，按消息兜底，别再指错路。
    if (error.message?.includes('只读')) return tr('只读连接拦截：切换权限模式无效，请在「编辑连接」里取消只读后重试。'); // i18n-ignore 匹配字面量，非文案
    return tr('权限或审批拦截：切换权限模式或本次允许后重试。');
  }
  if (kind === 'readonly') return tr('只读连接拦截：切换权限模式无效，请在「编辑连接」里取消只读后重试。');
  if (kind === 'timeout') return tr('等待超时：目标库可能太慢或网络不稳，缩小查询范围后重跑。');
  if (kind === 'connection') return tr('连接问题：先在侧栏确认该连接可用，再重跑这一步。');
  if (kind === 'arguments') return tr('参数问题：改参数重跑，或让 Agent 先检查表结构。');
  // MCP 文件系统那类有专属配置入口的，沿用专属指引，别退回通用文案。
  if (error.code === 'MCP_FS_NO_ROOTS' || error.code === 'MCP_PATH_DENIED') {
    return tr('目录未授权：用下方入口配置允许目录后重跑。');
  }
  // hint 已经在结果区单独渲染，这里再抄一遍只是同一句话出现两次。
  return tr('把报错发给 Agent 继续处理，或改参数重跑。');
}

/** 「重跑」按钮发给 Agent 的一句话：原参数再执行，最多一次，失败不许循环重试。 */
export function buildToolRetryMessage(tool: string): string {
  return tr('请用原参数重试刚才失败的 {0} 调用。若再次失败，直接报告错误并说明原因，不要反复重试。', [tool]);
}

/** 「跳过此步」按钮发给 Agent 的一句话：明确放弃这一步，且不要重试它。 */
export function buildToolSkipMessage(tool: string): string {
  return tr('刚才的 {0} 调用失败了。跳过这一步，不要重试它，直接继续下一步；最后总结时说明这一步被跳过。', [tool]);
}

/** 「改参数重跑」预填到输入框的一句话：带原参数，让用户改完再发。 */
export function buildToolEditRerunMessage(tool: string, args: unknown): string {
  const params =
    typeof args === 'object' && args !== null
      ? JSON.stringify(args, null, 2).slice(0, 1500)
      : String(args ?? '');
  return tr('请修改下面这组参数后重新执行 {0}（先展示修改后的参数，再执行）：\n{1}', [tool, params]);
}
