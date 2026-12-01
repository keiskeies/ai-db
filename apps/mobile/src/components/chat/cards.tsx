import React from 'react';
import { Image, Pressable, ScrollView, View } from 'react-native';
import { Check, ChevronRight, ImagePlus, Loader2, Target, X } from 'lucide-react-native';
import type { AgentCompactionStat, AgentPlanItem, Clarification, ClarificationAnswer, Risk, ToolResult } from '@aidb/core';
import type { LiveTool } from '../../types';
import { colors, riskColor, riskLabels } from '../../theme';
import { styles } from '../../styles';
import { Text } from '../base';
import type { ChartShape } from '../chart/model';
import { MobileChart } from '../chart/MobileChart';
import { caliberAnswerOf, compactionDetailOf, compactionLabelOf } from './turnModel';
import type { BridgeClient } from '../../bridge';

function ChatImage({ client, attachmentId }: { client: BridgeClient; attachmentId: string }) {
  const [url, setUrl] = React.useState('');
  const [failed, setFailed] = React.useState(false);
  React.useEffect(() => {
    let disposed = false;
    let revoke: (() => void) | undefined;
    setUrl('');
    setFailed(false);
    client.attachmentImageSource(attachmentId).then((source) => {
      if (disposed) source.revoke();
      else {
        revoke = source.revoke;
        setUrl(source.url);
      }
    }).catch(() => {
      if (!disposed) setFailed(true);
    });
    return () => {
      disposed = true;
      revoke?.();
    };
  }, [client, attachmentId]);
  if (url) return <Image source={{ uri: url }} style={{ width: 132, height: 132, borderRadius: 8 }} resizeMode="contain" />;
  return (
    <View style={{ width: 84, height: 84, borderRadius: 8, borderWidth: 1, borderColor: colors.border, alignItems: 'center', justifyContent: 'center' }}>
      <ImagePlus size={16} color={colors.muted} />
      <Text style={styles.listMeta}>{failed ? '图片读取失败' : '加载图片…'}</Text>
    </View>
  );
}

export function UserBubble({ client, text, images }: { client: BridgeClient; text: string; images?: string[] }) {
  return (
    <View style={styles.userRow}>
      <Text style={styles.promptMark}>❯</Text>
      <View style={styles.userBubble}>
        {images?.length ? (
          <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginBottom: text ? 8 : 0 }}>
            {images.map((id) => <ChatImage key={id} client={client} attachmentId={id} />)}
          </View>
        ) : null}
        <Text style={styles.userText}>{text}</Text>
      </View>
    </View>
  );
}

export function ThinkingBlock({ text }: { text: string }) {
  const [open, setOpen] = React.useState(false);
  return (
    <Pressable style={styles.thinking} onPress={() => setOpen(!open)}>
      <Text style={styles.listMeta}>{open ? '▾' : '▸'} 思考过程</Text>
      {open ? <Text style={[styles.listMeta, { marginTop: 5, lineHeight: 17 }]}>{text}</Text> : null}
    </Pressable>
  );
}

/** 压缩账一行（docs/32 C10）：折一行读数，点开才看压了哪几段、数据行还能不能取回。 */
export function CompactionLine({ stat }: { stat: AgentCompactionStat }) {
  const [open, setOpen] = React.useState(false);
  return (
    <Pressable testID="m-compaction" style={styles.compaction} onPress={() => setOpen(!open)}>
      <Text style={styles.listMeta}>{open ? '▾' : '▸'} {compactionLabelOf(stat)}</Text>
      {open ? <Text style={[styles.listMeta, { marginTop: 5, lineHeight: 17 }]}>{compactionDetailOf(stat)}</Text> : null}
    </Pressable>
  );
}

export function ExecutionSection({ count, running, children }: { count: number; running?: boolean; children: React.ReactNode }) {
  const [manual, setManual] = React.useState<boolean | null>(null);
  const open = manual ?? Boolean(running);
  return (
    <View style={styles.execution}>
      <Pressable testID="m-execution-section" style={styles.executionHead} onPress={() => setManual(!open)}>
        <Text style={styles.executionTitle}>{open ? '▾' : '▸'} 执行过程</Text>
        <Text style={styles.executionCount}>{count} 次工具调用</Text>
      </Pressable>
      {open ? <View style={styles.executionBody}>{children}</View> : null}
    </View>
  );
}

export function MobileToolCard({
  tool,
  args,
  risk,
  status,
  result,
  summary,
  showChart = true,
}: {
  tool: string;
  args: unknown;
  risk?: Risk;
  status: LiveTool['status'];
  result?: ToolResult;
  summary?: string;
  showChart?: boolean;
}) {
  const [open, setOpen] = React.useState(false);
  const sql = args && typeof args === 'object' ? (args as Record<string, unknown>).sql : undefined;
  const data = result?.data as Record<string, any> | undefined;
  const chart = data?.chart as ChartShape | undefined;
  return (
    <Pressable testID="m-tool-card" style={[styles.toolCard, status === 'error' && { borderLeftColor: colors.danger }, status === 'awaiting' && { borderLeftColor: colors.warning }]} onPress={() => setOpen(!open)}>
      <View style={styles.toolHead}>
        {status === 'running' ? <Loader2 size={11} color={colors.agent} /> : status === 'ok' ? <Check size={11} color={colors.success} /> : <X size={11} color={colors.danger} />}
        <Text style={styles.toolName}>{tool}</Text>
        <Text style={styles.toolSummary} numberOfLines={1}>{summary ?? (typeof sql === 'string' ? sql.replace(/\s+/g, ' ') : '')}</Text>
        {result?.meta?.injection?.labels?.length ? <Text testID="m-tool-injection" style={[styles.riskBadgeText, { color: colors.warning }]}>疑似注入</Text> : null}
        <Text style={[styles.riskBadgeText, { color: riskColor(risk) }]}>{riskLabels[risk ?? ''] ?? ''}</Text>
      </View>
      {open ? (
        <View style={styles.toolBody}>
          <Text style={styles.toolLabel}>参数</Text>
          <Text style={styles.codeText}>{typeof sql === 'string' ? String(sql) : JSON.stringify(args, null, 2).slice(0, 1600)}</Text>
          {result ? (
            <>
              <Text style={styles.toolLabel}>结果</Text>
              <Text style={[styles.listMeta, { color: result.ok ? colors.success : colors.danger }]}>{result.summary}</Text>
              {result.error ? <Text style={[styles.hint, { color: colors.danger, marginTop: 4 }]}>{result.error.message}</Text> : null}
              {chart && showChart ? <MobileChart chart={chart as ChartShape} /> : null}
              {Array.isArray(data?.findings) && data.findings.length ? (
                <View style={{ marginTop: 6, gap: 5 }}>
                  {data.findings.slice(0, 5).map((finding: any, index: number) => (
                    <View key={index} style={{ borderLeftWidth: 2, borderLeftColor: finding.severity === 'high' ? colors.danger : finding.severity === 'medium' ? colors.warning : colors.muted, paddingLeft: 6 }}>
                      <Text style={[styles.listMeta, { color: colors.text }]}>{String(finding.severity).toUpperCase()} · {finding.title}</Text>
                      <Text style={styles.listMeta} numberOfLines={3}>{finding.detail}</Text>
                    </View>
                  ))}
                </View>
              ) : null}
              {!chart && data?.columns && data?.rows ? (
                <ScrollView horizontal style={{ marginTop: 6 }}>
                  <View>
                    {(data.rows as unknown[][]).slice(0, 5).map((row, i) => (
                      <Text key={i} style={[styles.codeText, { marginTop: 3 }]}>
                        {row.map((value) => (value === null ? 'NULL' : typeof value === 'object' ? JSON.stringify(value) : String(value))).join(' · ').slice(0, 160)}
                      </Text>
                    ))}
                  </View>
                </ScrollView>
              ) : null}
              {data?.path ? <Text style={[styles.codeText, { marginTop: 4 }]}>{String(data.path)}</Text> : null}
            </>
          ) : null}
        </View>
      ) : null}
    </Pressable>
  );
}

/**
 * 口径澄清卡在对话流里的那一格（docs/28 C2）。
 *
 * 已答的卡片留在原地：回答里写着「口径：支付时间」，回看时要知道这个口径是谁定的、
 * 定成什么。没答上的（取消/超时）也留一句明话，否则历史里看着像系统自己猜了一个。
 * 待答的卡在手机上主要由底部 ClarificationSheet 问；这一格保留「选择口径」入口，
 * 因为弹层可能被系统返回键关掉——没有入口就等于这个问题再也答不了。
 */
export function MobileClarifyCard({
  clarification,
  answer,
  onAsk,
}: {
  clarification: Clarification;
  answer?: ClarificationAnswer;
  /** 待答且弹层被关掉时才可点：重新叫起 ClarificationSheet。 */
  onAsk?: () => void;
}) {
  const { label, fromGlossary } = caliberAnswerOf(clarification, answer);
  const pending = !answer;
  return (
    <View testID="m-clarify-card" style={[styles.clarifyCard, !pending && styles.clarifyCardAnswered]}>
      <View style={styles.clarifyHead}>
        <Target size={12} color={pending ? colors.agent : colors.success} />
        <Text style={styles.clarifyTerm}>{clarification.term}</Text>
        <Text style={styles.clarifyQuestion} numberOfLines={2}>{clarification.question}</Text>
      </View>
      {answer?.kind === 'cancel' || (!label && !pending) ? (
        <Text style={styles.clarifyChosenMuted}>{answer?.kind === 'cancel' ? '未选定口径，按模型判断执行' : '口径没能应用，按模型判断执行'}</Text>
      ) : label ? (
        <Text style={styles.clarifyChosen}>口径：{label} · {fromGlossary ? '来自术语词典' : '本会话内沿用'}</Text>
      ) : pending && onAsk ? (
        <Pressable testID="m-clarify-ask" style={[styles.clarifyOption, styles.clarifyOptionPicked]} onPress={onAsk}>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
            <Text style={styles.clarifyOptionLabel}>选择口径</Text>
            <ChevronRight size={12} color={colors.muted} />
          </View>
          <Text style={styles.clarifyOptionDetail}>不选就按模型判断执行，但数字会顶着那个口径。</Text>
        </Pressable>
      ) : (
        // 卡片没答上（取消、超时或回合已结束）也要留一句明话：
        // 空白的卡片会让人以为系统偷偷替自己选了一个口径。
        <Text style={styles.clarifyChosenMuted}>未选定口径，按模型判断执行</Text>
      )}
    </View>
  );
}

export function PlanCard({ items }: { items: AgentPlanItem[] }) {
  if (!items.length) return null;
  return (
    <View style={styles.planCard}>
      <Text style={styles.sectionLabel}>计划 · {items.filter((i) => i.status === 'done').length}/{items.length}</Text>
      {items.map((item) => (
        <View key={item.id} style={styles.planRow}>
          <Text style={[styles.planIcon, item.status === 'done' && { color: colors.success }, item.status === 'doing' && { color: colors.agent }]}>
            {item.status === 'done' ? '✓' : item.status === 'doing' ? '◐' : '○'}
          </Text>
          <Text style={[styles.planText, item.status === 'done' && { color: colors.muted, textDecorationLine: 'line-through' }]}>{item.text}</Text>
        </View>
      ))}
    </View>
  );
}
