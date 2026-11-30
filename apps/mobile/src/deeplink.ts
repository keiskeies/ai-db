export type DeepLinkTarget = 'approval' | 'pair' | null;

/** 深链目标解析：aidb://approval（或 /approval 路径）直达审批入口，aidb://pair 交配对流程。 */
export function deepLinkTarget(hostname: string | null | undefined, path: string | null | undefined): DeepLinkTarget {
  const head = hostname ?? path ?? '';
  const first = head.split('/').filter(Boolean)[0] ?? '';
  if (first === 'approval') return 'approval';
  if (first === 'pair') return 'pair';
  return null;
}
