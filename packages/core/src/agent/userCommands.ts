import type { AgentCommand, PermissionMode } from '../types';

/**
 * 用户自定义斜杠命令的判定内核（docs/33 G6）。
 *
 * 纯函数、且只朝「更严」的方向生效：命令能选工具组、能压权限，不能反过来放宽。
 * 这条边界必须写在代码里而不是文档里——模板由用户自己写，一旦能放宽权限，
 * 一条 `/oops` 就能把生产库的破坏性操作变成免审执行。
 */

/**
 * 本回合能用哪些用户命令（docs/33 G6）。
 *
 * 设备回合与机器人/外部 WS/bench 这类非交互入口一律不认用户模板：
 * 模板正文由本机用户编写，却会被远端消息触发——外部输入不该能调度本机自定义流程。
 */
export function userCommandsForTurn(
  list: AgentCommand[],
  opts: { device?: boolean; remote?: boolean },
): AgentCommand[] {
  return opts.device || opts.remote ? [] : list;
}

/** 内置命令名，用户命令不得占用（否则同一个 `/report` 会有两套语义）。 */
export const BUILTIN_COMMAND_IDS: readonly string[] = ['report', 'compare', 'diff', 'recon', 'fix', 'init'];

const ID_PATTERN = /^[a-z][a-z0-9-]{1,23}$/;
export const MAX_INSTRUCTION_CHARS = 8000;
export const MAX_NAME_CHARS = 60;

/** 权限从宽到严的顺序；命令只能把会话压向更严的一边。 */
const MODE_STRICTNESS: Record<PermissionMode, number> = { full: 0, auto: 1, ask: 2, readonly: 3 };

/** 会话姿态与命令姿态取更严者；命令没声明或声明得更宽时保持会话姿态。 */
export function narrowPermissionMode(session: PermissionMode, requested?: PermissionMode): PermissionMode {
  if (!requested) return session;
  return MODE_STRICTNESS[requested] > MODE_STRICTNESS[session] ? requested : session;
}

/** 命令能声明的工具分组白名单上限；超出部分视为无效（放宽的写法在这里被丢掉）。 */
export function sanitizeToolGroups(groups: unknown, known: readonly string[]): string[] | undefined {
  if (!Array.isArray(groups)) return undefined;
  const knownSet = new Set(known);
  const kept = [...new Set(groups.filter((item): item is string => typeof item === 'string' && knownSet.has(item)))];
  return kept.length ? kept : undefined;
}

/**
 * 校验并规范化一条用户命令。
 *
 * 返回 `error` 时用中文写清哪一项不合法——这条文案会直接出现在设置界面，
 * 用户要能照着改，而不是看到 `validation failed`。
 *
 * 所有错误都是**不带插值的整句**：界面按整句查目录（`tr(check.error)`），
 * 句子一旦带了 id 或字符数，20 个语言包就再也对不上键——具体数字由界面自己用带占位符的键补。
 */
export function validateAgentCommand(
  input: Partial<AgentCommand> | undefined,
  others: AgentCommand[] = [],
  knownGroups: readonly string[] = [],
): { command?: AgentCommand; error?: string } {
  const rawId = String(input?.id ?? '').trim().toLowerCase();
  if (!ID_PATTERN.test(rawId)) return { error: '命令名需以小写字母开头，仅含小写字母、数字与连字符，长度 2–24' };
  if ((BUILTIN_COMMAND_IDS as readonly string[]).includes(rawId)) return { error: '这是内置命令名，不能占用' };
  if (others.some((item) => item.id === rawId)) return { error: '已存在同名命令，请换个命令名' };
  const name = String(input?.name ?? '').trim().slice(0, MAX_NAME_CHARS);
  if (!name) return { error: '请填写命令显示名' };
  const instruction = String(input?.instruction ?? '').trim();
  if (!instruction) return { error: '请填写指令内容' };
  if (instruction.length > MAX_INSTRUCTION_CHARS) return { error: '指令内容超过长度上限，请精简' };
  const description = String(input?.description ?? '').trim() || undefined;
  const defaultTask = String(input?.defaultTask ?? '').trim() || undefined;
  const mode = input?.mode === 'readonly' || input?.mode === 'ask' ? input.mode : undefined;
  const groups = sanitizeToolGroups(input?.toolGroups, knownGroups);
  if (Array.isArray(input?.toolGroups) && input.toolGroups.length && !groups) return { error: '工具分组都不存在，请从列表里选择' };
  return {
    command: {
      id: rawId,
      name,
      ...(description ? { description } : {}),
      instruction,
      ...(defaultTask ? { defaultTask } : {}),
      ...(groups ? { toolGroups: groups } : {}),
      ...(mode ? { mode } : {}),
      enabled: input?.enabled !== false,
      updatedAt: new Date().toISOString(),
    },
  };
}

/**
 * 入库前的整表清洗：设置可能被手工编辑或从别的机器导入，
 * 这里丢掉不合法项并去重，保证运行期读到的每一条都能直接用。
 */
export function normalizeAgentCommands(list: unknown, knownGroups: readonly string[] = []): AgentCommand[] {
  if (!Array.isArray(list)) return [];
  const seen = new Set<string>();
  const out: AgentCommand[] = [];
  for (const item of list) {
    const validated = validateAgentCommand(item as Partial<AgentCommand>, out, knownGroups);
    if (!validated.command || seen.has(validated.command.id)) continue;
    seen.add(validated.command.id);
    out.push(validated.command);
  }
  return out;
}

export interface ParsedUserCommand {
  command: AgentCommand;
  argument?: string;
  /** 真正发给模型的任务：用户参数优先，裸命令用 defaultTask，再退回参数本身。 */
  task: string;
}

/** 解析 `/name 参数`；未注册、已禁用或与内置重名时返回 undefined。 */
export function parseUserCommand(text: string, list: AgentCommand[]): ParsedUserCommand | undefined {
  const match = /^\/([a-z][a-z0-9-]{1,23})(?:\s+([\s\S]+))?$/i.exec(text.trim());
  if (!match) return undefined;
  const id = match[1].toLowerCase();
  if ((BUILTIN_COMMAND_IDS as readonly string[]).includes(id)) return undefined;
  const command = list.find((item) => item.id === id && item.enabled !== false);
  if (!command) return undefined;
  const argument = match[2]?.trim() || undefined;
  return { command, ...(argument ? { argument } : {}), task: argument || command.defaultTask || `执行自定义命令 /${command.id}：${command.name}` };
}

/**
 * 命令的导出/导入（docs/33 G6）。
 *
 * 为什么值得做：自定义命令的价值在于「把常用问法与交付格式沉淀下来」，只能手打就只能烂在
 * 本机。导出件同时是团队分发物，所以导入必须按最坏输入处理：别的机器可能带着不合法的
 * 分组名、被放宽的权限、超长指令——一律走与设置保存同一套校验，不做任何信任假设。
 */
export const AGENT_COMMAND_FILE_KIND = 'aidb-commands';
export const AGENT_COMMAND_FILE_VERSION = 1;
/** 单次导入上限：设置是本机 JSON 文件，命令表失控会让每次启动都在解析大块文本。 */
export const MAX_IMPORT_COMMANDS = 100;

export interface AgentCommandExportFile {
  kind: typeof AGENT_COMMAND_FILE_KIND;
  version: number;
  exportedAt: string;
  commands: AgentCommand[];
}

export function serializeAgentCommands(commands: AgentCommand[]): string {
  const file: AgentCommandExportFile = {
    kind: AGENT_COMMAND_FILE_KIND,
    version: AGENT_COMMAND_FILE_VERSION,
    exportedAt: new Date().toISOString(),
    commands,
  };
  return `${JSON.stringify(file, null, 2)}\n`;
}

export interface RejectedCommand {
  index: number;
  /** 条目里解析出的命令名；没填 id 时留空，由界面按序号指认（别在这里拼中文「第 N 条」，界面语言不同）。 */
  id?: string;
  reason: string;
}

export interface AgentCommandImportResult {
  /** 通过校验、可直接合并的条目（与设置里同一套规范化结果）。 */
  commands: AgentCommand[];
  /** 整份文件读不了时给一句人话；此时 commands 为空。 */
  error?: string;
  rejected: RejectedCommand[];
  /** 因超出上限被丢弃的条目数（不计入 rejected）。 */
  truncated: number;
}

/**
 * 解析导出文件：兼容裸数组与 `{commands: []}`，逐条按设置保存的同一标准校验。
 *
 * 与已有命令同 id 的条目**不算错误**——那是「覆盖更新」，由 `mergeAgentCommands` 处理；
 * 但文件内部重复的后者会被拒，避免一份文件里自己打架。
 */
export function parseAgentCommandsFile(
  text: string,
  opts: { knownGroups: readonly string[] },
): AgentCommandImportResult {
  const trimmed = text.trim();
  if (!trimmed) return { commands: [], rejected: [], truncated: 0, error: '文件是空的' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed.replace(/^\uFEFF/, ''));
  } catch {
    return { commands: [], rejected: [], truncated: 0, error: '文件不是合法 JSON' };
  }
  const list = Array.isArray(parsed)
    ? parsed
    : Array.isArray((parsed as { commands?: unknown })?.commands)
      ? (parsed as { commands: unknown[] }).commands
      : undefined;
  if (!list) return { commands: [], rejected: [], truncated: 0, error: '文件里没有找到命令数组（应为数组或含 commands 字段的对象）' };

  const taken: AgentCommand[] = [];
  const rejected: RejectedCommand[] = [];
  let truncated = 0;
  for (const [index, item] of list.entries()) {
    if (taken.length >= MAX_IMPORT_COMMANDS) {
      truncated += 1;
      continue;
    }
    const rawId = String((item as Partial<AgentCommand> | undefined)?.id ?? '').trim().toLowerCase() || undefined;
    const validated = validateAgentCommand(item as Partial<AgentCommand>, taken, opts.knownGroups);
    if (!validated.command) {
      rejected.push({ index, ...(rawId ? { id: rawId } : {}), reason: validated.error ?? '条目不合法' });
      continue;
    }
    taken.push(validated.command);
  }
  return {
    commands: taken,
    rejected,
    truncated,
    ...(list.length && !taken.length && !rejected.length ? { error: '文件里没有可导入的命令' } : {}),
  };
}

export interface AgentCommandMergeResult {
  commands: AgentCommand[];
  added: number;
  replaced: number;
}

/** 同 id 覆盖（保持原有位置），新 id 追加；顺序稳定，界面不会因导入而重排。 */
export function mergeAgentCommands(existing: AgentCommand[], incoming: AgentCommand[]): AgentCommandMergeResult {
  const byId = new Map(existing.map((item) => [item.id, item]));
  let added = 0;
  let replaced = 0;
  for (const item of incoming) {
    if (byId.has(item.id)) replaced += 1;
    else added += 1;
    byId.set(item.id, item);
  }
  return { commands: [...byId.values()], added, replaced };
}
