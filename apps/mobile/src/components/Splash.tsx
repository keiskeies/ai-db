import { useEffect, useState } from 'react';
import { ActivityIndicator, Pressable, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { RefreshCw, ShieldAlert } from 'lucide-react-native';
import { colors } from '../theme';
import { styles } from '../styles';
import { isValidServerUrl } from '../lib/serverChange';
import { translate } from '../i18n';
import { Text, TextInput, BrandMark } from './base';

type RecoveryProps = {
  baseUrl?: string;
  onChangeServer?: (url: string) => Promise<{ ok: boolean }>;
  onRepair?: () => void;
  onDisconnect?: () => void;
};

/**
 * 启动连接页：加载与失败共用同一棵树（加载→失败切换不丢正在编辑的地址）。
 * 视觉沿用主题 token：状态卡 + 状态胶囊 + 分层按钮（主实心/次描边/三文字）。
 */
export function ConnectionSplash({
  loading,
  error,
  bootstrap,
  onDisconnect,
  ...recovery
}: {
  loading: boolean;
  error: string | null;
  bootstrap: () => Promise<void>;
  onDisconnect: () => void;
} & RecoveryProps) {
  const insets = useSafeAreaInsets();
  const [slow, setSlow] = useState(!loading);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(recovery.baseUrl ?? '');
  const [fieldError, setFieldError] = useState('');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!loading) {
      setSlow(true);
      return;
    }
    const timer = setTimeout(() => setSlow(true), 4000);
    return () => clearTimeout(timer);
  }, [loading]);

  const offline = Boolean(error);

  const save = async () => {
    if (!recovery.onChangeServer || saving) return;
    const raw = draft.trim();
    if (!isValidServerUrl(raw)) {
      setFieldError('地址不合法：请填写完整的 http(s) URL，例如 https://www.demo.com');
      return;
    }
    setSaving(true);
    setFieldError('');
    try {
      const result = await recovery.onChangeServer(raw);
      if (!result.ok) {
        // onChangeServer 失败会切到配对页（本组件卸载），这里只兜底一次提示。
        setFieldError('该地址无法用现有令牌连接，请完成配对后使用。');
      }
    } finally {
      setSaving(false);
    }
  };

  const pill = offline
    ? { bg: styles.statusPillOffline, text: styles.statusPillTextOffline, label: '离线' }
    : { bg: styles.statusPillPending, text: styles.statusPillTextPending, label: '连接中' };

  return (
    <View style={[styles.connScreen, { paddingTop: insets.top + 16, paddingBottom: insets.bottom + 16 }]}>
      <View style={styles.connColumn}>
        <View style={styles.connBrand}>
          <BrandMark size={40} />
        </View>

        <View style={styles.statusCard}>
          <View style={styles.statusHead}>
            <View style={[styles.statusIcon, offline ? styles.statusIconOffline : styles.statusIconPending]}>
              {offline ? <ShieldAlert size={22} color={colors.danger} /> : <ActivityIndicator color={colors.accent} />}
            </View>
            <View style={{ flex: 1 }}>
              <Text style={styles.statusTitle}>{offline ? '连接失败' : '正在连接 Bridge…'}</Text>
              <Text style={styles.statusSub} numberOfLines={offline ? 3 : 1}>
                {offline ? error : '正在访问桌面端，首次连接可能需要几秒。'}
              </Text>
            </View>
          </View>

          <View style={[styles.statusPill, pill.bg]}>
            <View style={[styles.statusDot, { backgroundColor: offline ? colors.danger : colors.accent }]} />
            <Text style={[styles.statusPillText, pill.text]}>{pill.label}</Text>
          </View>

          <View style={styles.statusDivider} />

          {editing ? (
            <View style={{ gap: 8 }}>
              <Text style={styles.fieldLabel}>{translate('服务器地址')}</Text>
              <TextInput
                testID="m-splash-url"
                style={[styles.input, fieldError ? styles.inputInvalid : null]}
                value={draft}
                onChangeText={(text) => {
                  setDraft(text);
                  setFieldError('');
                }}
                autoCapitalize="none"
                autoCorrect={false}
                keyboardType="url"
                placeholder="https://www.demo.com"
              />
              <Text style={styles.hint}>
                {translate('可填反代/域名映射后的地址（推荐 https）。仍是同一网关时无需重新配对。')}
              </Text>
              {fieldError ? (
                <View style={styles.bannerError}>
                  <Text style={styles.bannerErrorText}>{translate(fieldError)}</Text>
                </View>
              ) : null}
              <Pressable
                testID="m-splash-save"
                style={[styles.primaryButton, { marginTop: 2 }, saving && { opacity: 0.65 }]}
                disabled={saving}
                onPress={() => void save()}
              >
                {saving ? <ActivityIndicator color={colors.onSolid} size="small" /> : null}
                <Text style={styles.primaryButtonText}>{saving ? '连接中…' : '保存并重连'}</Text>
              </Pressable>
              <Pressable style={styles.secondaryButton} onPress={() => { setEditing(false); setFieldError(''); }}>
                <Text style={styles.secondaryButtonText}>{translate('取消')}</Text>
              </Pressable>
            </View>
          ) : (
            <View style={{ gap: 10 }}>
              <View style={{ gap: 3 }}>
                <Text style={styles.infoLabel}>{translate('服务器地址')}</Text>
                <Text style={styles.statusUrl} numberOfLines={2}>
                  {recovery.baseUrl ?? ''}
                </Text>
              </View>

              {slow && !offline ? (
                <View style={styles.bannerWarning}>
                  <Text style={styles.bannerWarningText}>{translate('连接时间过长？可以直接更改地址或重新扫码配对。')}</Text>
                </View>
              ) : null}

              {offline ? (
                <Pressable testID="m-splash-retry" style={styles.primaryButton} onPress={() => void bootstrap()}>
                  <RefreshCw size={14} color={colors.onSolid} />
                  <Text style={styles.primaryButtonText}>{translate('重试')}</Text>
                </Pressable>
              ) : null}

              <View style={styles.actionRow}>
                <Pressable testID="m-splash-change" style={styles.pillButton} onPress={() => { setDraft(recovery.baseUrl ?? ''); setEditing(true); }}>
                  <Text style={styles.pillButtonText}>{translate('更改地址')}</Text>
                </Pressable>
                {recovery.onRepair ? (
                  <Pressable testID="m-splash-repair" style={styles.pillButton} onPress={recovery.onRepair}>
                    <Text style={styles.pillButtonText}>{translate('重新扫码配对')}</Text>
                  </Pressable>
                ) : null}
              </View>

              {onDisconnect ? (
                <Pressable testID="m-splash-unpair" style={styles.tertiaryButton} onPress={onDisconnect}>
                  <Text style={styles.tertiaryButtonText}>{translate('解除配对')}</Text>
                </Pressable>
              ) : null}
            </View>
          )}
        </View>
      </View>
    </View>
  );
}
