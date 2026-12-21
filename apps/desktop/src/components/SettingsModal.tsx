import { useEffect, useMemo, useRef, useState } from 'react';
import QRCode from 'qrcode';
import { secondsLeft, useNow } from '../lib/pairingCountdown';
import {
  Bot,
  ChevronDown,
  ChevronRight,
  Database,
  Download,
  Globe,
  Info,
  KeyRound,
  BookOpen,
  Bell,
  Boxes,
  Plug,
  Loader2,
  Network,
  Palette,
  Plus,
  RefreshCw,
  Search,
  Settings2,
  ShieldCheck,
  SlidersHorizontal,
  Terminal,
  Trash2,
  Upload,
} from 'lucide-react';
import type { AgentCommand, AgentModelConfig, AgentModelEntry, AppSettings, AuditEntry, BackupInfo, ModelInputModality, ModelPricing, ModelProfile, ModelReasoningTier, ModelTrait, ProviderKind, ProviderPreset } from '@aidb/core';
import {
  AGENT_TOOL_GROUPS,
  BUILTIN_COMMAND_IDS,
  DEFAULT_CONTEXT_WINDOW,
  DEFAULT_MAX_OUTPUT_TOKENS,
  DEFAULT_REASONING_TIERS,
  LONG_CONTEXT_MIN_TOKENS,
  TIER_LEVELS,
  contextWindowOf,
  formatTokenSize,
  matchPreset,
  MAX_INSTRUCTION_CHARS,
  mergeAgentCommands,
  parseAgentCommandsFile,
  serializeAgentCommands,
  parseTokenSize,
  presetById,
  presetsByGroup,
  validateAgentCommand,
  profileFromModelInfo,
  withModelProfile,
  withoutModelProfile,
  DEFAULT_ENVIRONMENT_POLICY,
} from '@aidb/core';
import { api, TOKEN } from '../lib/api';import { formatBytes, formatRelative } from '../lib/format';
import { desktopBridge, type BridgeBindMode, type BridgeLanInfo, type RemoteAccessInfo } from '../lib/desktop';
import { useApp, type SettingsTab } from '../store';
import { LOCALES } from '../i18n';
import { Option, RiskBadge, SecretInput, Select } from './ui';
import { askConfirm } from './AskDialog';
import { SkillsTool } from './tools/SkillsTool';
import { WebSearchTool } from './tools/WebSearchTool';
import { McpTool } from './tools/McpTool';
import { CapabilitiesTool } from './tools/CapabilitiesTool';
import { NotificationsTool } from './tools/NotificationsTool';
import { UpdateCard } from './UpdateCard';
import { InstallGuide } from './InstallGuide';
import { ConnectionImportCard } from './ConnectionImportCard';
import { WorkspaceTool } from './WorkspaceTool';
import { TelemetryCard } from './TelemetryCard';
import { t as tr } from '../i18n';

type TabKey = SettingsTab;

/** 编辑中的模型行：orig 记录服务端原来的模型 id，提交时才把能力档案迁到新 id。 */
type DraftModel = AgentModelEntry & { orig?: string };
type ModelDraft = Omit<AgentModelConfig, 'models'> & { models: DraftModel[] };

export function SettingsModal() {
  const open = useApp((s) => s.settingsOpen);
  const settingsTab = useApp((s) => s.settingsTab);
  const settings = useApp((s) => s.settings);
  const t = useApp((s) => s.t);
  const density = useApp((s) => s.density);
  const layout = useApp((s) => s.layout);
  const setLayout = useApp((s) => s.setLayout);
  const setDensity = useApp((s) => s.setDensity);
  const setOpen = useApp((s) => s.setSettingsOpen);
  const saveSettings = useApp((s) => s.saveSettings);
  const notify = useApp((s) => s.notify);
  const pairing = useApp((s) => s.pairing);
  const cliPairing = useApp((s) => s.cliPairing);
  const devices = useApp((s) => s.devices);
  // 审批弹窗开着时从疲劳提示跳转进来：设置要盖过审批（z70），用户调完策略回到
  // 还没结算的审批继续决定。普通路径没有 pending 审批，不明所以地抬高层级会盖掉别的浮层。
  const approvalPending = useApp((s) => Boolean(s.approval));
  const startPairing = useApp((s) => s.startPairing);
  const startCliPairing = useApp((s) => s.startCliPairing);
  // 移动端与 CLI 两张配对卡片各自独立 60 秒倒计时：任一配对码存在时每秒刷新，归零后显示过期。
  const now = useNow(Boolean(pairing || cliPairing));
  const mobileSecondsLeft = pairing ? secondsLeft(pairing.createdAt, pairing.expiresIn, now) : 0;
  const cliSecondsLeft = cliPairing ? secondsLeft(cliPairing.createdAt, cliPairing.expiresIn, now) : 0;
  const loadDevices = useApp((s) => s.loadDevices);
  const revokeDevice = useApp((s) => s.revokeDevice);

  const [pairingQr, setPairingQr] = useState('');
  // MCP 写 scope（docs/28 D4）：默认只读；勾选才允许受控写（非破坏性 + 非 prod）。
  const [mcpAllowWrite, setMcpAllowWrite] = useState(false);
  // 本机 MCP 一键接入：启用后拿到可复制的客户端配置（run-as-node 形态），吊销后清空。
  const [mcpConfigJson, setMcpConfigJson] = useState('');
  useEffect(() => {
    let alive = true;
    if (!pairing) {
      setPairingQr('');
      return;
    }
    const payload = pairing.qrPayload ?? JSON.stringify({ v: 1, url: pairing.url ?? `http://${pairing.host}:${pairing.port}`, host: pairing.host, port: pairing.port, code: pairing.code });
    QRCode.toDataURL(payload, { margin: 1, width: 336, color: { dark: '#0b0d0d', light: '#ffffff' } })
      .then((url) => {
        if (alive) setPairingQr(url);
      })
      .catch(() => {
        if (alive) setPairingQr('');
      });
    return () => {
      alive = false;
    };
  }, [pairing]);

  const [tab, setTab] = useState<TabKey>('appearance');
  const [navQuery, setNavQuery] = useState('');
  const [form, setForm] = useState<AppSettings>(settings);
  const [draft, setDraft] = useState<ModelDraft | null>(null);
  const [draftNew, setDraftNew] = useState(false);
  const [draftKey, setDraftKey] = useState('');
  const [draftKeyDirty, setDraftKeyDirty] = useState(false);
  const [draftShowAdvanced, setDraftShowAdvanced] = useState(true);
  const [expandedModel, setExpandedModel] = useState('');
  const [audit, setAudit] = useState<AuditEntry[]>([]);
  const [backups, setBackups] = useState<BackupInfo[]>([]);
  const [dataLoading, setDataLoading] = useState(false);
  const [modelSource, setModelSource] = useState('');
  const [modelsLoading, setModelsLoading] = useState(false);
  const [modelsError, setModelsError] = useState('');
  /** 只在真正打开弹窗时重置草稿/页签；设置重启刷新时保留当前页。 */
  const openedRef = useRef(false);

  useEffect(() => {
    if (!open) {
      openedRef.current = false;
      return;
    }
    if (!openedRef.current) {
      openedRef.current = true;
      setDraft(null);
      setDraftNew(false);
      setDraftKey('');
      setDraftKeyDirty(false);
      setDraftShowAdvanced(true);
      setExpandedModel('');
      setTab(settingsTab ?? 'appearance');
      setModelSource('');
      setModelsError('');
      void loadDevices();
    }
    setForm(settings);
  }, [open, settings, loadDevices]);

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        setOpen(false);
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [open, setOpen]);

  useEffect(() => {
    if (!open || tab !== 'data') return;
    setDataLoading(true);
    Promise.all([api.audit({ limit: 40 }), api.backups()])
      .then(([a, b]) => {
        setAudit(a.entries);
        setBackups(b.backups);
      })
      .catch(() => undefined)
      .finally(() => setDataLoading(false));
  }, [open, tab]);

  const modelConfigs = form.agent.modelConfigs ?? [];
  const activeModelId = form.agent.activeModelId ?? modelConfigs[0]?.id ?? '';
  const apiKeyStatus = form.agent.modelApiKeyStatus ?? {};

  const draftPreset = useMemo(
    () =>
      draft
        ? presetById(draft.preset) ??
          matchPreset(draft.provider as ProviderKind, draft.baseUrl) ??
          presetById(draft.provider === 'local' ? 'local' : 'custom')
        : undefined,
    [draft?.preset, draft?.provider, draft?.baseUrl],
  );

  if (!open) return null;

  const setAgent = (patch: Partial<AppSettings['agent']>) => setForm((prev) => ({ ...prev, agent: { ...prev.agent, ...patch } }));
  const setEmbedding = (patch: Partial<AppSettings['embedding']>) =>
    setForm((prev) => ({ ...prev, embedding: { ...prev.embedding, ...patch } }));

  const clearModels = () => {
    setModelSource('');
    setModelsError('');
  };

  const patchDraft = (patch: Partial<AgentModelConfig>) => setDraft((prev) => (prev ? { ...prev, ...patch } : prev));

  const resetDraftState = () => {
    setDraft(null);
    setDraftNew(false);
    setDraftKey('');
    setDraftKeyDirty(false);
    setDraftShowAdvanced(true);
    setExpandedModel('');
    clearModels();
  };

  const startAddModel = () => {
    const base = presetById('custom');
    setDraft({
      id: `m_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
      provider: base?.kind ?? form.agent.provider,
      preset: base?.id,
      baseUrl: base?.baseUrl ?? '',
      models: [],
    });
    setDraftNew(true);
    setDraftKey('');
    setDraftKeyDirty(false);
    setDraftShowAdvanced(true);
    setExpandedModel('');
    clearModels();
  };

  const startEditModel = (config: AgentModelConfig) => {
    setDraft({ ...config, models: config.models.map((item) => ({ id: item.id, name: item.name, orig: item.id })) });
    setDraftNew(false);
    setDraftKey('');
    setDraftKeyDirty(false);
    setDraftShowAdvanced(true);
    setExpandedModel('');
    clearModels();
  };

  const cancelDraft = () => resetDraftState();

  /** 加/改模型行：id 改名不在编辑期迁移档案，避免取消编辑后档案被改坏。 */
  const updateDraftModel = (index: number, patch: Partial<DraftModel>) => {
    const current = draft?.models[index];
    if (!current) return;
    const oldId = current.id;
    setDraft((prev) => (prev ? { ...prev, models: prev.models.map((item, i) => (i === index ? { ...item, ...patch } : item)) } : prev));
    if (patch.id === undefined || patch.id === oldId) return;
    setExpandedModel((prev) => (prev === oldId ? patch.id! : prev));
    // 新加的模型还没落库，改名时直接把档案跟着走；已有模型留到提交时迁移。
    if (current.orig) return;
    const newId = patch.id.trim();
    setForm((prev) => {
      const profiles = { ...(prev.agent.modelProfiles ?? {}) };
      if (!oldId || !profiles[oldId]) return prev;
      const profile = profiles[oldId];
      delete profiles[oldId];
      if (newId) profiles[newId] = profile;
      return { ...prev, agent: { ...prev.agent, modelProfiles: profiles } };
    });
  };

  const addDraftModelRow = () => setDraft((prev) => (prev ? { ...prev, models: [...prev.models, { id: '' }] } : prev));

  const removeDraftModelAt = (index: number) => {
    const removed = draft?.models[index];
    setDraft((prev) => (prev ? { ...prev, models: prev.models.filter((_, i) => i !== index) } : prev));
    if (removed && expandedModel === removed.id) setExpandedModel('');
  };

  const mergeDraftModels = (ids: string[]) => {
    const incoming = ids.map((id) => id.trim()).filter(Boolean);
    if (!incoming.length) return;
    setDraft((prev) => {
      if (!prev) return prev;
      const have = new Set(prev.models.map((item) => item.id.trim()).filter(Boolean));
      const extra = incoming.filter((id) => !have.has(id)).map((id) => ({ id }));
      return { ...prev, models: [...prev.models.filter((item) => item.id.trim()), ...extra] };
    });
  };

  const presetModelIds = (preset?: ProviderPreset) =>
    preset?.models?.length ? preset.models : preset?.defaultModel ? [preset.defaultModel] : [];

  const applyDraftPreset = (preset: ProviderPreset) => {
    const fallback = presetModelIds(preset).map((id) => ({ id }));
    setDraft((prev) =>
      prev
        ? {
            ...prev,
            provider: preset.kind,
            preset: preset.id,
            baseUrl: preset.baseUrl,
            models: prev.models.some((item) => item.id.trim()) ? prev.models : fallback,
          }
        : prev,
    );
    setExpandedModel('');
    clearModels();
  };

  const changeDraftKind = (kind: ProviderKind) => {
    const preset = presetsByGroup()
      .flatMap((group) => group.presets)
      .find((item) => item.kind === kind && item.id !== 'custom');
    setDraft((prev) => {
      if (!prev) return prev;
      const next = preset && preset.kind === kind
        ? { ...prev, provider: kind, preset: preset.id, baseUrl: preset.baseUrl }
        : { ...prev, provider: kind, preset: kind === 'local' ? 'local' : 'custom' };
      if (preset && !prev.models.some((item) => item.id.trim())) next.models = presetModelIds(preset).map((id) => ({ id }));
      return next;
    });
    setExpandedModel('');
    clearModels();
  };

  const restoreDefaultModels = () => {
    if (!draft) return;
    const ids = presetModelIds(draftPreset);
    if (!ids.length) {
      notify('warning', tr("模型目录"), tr("该服务商没有默认模型，请用“获取可用模型”或手动添加。"));
      return;
    }
    setDraft({ ...draft, models: ids.map((id) => ({ id })) });
    setExpandedModel('');
  };

  const commitDraft = () => {
    if (!draft) return;
    const seen = new Set<string>();
    const drafted = draft.models
      .map((item) => ({ id: item.id.trim(), name: item.name?.trim() || undefined, orig: item.orig }))
      .filter((item) => item.id && !seen.has(item.id) && (seen.add(item.id), true));
    if (!drafted.length) {
      notify('warning', tr("模型配置"), tr("至少给这个服务商添加一个模型"));
      return;
    }
    const renames = drafted.filter((item) => item.orig && item.orig !== item.id);
    const config: AgentModelConfig = {
      id: draft.id,
      name: draft.name?.trim() || undefined,
      provider: draft.provider,
      preset: draft.preset,
      baseUrl: draft.baseUrl.trim(),
      models: drafted.map(({ id, name }) => ({ id, name })),
    };
    const keyPatch = draftKeyDirty ? draftKey.trim() || '__CLEAR__' : undefined;
    const list = form.agent.modelConfigs ?? [];
    const exists = list.some((item) => item.id === config.id);
    const modelConfigs = exists ? list.map((item) => (item.id === config.id ? config : item)) : [...list, config];
    const activeId = form.agent.activeModelId ?? list[0]?.id ?? config.id;
    let agent: AppSettings['agent'] = {
      ...form.agent,
      modelConfigs,
      activeModelId: activeId,
      ...(keyPatch ? { modelKeys: { ...(form.agent.modelKeys ?? {}), [config.id]: keyPatch } } : {}),
    };
    if (keyPatch) {
      agent = { ...agent, modelApiKeyStatus: { ...(form.agent.modelApiKeyStatus ?? {}), [config.id]: keyPatch !== '__CLEAR__' } };
    }
    if (renames.length) {
      const profiles = { ...(agent.modelProfiles ?? {}) };
      let changed = false;
      for (const item of renames) {
        const profile = profiles[item.orig!];
        if (!profile) continue;
        delete profiles[item.orig!];
        profiles[item.id] = { ...profile, ...(profiles[item.id] ?? {}) };
        changed = true;
      }
      if (changed) agent = { ...agent, modelProfiles: profiles };
    }
    if (activeId === config.id) {
      const renamedActive = renames.find((item) => item.orig === agent.model)?.id;
      const model = renamedActive && config.models.some((entry) => entry.id === renamedActive)
        ? renamedActive
        : config.models.some((entry) => entry.id === agent.model) ? agent.model : config.models[0].id;
      agent = { ...agent, provider: config.provider, preset: config.preset, baseUrl: config.baseUrl, model };
      const tiers = agent.modelProfiles?.[model]?.reasoningTiers ?? [];
      if (agent.reasoningTier && !tiers.some((tier) => tier.level === agent.reasoningTier)) agent.reasoningTier = undefined;
    }
    const nextForm: AppSettings = { ...form, agent };
    setForm(nextForm);
    // 编辑器里的“保存”即写 Bridge，避免用户以为已保存后又关闭弹窗导致丢失。
    void saveSettings({ ...nextForm } as unknown as Record<string, unknown>);
    resetDraftState();
  };

  const removeModelConfig = (config: AgentModelConfig) => {
    const list = form.agent.modelConfigs ?? [];
    if (list.length <= 1) return;
    const modelConfigs = list.filter((item) => item.id !== config.id);
    const wasActive = (form.agent.activeModelId ?? list[0]?.id) === config.id;
    const fallback = modelConfigs[0];
    const fallbackModel = fallback.models[0]?.id ?? '';
    const status = { ...(form.agent.modelApiKeyStatus ?? {}) };
    delete status[config.id];
    let agent: AppSettings['agent'] = {
      ...form.agent,
      modelConfigs,
      activeModelId: wasActive ? fallback.id : form.agent.activeModelId,
      modelKeys: { ...(form.agent.modelKeys ?? {}), [config.id]: '__CLEAR__' },
      modelApiKeyStatus: status,
    };
    if (wasActive) {
      agent = { ...agent, provider: fallback.provider, preset: fallback.preset, baseUrl: fallback.baseUrl, model: fallbackModel };
      const tiers = agent.modelProfiles?.[fallbackModel]?.reasoningTiers ?? [];
      if (agent.reasoningTier && !tiers.some((tier) => tier.level === agent.reasoningTier)) agent.reasoningTier = undefined;
    }
    const nextForm: AppSettings = { ...form, agent };
    setForm(nextForm);
    void saveSettings({ ...nextForm } as unknown as Record<string, unknown>);
    if (draft?.id === config.id) resetDraftState();
  };

  const patchDraftProfile = (model: string, patch: Partial<ModelProfile>) => {
    const key = model.trim();
    if (!key) return;
    setForm((prev) => ({
      ...prev,
      agent: withModelProfile(prev.agent, key, { ...(prev.agent.modelProfiles?.[key] ?? {}), ...patch }),
    }));
  };

  const fetchModels = async () => {
    if (!draft) return;
    setModelsLoading(true);
    setModelsError('');
    const typedKey = draftKeyDirty && draftKey.trim() && draftKey !== '__CLEAR__' ? draftKey.trim() : undefined;
    try {
      const { models, infos, endpoint } = await api.agentModels({
        kind: draft.provider,
        baseUrl: draft.baseUrl || draftPreset?.baseUrl || '',
        apiKey: typedKey,
        modelConfigId: draftNew ? undefined : draft.id,
      });
      setModelSource(endpoint);
      if (!models.length) {
        setModelsError(tr("接口没有返回模型名，可手动添加。"));
        return;
      }
      mergeDraftModels(models);
      const detectedInfos = infos ?? [];
      setForm((prev) => {
        let agent = prev.agent;
        for (const info of detectedInfos) {
          if (agent.modelProfiles?.[info.id]) continue;
          const detected = profileFromModelInfo(info);
          if (detected) agent = withModelProfile(agent, info.id, detected);
        }
        return { ...prev, agent };
      });
      notify(
        'success',
        tr("模型目录"),
        tr("拉到 {0} 个模型，已合并到目录{1} · {2}", [models.length, detectedInfos.length ? tr("，能力信息已自动预填") : '', endpoint]),
      );
    } catch (err: any) {
      setModelSource('');
      setModelsError(tr("{0}；也可手动添加模型名。", [err?.message ?? tr("获取模型列表失败")]));
    } finally {
      setModelsLoading(false);
    }
  };

  const save = async () => {
    await saveSettings({ ...form });
    setOpen(false);
  };

  const downloadAudit = async () => {
    try {
      const res = await fetch('/api/audit?format=csv&limit=1000', { headers: { authorization: `Bearer ${TOKEN}` } });
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'aidb-audit.csv';
      a.click();
      URL.revokeObjectURL(url);
    } catch (err: any) {
      notify('error', t('error'), err?.message);
    }
  };

  const navGroups: Array<{ label: string; items: Array<{ key: TabKey; label: string; icon: React.ReactNode; keywords?: string }> }> = [
    {
      label: tr("基础"),
      items: [
        { key: 'appearance', label: t('appearance'), icon: <Palette size={14} />, keywords: tr("主题 颜色 语言 theme") },
        { key: 'query', label: t('editor'), icon: <SlidersHorizontal size={14} />, keywords: tr("查询 超时 行数 SQL 编辑器") },
        { key: 'agent', label: tr("模型"), icon: <Bot size={14} />, keywords: tr("Agent provider api key 温度 推理 模型") },
      ],
    },
    {
      label: tr("集成与连接"),
      items: [{ key: 'notify', label: tr("通知与机器人"), icon: <Bell size={14} />, keywords: tr("通知 机器人 飞书 企微 微信 钉钉 Slack Discord Telegram QQ") }],
    },
    {
      label: tr("能力扩展"),
      items: [
        { key: 'skills', label: 'Agent Skills', icon: <BookOpen size={14} />, keywords: tr("技能 技能包 PPT Master 内置") },
        { key: 'mcp', label: tr("MCP 与工具"), icon: <Plug size={14} />, keywords: tr("MCP 工具 外部 Server 文件系统 Git") },
        { key: 'capabilities', label: tr("功能能力"), icon: <Boxes size={14} />, keywords: tr("能力 契约 工具箱 表单 字段 功能 capability") },
        { key: 'search', label: tr("网络搜索"), icon: <Search size={14} />, keywords: tr("搜索 Exa Parallel Bing DuckDuckGo SearXNG Brave Tavily Serper Mojeek DeepSeek Anthropic OpenAI 代理") },
      ],
    },
    {
      label: tr("系统"),
      items: [
        { key: 'bridge', label: t('bridge'), icon: <Network size={14} />, keywords: tr("网关 配对 移动端 连接") },
        { key: 'data', label: tr("数据与备份"), icon: <Database size={14} />, keywords: tr("数据 备份 导出 导入") },
        { key: 'about', label: t('about'), icon: <Info size={14} />, keywords: tr("关于 版本 许可 依赖") },
      ],
    },
  ];
  const navText = navQuery.trim().toLowerCase();
  const visibleNavGroups = navGroups
    .map((group) => ({ ...group, items: group.items.filter((item) => !navText || `${item.label} ${item.keywords ?? ''}`.toLowerCase().includes(navText)) }))
    .filter((group) => group.items.length > 0);

  const savable = tab === 'appearance' || tab === 'query' || tab === 'agent';

  const activeEntry = modelConfigs.find((config) => config.id === activeModelId)?.models.find((entry) => entry.id === form.agent.model);
  const activeLabel = activeEntry?.name || activeEntry?.id || form.agent.model;

  const modelEditor = draft ? (
    <div className="provider-editor" data-testid="model-config-editor">
      <div className="field">
        <label>
          {tr(" API 密钥 ")}{apiKeyStatus[draft.id] ? <span className="badge read">{tr("已配置")}</span> : null}
        </label>
        <SecretInput
          className="input mono"
          value={draftKey === '__CLEAR__' ? '' : draftKey}
          placeholder={apiKeyStatus[draft.id] ? t('apiKeyHint') : draftPreset?.keyRequired ? 'sk-...' : tr("本地服务可留空")}
          onChange={(e) => {
            setDraftKey(e.target.value);
            setDraftKeyDirty(true);
          }}
          name="aidb-model-api-key"
          data-testid="settings-api-key"
        />
        <span className="hint">{tr("密钥按服务商加密保存在 Bridge 本地，不会下发到移动端；留空保持不变。")}</span>
        {apiKeyStatus[draft.id] ? (
          <span className="hint">
            <button
              className="link-btn"
              onClick={() => {
                setDraftKey(draftKey === '__CLEAR__' ? '' : '__CLEAR__');
                setDraftKeyDirty(true);
              }}
            >
              {draftKey === '__CLEAR__' ? tr("保存后将清除，点击撤销") : tr("清除已保存的密钥")}
            </button>
          </span>
        ) : null}
      </div>

      <button className="provider-advanced-toggle" type="button" onClick={() => setDraftShowAdvanced((value) => !value)} data-testid="settings-toggle-advanced">
        {draftShowAdvanced ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
        {tr(" 自定义设置 ")}</button>
      {draftShowAdvanced ? (
        <div className="form-grid">
          <div className="field">
            <label>{tr("显示名称")}</label>
            <input
              className="input"
              value={draft.name ?? ''}
              onChange={(e) => patchDraft({ name: e.target.value })}
              placeholder={draft.models[0]?.name || draft.models[0]?.id || tr("例如 DeepSeek")}
              data-testid="settings-model-name"
            />
          </div>
          <div className="field">
            <label>{tr("API 协议")}</label>
            <Select
              className="select"
              value={draft.provider}
              onChange={(e) => changeDraftKind(e.target.value as ProviderKind)}
              data-testid="settings-provider"
            >
              <Option value="openai">OpenAI Chat Completions</Option>
              <Option value="anthropic">Anthropic Messages</Option>
              <Option value="ollama">Ollama</Option>
              <Option value="local">{t('providerLocal')}</Option>
            </Select>
          </div>
          {draft.provider !== 'local' ? (
            <div className="field full">
              <label>{tr("API 地址")}</label>
              <input
                className="input mono"
                value={draft.baseUrl}
                onChange={(e) => patchDraft({ baseUrl: e.target.value })}
                placeholder={draftPreset?.baseUrl || 'https://api.example.com/v1'}
                data-testid="settings-base-url"
              />
            </div>
          ) : null}
          <div className="field full">
            <label>{tr("服务商预设")}</label>
            <div className="preset-groups">
              {presetsByGroup().map((group) => (
                <div key={group.group} className="preset-group">
                  <div className="preset-group-label">{group.group}</div>
                  <div className="preset-chips">
                    {group.presets.map((preset) => (
                      <button
                        key={preset.id}
                        className={`preset-chip ${draftPreset?.id === preset.id ? 'active' : ''}`}
                        onClick={() => applyDraftPreset(preset)}
                        title={[preset.baseUrl, preset.note].filter(Boolean).join(' · ')}
                        data-testid={`preset-${preset.id}`}
                      >
                        <span className="preset-dot" style={{ background: preset.color }} />
                        {preset.label}
                      </button>
                    ))}
                  </div>
                </div>
              ))}
            </div>
            {draftPreset?.note ? <span className="hint">{draftPreset.note}</span> : null}
          </div>
        </div>
      ) : null}

      <div className="model-directory">
        <div className="model-directory-head">
          <strong>{tr("模型目录")}</strong>
          <span className="muted">{modelSource ? tr("来自 {0}", [modelSource]) : tr("已自定义模型目录")}</span>
          <div className="spacer" />
          <button className="link-btn" onClick={restoreDefaultModels} data-testid="settings-restore-models">
            {tr(" 恢复默认模型 ")}</button>
          <button className="link-btn" onClick={() => void fetchModels()} disabled={modelsLoading || draft.provider === 'local'} data-testid="settings-fetch-models">
            {modelsLoading ? <Loader2 size={11} className="spin" /> : null}{tr(" 获取可用模型 ")}</button>
          <button className="link-btn" onClick={addDraftModelRow} data-testid="settings-model-add">
            {tr(" + 添加模型 ")}</button>
        </div>
        <div className="model-rows" data-testid="settings-model-rows">
          {draft.models.map((entry, index) => {
            const modelId = entry.id.trim();
            const profileKey = (entry.orig ?? modelId).trim();
            const isExpanded = Boolean(modelId) && expandedModel === modelId;
            return (
              <div className="model-row-wrap" key={`${index}-${entry.id}`}>
                <div className="model-row">
                  <input
                    className="input mono"
                    value={entry.id}
                    onChange={(e) => updateDraftModel(index, { id: e.target.value })}
                    placeholder={tr("模型 ID（如 deepseek-chat）")}
                    data-testid="settings-model-id"
                  />
                  <input
                    className="input"
                    value={entry.name ?? ''}
                    onChange={(e) => updateDraftModel(index, { name: e.target.value })}
                    placeholder={tr("显示名称（可选）")}
                    data-testid="settings-model-display"
                  />
                  <button
                    className="icon-btn"
                    title={tr("模型能力")}
                    disabled={!modelId}
                    onClick={() => setExpandedModel(isExpanded ? '' : modelId)}
                    data-testid="settings-model-expand"
                  >
                    {isExpanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                  </button>
                  <button className="icon-btn" title={tr("删除")} onClick={() => removeDraftModelAt(index)} data-testid="settings-model-remove">
                    <Trash2 size={12} />
                  </button>
                </div>
                {isExpanded ? (
                  <ModelProfileEditor
                    model={modelId}
                    profile={profileKey ? form.agent.modelProfiles?.[profileKey] : undefined}
                    onPatch={(patch) => patchDraftProfile(profileKey, patch)}
                    onClear={() => {
                      if (!profileKey) return;
                      setForm((prev) => ({ ...prev, agent: withoutModelProfile(prev.agent, profileKey) }));
                    }}
                    hideHead
                  />
                ) : null}
              </div>
            );
          })}
          {!draft.models.length ? <div className="muted" style={{ fontSize: 10.5 }}>{tr("还没有模型：点“添加模型”手动填，或“获取可用模型”自动拉取。")}</div> : null}
        </div>
        {modelsError ? <div className="risk-banner">{modelsError}</div> : null}
        {draftPreset?.docs ? (
          <span className="hint">
            {tr(" 文档：")}<span className="mono">{draftPreset.docs}</span>
          </span>
        ) : null}
      </div>

      <div className="provider-actions">
        <span className="hint" style={{ marginRight: 'auto' }}>{tr("保存会立即写入 Bridge")}</span>
        <button className="btn small" onClick={cancelDraft}>
          {tr(" 取消 ")}</button>
        <button className="btn small primary" onClick={commitDraft} data-testid="model-config-commit">
          {draftNew ? tr("添加") : tr("保存")}
        </button>
      </div>
    </div>
  ) : null;

  return (
    <div className="overlay" style={approvalPending ? { zIndex: 80 } : undefined} onMouseDown={(e) => e.target === e.currentTarget && setOpen(false)}>
      <div className="modal wide settings-modal" role="dialog" aria-modal="true" style={{ height: 'min(740px, 90vh)' }}>
        <div className="modal-head">
          <h2>
            <Settings2 size={15} /> {t('settings')}
          </h2>
          <button className="icon-btn" onClick={() => setOpen(false)}>
            ×
          </button>
        </div>
        <div className="settings-layout" style={{ flex: 1, minHeight: 0 }}>
          <nav className="settings-nav">
            <button className="settings-back" onClick={() => setOpen(false)}>{tr("← 返回工作区")}</button>
            <div className="settings-nav-search">
              <Search size={12} />
              <input
                value={navQuery}
                onChange={(e) => setNavQuery(e.target.value)}
                placeholder={tr("搜索设置…")}
                autoComplete="off"
                autoCorrect="off"
                autoCapitalize="off"
                spellCheck={false}
                data-testid="settings-nav-search"
              />
              {navQuery ? (
                <button className="nav-search-clear" title={tr("清除搜索")} onClick={() => setNavQuery('')} data-testid="settings-nav-clear">
                  ×
                </button>
              ) : null}
            </div>
            {visibleNavGroups.map((group) => (
              <div className="settings-nav-group" key={group.label}>
                <div className="settings-nav-label">{group.label}</div>
                {group.items.map((item) => (
                  <button key={item.key} className={tab === item.key ? 'active' : ''} onClick={() => setTab(item.key)} data-testid={`settings-tab-${item.key}`}>
                    {item.icon}
                    {item.label}
                  </button>
                ))}
              </div>
            ))}
            {!visibleNavGroups.length ? (
              <div className="dash-empty">
                {tr(" 没有匹配的设置。 ")}<button className="link-btn" onClick={() => setNavQuery('')}>
                  {tr(" 清除搜索 ")}</button>
              </div>
            ) : null}
          </nav>
          <div className="settings-content">
            {tab === 'appearance' ? (
              <div className="settings-section">
                <h3>{t('appearance')}</h3>
                <div className="form-grid">
                  <div className="field">
                    <label>{t('theme')}</label>
                    <Select className="select" value={form.theme} onChange={(e) => setForm({ ...form, theme: e.target.value as AppSettings['theme'] })}>
                      <Option value="dark">{t('dark')}</Option>
                      <Option value="light">{t('light')}</Option>
                      <Option value="system">{tr("跟随系统")}</Option>
                    </Select>
                  </div>
                  <div className="field">
                    <label>{tr("密度")}</label>
                    <Select
                      className="select"
                      value={density}
                      onChange={(e) => setDensity(e.target.value as 'compact' | 'comfortable')}
                    >
                      <Option value="compact">{tr("紧凑")}</Option>
                      <Option value="comfortable">{tr("舒适")}</Option>
                    </Select>
                  </div>
                  <div className="field">
                    <label>{tr("布局")}</label>
                    <Select
                      className="select"
                      value={layout}
                      onChange={(e) => setLayout(e.target.value as 'focus' | 'classic')}
                      data-testid="layout-select"
                    >
                      <Option value="focus">{tr("专注")}</Option>
                      <Option value="classic">{tr("经典")}</Option>
                    </Select>
                  </div>
                  <div className="field">
                    <label>{t('language')}</label>
                    <Select
                      className="select"
                      value={form.locale}
                      onChange={(e) => {
                        const next = e.target.value as AppSettings['locale'];
                        if (next === form.locale) return;
                        setForm({ ...form, locale: next });
                        // 模块级常量在加载时就已定稿，换语言必须整页重载才能全部刷新。
                        void saveSettings({ ...form, locale: next }).then(() => {
                          if (useApp.getState().settings.locale === next) window.location.reload();
                          else setForm({ ...form, locale: useApp.getState().settings.locale });
                        });
                      }}
                    >
                      {LOCALES.map((item) => (
                        <Option key={item.id} value={item.id}>
                          {item.native === item.english ? item.native : `${item.native} · ${item.english}`}
                        </Option>
                      ))}
                    </Select>
                  </div>
                </div>
                <p className="desc">{tr("主题即时生效；切换语言后会重新加载界面。移动端使用同一套设计令牌。")}</p>
              </div>
            ) : null}

            {tab === 'query' ? (
              <div className="settings-section">
                <h3>{t('editor')}{tr(" & 查询")}</h3>
                <div className="form-grid">
                  <div className="field">
                    <label>{t('defaultLimit')}</label>
                    <input
                      className="input"
                      type="number"
                      min={1}
                      max={10000}
                      value={form.defaultLimit}
                      onChange={(e) => setForm({ ...form, defaultLimit: Number(e.target.value) })}
                    />
                  </div>
                  <div className="field">
                    <label>{t('queryTimeout')}</label>
                    <input
                      className="input"
                      type="number"
                      min={1000}
                      step={1000}
                      value={form.queryTimeoutMs}
                      onChange={(e) => setForm({ ...form, queryTimeoutMs: Number(e.target.value) })}
                    />
                  </div>
                  <div className="field">
                    <label>{tr("历史保留条数")}</label>
                    <input
                      className="input"
                      type="number"
                      min={10}
                      max={100000}
                      value={form.historyLimit}
                      onChange={(e) => setForm({ ...form, historyLimit: Number(e.target.value) })}
                    />
                  </div>
                  <div className="field">
                    <label>{tr("历史保留天数")}</label>
                    <input
                      className="input"
                      type="number"
                      min={0}
                      max={3650}
                      value={form.historyRetentionDays}
                      onChange={(e) => setForm({ ...form, historyRetentionDays: Number(e.target.value) })}
                    />
                  </div>
                </div>
                <label className="checkbox">
                  <input type="checkbox" checked={form.autoLimit} onChange={(e) => setForm({ ...form, autoLimit: e.target.checked })} /> {t('autoLimit')}
                </label>
                <label className="checkbox">
                  <input type="checkbox" checked={form.allowMultiStatement} onChange={(e) => setForm({ ...form, allowMultiStatement: e.target.checked })} /> {t('allowMulti')}
                </label>
                <p className="desc">{tr("多语句默认关闭；关闭时只读脚本（多条 SELECT/SHOW）仍可整段执行，含写或 DDL 的脚本会要求逐条执行，避免误操作。收藏的历史不会被条数或天数裁剪；天数填 0 表示不按时间清理。")}</p>
              </div>
            ) : null}

            {tab === 'agent' ? (
              <>
                <div className="settings-section settings-section-wide">
                <div className="row" style={{ alignItems: 'center', justifyContent: 'space-between' }}>
                  <h3 style={{ margin: 0 }}>{tr("模型")}</h3>
                  <button className="btn small primary" onClick={startAddModel} data-testid="settings-add-model">
                    <Plus size={12} /> {tr(" 添加服务商 ")}</button>
                </div>
                <p className="desc">{tr("每个服务商配置一次 API 地址与密钥，下面可以挂多个模型；当前用哪个模型，在 AI 助手输入框底部的下拉里切换。")}</p>
                <div className="model-config-list" data-testid="settings-model-configs">
                  {modelConfigs.map((config) => {
                    const isActive = config.id === activeModelId;
                    const preset = presetById(config.preset);
                    const editing = draft?.id === config.id;
                    const hasKey = config.provider === 'local' || Boolean(apiKeyStatus[config.id]);
                    const modelText = config.models.length > 1
                      ? tr("{0} 个模型 · {1}", [config.models.length, config.models.map((entry) => entry.name || entry.id).join(' / ')])
                      : config.models[0]?.name || config.models[0]?.id || '';
                    return (
                      <div
                        key={config.id}
                        className={`provider-card ${isActive ? 'active' : ''} ${editing ? 'editing' : ''}`}
                        data-testid={`model-config-${config.id}`}
                      >
                        <div className="provider-head">
                          <span className={`provider-status ${hasKey ? 'on' : 'off'}`} title={hasKey ? tr("已配置密钥") : tr("未配置密钥")} />
                          <div className="provider-main">
                            <div className="provider-name">{config.name || config.models[0]?.name || config.models[0]?.id || tr("未命名服务商")}</div>
                            <div className="provider-meta" title={`${modelText} ${config.baseUrl}`}>
                              <span className="badge">{preset?.label ?? (config.provider === 'local' ? tr("本地") : tr("自定义"))}</span>
                              <span>{modelText}</span>
                              {config.provider !== 'local' && config.baseUrl ? <span className="mono">{config.baseUrl}</span> : null}
                            </div>
                          </div>
                          {isActive ? <span className="badge agent">{tr("当前 · ")}{activeLabel}</span> : null}
                          <div className="spacer" />
                          <button className="btn small" onClick={() => (editing ? cancelDraft() : startEditModel(config))} data-testid={`model-config-edit-${config.id}`}>
                            {editing ? tr("收起") : tr("编辑")}
                          </button>
                          <button
                            className="link-btn danger"
                            disabled={modelConfigs.length <= 1}
                            onClick={() => removeModelConfig(config)}
                            data-testid={`model-config-delete-${config.id}`}
                          >
                            {tr(" 删除 ")}</button>
                        </div>
                        {editing ? modelEditor : null}
                      </div>
                    );
                  })}
                  {draftNew && draft ? <div className="provider-card editing">{modelEditor}</div> : null}
                </div>

                <div className="form-grid">
                  <div className="field">
                    <label>{t('maxSteps')}</label>
                    <input className="input" type="number" min={0} max={1000} value={form.agent.maxSteps} onChange={(e) => setAgent({ maxSteps: Number(e.target.value) })} />
                    <div className="muted" style={{ fontSize: 10, marginTop: 3 }}>{tr("0 = 无步数上限，交给上下文压缩与时间预算兜底")}</div>
                  </div>
                  <div className="field">
                    <label>Temperature</label>
                    <input className="input" type="number" min={0} max={2} step={0.1} value={form.agent.temperature} onChange={(e) => setAgent({ temperature: Number(e.target.value) })} />
                  </div>
                  <div className="field">
                    <label>{tr("上下文压缩阈值")}</label>
                    <input className="input" type="number" min={1} max={100} step={1} value={form.agent.compactionThreshold} onChange={(e) => setAgent({ compactionThreshold: Number(e.target.value) })} />
                    <div className="muted" style={{ fontSize: 10, marginTop: 3 }}>{tr("占模型上下文窗口的百分比：到这条线触发压缩，压到它的 78% 才停手，留出这段差才不会每一步都压一遍。")}</div>
                  </div>
                  <div className="field">
                    <label>{tr("单回合 token 预算")}</label>
                    <input
                      className="input"
                      type="number"
                      min={0}
                      step={1000}
                      value={form.agent.turnTokenBudget ?? 0}
                      onChange={(e) => setAgent({ turnTokenBudget: Math.max(0, Math.floor(Number(e.target.value) || 0)) })}
                      data-testid="settings-turn-budget"
                    />
                    <div className="muted" style={{ fontSize: 10, marginTop: 3 }}>{tr("输入+输出合计。超限后 Agent 在下一次工具调用前暂停询问；0 = 不限。")}</div>
                  </div>
                  <div className="field">
                    <label>{tr("单会话 token 预算")}</label>
                    <input
                      className="input"
                      type="number"
                      min={0}
                      step={1000}
                      value={form.agent.sessionTokenBudget ?? 0}
                      onChange={(e) => setAgent({ sessionTokenBudget: Math.max(0, Math.floor(Number(e.target.value) || 0)) })}
                      data-testid="settings-session-budget"
                    />
                    <div className="muted" style={{ fontSize: 10, marginTop: 3 }}>{tr("整个会话累计。超限后每回合开头会先问一次；0 = 不限。")}</div>
                  </div>
                </div>
                <label className="checkbox">
                  <input type="checkbox" checked={form.agent.autoMemory} onChange={(e) => setAgent({ autoMemory: e.target.checked })} />
                  {t('autoMemory')}{tr("（自动沉淀事实、偏好与会话摘要） ")}</label>
                <label className="checkbox">
                  <input
                    type="checkbox"
                    checked={form.agent.followUpSuggestions}
                    onChange={(e) => setAgent({ followUpSuggestions: e.target.checked })}
                    data-testid="settings-followups"
                  />
                  {tr(" 追问建议（每轮结束后按涉及的表推荐下一步问题，本地生成、不消耗 token） ")}</label>
                <label className="checkbox">
                  <input type="checkbox" checked={form.agent.snapshotBeforeWrite} onChange={(e) => setAgent({ snapshotBeforeWrite: e.target.checked })} />
                  {t('snapshotBeforeWrite')}{tr("（破坏性操作前自动 SQL dump） ")}</label>
                <label className="checkbox">
                  <input
                    type="checkbox"
                    checked={form.agent.showCost !== false}
                    onChange={(e) => setAgent({ showCost: e.target.checked })}
                    data-testid="settings-show-cost"
                  />
                  {tr("显示成本估算（按模型档案里的单价，仅当填了单价才显示；不上传任何内容，只统计 token 数量） ")}</label>
                {/* docs/33 G3：只读并发默认关，多连接探查时才值得开 */}
                <label className="checkbox">
                  <input
                    type="checkbox"
                    checked={form.agent.parallelReads === true}
                    onChange={(e) => setAgent({ parallelReads: e.target.checked })}
                    data-testid="settings-parallel-reads"
                  />
                  {tr("只读查询并发（同一步的多个只读调用跨连接并行；同一连接、含写操作或已开事务时自动退回串行） ")}</label>
                {/* docs/33 G4：预演默认开启，关掉只影响审批单的详略，不影响执行 */}
                <label className="checkbox">
                  <input
                    type="checkbox"
                    checked={form.agent.approvalPreview !== false}
                    onChange={(e) => setAgent({ approvalPreview: e.target.checked })}
                    data-testid="settings-approval-preview"
                  />
                  {tr("写操作预演（审批前显示结构 diff、受影响行数与样例行；超过 20 万行只给数量不采样） ")}</label>
                <p className="desc">{tr("权限策略：只读 → 拒绝写；询问 → 写/DDL 需确认；自动 → 仅破坏性需确认；全自动 → 全部放行。生产环境的收紧独立于模式选择：缺省环境策略下，生产库的写与破坏性操作即使「全自动」也会确认——被这一档放松的是结构变更。所有调用写入审计。")}</p>
                <div className="settings-section" style={{ marginTop: 12 }}>
                  <h4>{tr("按环境审批策略")}</h4>
                  <p className="desc">{tr("策略只做收窄：只读连接与「拒绝」结局不会被放宽。企业管理连接时可在连接里标记环境（开发 / 预发 / 生产）。")}</p>
                  <div className="form-grid">
                    <div className="field">
                      <label>{tr("开发（dev）")}</label>
                      <div className="check-stack">
                        <label className="checkbox">
                          <input
                            type="checkbox"
                            checked={form.agent.environmentPolicy?.dev.autoApproveDdl ?? true}
                            onChange={(e) => setAgent({ environmentPolicy: { ...DEFAULT_ENVIRONMENT_POLICY, ...form.agent.environmentPolicy, dev: { ...(form.agent.environmentPolicy?.dev ?? DEFAULT_ENVIRONMENT_POLICY.dev), autoApproveDdl: e.target.checked } } })}
                            data-testid="settings-policy-dev-ddl"
                          />
                          {tr("CREATE/ALTER/INDEX 自动放行")}
                        </label>
                        <label className="checkbox">
                          <input
                            type="checkbox"
                            checked={form.agent.environmentPolicy?.dev.askForDelete ?? true}
                            onChange={(e) => setAgent({ environmentPolicy: { ...DEFAULT_ENVIRONMENT_POLICY, ...form.agent.environmentPolicy, dev: { ...(form.agent.environmentPolicy?.dev ?? DEFAULT_ENVIRONMENT_POLICY.dev), askForDelete: e.target.checked } } })}
                            data-testid="settings-policy-dev-delete"
                          />
                          {tr("DELETE/TRUNCATE 询问")}
                        </label>
                      </div>
                    </div>
                    <div className="field">
                      <label>{tr("预发（staging）")}</label>
                      <div className="check-stack">
                        <label className="checkbox">
                          <input
                            type="checkbox"
                            checked={form.agent.environmentPolicy?.staging.askAllWrites ?? true}
                            onChange={(e) => setAgent({ environmentPolicy: { ...DEFAULT_ENVIRONMENT_POLICY, ...form.agent.environmentPolicy, staging: { ...(form.agent.environmentPolicy?.staging ?? DEFAULT_ENVIRONMENT_POLICY.staging), askAllWrites: e.target.checked } } })}
                            data-testid="settings-policy-staging-ask"
                          />
                          {tr("写操作询问")}
                        </label>
                        <label className="checkbox">
                          <input
                            type="checkbox"
                            checked={form.agent.environmentPolicy?.staging.destructiveRequiresConfirm ?? true}
                            onChange={(e) => setAgent({ environmentPolicy: { ...DEFAULT_ENVIRONMENT_POLICY, ...form.agent.environmentPolicy, staging: { ...(form.agent.environmentPolicy?.staging ?? DEFAULT_ENVIRONMENT_POLICY.staging), destructiveRequiresConfirm: e.target.checked } } })}
                            data-testid="settings-policy-staging-destructive"
                          />
                          {tr("破坏性操作必须确认")}
                        </label>
                      </div>
                    </div>
                    <div className="field">
                      <label>{tr("生产（prod）")}</label>
                      <div className="check-stack">
                        <label className="checkbox">
                          <input
                            type="checkbox"
                            checked={form.agent.environmentPolicy?.prod.askAllWrites ?? true}
                            onChange={(e) => setAgent({ environmentPolicy: { ...DEFAULT_ENVIRONMENT_POLICY, ...form.agent.environmentPolicy, prod: { ...(form.agent.environmentPolicy?.prod ?? DEFAULT_ENVIRONMENT_POLICY.prod), askAllWrites: e.target.checked } } })}
                            data-testid="settings-policy-prod-ask"
                          />
                          {tr("所有写操作询问")}
                        </label>
                        <label className="checkbox">
                          <input
                            type="checkbox"
                            checked={form.agent.environmentPolicy?.prod.destructiveRequiresConfirm ?? true}
                            onChange={(e) => setAgent({ environmentPolicy: { ...DEFAULT_ENVIRONMENT_POLICY, ...form.agent.environmentPolicy, prod: { ...(form.agent.environmentPolicy?.prod ?? DEFAULT_ENVIRONMENT_POLICY.prod), destructiveRequiresConfirm: e.target.checked } } })}
                            data-testid="settings-policy-prod-destructive"
                          />
                          {tr("破坏性操作必须确认（先备份）")}
                        </label>
                      </div>
                    </div>
                  </div>
                </div>
              </div>
                <div className="settings-section settings-section-wide">
                  <h3>{tr("自定义命令")}</h3>
                  <p className="desc">{tr("用 /命令名 触发一段你写好的指令。命令只能收窄：限定这次能用哪些工具分组、把权限压得更严，不能放宽权限、不能加工具。")}</p>
                  <CommandsSection commands={form.commands ?? []} onChange={(commands) => setForm((prev) => ({ ...prev, commands }))} />
                </div>
                <div className="settings-section settings-section-wide">
                  <h3>{tr("向量检索（Embedding）")}</h3>
                  <p className="desc">{tr("pgvector / Qdrant / Milvus 的文本检索需要 Embedding 服务；也可以直接传入向量。")}</p>
                  <div className="form-grid">
                    <div className="field">
                      <label>Provider</label>
                      <Select className="select" value={form.embedding.provider} onChange={(e) => setEmbedding({ provider: e.target.value as AppSettings['embedding']['provider'] })} data-testid="settings-embedding-provider">
                        <Option value="none">{tr("未配置")}</Option>
                        <Option value="openai">{tr("OpenAI 兼容 /embeddings")}</Option>
                        <Option value="ollama">Ollama /api/embeddings</Option>
                      </Select>
                    </div>
                    <div className="field">
                      <label>Model</label>
                      <input className="input" value={form.embedding.model} onChange={(e) => setEmbedding({ model: e.target.value })} placeholder="text-embedding-3-small" disabled={form.embedding.provider === 'none'} />
                    </div>
                    <div className="field full">
                      <label>Base URL</label>
                      <input
                        className="input mono"
                        value={form.embedding.baseUrl}
                        onChange={(e) => setEmbedding({ baseUrl: e.target.value })}
                        placeholder="https://api.openai.com/v1"
                        disabled={form.embedding.provider === 'none'}
                      />
                    </div>
                    <div className="field full">
                      <label>API Key {form.embedding.hasApiKey ? <span className="badge read">{tr("已配置")}</span> : null}</label>
                      <SecretInput
                        className="input mono"
                        value={form.embedding.apiKey ?? ''}
                        onChange={(e) => setEmbedding({ apiKey: e.target.value })}
                        placeholder={form.embedding.hasApiKey ? tr("已保存，留空保持不变") : form.embedding.provider === 'ollama' ? tr("本地 Ollama 可留空") : 'sk-...'}
                        disabled={form.embedding.provider === 'none'}
                        name="aidb-embedding-api-key"
                      />
                    </div>
                  </div>
                </div>
              </>
            ) : null}

            {tab === 'skills' ? (
              <div className="settings-embed-column">
                <div className="settings-feature-bar">
                  <label className="row gap-6" style={{ alignItems: 'center', fontSize: 11 }}>
                    <input
                      type="checkbox"
                      checked={settings.features.skills}
                      onChange={(e) => void saveSettings({ features: { ...settings.features, skills: e.target.checked } })}
                    />
                    <span>
                      {tr(" 允许 Agent 自动调用技能 ")}<span className="muted" style={{ display: 'block', fontSize: 10 }}>{tr("关闭后仍可在本页手动运行；Agent 看不到技能索引和 skill_* 工具。")}</span>
                    </span>
                  </label>
                  <label className="row gap-6" style={{ alignItems: 'center', fontSize: 11 }}>
                    <input
                      type="checkbox"
                      checked={settings.features.reportDeck}
                      onChange={(e) => void saveSettings({ features: { ...settings.features, reportDeck: e.target.checked } })}
                    />
                    {tr(" 启用 AI PPT（报告 → 原生 PPTX，需 PPT Master） ")}</label>
                </div>
                <div className="settings-embed"><SkillsTool /></div>
              </div>
            ) : null}
            {tab === 'mcp' ? (
              <div className="settings-embed-column">
                <div className="settings-feature-bar">
                  <label className="row gap-6" style={{ alignItems: 'center', fontSize: 11 }}>
                    <input
                      type="checkbox"
                      checked={settings.features.mcp}
                      onChange={(e) => void saveSettings({ features: { ...settings.features, mcp: e.target.checked } })}
                    />
                    {tr(" 允许 Agent 调用已配置的 MCP Server ")}</label>
                </div>
                <div className="settings-embed"><McpTool /></div>
              </div>
            ) : null}
            {tab === 'capabilities' ? <div className="settings-embed"><CapabilitiesTool /></div> : null}
            {tab === 'notify' ? <div className="settings-embed"><NotificationsTool /></div> : null}
            {tab === 'search' ? <div className="settings-embed"><WebSearchTool /></div> : null}

            {tab === 'bridge' ? (
              <div className="settings-section">
                <h3>{t('bridge')}</h3>
                <div className="setting-card">
                  <div className="row">
                    <Network size={14} style={{ color: 'var(--accent)' }} />
                    <span className="mono" style={{ fontSize: 11.5 }}>{location.origin}</span>
                    <div className="spacer" />
                    {!desktopBridge?.bridgeLan ? <span className="badge read">{tr("本地")}</span> : null}
                  </div>
                  <p className="hint" style={{ marginTop: 8 }}>
                    {tr(" Bridge 承载数据库驱动、Agent 运行时与元数据。桌面端内置；移动端通过配对访问，会话与记忆跨端同步。 ")}</p>
                </div>
                <BridgeAccessCard />
                <CustomServerAddressCard />
                <div className="setting-card">
                  <div className="row">
                    <KeyRound size={14} />
                    <strong style={{ fontSize: 12 }}>{t('pairing')}</strong>
                    <div className="spacer" />
                    <button className="btn small" onClick={() => void startPairing()}>
                      <RefreshCw size={11} /> {t('startPairing')}
                    </button>
                  </div>
                  {pairing ? (
                    <div className="pair-panel">
                      {pairingQr ? <img className="pair-qr" data-testid="pairing-qr" src={pairingQr} alt={tr("移动端配对二维码")} /> : null}
                      <div className="pair-info">
                        <div className="row">
                          <span className="mono" style={{ fontSize: 26, letterSpacing: 8, color: 'var(--agent)' }}>{pairing.code}</span>
                          <span className={mobileSecondsLeft > 0 ? 'badge write' : 'badge destructive'} data-testid="mobile-pair-countdown">
                            {mobileSecondsLeft > 0 ? tr("剩余 {0} 秒", { 0: mobileSecondsLeft }) : tr("配对码已过期")}
                          </span>
                          <div className="spacer" />
                          <button className="icon-btn" title={tr("复制配对码")} onClick={() => void navigator.clipboard.writeText(pairing.code)}>
                            <ShieldCheck size={14} />
                          </button>
                        </div>
                        <p className="hint">{tr("手机打开「扫码配对」扫描左侧二维码；也可填写 Bridge 地址：")}{pairing.url ?? `${pairing.host}:${pairing.port}`}{tr("，再输入上方配对码。远程访问请置于 TLS 反向代理之后（可用 AIDB_PUBLIC_URL 固定二维码地址）。")}</p>
                        <button
                          className="link-btn"
                          onClick={() => {
                            const target = pairing.url ?? `http://${pairing.host}:${pairing.port}`;
                            void navigator.clipboard.writeText(`aidb://pair?url=${encodeURIComponent(target)}&code=${pairing.code}`);
                          }}
                        >
                          {tr(" 复制 App 深链（aidb://pair） ")}</button>
                        {/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])([:/]|$)/.test(pairing.url ?? '') ? (
                          <p className="hint" style={{ color: 'var(--warning)' }}>{desktopBridge?.bridgeLan ? tr("当前是回环地址，手机无法访问：打开上方「局域网访问」后重新生成二维码；或通过 AIDB_PUBLIC_URL / 反向代理打开桌面端。") : tr("当前是回环地址，手机无法访问；请改用局域网地址，或通过 AIDB_PUBLIC_URL / 反向代理打开桌面端后再生成二维码。")}</p>
                        ) : null}
                      </div>
                    </div>
                  ) : (
                    <p className="hint" style={{ marginTop: 8 }}>{t('pairHint')}</p>
                  )}
                </div>
                <div className="setting-card">
                  <div className="row">
                    <KeyRound size={14} />
                    <strong style={{ fontSize: 12 }}>{tr("本机 MCP 客户端")}</strong>
                    <div className="spacer" />
                    <button
                      className="btn small"
                      data-testid="mcp-enable-local"
                      onClick={async () => {
                        const result = await desktopBridge?.mcp?.enableLocal({ allowWrite: mcpAllowWrite });
                        if (result?.ok) {
                          setMcpConfigJson(result.configJson);
                          await loadDevices();
                        } else {
                          notify('error', t('error'), result?.code === 'MCP_BRIDGE_NOT_READY' ? tr("Bridge 尚未就绪，请确认应用已启动本机网关后再试。") : result?.code ?? tr("启用本机 MCP 失败"));
                        }
                      }}
                    >
                      <RefreshCw size={11} /> {tr("启用本机 MCP")}
                    </button>
                  </div>
                  <label className="row" style={{ marginTop: 6, gap: 8, cursor: 'pointer' }} data-testid="mcp-allow-write-toggle">
                    <input type="checkbox" checked={mcpAllowWrite} onChange={(e) => setMcpAllowWrite(e.target.checked)} />
                    <span style={{ fontSize: 12 }}>{tr("允许写操作（受控：非破坏性且仅限开发/预发连接）")}</span>
                  </label>
                  {mcpConfigJson ? (
                    <div className="pair-panel">
                      <p className="hint">{tr("把下面这段加入 MCP 客户端的 mcpServers；客户端读取数据时 AiDB Studio 需保持运行。")}</p>
                      <pre className="mono" style={{ whiteSpace: 'pre-wrap', fontSize: 12 }} data-testid="mcp-config-json">{mcpConfigJson}</pre>
                      <div className="row" style={{ gap: 8, marginTop: 6 }}>
                        <button className="btn small" onClick={() => void navigator.clipboard.writeText(mcpConfigJson)}>{tr("复制配置")}</button>
                        <button className="btn small" onClick={() => void navigator.clipboard.writeText(tr("请把 AiDB 添加为本机的 MCP 服务器（名称 aidb，传输方式 stdio，命令与参数见上次复制的配置），写入当前 AI 客户端的 MCP 配置并说明如何重载生效。"))}>{tr("复制指令")}</button>
                        <div className="spacer" />
                        <button
                          className="btn small"
                          onClick={async () => {
                            const result = await desktopBridge?.mcp?.disableLocal();
                            if (!result?.ok) {
                              // 不静默清空配置：设备与本机凭据还在生效，客户端仍取得到数据。
                              notify('error', t('error'), result?.code === 'MCP_BRIDGE_NOT_READY'
                                ? tr("吊销失败：Bridge 尚未就绪，MCP 设备仍在生效。请稍候重试，或在 设置 → 设备 吊销。")
                                : tr("吊销失败：MCP 设备仍在生效。请稍候重试，或在 设置 → 设备 吊销。"));
                              return;
                            }
                            setMcpConfigJson('');
                            await loadDevices();
                          }}
                        >
                          {tr("吊销")}
                        </button>
                      </div>
                    </div>
                  ) : (
                    <p className="hint" style={{ marginTop: 8 }}>{tr("点「启用本机 MCP」生成本机凭据，再复制配置到 Claude Code / Cursor / Cline 等客户端。验证码只用于手机远程连接。")}</p>
                  )}
                </div>
                <div className="setting-card">
                  <div className="row">
                    <Terminal size={14} />
                    <strong style={{ fontSize: 12 }}>{t('cliPairing')}</strong>
                    <div className="spacer" />
                    <button className="btn small" onClick={() => void startCliPairing()}>
                      <RefreshCw size={11} /> {t('startCliPairing')}
                    </button>
                  </div>
                  {cliPairing ? (
                    <div className="pair-panel">
                      <div className="pair-info">
                        <div className="row">
                          <span className="mono" style={{ fontSize: 26, letterSpacing: 8, color: 'var(--agent)' }}>{cliPairing.code}</span>
                          <span className={cliSecondsLeft > 0 ? 'badge write' : 'badge destructive'} data-testid="cli-pair-countdown">
                            {cliSecondsLeft > 0 ? tr("剩余 {0} 秒", { 0: cliSecondsLeft }) : tr("配对码已过期")}
                          </span>
                          <div className="spacer" />
                          <button className="icon-btn" title={tr("复制配对码")} onClick={() => void navigator.clipboard.writeText(cliPairing.code)}>
                            <ShieldCheck size={14} />
                          </button>
                        </div>
                        <p className="hint">{t('cliPairHint')}</p>
                        <p className="hint">{tr("Bridge 地址：")}{cliPairing.url ?? `${cliPairing.host}:${cliPairing.port}`}</p>
                      </div>
                    </div>
                  ) : (
                    <p className="hint" style={{ marginTop: 8 }}>{t('cliPairHint')}</p>
                  )}
                </div>
                <div>
                  <h3 style={{ marginBottom: 8 }}>{t('devices')}</h3>
                  {devices.length ? (
                    devices.map((device) => (
                      <div key={device.id} className="setting-card row" style={{ marginBottom: 6 }}>
                        <span className="badge">{device.platform}</span>
                        {device.scope === 'mcp:readonly' && <span className="badge">{tr("只读 MCP")}</span>}
                        {device.scope === 'cli:readonly' && <span className="badge">{tr("只读 CLI")}</span>}
                        <div style={{ flex: 1 }}>
                          <div style={{ fontSize: 12 }}>{device.name}</div>
                          <div className="muted" style={{ fontSize: 10 }}>{tr("配对于 ")}{formatRelative(device.pairedAt)}</div>
                        </div>
                        {device.revoked ? <span className="badge destructive">{tr("已吊销")}</span> : <button className="btn small danger" onClick={() => void revokeDevice(device.id)}>{t('revoke')}</button>}
                      </div>
                    ))
                  ) : (
                    <p className="hint">{t('noDevices')}</p>
                  )}
                </div>
              </div>
            ) : null}

            {tab === 'data' ? (
              <div className="settings-section">
                <h3>{t('dataSettings')} & {t('audit')}</h3>
                <WorkspaceTool />
                <ConnectionImportCard />
                <div className="row gap-8">
                  <button className="btn small" onClick={() => void downloadAudit()}>
                    <Download size={12} /> {tr(" 导出审计 CSV ")}</button>
                  <button
                    className="btn small danger"
                    onClick={async () => {
                      if (!(await askConfirm({ message: tr("清空全部查询历史？"), detail: tr("历史与审计列表会被清空，无法撤销。"), danger: true, confirmLabel: tr("清空") }))) return;
                      await api.clearHistory();
                      notify('success', tr("查询历史已清空"));
                    }}
                  >
                    <Trash2 size={12} /> {tr(" 清空历史 ")}</button>
                </div>
                {dataLoading ? <div className="loading-inline"><span className="spinner" /> {t('loading')}</div> : null}
                {audit.length ? (
                  <div className="panel">
                    <div className="panel-head">{tr("最近审计 ")}<span className="badge">{audit.length}</span></div>
                    <div style={{ maxHeight: 260, overflow: 'auto' }}>
                      {audit.map((entry) => (
                        <div key={entry.id} style={{ padding: '7px 10px', borderBottom: '1px solid var(--border-subtle)' }}>
                          <div className="row" style={{ fontSize: 11 }}>
                            <span className={`badge ${entry.actor === 'agent' ? 'agent' : ''}`}>{entry.actor}</span>
                            {entry.tool ? <span className="mono">{entry.tool}</span> : null}
                            <RiskBadge risk={entry.risk} />
                            <span className={`badge ${entry.status === 'ok' ? 'read' : entry.status === 'flagged' ? 'flagged' : 'destructive'}`}>{entry.status}</span>
                            <div className="spacer" />
                            <span className="muted">{formatRelative(entry.createdAt)}</span>
                          </div>
                          {entry.status === 'flagged' && Array.isArray(entry.meta?.labels) ? (
                            <div className="muted" style={{ fontSize: 10, marginTop: 3 }}>
                              {tr("可疑内容")}: {(entry.meta.labels as string[]).join(' / ')}
                            </div>
                          ) : null}
                          {entry.sql ? <div className="mono muted" style={{ fontSize: 10, marginTop: 3, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{entry.sql}</div> : null}
                        </div>
                      ))}
                    </div>
                  </div>
                ) : null}
                <h3 style={{ marginTop: 8 }}>{tr("备份")}</h3>
                {backups.length ? (
                  backups.slice(0, 8).map((backup) => (
                    <div key={backup.id} className="setting-card" style={{ marginBottom: 6 }}>
                      <div className="row">
                        <span className="badge read">{backup.format.toUpperCase()}</span>
                        <span className="mono" style={{ fontSize: 10.5, flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{backup.path}</span>
                        <span className="muted" style={{ fontSize: 10 }}>{formatBytes(backup.bytes)}</span>
                        <button
                          className="btn ghost small"
                          onClick={async () => {
                            if (!(await askConfirm({ message: tr("从备份恢复会执行备份里的 SQL。"), detail: tr("现有结构/数据可能被覆盖：\n{0}", [backup.path]), danger: true, confirmLabel: tr("恢复") }))) return;
                            try {
                              await api.restoreBackup(backup.id);
                              notify('success', tr("备份已恢复"), backup.path);
                            } catch (err: any) {
                              notify('error', tr("恢复失败"), err?.message);
                            }
                          }}
                        >
                          {tr(" 恢复 ")}</button>
                      </div>
                      <div className="muted" style={{ fontSize: 10, marginTop: 3 }}>{formatRelative(backup.createdAt)}{backup.label ? ` · ${backup.label}` : ''}</div>
                    </div>
                  ))
                ) : (
                  <p className="hint">{tr("还没有备份。可在命令面板执行“备份当前数据库”，或让 Agent 备份。")}</p>
                )}
              </div>
            ) : null}

            {tab === 'about' ? (
              <div className="settings-section">
                <h3>AiDB Studio</h3>
                <div className="setting-card">
                  <div className="row">
                    <img className="brand-mark" src="/logo-mark.svg" alt="" style={{ width: 34, height: 34 }} />
                    <div>
                      <div style={{ fontWeight: 650 }}>AiDB Studio v{__APP_VERSION__}</div>
                      <div className="muted" style={{ fontSize: 11 }}>AI-native, cross-platform database studio</div>
                      {Number(__APP_VERSION__.split('.')[1]) >= 5 ? (
                        <span className="badge" style={{ marginTop: 4 }}>Beta</span>
                      ) : null}
                    </div>
                  </div>
                </div>
                <UpdateCard />
                <TelemetryCard />
                <div className="settings-section" data-testid="settings-onboarding">
                  <h3>{tr(" 首次使用引导 ")}</h3>
                  <p className="desc">{tr(" 三步跑通：连接 → 提问 → 存产物。可随时重放；关闭后不再自动出现。 ")}</p>
                  <button className="btn small" onClick={() => { useApp.getState().replayOnboarding(); setOpen(false); }} data-testid="onboarding-replay">
                    {tr(" 重放引导 ")}
                  </button>
                </div>
                <InstallGuide />
                <p className="desc">
                  {tr(" 五端覆盖：Windows / macOS / Linux（Electron）与 Android / iOS（Expo React Native）。Agent 运行时、数据库驱动与元数据位于 Bridge； 桌面与移动端共享同一协议、会话与四层记忆。 ")}</p>
                <div className="row gap-6" style={{ flexWrap: 'wrap' }}>
                  <span className="badge">Electron</span>
                  <span className="badge">React</span>
                  <span className="badge">CodeMirror 6</span>
                  <span className="badge">node:sqlite</span>
                  <span className="badge">Expo</span>
                  <span className="badge agent">41 engines</span>
                  <span className="badge agent">4-layer memory</span>
                </div>
                <p className="hint">{tr("设计文档位于仓库 docs/（产品、架构、功能、UI/UX、Agent、数据模型、验证报告）。License: MIT。")}</p>
              </div>
            ) : null}
          </div>
        </div>
        <div className="modal-foot">
          <button className="btn" onClick={() => setOpen(false)}>{t('close')}</button>
          <div className="spacer" />
          {savable ? (
            <button className="btn primary" onClick={() => void save()} data-testid="settings-save">
              {t('save')}
            </button>
          ) : null}
        </div>
      </div>
    </div>
  );
}

/**
 * Bridge 监听范围：默认只绑回环，手机连不上。打开局域网等于把 Bridge 暴露给同网段，
 * 所以开关放在桌面端而不是 Bridge 界面里——绑定地址是 spawn 时定死的，改它必须由
 * 主进程重启 Bridge（见 electron/bridge-lan.cjs）。env 给了 AIDB_HOST 时界面只读。
 */
function BridgeAccessCard() {
  const notify = useApp((s) => s.notify);
  const pairing = useApp((s) => s.pairing);
  const startPairing = useApp((s) => s.startPairing);
  const bridgeLan = desktopBridge?.bridgeLan;
  const [info, setInfo] = useState<BridgeLanInfo | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    void bridgeLan?.get().then(setInfo);
  }, [bridgeLan]);

  if (!bridgeLan) return null;

  // 状态取主进程报的实际监听情况：换绑定期间 Bridge 还没在新地址上监听，不能提前宣称已开放。
  const lan = info?.host === '0.0.0.0' || info?.host === '::';
  const pending = info !== null && info.up === false;
  const port = info?.port ?? null;
  const urls = (info?.addresses ?? []).map((ip) => `http://${ip}:${port}`);

  const toggle = async (next: BridgeBindMode) => {
    if (next === 'lan') {
      const ok = await askConfirm({
        message: tr("开放局域网访问？"),
        detail: tr("Bridge 将监听本机所有网卡（0.0.0.0），同网段的设备都能访问它。访问仍需配对码换取的设备令牌，但暴露面确实变大了；请仅在可信网络下开启。切换会重启 Bridge，正在执行的 Agent 回合会中断。"),
        confirmLabel: tr("开放局域网"),
      });
      if (!ok) return;
    }
    setBusy(true);
    // 主进程要停旧 Bridge、按新地址重拉并等健康，期间界面先显示「重启中」，别停留在旧徽标上。
    setInfo((prev) => (prev ? { ...prev, up: false, host: null, addresses: [] } : prev));
    const result = await bridgeLan.set(next);
    setBusy(false);
    if (!result.ok) {
      setInfo(await bridgeLan.get());
      notify('error', tr("切换失败"), result.code === 'BRIDGE_LAN_RESTART_FAILED' ? tr("Bridge 未能按新地址重启，已回到原来的监听范围。") : String(result.code ?? ''));
      return;
    }
    setInfo((prev) => (prev ? { ...prev, ...result } : result));
    // 旧配对码里写的是旧地址，换绑定后要重新出一张二维码。
    if (pairing) void startPairing();
  };

  return (
    <div className="setting-card" data-testid="bridge-lan-card">
      <div className="row">
        <strong style={{ fontSize: 12 }}>{tr("局域网访问")}</strong>
        <div className="spacer" />
        <span className={lan ? 'badge write' : 'badge read'}>{pending ? tr("Bridge 重启中…") : lan ? tr("已开放局域网") : tr("仅本机")}</span>
        {info?.managed === false ? (
          <span className="badge read">{tr("由 AIDB_HOST 指定")}</span>
        ) : (
          <button
            className="btn small"
            data-testid="bridge-lan-toggle"
            disabled={busy || !info || pending}
            onClick={() => void toggle(lan ? 'loopback' : 'lan')}
          >
            {busy ? <Loader2 size={11} className="spin" /> : <RefreshCw size={11} />} {lan ? tr("仅本机") : tr("开放局域网")}
          </button>
        )}
      </div>
      {pending ? (
        <p className="hint" style={{ marginTop: 8 }}>{tr("Bridge 正在按新的监听范围重启，稍候即可用手机连接。")}</p>
      ) : lan ? (
        <>
          {urls.length ? (
            <div style={{ marginTop: 8, display: 'flex', flexDirection: 'column', gap: 4 }}>
              {urls.map((url) => (
                <div key={url} className="row gap-6">
                  <span className="mono" style={{ fontSize: 11.5 }}>{url}</span>
                  <button className="icon-btn" title={tr("复制地址")} onClick={() => void navigator.clipboard.writeText(url)}>
                    <ShieldCheck size={13} />
                  </button>
                </div>
              ))}
            </div>
          ) : (
            <p className="hint" style={{ color: 'var(--warning)' }}>{tr("本机没有检测到局域网 IPv4 地址：Bridge 已在所有网卡监听，但界面无法给出可分享地址。")}</p>
          )}
          <p className="hint" style={{ marginTop: 6 }}>{tr("手机与本机连同一个网络，在「扫码配对」里填上面任意一个地址；移动端「发现附近」现在也能自动找到本机（局域网发现只在非回环绑定时广播）。")}</p>
          {info?.addressFallback ? (
            <p className="hint" style={{ color: 'var(--warning)' }}>{tr("只检测到虚拟网卡地址（WSL / Hyper-V / VPN 等），手机通常连不上；请接入真实局域网，或在「自定义服务器地址」里填写域名/反代地址。")}</p>
          ) : null}
        </>
      ) : (
        <p className="hint" style={{ marginTop: 8 }}>{tr("当前只监听 127.0.0.1，手机与同网段设备都连不上。开放局域网后 Bridge 会监听 0.0.0.0 并给出可用地址；切换需要重启 Bridge。")}</p>
      )}
      {info?.managed === false ? (
        <p className="hint">{tr("监听地址由环境变量 AIDB_HOST 指定（当前 {0}），此处不可修改。", { 0: info.host ?? '' })}</p>
      ) : null}
      <BridgePortRow info={info} onSaved={setInfo} />
    </div>
  );
}

/**
 * 固定端口：Bridge 默认就监听固定端口（28787），端口每次随机会让手机配对地址和
 * 反代上游每次开机都变。这里只写配置——应用页面本身由 Bridge 提供，换端口等于换掉
 * 当前窗口的 origin，所以统一「重启应用后生效」，不做原地换端口。
 */
function BridgePortRow({ info, onSaved }: { info: BridgeLanInfo | null; onSaved: (next: BridgeLanInfo) => void }) {
  const notify = useApp((s) => s.notify);
  const setPort = desktopBridge?.bridgeLan?.setPort;
  const [draft, setDraft] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const envPort = info?.envPort ?? null;
  // AIDB_PORT 表过态就只读，含 AIDB_PORT=0（随机端口）——此时 envPort 为 null 但端口仍由 env 定。
  const envManaged = Boolean(info?.envPortManaged);
  const defaultPort = info?.defaultPort ?? null;
  const settingsPort = info?.settingsPort ?? null;
  // 展示与预填都用「下次启动会用的端口」：env > 设置 > 默认。
  const configured = envPort ?? settingsPort ?? defaultPort;
  const effective = info?.port ?? null;

  useEffect(() => {
    if (configured !== null) setDraft(String(configured));
  }, [configured]);

  if (!setPort) return null;

  const apply = async (value: number | null) => {
    if (saving) return;
    if (value !== null && (!Number.isInteger(value) || value < 1024 || value > 65535)) {
      setError(tr("端口需在 1024–65535 之间"));
      return;
    }
    setSaving(true);
    setError('');
    try {
      const result = await setPort(value);
      if (!result.ok) {
        setError(result.code === 'BRIDGE_PORT_MANAGED_BY_ENV' ? tr("端口由环境变量 AIDB_PORT 指定，此处不可修改。") : String(result.code ?? ''));
        return;
      }
      onSaved({ ...(info ?? {}), ...result });
      notify('success', value === null ? tr("已恢复默认端口") : tr("已保存端口 {0}", { 0: String(value) }));
    } catch {
      setError(tr("保存失败"));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div style={{ marginTop: 10 }} data-testid="bridge-port-row">
      <div className="row gap-6">
        <strong style={{ fontSize: 12 }}>{tr("固定端口")}</strong>
        <div className="spacer" />
        {effective !== null && effective !== configured ? <span className="badge write">{tr("当前 {0}", { 0: String(effective) })}</span> : null}
      </div>
      <div className="row" style={{ gap: 6, marginTop: 6 }}>
        <input
          className="mono"
          style={{ width: 110, fontSize: 11.5, padding: '5px 8px', background: 'var(--bg-app)', border: '1px solid var(--border-subtle)', borderRadius: 6, color: 'inherit' }}
          value={draft}
          inputMode="numeric"
          spellCheck={false}
          disabled={envManaged}
          onChange={(e) => { setDraft(e.target.value.replace(/[^0-9]/g, '')); setError(''); }}
          data-testid="bridge-port-input"
        />
        <button
          className="btn small primary"
          disabled={saving || envManaged || draft === String(configured ?? '')}
          onClick={() => void apply(Number(draft))}
          data-testid="bridge-port-save"
        >
          {saving ? <Loader2 size={11} className="spin" /> : null} {tr("保存")}
        </button>
        {!envManaged && settingsPort !== null ? (
          <button className="btn small" disabled={saving} onClick={() => void apply(null)} data-testid="bridge-port-reset">
            {tr("恢复默认")}
          </button>
        ) : null}
      </div>
      {envManaged ? (
        <p className="hint" style={{ marginTop: 6 }}>{tr("端口由环境变量 AIDB_PORT 指定，此处不可修改。")}</p>
      ) : null}
      {info?.portFallback ? (
        <p className="hint" style={{ marginTop: 6, color: 'var(--warning)' }} data-testid="bridge-port-fallback">{tr("已请求固定端口 {0}，但该端口被占用，本次改用 {1}；释放端口后重启应用即可回到固定端口。", { 0: String(info.portFallback.requested), 1: String(info.portFallback.port) })}</p>
      ) : null}
      {error ? <p className="hint" style={{ marginTop: 6, color: 'var(--warning)' }} data-testid="bridge-port-error">{error}</p> : null}
      <p className="hint" style={{ marginTop: 6, color: 'var(--text-muted)' }}>
        {tr("手机配对地址与反向代理上游都依赖这个端口，固定后不必每次开机重扫。改完需重启 AiDB Studio 生效；被其他软件占用时本次会临时改用随机端口并在上方提示。")}
      </p>
    </div>
  );
}

/** 外网访问向导（docs/28 D5）：Tailscale / Cloudflare Tunnel / 手动三条路径，
 * 每条都先连通性测试（只查免鉴权 /api/health），再保存为 AIDB_PUBLIC_URL，最后重启 Bridge 生效。
 */
/**
 * 自定义服务器地址（反代 / 域名映射）：填了就替换配对二维码、aidb:// 深链与界面展示的地址；
 * 留空则自动使用过滤后的局域网地址。AIDB_PUBLIC_URL 环境变量优先级最高（此时只读）。
 * 只做格式校验，不试连：反代链路可能从本机测不通，试连失败不应阻断保存。
 */
function CustomServerAddressCard() {
  const notify = useApp((s) => s.notify);
  const pairing = useApp((s) => s.pairing);
  const startPairing = useApp((s) => s.startPairing);
  const remoteAccess = desktopBridge?.remoteAccess;
  const bridgeRestart = desktopBridge?.bridgeRestart;
  const [info, setInfo] = useState<RemoteAccessInfo | null>(null);
  const [draft, setDraft] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!remoteAccess) return;
    let alive = true;
    void remoteAccess.get().then((next) => {
      if (!alive || !next.ok) return;
      setInfo(next);
      setDraft(next.publicUrl ?? '');
    });
    return () => {
      alive = false;
    };
  }, [remoteAccess]);

  if (!remoteAccess) return null;

  // env 指定（部署方）时不可修改、不可撤销，只展示。
  const envManaged = Boolean(info?.env);
  const saved = info?.publicUrl ?? '';

  const apply = async (value: string) => {
    if (saving) return;
    const trimmed = value.trim();
    if (trimmed) {
      let parsed: URL;
      try {
        parsed = new URL(trimmed);
      } catch {
        setError(tr("地址不合法：请填写完整的 http(s) URL"));
        return;
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        setError(tr("只支持 http/https 地址"));
        return;
      }
      if (trimmed.length > 2048) {
        setError(tr("地址过长"));
        return;
      }
    }
    setSaving(true);
    setError('');
    try {
      const result = await remoteAccess.set(trimmed);
      if (!result.ok) {
        setError(result.message ?? result.code ?? '');
        return;
      }
      notify('success', trimmed ? tr("已保存自定义地址") : tr("已恢复自动地址"));
      // 让新 env 生效：重启 Bridge（端口与令牌沿用，正在跑的 Agent 回合会中断）。
      const restart = await bridgeRestart?.();
      if (restart && !restart.ok) setError(tr("重启 Bridge 失败：{0}", { 0: restart.code ?? '' }));
      const updated = await remoteAccess.get();
      if (updated.ok) {
        setInfo(updated);
        setDraft(updated.publicUrl ?? '');
      }
      // 地址变了，已展示的配对二维码要重新生成。
      if (pairing) void startPairing();
    } catch {
      setError(tr("保存失败"));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="setting-card" data-testid="custom-server-card">
      <div className="row">
        <Globe size={14} style={{ color: 'var(--accent)' }} />
        <strong style={{ fontSize: 12 }}>{tr("自定义服务器地址")}</strong>
        <div className="spacer" />
        {saved ? <span className="badge write">{tr("已生效")}</span> : <span className="badge read">{tr("自动")}</span>}
      </div>
      <p className="hint" style={{ marginTop: 8 }}>
        {tr("给你自己搭建的反向代理 / 域名映射用：填了之后，配对二维码、aidb:// 深链与界面展示的地址都用它（推荐 https）；留空则自动使用本机局域网地址。手机端无需额外配置，扫到 https 地址会自动走 HTTPS + wss。")}
      </p>
      <div className="row" style={{ gap: 6, marginTop: 8 }}>
        <input
          className="mono"
          style={{ flex: 1, fontSize: 11.5, padding: '5px 8px', background: 'var(--bg-app)', border: '1px solid var(--border-subtle)', borderRadius: 6, color: 'inherit' }}
          placeholder="https://www.demo.com"
          value={draft}
          onChange={(e) => { setDraft(e.target.value); setError(''); }}
          disabled={envManaged}
          spellCheck={false}
          data-testid="custom-server-url-input"
        />
        <button className="btn small primary" onClick={() => void apply(draft)} disabled={saving || envManaged} data-testid="custom-server-save-btn">
          {saving ? <Loader2 size={11} className="spin" /> : null} {tr("保存")}
        </button>
        {saved ? (
          <button className="btn small" onClick={() => void apply('')} disabled={saving || envManaged} data-testid="custom-server-clear-btn">
            {tr("恢复自动")}
          </button>
        ) : null}
      </div>
      {envManaged ? (
        <p className="hint" style={{ marginTop: 6 }}>{tr("当前由环境变量 AIDB_PUBLIC_URL 指定（优先级最高），此处只读。")}</p>
      ) : null}
      {error ? <p className="hint" style={{ marginTop: 6, color: 'var(--warning)' }} data-testid="custom-server-error">{error}</p> : null}
      <p className="hint" style={{ marginTop: 6, color: 'var(--text-muted)' }}>
        {tr("安全提示：对外只暴露 Bridge，不要把数据库端口直接映射到公网；默认令牌只读，写权限在「设备」里单独开启。")}
      </p>
    </div>
  );
}

/** 单个模型的能力档案编辑器：上下文窗口、最大输出、输入类型与推理档位映射。 */
function ModelProfileEditor({
  model,
  profile,
  onPatch,
  onClear,
  hideHead = false,
}: {
  model: string;
  profile?: ModelProfile;
  onPatch: (patch: Partial<ModelProfile>) => void;
  onClear: () => void;
  hideHead?: boolean;
}) {
  const inputs = profile?.inputs ?? [];
  const tiers = profile?.reasoningTiers ?? [];
  const levels = [...new Set<string>([...TIER_LEVELS, ...tiers.map((tier) => tier.level)])];

  const toggleInput = (modality: ModelInputModality) => {
    const next = new Set(inputs);
    if (next.has(modality)) next.delete(modality);
    else next.add(modality);
    onPatch({ inputs: [...next] });
  };

  const setTiers = (next: ModelReasoningTier[]) => onPatch({ reasoningTiers: next });

  /** 单价输入：空串是「没填」而不是 0——填 0 是「这个模型不要钱」，两者在界面上必须区分。 */
  const patchPrice = (key: 'inputPer1M' | 'outputPer1M' | 'cacheReadPer1M', raw: string) => {
    const text = raw.trim();
    const next: ModelPricing = { ...(profile?.pricing ?? {}) };
    if (!text) delete next[key];
    else {
      const value = Number(text);
      if (Number.isFinite(value) && value >= 0) next[key] = value;
      else delete next[key];
    }
    onPatch({ pricing: next });
  };

  const toggleTrait = (trait: ModelTrait) => {
    // long_context 由窗口推导，不在这里写：勾了也不生效，还会留下一个永远去不掉的标签
    const next = new Set<ModelTrait>((profile?.traits ?? []).filter((item) => item !== 'long_context'));
    if (next.has(trait)) next.delete(trait);
    else next.add(trait);
    onPatch({ traits: [...next] });
  };

  const longContext = (profile?.contextWindow ?? 0) >= LONG_CONTEXT_MIN_TOKENS;

  /** 标准档位用尽后仍要保证 level 唯一，否则聊天面板的下拉会出现重复 key。 */
  const nextLevel = (taken: Set<string>) => {
    const free = levels.find((level) => !taken.has(level));
    if (free) return free;
    let index = 2;
    while (taken.has(`custom_${index}`)) index += 1;
    return `custom_${index}`;
  };

  return (
    <div className="field full model-profile" data-testid="model-profile">
      {hideHead ? null : (
        <div className="model-profile-head">
          <label>{tr("模型能力")}</label>
          <span className="mono muted">{model}</span>
          <div className="spacer" />
          {profile ? (
            <button className="link-btn" onClick={onClear} data-testid="model-profile-clear">
              {tr(" 清除该模型的档案 ")}</button>
          ) : null}
        </div>
      )}
      <div className="model-profile-grid">
        <div className="field">
          <label>{tr("上下文窗口")}</label>
          <input
            className="input"
            key={`ctx-${model}`}
            defaultValue={formatTokenSize(contextWindowOf(profile))}
            placeholder={formatTokenSize(DEFAULT_CONTEXT_WINDOW)}
            onBlur={(e) => onPatch({ contextWindow: parseTokenSize(e.target.value) })}
            data-testid="model-context-window"
          />
        </div>
        <div className="field">
          <label>{tr("最大输出 token 数")}</label>
          <input
            className="input"
            key={`max-${model}`}
            defaultValue={formatTokenSize(profile?.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS)}
            placeholder={formatTokenSize(DEFAULT_MAX_OUTPUT_TOKENS)}
            onBlur={(e) => onPatch({ maxOutputTokens: parseTokenSize(e.target.value) })}
            data-testid="model-max-output"
          />
        </div>
      </div>
      <div className="field">
        <label>{tr("输入类型")}</label>
        <div className="row gap-6">
          <label className="checkbox">
            <input type="checkbox" checked={inputs.includes('text')} onChange={() => toggleInput('text')} /> {tr(" 文本 ")}</label>
          <label className="checkbox">
            <input type="checkbox" checked={inputs.includes('image')} onChange={() => toggleInput('image')} data-testid="model-input-image" /> {tr(" 图片 ")}</label>
        </div>
        <span className="hint">{tr("勾选「图片」后聊天面板才能贴图；两项都不选按仅文本处理。")}</span>
      </div>
      <div className="field">
        <label>{tr("能力标签")}</label>
        <div className="row gap-6" data-testid="model-traits">
          <label className="checkbox">
            <input type="checkbox" checked={longContext} disabled /> {tr(" 适合长上下文 ")}
            <span className="muted">{tr("（上下文窗口 ≥ 128k 自动标记） ")}</span>
          </label>
          <label className="checkbox">
            <input type="checkbox" checked={(profile?.traits ?? []).includes('fast_qa')} onChange={() => toggleTrait('fast_qa')} data-testid="model-trait-fast" /> {tr(" 适合快速问答 ")}</label>
          <label className="checkbox">
            <input type="checkbox" checked={(profile?.traits ?? []).includes('code')} onChange={() => toggleTrait('code')} data-testid="model-trait-code" /> {tr(" 适合代码 ")}</label>
        </div>
        <span className="hint">{tr("模型选择器会按这些标签提示选型；标签由你声明，程序不猜。")}</span>
      </div>
      <div className="field">
        <label>{tr("单价（每 100 万 token）")}</label>
        <div className="model-profile-grid pricing-grid" data-testid="model-pricing">
          <div className="field">
            <label>{tr("币种")}</label>
            <input
              className="input mono"
              key={`cur-${model}`}
              defaultValue={profile?.pricing?.currency ?? ''}
              placeholder="USD / CNY"
              onBlur={(e) => onPatch({ pricing: { ...(profile?.pricing ?? {}), currency: e.target.value.trim() || undefined } })}
              data-testid="model-pricing-currency"
            />
          </div>
          <div className="field">
            <label>{tr("输入")}</label>
            <input
              className="input mono"
              key={`pin-${model}`}
              type="number"
              min={0}
              step={0.01}
              defaultValue={profile?.pricing?.inputPer1M ?? ''}
              placeholder={tr("未填")}
              onBlur={(e) => patchPrice('inputPer1M', e.target.value)}
              data-testid="model-pricing-input"
            />
          </div>
          <div className="field">
            <label>{tr("输出")}</label>
            <input
              className="input mono"
              key={`pout-${model}`}
              type="number"
              min={0}
              step={0.01}
              defaultValue={profile?.pricing?.outputPer1M ?? ''}
              placeholder={tr("未填")}
              onBlur={(e) => patchPrice('outputPer1M', e.target.value)}
              data-testid="model-pricing-output"
            />
          </div>
          <div className="field">
            <label>{tr("缓存读（可选）")}</label>
            <input
              className="input mono"
              key={`pcache-${model}`}
              type="number"
              min={0}
              step={0.01}
              defaultValue={profile?.pricing?.cacheReadPer1M ?? ''}
              placeholder={tr("未填")}
              onBlur={(e) => patchPrice('cacheReadPer1M', e.target.value)}
              data-testid="model-pricing-cache"
            />
          </div>
        </div>
        <span className="hint">{tr("按服务商当前报价自行填写，程序不抓价目表：页面改版会让抓取到的价格悄悄失真。留空即不显示成本估算，也不会编一个数字。")}</span>
      </div>
      <div className="model-profile-switch">
        <label>
          {tr(" 推理等级 ")}<span className="tip" title={tr("开启后可定义档位与发给服务商的参数值。OpenAI 兼容协议按字符串下发 reasoning_effort；Anthropic 协议把值当作 thinking.budget_tokens 的数字。")}>?</span>
        </label>
        <div className="spacer" />
        <button
          className={`switch ${profile?.reasoning ? 'on' : ''}`}
          role="switch"
          aria-checked={Boolean(profile?.reasoning)}
          data-testid="model-reasoning-toggle"
          onClick={() =>
            onPatch(
              profile?.reasoning
                ? { reasoning: false }
                : { reasoning: true, reasoningTiers: tiers.length ? tiers : DEFAULT_REASONING_TIERS.map((tier) => ({ ...tier })) },
            )
          }
        >
          <span className="knob" />
        </button>
      </div>
      {profile?.reasoning ? (
        <div className="tier-table" data-testid="model-tiers">
          <div className="tier-row tier-row-head">
            <span>{tr("档位")}</span>
            <span>{tr("API 参数值")}</span>
            <span />
          </div>
          {tiers.map((tier, index) => (
            <div className="tier-row" key={`${tier.level}_${index}`}>
              <Select
                className="select"
                value={tier.level}
                onChange={(e) => setTiers(tiers.map((item, i) => (i === index ? { ...item, level: e.target.value } : item)))}
              >
                {levels.map((level) => (
                  <Option key={level} value={level}>{level}</Option>
                ))}
              </Select>
              <input
                className="input mono"
                value={tier.value}
                placeholder={tier.level === 'off' ? tr("关闭思考") : tr("如 low / 2048")}
                onChange={(e) => setTiers(tiers.map((item, i) => (i === index ? { ...item, value: e.target.value } : item)))}
                data-testid={`model-tier-value-${tier.level}`}
              />
              <button className="icon-btn" title={tr("删除档位")} onClick={() => setTiers(tiers.filter((_, i) => i !== index))}>
                <Trash2 size={12} />
              </button>
            </div>
          ))}
          {!tiers.length ? <div className="hint">{tr("还没有档位，点下面的按钮添加。")}</div> : null}
          <button
            className="btn small"
            onClick={() => setTiers([...tiers, { level: nextLevel(new Set(tiers.map((tier) => tier.level))), value: '' }])}
            data-testid="model-tier-add"
          >
            <Plus size={12} /> {tr(" 添加档位 ")}</button>
          <span className="hint">{tr("值留空表示该档不下发任何推理参数。")}</span>
        </div>
      ) : null}
      {hideHead && profile ? (
        <div className="row" style={{ justifyContent: 'flex-end' }}>
          <button className="link-btn" onClick={onClear}>
            {tr(" 清除该模型的档案 ")}</button>
        </div>
      ) : null}
    </div>
  );
}

/**
 * 自定义命令的一行编辑（docs/33 G6）。
 *
 * 界面上不存在「放宽」这个选项：工具分组只能从既有分组里选，权限只能选更严的两档，
 * 与内置命令重名会立刻在行内报错——校验用的是 core 里同一份 `validateAgentCommand`，
 * 保存时的服务端清洗与这里必然一致。
 */
function CommandRow({
  value,
  others,
  onChange,
  onRemove,
}: {
  value: AgentCommand;
  others: AgentCommand[];
  onChange: (next: AgentCommand) => void;
  onRemove: () => void;
}) {
  const check = validateAgentCommand(value, others, AGENT_TOOL_GROUPS.map((group) => group.id));
  const toggleGroup = (id: string, on: boolean) => {
    const current = value.toolGroups ?? [];
    onChange({ ...value, toolGroups: on ? [...new Set([...current, id])] : current.filter((item) => item !== id) });
  };
  return (
    <div className="command-row" data-testid={`command-row-${value.id || 'new'}`}>
      <div className="form-grid">
        <div className="field">
          <label>{tr("命令名")}</label>
          <input
            className="input mono"
            value={value.id}
            placeholder="weekly"
            spellCheck={false}
            onChange={(e) => onChange({ ...value, id: e.target.value.trim().toLowerCase() })}
            data-testid={`command-id-${value.id || 'new'}`}
          />
        </div>
        <div className="field">
          <label>{tr("显示名")}</label>
          <input className="input" value={value.name} onChange={(e) => onChange({ ...value, name: e.target.value })} data-testid={`command-name-${value.id || 'new'}`} />
        </div>
        <div className="field full">
          <label>{tr("说明")}</label>
          <input className="input" value={value.description ?? ''} placeholder={tr("出现在斜杠菜单里的副标题")} onChange={(e) => onChange({ ...value, description: e.target.value })} />
        </div>
        <div className="field full">
          <label>{tr("指令内容")}<span className="muted" style={{ fontWeight: 400 }}> {tr("（上限 {0} 字符）", [MAX_INSTRUCTION_CHARS])}</span></label>
          <textarea
            className="input"
            rows={4}
            value={value.instruction}
            placeholder={tr("这次要达成什么、按什么顺序做、交付成什么样。写成给助手的说明书，不是给用户看的表单。")}
            onChange={(e) => onChange({ ...value, instruction: e.target.value })}
            data-testid={`command-instruction-${value.id || 'new'}`}
          />
        </div>
        <div className="field">
          <label>{tr("裸命令时的默认任务")}</label>
          <input className="input" value={value.defaultTask ?? ''} onChange={(e) => onChange({ ...value, defaultTask: e.target.value })} />
        </div>
        <div className="field">
          <label>{tr("权限上限")}</label>
          <Select
            className="select"
            value={value.mode ?? ''}
            onChange={(e) => onChange({ ...value, mode: (e.target.value || undefined) as AgentCommand['mode'] })}
            data-testid={`command-mode-${value.id || 'new'}`}
          >
            <Option value="">{tr("跟随会话")}</Option>
            <Option value="ask">{tr("最多到「询问」")}</Option>
            <Option value="readonly">{tr("只读")}</Option>
          </Select>
        </div>
        <div className="field full">
          <label>{tr("可用工具分组")}</label>
          <div className="check-stack check-stack-wrap">
            {AGENT_TOOL_GROUPS.map((group) => (
              <label className="checkbox" key={group.id}>
                <input
                  type="checkbox"
                  checked={(value.toolGroups ?? []).includes(group.id)}
                  onChange={(e) => toggleGroup(group.id, e.target.checked)}
                  data-testid={`command-group-${value.id || 'new'}-${group.id}`}
                />
                {tr(group.label)}
              </label>
            ))}
          </div>
          <div className="muted" style={{ fontSize: 10, marginTop: 3 }}>
            {tr("全部不勾选＝不额外限制；勾选后只有这些分组的工具会下发。计划、记忆与结果取回始终保留。")}
          </div>
        </div>
      </div>
      {check.error ? (
        <div className="field-error" data-testid={`command-error-${value.id || 'new'}`}>{tr(check.error)}</div>
      ) : null}
      <div className="row-actions">
        <label className="checkbox">
          <input type="checkbox" checked={value.enabled !== false} onChange={(e) => onChange({ ...value, enabled: e.target.checked })} />
          {tr("启用")}
        </label>
        <button className="btn small danger" onClick={onRemove} data-testid={`command-remove-${value.id || 'new'}`}>
          <Trash2 size={12} />
          {tr(" 删除")}
        </button>
      </div>
    </div>
  );
}

export function CommandsSection({ commands, onChange }: { commands: AgentCommand[]; onChange: (next: AgentCommand[]) => void }) {
  const update = (index: number, next: AgentCommand) => onChange(commands.map((item, i) => (i === index ? next : item)));
  const remove = (index: number) => onChange(commands.filter((_, i) => i !== index));
  const fileRef = useRef<HTMLInputElement>(null);
  const [report, setReport] = useState<{ kind: 'ok' | 'warn' | 'error'; text: string } | null>(null);

  const exportCommands = () => {
    if (!commands.length) {
      setReport({ kind: 'error', text: tr('还没有可导出的命令，先新增一条。') });
      return;
    }
    const blob = new Blob([serializeAgentCommands(commands)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'aidb-commands.json';
    a.click();
    URL.revokeObjectURL(url);
    setReport({ kind: 'ok', text: tr('已导出 {0} 条命令。', [commands.length]) });
  };

  /**
   * 导入走与保存同一套校验（核心侧），坏条目逐条给原因而不是整包拒绝——
   * 同事发来的文件里有一条超限，不该让另外九条也进不来。
   */
  const importCommands = async (file: File) => {
    let text = '';
    try {
      text = await file.text();
    } catch {
      setReport({ kind: 'error', text: tr('读不到这个文件。') });
      return;
    }
    const parsed = parseAgentCommandsFile(text, { knownGroups: AGENT_TOOL_GROUPS.map((group) => group.id) });
    if (parsed.error) {
      setReport({ kind: 'error', text: tr(parsed.error) });
      return;
    }
    if (!parsed.commands.length) {
      setReport({ kind: 'error', text: parsed.rejected.length ? tr('这个文件里的命令都不合法，没有可导入的条目。') : tr('文件里没有可导入的命令') });
      return;
    }
    const merged = mergeAgentCommands(commands, parsed.commands);
    onChange(merged.commands);
    const bits = [tr('新增 {0} 条', [merged.added]), tr('覆盖 {0} 条', [merged.replaced])];
    if (parsed.rejected.length) {
      bits.push(tr('{0} 条被跳过', [parsed.rejected.length]) + ' · ' + parsed.rejected.slice(0, 3).map((item) => (item.id ? '/' + item.id : '#' + (item.index + 1)) + ' ' + tr(item.reason)).join('；'));
    }
    if (parsed.truncated) bits.push(tr('超出单次上限，丢弃 {0} 条', [parsed.truncated]));
    setReport({ kind: parsed.rejected.length || parsed.truncated ? 'warn' : 'ok', text: tr('已导入：') + bits.join(' · ') });
  };

  const add = () => {
    // 新行给一个不冲突的占位名，用户改成自己要的；占位名本身也能通过校验，避免一进编辑就报错
    const taken = new Set(commands.map((item) => item.id));
    let id = 'mycommand';
    let n = 2;
    while (taken.has(id) || (BUILTIN_COMMAND_IDS as readonly string[]).includes(id)) id = `mycommand-${n++}`;
    onChange([...commands, { id, name: id, instruction: '', enabled: true }]);
  };
  return (
    <div className="command-list" data-testid="settings-commands">
      {commands.length === 0 ? <div className="muted" style={{ fontSize: 11 }}>{tr("还没有自定义命令。常用的问法与交付格式沉淀成命令，比每次重打一遍省事。")}</div> : null}
      {commands.map((command, index) => (
        <CommandRow
          key={`${command.id}-${index}`}
          value={command}
          others={commands.filter((_, i) => i !== index)}
          onChange={(next) => update(index, next)}
          onRemove={() => remove(index)}
        />
      ))}
      <div className="row-actions" style={{ gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
        <button className="btn small primary" onClick={add} data-testid="settings-commands-add">
          <Plus size={12} />
          {tr(" 新增命令")}
        </button>
        <button className="btn small" onClick={exportCommands} data-testid="settings-commands-export">
          <Download size={12} />
          {tr(" 导出")}
        </button>
        <button className="btn small" onClick={() => fileRef.current?.click()} data-testid="settings-commands-import">
          <Upload size={12} />
          {tr(" 导入")}
        </button>
        <input
          ref={fileRef}
          type="file"
          accept=".json,application/json"
          className="file-input"
          data-testid="settings-commands-file"
          onChange={(e) => {
            const file = e.target.files?.[0];
            if (file) void importCommands(file);
            e.target.value = '';
          }}
        />
      </div>
      {report ? (
        <div className={report.kind === 'error' ? 'field-error' : 'muted'} style={{ fontSize: 11 }} data-testid="command-io-report">
          {report.text}
        </div>
      ) : null}
    </div>
  );
}
