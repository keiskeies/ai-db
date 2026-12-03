import { useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import type { AgentSettings, AgentSessionMeta, ConnectionConfig, PermissionMode } from '@aidb/core';
import type { BootstrapData, BridgeClient } from '../bridge';
import { isBridgeBootstrap } from '../lib/bridgePayload';
import { notify } from '../lib/utils';

export function useBootstrap(client: BridgeClient, { setConnections, setSessions, setActiveConnectionId, setMode, activeConnectionIdRef, scopeLockedRef, sessionMutationLockedRef }: { setConnections: Dispatch<SetStateAction<ConnectionConfig[]>>; setSessions: Dispatch<SetStateAction<AgentSessionMeta[]>>; setActiveConnectionId: Dispatch<SetStateAction<string | undefined>>; setMode: Dispatch<SetStateAction<PermissionMode>>; activeConnectionIdRef: { current: string | undefined }; scopeLockedRef: { current: boolean }; sessionMutationLockedRef: { current: boolean } }) {
  const [boot, setBoot] = useState<BootstrapData | null>(null);
  const initializedRef = useRef(false);
  // 换服务器地址会换 client；旧 client 的请求可能晚到，不能覆盖新一轮的结果。
  const runIdRef = useRef(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [connected, setConnected] = useState(false);

  const saveAgent = async (patch: Record<string, unknown>) => {
    try {
      const result = await client.updateSettings({ agent: patch as unknown as AgentSettings });
      setBoot((prev) => (prev ? { ...prev, settings: result.settings } : prev));
    } catch (err: any) {
      notify('保存失败', err?.message ?? '无法更新模型设置');
    }
  };

  const bootstrap = async () => {
    const runId = ++runIdRef.current;
    setLoading(true);
    setError(null);
    try {
      const data = await client.bootstrap();
      if (runId !== runIdRef.current) return;
      // 反代/域名可能指向任意返回 200 的站点：必须校验确实是 AiDB 的 bootstrap 形状。
      if (!isBridgeBootstrap(data)) throw new Error('该地址不是 AiDB Bridge（返回数据不匹配）');
      const connectionsList = data.connections;
      setBoot(data);
      setConnections(connectionsList);
      setSessions(data?.sessions ?? []);
      const locked = scopeLockedRef.current || sessionMutationLockedRef.current;
      if (!locked) {
        const current = connectionsList.find((conn) => conn.id === activeConnectionIdRef.current);
        // 后续刷新只修复已不存在的连接；不能无条件跳回 connections[0]。
        if (!initializedRef.current || !current) {
          const conn = current ?? connectionsList[0];
          if (conn) setActiveConnectionId(conn.id);
        }
        if (!initializedRef.current) setMode('readonly');
      }
      initializedRef.current = true;
    } catch (err: any) {
      if (runId !== runIdRef.current) return;
      // 保留原始堆栈：release 包里用户只能看到一行 message，排查需要栈。
      console.error('[mobile] bootstrap failed:', err);
      setError(err?.message ?? '无法连接 Bridge');
    } finally {
      if (runId === runIdRef.current) setLoading(false);
    }
  };

  useEffect(() => {
    void bootstrap();
    return () => {
      // 卸载/换 client 后让旧请求的结果失效。
      runIdRef.current += 1;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client]);

  return { boot, loading, error, connected, setConnected, bootstrap, saveAgent };
}
