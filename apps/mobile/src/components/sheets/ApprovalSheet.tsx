import { Modal, Pressable, ScrollView, View } from 'react-native';
import { ShieldAlert } from 'lucide-react-native';
import { BUDGET_APPROVAL_TOOL, formatTokensCompact } from '@aidb/core';
import { colors, riskColor, riskLabels } from '../../theme';
import { translate } from '../../i18n';
import { styles } from '../../styles';
import type { ApprovalState, EdgeInsets } from '../../types';
import { Text } from '../../components/base';

export function ApprovalSheet({ approval, resolveApproval, insets }: { approval: ApprovalState; resolveApproval: (decision: 'allow' | 'deny', scope: 'once' | 'session' | 'always') => Promise<void>; insets: EdgeInsets; }) {
  // 预算暂停也走审批通道：手机上不能露出 __budget__ 这种内部名字，更不能问「是否允许这个工具」
  const isBudget = approval.tool === BUDGET_APPROVAL_TOOL;
  const budget = (approval.args ?? {}) as { budgetScope?: string; usedTokens?: number; budgetTokens?: number };
  return (
        <Modal visible transparent animationType="slide" onRequestClose={() => void resolveApproval('deny', 'once')}>
          <View style={styles.modalBackdrop}>
            <View style={[styles.sheet, { paddingBottom: insets.bottom + 16 }]}>
              <View style={styles.sheetHead}>
                <ShieldAlert size={17} color={colors.warning} />
                <Text style={styles.sheetTitle}>{isBudget ? '已到达 token 预算' : '需要授权'}</Text>
                {isBudget ? null : (
                  <View style={[styles.riskBadge, { borderColor: riskColor(approval.risk) }]}>
                    <Text style={[styles.riskText, { color: riskColor(approval.risk) }]}>{riskLabels[approval.risk] ?? approval.risk}</Text>
                  </View>
                )}
              </View>
              {isBudget ? (
                <Text style={styles.approvalTool}>{translate('已用 {0} / 预算 {1} token', [formatTokensCompact(budget.usedTokens ?? 0), formatTokensCompact(budget.budgetTokens ?? 0)])}</Text>
              ) : (
                <Text style={styles.approvalTool}>{approval.tool}</Text>
              )}
              <Text style={styles.approvalSummary}>{approval.summary}</Text>
              {isBudget ? (
                <Text style={styles.hint}>预算只统计 token 数量，不读取你的问题与查询结果。</Text>
              ) : null}
              {isBudget || !approval.sql ? null : (
                <ScrollView style={styles.approvalSql}>
                  <Text style={styles.codeText}>{approval.sql}</Text>
                </ScrollView>
              )}
              {approval.risk === 'destructive' ? (
                <Text style={[styles.hint, { color: colors.danger, marginBottom: 8 }]}>破坏性操作：可能永久删除数据，Agent 会按设置先尝试备份。</Text>
              ) : null}
              {/* G4 预演：手机屏幕放不下 diff，如实给行数/上限与一句说明，细节留在桌面端看 */}
              {isBudget || !approval.preview ? null : (
                <Text style={styles.hint} testID="mobile-approval-preview">
                  {approval.preview.kind === 'ddl'
                    ? translate('预演：结构变更')
                    : approval.preview.rows?.affected !== undefined
                      ? translate('预演：影响约 {0} 行', [approval.preview.rows.affected.toLocaleString()])
                      : approval.preview.rows?.upperBound !== undefined
                        ? translate('预演：上限约 {0} 行', [approval.preview.rows.upperBound.toLocaleString()])
                        : translate('预演：已生成')}
                  {approval.preview.diff?.length ? translate(' · {0} 处变化', [approval.preview.diff.filter((line) => !line.startsWith('  ')).length]) : ''}
                  {approval.preview.notes?.length ? ` · ${approval.preview.notes.map((note) => translate(note)).join(' · ')}` : ''}
                </Text>
              )}
              {isBudget ? (
                <View style={{ flexDirection: 'row', gap: 8, marginTop: 12 }}>
                  <Pressable style={[styles.secondaryButton, { flex: 1 }]} onPress={() => void resolveApproval('deny', 'once')}>
                    <Text style={styles.secondaryButtonText}>停止本回合</Text>
                  </Pressable>
                  <Pressable style={[styles.paleButton, { flex: 1 }]} onPress={() => void resolveApproval('allow', 'once')}>
                    <Text style={styles.paleButtonText}>继续本回合</Text>
                  </Pressable>
                </View>
              ) : (
                <>
                  <View style={{ flexDirection: 'row', gap: 8, marginTop: 12 }}>
                    <Pressable style={[styles.secondaryButton, { flex: 1 }]} onPress={() => void resolveApproval('deny', 'once')}>
                      <Text style={styles.secondaryButtonText}>拒绝</Text>
                    </Pressable>
                    <Pressable style={[styles.paleButton, { flex: 1 }]} onPress={() => void resolveApproval('allow', 'once')}>
                      <Text style={styles.paleButtonText}>仅此一次</Text>
                    </Pressable>
                  </View>
                  <View style={{ flexDirection: 'row', gap: 8, marginTop: 8 }}>
                    <Pressable style={[styles.paleButton, { flex: 1 }]} onPress={() => void resolveApproval('allow', 'session')}>
                      <Text style={styles.paleButtonText}>本会话允许</Text>
                    </Pressable>
                    <Pressable style={[styles.primaryButton, { flex: 1, marginTop: 0 }]} onPress={() => void resolveApproval('allow', 'always')}>
                      <Text style={styles.primaryButtonText}>始终允许</Text>
                    </Pressable>
                  </View>
                </>
              )}
            </View>
          </View>
        </Modal>
  );
}
