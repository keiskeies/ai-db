import { useEffect, useState } from 'react';
import { ActivityIndicator, Pressable, ScrollView, Switch, View } from 'react-native';
import { CheckCircle2, ChevronLeft, RefreshCw } from 'lucide-react-native';
import { type PermissionMode } from '@aidb/core';
import { BridgeClient, type BootstrapData, type BridgeConfig } from '../bridge';
import { colors, type ThemeResolved } from '../theme';
import { translate, type Locale } from '../i18n';
import type { LocalePreference } from '../lib/localePreference';
import { isValidServerUrl } from '../lib/serverChange';
import { styles } from '../styles';
import { notify, confirmAction } from '../lib/utils';
import { Text, TextInput } from '../components/base';
import { PermissionSelect } from '../components/PermissionSelect';

export function SettingsScreen({
  client,
  boot,
  config,
  mode,
  connected,
  onDisconnect,
  onMode,
  themeMode,
  resolvedTheme,
  onThemeMode,
  locale,
  localePreference,
  onLocalePreference,
  onChangeServer,
  onRepair,
  onBack,
  canManageHost,
}: {
  client: BridgeClient;
  boot: BootstrapData | null;
  config: BridgeConfig;
  mode: PermissionMode;
  connected: boolean;
  onDisconnect: () => void;
  onMode: (mode: PermissionMode) => void;
  themeMode: 'dark' | 'light' | 'system';
  resolvedTheme: ThemeResolved;
  onThemeMode: (mode: 'dark' | 'light' | 'system') => void;
  locale: Locale;
  localePreference: LocalePreference;
  onLocalePreference: (preference: LocalePreference) => void;
  onChangeServer: (url: string) => Promise<{ ok: boolean }>;
  onRepair: (url?: string) => void;
  onBack: () => void;
  canManageHost: boolean;
}) {
  const [skills, setSkills] = useState<Array<{ id: string; name: string; description: string; enabled: boolean; builtin?: boolean }>>([]);
  const [mcps, setMcps] = useState<Array<{ id: string; name: string; command: string; enabled: boolean; builtin?: boolean }>>([]);
  const [devices, setDevices] = useState<Array<{ id: string; name: string; platform: string; pairedAt: string; revoked: boolean }>>([]);
  const [addressOpen, setAddressOpen] = useState(false);
  const [addressDraft, setAddressDraft] = useState(config.baseUrl);
  const [addressError, setAddressError] = useState('');
  const [addressSaving, setAddressSaving] = useState(false);
  const [unpairConfirm, setUnpairConfirm] = useState(false);
  const [toast, setToast] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);

  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(null), 3200);
    return () => clearTimeout(timer);
  }, [toast]);

  const saveAddress = async () => {
    if (addressSaving) return;
    const raw = addressDraft.trim();
    if (!isValidServerUrl(raw)) {
      setAddressError('地址不合法：请填写完整的 http(s) URL，例如 https://www.demo.com');
      return;
    }
    setAddressError('');
    setAddressSaving(true);
    try {
      const result = await onChangeServer(raw);
      if (!result.ok) {
        // 地址换了但旧令牌连不上：App 已切到配对页（预填该地址），这里只保留提示。
        setAddressError('该地址无法用现有令牌连接，请完成配对后使用。');
        return;
      }
      setAddressOpen(false);
      setToast({ tone: 'ok', text: addressDraft.trim() });
    } finally {
      setAddressSaving(false);
    }
  };

  useEffect(() => {
    if (!canManageHost) return;
    void (async () => {
      try {
        const [skillResult, mcpResult, deviceResult] = await Promise.all([client.skills(true), client.mcpServers(), client.devices()]);
        setSkills(skillResult.skills);
        setMcps(mcpResult.servers);
        setDevices(deviceResult.devices.filter((device) => !device.revoked));
      } catch {
        /* 扩展列表失败不影响其余设置 */
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canManageHost]);
  return (
    <View style={{ flex: 1 }}>
      <View style={styles.tableHead}>
        <Pressable testID="m-settings-back" style={styles.iconButton} onPress={onBack}>
          <ChevronLeft size={18} color={colors.text} />
        </Pressable>
        <View style={{ flex: 1 }}>
          <Text style={styles.listTitle}>设置</Text>
          <Text style={styles.listMeta}>Bridge 与 Agent</Text>
        </View>
      </View>
      <ScrollView contentContainerStyle={{ padding: 14, gap: 10 }}>
        <View style={styles.statusCard}>
          <View style={styles.rowBetween}>
            <Text style={styles.sectionLabel}>服务器</Text>
            <View style={[styles.connChip, { height: 24, backgroundColor: connected ? colors.successSoft : colors.accentSoft }]}>
              <View style={[styles.statusDot, { backgroundColor: connected ? colors.success : colors.accent }]} />
              <Text style={[styles.statusPillText, { color: connected ? colors.success : colors.accent }]}>
                {connected ? '已连接' : '正在重连'}
              </Text>
            </View>
          </View>
          <Text
            style={[styles.statusUrl, { color: colors.text, fontSize: 13.5, fontWeight: '600', marginTop: 2 }]}
            numberOfLines={2}
            selectable
          >
            {config.baseUrl}
          </Text>
          <View style={{ gap: 1 }}>
            <View style={styles.infoRow}>
              <Text style={styles.infoLabel}>访问令牌</Text>
              <Text style={styles.infoValueMono}>{config.token.slice(0, 6)}••••••</Text>
            </View>
            <View style={styles.infoRow}>
              <Text style={styles.infoLabel}>传输</Text>
              <Text style={[styles.infoValue, { color: connected ? colors.success : colors.warning }]}>
                {connected ? 'WebSocket 已连接' : 'WebSocket 重连中…'}
              </Text>
            </View>
            <View style={styles.infoRow}>
              <Text style={styles.infoLabel}>版本</Text>
              <Text style={styles.infoValue}>v{boot?.version ?? '0.0.12'}</Text>
            </View>
          </View>

          {!connected && !addressOpen && !unpairConfirm ? (
            <View style={styles.bannerWarning}>
              <Text style={styles.bannerWarningText}>连接中断，正在自动重连；若一直不恢复，可更改地址或重新配对。</Text>
            </View>
          ) : null}
          {toast ? (
            <View style={toast.tone === 'ok' ? styles.bannerOk : styles.bannerError}>
              <CheckCircle2 size={14} color={toast.tone === 'ok' ? colors.success : colors.danger} />
              <Text style={toast.tone === 'ok' ? styles.bannerOkText : styles.bannerErrorText}>
                {toast.tone === 'ok' ? translate('已切换服务器地址：{0}', [toast.text]) : translate(toast.text)}
              </Text>
            </View>
          ) : null}

          {addressOpen ? (
            <View style={{ gap: 8 }}>
              <Text style={styles.fieldLabel}>服务器地址</Text>
              <TextInput
                testID="m-server-url"
                style={[styles.input, addressError ? styles.inputInvalid : null]}
                value={addressDraft}
                onChangeText={(text) => {
                  setAddressDraft(text);
                  setAddressError('');
                }}
                autoCapitalize="none"
                autoCorrect={false}
                keyboardType="url"
                placeholder="https://www.demo.com"
              />
              <Text style={styles.hint}>可填反代/域名映射后的地址（推荐 https）。换域名但仍是同一网关时无需重新配对。</Text>
              {addressError ? (
                <View style={styles.bannerError}>
                  <Text style={styles.bannerErrorText}>{translate(addressError)}</Text>
                </View>
              ) : null}
              <Pressable
                testID="m-server-save"
                style={[styles.primaryButton, { marginTop: 2 }, addressSaving && { opacity: 0.65 }]}
                disabled={addressSaving}
                onPress={() => void saveAddress()}
              >
                {addressSaving ? <ActivityIndicator color={colors.onSolid} size="small" /> : null}
                <Text style={styles.primaryButtonText}>{addressSaving ? '连接中…' : '保存并重连'}</Text>
              </Pressable>
              <Pressable
                style={styles.secondaryButton}
                onPress={() => {
                  setAddressOpen(false);
                  setAddressError('');
                }}
              >
                <Text style={styles.secondaryButtonText}>{translate('取消')}</Text>
              </Pressable>
            </View>
          ) : unpairConfirm ? (
            <View style={{ gap: 8 }}>
              <View style={styles.bannerWarning}>
                <Text style={styles.bannerWarningText}>确认解除配对？将清除本机保存的服务器地址与令牌，需要重新配对才能访问。</Text>
              </View>
              <View style={styles.actionRow}>
                <Pressable
                  testID="m-unpair-confirm"
                  style={[styles.pillButton, { backgroundColor: colors.dangerSoft, borderColor: `${colors.danger}55` }]}
                  onPress={() => {
                    setUnpairConfirm(false);
                    void onDisconnect();
                  }}
                >
                  <Text style={[styles.pillButtonText, { color: colors.danger }]}>解除配对</Text>
                </Pressable>
                <Pressable style={styles.pillButton} onPress={() => setUnpairConfirm(false)}>
                  <Text style={styles.pillButtonText}>取消</Text>
                </Pressable>
              </View>
            </View>
          ) : (
            <View style={styles.actionStack}>
              <Pressable
                testID="m-server-change"
                style={styles.primaryButton}
                onPress={() => {
                  setAddressDraft(config.baseUrl);
                  setAddressError('');
                  setAddressOpen(true);
                  setUnpairConfirm(false);
                }}
              >
                <Text style={styles.primaryButtonText}>更改地址</Text>
              </Pressable>
              <View style={styles.actionRow}>
                <Pressable testID="m-server-repair" style={styles.pillButton} onPress={() => onRepair(config.baseUrl)}>
                  <RefreshCw size={13} color={colors.secondary} />
                  <Text style={styles.pillButtonText}>重新扫码配对</Text>
                </Pressable>
                <Pressable
                  testID="m-unpair"
                  style={styles.pillButton}
                  onPress={() => {
                    setUnpairConfirm(true);
                    setAddressOpen(false);
                  }}
                >
                  <Text style={styles.pillButtonTextDanger}>断开配对</Text>
                </Pressable>
              </View>
            </View>
          )}
        </View>

        <View style={styles.card}>
          <Text style={styles.sectionLabel}>AGENT</Text>
          <Text style={styles.settingValue}>{boot?.settings.agent.provider === 'local' ? 'Local（离线）' : boot?.settings.agent.model}</Text>
          <Text style={styles.listMeta}>{boot?.tools.length ?? 18} 个工具 · 四层记忆 · {boot?.sessions.length ?? 0} 个会话</Text>
        </View>

        {canManageHost ? (
        <View style={styles.card}>
          <Text style={styles.sectionLabel}>已配对设备</Text>
          {devices.map((device) => (
            <View key={device.id} style={[styles.rowBetween, { paddingVertical: 6 }]}>
              <View style={{ flex: 1, paddingRight: 10 }}>
                <Text style={styles.listTitle}>{device.name}{device.id === config.deviceId ? '（当前设备）' : ''}</Text>
                <Text style={styles.listMeta}>{device.platform} · 配对于 {new Date(device.pairedAt).toLocaleString()}</Text>
              </View>
              {device.id === config.deviceId ? (
                <Text style={styles.listMeta}>本机</Text>
              ) : (
                <Pressable
                  style={styles.modeChip}
                  onPress={async () => {
                    if (!(await confirmAction('吊销设备', `${device.name} 需要重新配对才能访问 Bridge`, '吊销'))) return;
                    try {
                      await client.revokeDevice(device.id);
                      setDevices((prev) => prev.filter((item) => item.id !== device.id));
                    } catch (err: any) {
                      notify('吊销失败', err?.message ?? '');
                    }
                  }}
                >
                  <Text style={[styles.modeChipText, { color: colors.danger }]}>吊销</Text>
                </Pressable>
              )}
            </View>
          ))}
          {!devices.length ? <Text style={styles.hint}>没有已配对设备。</Text> : null}
        </View>
        ) : null}

        <View style={styles.card}>
          <Text style={[styles.sectionLabel, { marginTop: 12 }]}>默认权限</Text>
          <View style={{ flexDirection: 'row', marginTop: 6 }}>
            <PermissionSelect mode={mode} onChange={onMode} testID="m-settings-mode" modes={canManageHost ? undefined : ['readonly', 'ask']} />
          </View>
          <Text style={[styles.hint, { marginTop: 8 }]}>移动端新会话默认只读；破坏性操作即使在全自动模式下也需要审批。</Text>
        </View>

        <View style={styles.card}>
          <Text style={styles.sectionLabel}>外观</Text>
          <View style={{ flexDirection: 'row', gap: 6, marginTop: 6 }}>
            {([
              { value: 'dark', label: '深色' },
              { value: 'light', label: '浅色' },
              { value: 'system', label: '跟随系统' },
            ] as const).map((option) => (
              <Pressable
                key={option.value}
                testID={`m-theme-${option.value}`}
                style={[styles.modeChip, themeMode === option.value && styles.modeChipActive]}
                onPress={() => onThemeMode(option.value)}
              >
                <Text style={[styles.modeChipText, themeMode === option.value && { color: colors.accent }]}>{option.label}</Text>
              </Pressable>
            ))}
          </View>
          <Text style={[styles.hint, { marginTop: 8 }]}>{translate('当前：{0}；主题只保存在本机。', [resolvedTheme === 'light' ? translate('浅色') : translate('深色')])}</Text>
        </View>

        <View style={styles.card}>
          <Text style={styles.sectionLabel}>语言 / Language</Text>
          <View style={{ flexDirection: 'row', gap: 6, marginTop: 6 }}>
            {([
              { value: 'system', label: '跟随系统' },
              { value: 'zh-CN', label: '中文' },
              { value: 'en', label: 'English' },
            ] as const).map((option) => (
              <Pressable
                key={option.value}
                testID={`m-locale-${option.value}`}
                style={[styles.modeChip, localePreference === option.value && styles.modeChipActive]}
                onPress={() => onLocalePreference(option.value)}
              >
                <Text style={[styles.modeChipText, localePreference === option.value && { color: colors.accent }]}>{option.label}</Text>
              </Pressable>
            ))}
          </View>
          <Text style={[styles.hint, { marginTop: 8 }]}>
            {translate('默认跟随系统语言，切换后立即生效并保存在本机。')}
            {localePreference === 'system' ? translate('（当前：{0}）', [locale === 'zh-CN' ? translate('中文') : 'English']) : ''}
          </Text>
        </View>

        {canManageHost ? (
        <View style={styles.card}>
          <Text style={styles.sectionLabel}>扩展</Text>
          <Text style={[styles.listMeta, { marginTop: 6 }]}>Skills</Text>
          {skills.map((skill) => (
            <View key={skill.id} style={[styles.rowBetween, { paddingVertical: 6 }]}>
              <View style={{ flex: 1, paddingRight: 10 }}>
                <Text style={styles.listTitle}>{skill.name}</Text>
                <Text style={styles.listMeta} numberOfLines={1}>{skill.description}</Text>
              </View>
              <Switch
                value={skill.enabled}
                onValueChange={async (value) => {
                  try {
                    await client.toggleSkill(skill.id, value);
                    setSkills((prev) => prev.map((item) => (item.id === skill.id ? { ...item, enabled: value } : item)));
                  } catch (err: any) {
                    notify('操作失败', err?.message ?? '');
                  }
                }}
              />
            </View>
          ))}
          {!skills.length ? <Text style={styles.hint}>没有可用 Skill。</Text> : null}
          <Text style={[styles.listMeta, { marginTop: 10 }]}>MCP Servers</Text>
          {mcps.map((server) => (
            <View key={server.id} style={[styles.rowBetween, { paddingVertical: 6 }]}>
              <View style={{ flex: 1, paddingRight: 10 }}>
                <Text style={styles.listTitle}>{server.name}</Text>
                <Text style={styles.listMeta} numberOfLines={1}>{server.builtin ? '内置 · ' : ''}{server.command}</Text>
              </View>
              <Switch
                value={server.enabled}
                onValueChange={async (value) => {
                  try {
                    await client.toggleMcp(server.id, value);
                    setMcps((prev) => prev.map((item) => (item.id === server.id ? { ...item, enabled: value } : item)));
                  } catch (err: any) {
                    notify('操作失败', err?.message ?? '');
                  }
                }}
              />
            </View>
          ))}
        </View>
        ) : null}

        <View style={styles.card}>
          <Text style={styles.sectionLabel}>数据</Text>
          <Text style={styles.listMeta}>{boot?.connections.length ?? 0} 个连接 · {boot?.settings.agent.autoMemory ? '自动记忆开启' : '自动记忆关闭'} · {boot?.settings.agent.snapshotBeforeWrite ? '写前备份开启' : '写前备份关闭'}</Text>
        </View>

        <Text style={[styles.hint, { textAlign: 'center', marginTop: 6 }]}>AiDB Studio v{boot?.version ?? '0.0.12'} · Android / iOS / Web</Text>
      </ScrollView>
    </View>
  );
}

