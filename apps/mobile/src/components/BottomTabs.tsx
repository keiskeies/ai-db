import React from 'react';
import { Pressable, View } from 'react-native';
import { Sparkles, Table2, User, Wrench } from 'lucide-react-native';
import { colors } from '../theme';
import { styles } from '../styles';
import type { TabKey } from '../types';
import { Text } from './base';

/** 待审批徽标文案：无待审批返回 null，超过 9 显示 9+，避免把 tab 图标撑坏。 */
export function pendingApprovalBadge(count: number): string | null {
  if (!Number.isFinite(count) || count <= 0) return null;
  return count > 9 ? '9+' : String(count);
}

export function BottomTabs({ tab, setTab, busy, pendingApprovals = 0, bottom }: { tab: TabKey; setTab: (tab: TabKey) => void; busy: boolean; pendingApprovals?: number; bottom: number }) {
  const tabs: Array<{ key: TabKey; label: string; icon: React.ReactNode }> = [
    { key: 'chat', label: '对话', icon: <Sparkles size={17} color={tab === 'chat' ? colors.agent : colors.muted} /> },
    { key: 'data', label: '数据', icon: <Table2 size={17} color={tab === 'data' ? colors.accent : colors.muted} /> },
    { key: 'tools', label: '工具', icon: <Wrench size={17} color={tab === 'tools' ? colors.accent : colors.muted} /> },
    { key: 'me', label: '我的', icon: <User size={17} color={tab === 'me' ? colors.accent : colors.muted} /> },
  ];
  return (
    <View style={[styles.bottomTabs, { paddingBottom: Math.max(bottom, 6) }]}>
      {tabs.map((item) => (
        <Pressable key={item.key} testID={`m-tab-${item.key}`} style={styles.bottomTab} onPress={() => setTab(item.key)}>
          <View>
            {item.icon}
            {item.key === 'chat' && busy ? <View style={styles.busyDot} /> : null}
            {item.key === 'chat' && pendingApprovals > 0 ? (
              <View style={styles.pendingBadge} testID="m-pending-approval-badge">
                <Text style={styles.pendingBadgeText}>{pendingApprovalBadge(pendingApprovals)}</Text>
              </View>
            ) : null}
          </View>
          <Text style={[styles.bottomLabel, tab === item.key && { color: item.key === 'chat' ? colors.agent : colors.accent }]}>{item.label}</Text>
        </Pressable>
      ))}
    </View>
  );
}
