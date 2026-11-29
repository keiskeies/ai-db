import React from 'react';
import { Modal, Pressable, ScrollView, View } from 'react-native';
import { Target } from 'lucide-react-native';
import type { ClarificationAnswer } from '@aidb/core';
import { colors } from '../../theme';
import { styles } from '../../styles';
import type { EdgeInsets, LiveClarification } from '../../types';
import { Text, TextInput } from '../base';

/**
 * 口径澄清弹层（docs/28 C2）。
 *
 * 与 ApprovalSheet 的分工：审批问「要不要执行」，澄清问「这句人话指哪一列」。
 * 手机上弹层是问这个问题的主入口（拇指点时间线里的小卡太难），但答案会落回
 * 对话流原位（MobileClarifyCard），所以历史回看时口径仍然看得见。
 *
 * 「不选，按你的判断」是有意保留的出口：取消不是失败，什么都不改、照常执行，
 * 关弹层不等于取消 —— 那样会让人以为不答就查不了了。
 */
export function ClarificationSheet({
  card,
  resolveClarification,
  onClose,
  insets,
}: {
  card: LiveClarification;
  resolveClarification: (answer: ClarificationAnswer) => Promise<void>;
  /** 关掉弹层但不作答：卡片还挂在对话流里，随时能重新叫起。 */
  onClose: () => void;
  insets: EdgeInsets;
}) {
  const [free, setFree] = React.useState('');
  const [remember, setRemember] = React.useState(false);
  const clarification = card.clarification;
  return (
    <Modal visible transparent animationType="slide" onRequestClose={onClose}>
      <View style={styles.modalBackdrop}>
        <View style={[styles.sheet, { paddingBottom: insets.bottom + 16 }]}>
          <View style={styles.sheetHead}>
            <Target size={17} color={colors.agent} />
            <Text style={styles.sheetTitle} numberOfLines={1}>{clarification.term}</Text>
            <Pressable testID="m-clarify-close" style={styles.iconButton} onPress={onClose}>
              <Text style={styles.listMeta}>收起</Text>
            </Pressable>
          </View>
          <Text style={styles.approvalSummary}>{clarification.question}</Text>
          <ScrollView style={{ maxHeight: 320 }}>
            <View style={{ gap: 7 }}>
              {clarification.options.map((option) => (
                <Pressable
                  key={option.id}
                  testID={`m-clarify-option-${option.id}`}
                  style={styles.clarifyOption}
                  onPress={() => void resolveClarification({ kind: 'choice', optionId: option.id, remember })}
                >
                  <Text style={styles.clarifyOptionLabel}>{option.label}</Text>
                  <Text style={styles.clarifyOptionDetail}>{option.detail}</Text>
                  {option.sampleSql ? <Text style={styles.clarifyOptionSql}>{option.sampleSql}</Text> : null}
                </Pressable>
              ))}
            </View>
            {clarification.allowFreeText ? (
              <View style={[styles.clarifyFreeRow, { marginTop: 10 }]}>
                <TextInput
                  testID="m-clarify-free"
                  style={styles.clarifyFree}
                  value={free}
                  onChangeText={setFree}
                  placeholder="都不是？直接说按什么算"
                  placeholderTextColor={colors.muted}
                  returnKeyType="done"
                  onSubmitEditing={() => free.trim() && void resolveClarification({ kind: 'free_text', text: free.trim(), remember })}
                />
                <Pressable
                  testID="m-clarify-submit"
                  style={[styles.paleButton, { paddingHorizontal: 12, opacity: free.trim() ? 1 : 0.45 }]}
                  onPress={() => free.trim() && void resolveClarification({ kind: 'free_text', text: free.trim(), remember })}
                  disabled={!free.trim()}
                >
                  <Text style={styles.paleButtonText}>按这个算</Text>
                </Pressable>
              </View>
            ) : null}
          </ScrollView>
          <Pressable testID="m-clarify-remember" style={[styles.clarifyRememberRow, { marginTop: 10 }]} onPress={() => setRemember(!remember)}>
            <View style={{ width: 15, height: 15, borderRadius: 4, borderWidth: 1, borderColor: remember ? colors.success : colors.borderStrong, backgroundColor: remember ? colors.success : 'transparent', alignItems: 'center', justifyContent: 'center' }}>
              {remember ? <Text style={{ color: colors.panel, fontSize: 10, lineHeight: 13 }}>✓</Text> : null}
            </View>
            <Text style={styles.listMeta}>记进术语词典（以后这个词都按它算）</Text>
          </Pressable>
          <View style={{ flexDirection: 'row', gap: 8, marginTop: 12 }}>
            <Pressable testID="m-clarify-cancel" style={[styles.secondaryButton, { flex: 1 }]} onPress={() => void resolveClarification({ kind: 'cancel' })}>
              <Text style={styles.secondaryButtonText}>不选，按你的判断</Text>
            </Pressable>
          </View>
        </View>
      </View>
    </Modal>
  );
}
