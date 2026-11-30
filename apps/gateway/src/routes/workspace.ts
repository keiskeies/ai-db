import { Router, type NextFunction, type Request, type Response } from 'express';
import {
  connectionKeyOfConfig,
  parseWorkspaceManifest,
  WORKSPACE_CONFLICT_CHOICES,
  type WorkspaceImportDecision,
  type WorkspaceManifest,
} from '@aidb/core';
import type { Store } from '../store';
import type { GatewayConfig } from '../config';
import { applyWorkspaceImport, buildWorkspaceManifest, workspaceDiff } from '../features/workspace';

/**
 * 工作区包（docs/28 E1）REST 端点。
 * /workspace/manifest → 导出；/workspace/diff → 挂起差异；/workspace/import → 逐项应用。
 * 导入是批量写，服务端按连接校验，写入都落在 store 上，与普通 REST 同一套边界。
 */

export interface WorkspaceDeps {
  store: Store;
  config: GatewayConfig;
}

const ah =
  (fn: (req: Request, res: Response, next: NextFunction) => Promise<unknown>) =>
  (req: Request, res: Response, next: NextFunction): void => {
    fn(req, res, next).catch(next);
  };

function obj(value: unknown, name: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${name} 必须是对象`);
  return value as Record<string, unknown>;
}

/** 读入请求里的 manifest（字符串或对象）。 */
function readManifest(body: Record<string, unknown>): WorkspaceManifest {
  const raw = body.manifest ?? body.json;
  if (typeof raw === 'string') {
    const parsed = parseWorkspaceManifest(raw);
    if (parsed.error) throw Object.assign(new Error(parsed.error), { code: 'INVALID_MANIFEST', status: 400 });
    return parsed.manifest!;
  }
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw as WorkspaceManifest;
  throw Object.assign(new Error('manifest 必填（对象或序列化 JSON 字符串）'), { code: 'INVALID_INPUT', status: 400 });
}

function readDecisions(raw: unknown): WorkspaceImportDecision[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw Object.assign(new Error('decisions 必须是数组'), { code: 'INVALID_INPUT', status: 400 });
  const out: WorkspaceImportDecision[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const item = entry as Record<string, unknown>;
    const kind = String(item.kind ?? '');
    const key = String(item.key ?? '');
    const choice = String(item.choice ?? '');
    if (!kind || !key) continue;
    if (!(WORKSPACE_CONFLICT_CHOICES as readonly string[]).includes(choice)) continue;
    out.push({ kind: kind as WorkspaceImportDecision['kind'], key, choice: choice as WorkspaceImportDecision['choice'] });
  }
  return out;
}

export function createWorkspaceRouter(deps: WorkspaceDeps): Router {
  const { store, config } = deps;
  const router = Router();

  router.get(
    '/manifest',
    ah(async (_req, res) => {
      const manifest = buildWorkspaceManifest(store, config);
      res.json({ manifest });
    }),
  );

  router.post(
    '/diff',
    ah(async (req, res) => {
      const body = obj(req.body ?? {}, 'body');
      const manifest = readManifest(body);
      const diff = workspaceDiff(store, config, manifest);
      res.json(diff);
    }),
  );

  router.post(
    '/import',
    ah(async (req, res) => {
      const body = obj(req.body ?? {}, 'body');
      const manifest = readManifest(body);
      const decisions = readDecisions(body.decisions);
      const result = applyWorkspaceImport(store, config, manifest, decisions);
      store.addAudit({
        actor: 'user',
        tool: 'workspace.import',
        risk: 'write',
        approval: 'manual',
        status: 'ok',
        meta: { applied: result.applied.length, skipped: result.skipped.length, pending: result.pendingConnections.length },
      });
      res.json(result);
    }),
  );

  return router;
}

/** 校验「连接按 key 去重」用的小工具：供路由层复用。 */
export function connectionKeyOfList(store: Store): Map<string, string> {
  return new Map(store.listConnections().map((connection) => [connectionKeyOfConfig(connection), connection.id]));
}
