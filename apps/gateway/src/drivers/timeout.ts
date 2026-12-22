import { DbError } from './types';

/** 所有可取消的写入/导出链路共用同一错误码，避免被上层 catch 吞成普通失败。 */
export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new DbError('工具执行已取消', { code: 'ABORTED' });
}

/**
 * 给单次 Promise 套上超时看门狗：到期后以 `{code}`/504 的 DbError 拒绝，然后在下一个宏任务
 * （setTimeout 0，保证超时错误先赢得竞态）调用 `onTimeout`。
 *
 * 取消语义（docs/38 T3，调用方必读）：本函数只让超时错误赢得竞态，**不会取消 `work` 本身**。
 * 到期后 `work` 仍在推进，其结果被静默丢弃。因此调用方必须满足二者之一：
 * 1. 提供 `onTimeout` 终结底层执行——关闭/销毁连接，或向服务端发取消（如 mysql 非事务路径
 *    destroy 连接、DM 关闭连接）；不提供则该语句会继续在服务端跑到自然结束，逐次超时即逐个
 *    泄漏在途语句；
 * 2. 或保证 `work` 自带终结——例如 oracledb 由 `connection.callTimeout` 在到期时自发 OOB break
 *    取消服务端语句（oracledb thin 的 NJS-123 路径），这类驱动不需要本看门狗。
 * 两者都没有时只能算尽力而为：客户端不再等待，但服务端负载照旧（各驱动注释里标明的残留风险即此）。
 */
export async function withQueryTimeout<T>(
  work: Promise<T>,
  timeoutMs: number | undefined,
  opts: { code: string; label: string; onTimeout?: () => void },
): Promise<T> {
  const ms = timeoutMs && timeoutMs > 0 ? timeoutMs : 30000;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new DbError(`${opts.label}超时（${ms}ms）`, { code: opts.code, status: 504 }));
          // 先让超时错误赢得竞态，再断连接；否则断开引发的 rejection 可能覆盖超时文案。
          setTimeout(() => opts.onTimeout?.(), 0);
        }, ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
