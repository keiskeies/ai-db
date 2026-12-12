import { Router, type NextFunction, type Request, type Response } from 'express';
import { pairingCode, hashToken, randomToken } from '../crypto';
import {
  ah,
  str,
  obj,
  pairingOrigin,
  mcpBridgeAddress,
  type ApiDeps,
} from './shared';

/** 配对码有效期：60 秒，桌面端显示倒计时。移动端与 MCP 共用同一窗口。 */
const PAIR_CODE_TTL_MS = 60_000;
const PAIR_CODE_TTL_SECONDS = PAIR_CODE_TTL_MS / 1000;
type PairEntry = { expiresAt: number; connectionIds?: string[]; allowWrite?: boolean };

export function createPairingRouter(deps: ApiDeps): Router {
  const { store, host, config } = deps;
  const router = Router();
  const pairHits = new Map<string, number[]>();
  const allowPairHit = (bucket: string, req: Request, limit: number, windowMs: number): boolean => {
    // 不能用 req.ip：server.ts 设了 trust proxy=true，客户端可用 X-Forwarded-For 伪造它绕过限流。
    // socket.remoteAddress 是 TCP 层真实来源，不可由请求头控制。
    const ip = req.socket.remoteAddress || 'unknown';
    const key = `${bucket}:${ip}`;
    const now = Date.now();
    const hits = (pairHits.get(key) ?? []).filter((at) => now - at < windowMs);
    if (hits.length >= limit) {
      pairHits.set(key, hits);
      return false;
    }
    hits.push(now);
    pairHits.set(key, hits);
    return true;
  };
  const pairRateLimited = (res: Response, seconds: number): void => {
    res.setHeader('Retry-After', String(seconds));
    res.status(429).json({ error: { code: 'RATE_LIMITED', message: '请求过于频繁，请稍后再试' } });
  };
  // ---------- pairing ----------
  // 移动端与 MCP 是两条完全隔离的链路：独立端点、独立码池、scope 由服务端硬编码。
  // 调用方无法通过 body.scope 铸造另一种凭据，码也不能跨端点兑换。
  function startPair(pool: Map<string, PairEntry>, bucket: string, withQr: boolean, forMcp = false) {
    return ah(async (req, res) => {
      if (!allowPairHit(bucket, req, 30, 60_000)) {
        pairRateLimited(res, 60);
        return;
      }
      let connectionIds: string[] = [];
      if (!forMcp && req.body?.connectionIds !== undefined) {
        if (!Array.isArray(req.body.connectionIds) || req.body.connectionIds.some((id: unknown) => typeof id !== 'string' || !id.trim())) {
          throw Object.assign(new Error('connectionIds 必须是连接 id 数组'), { code: 'INVALID_INPUT', status: 400 });
        }
        const requestedConnections = req.body.connectionIds as string[];
        connectionIds = [...new Set(requestedConnections.map((id) => id.trim()))];
        if (connectionIds.length > 1000) {
          throw Object.assign(new Error('单设备最多授权 1000 个连接'), { code: 'INVALID_INPUT', status: 400 });
        }
        for (const connectionId of connectionIds) {
          if (!store.getConnection(connectionId)) {
            throw Object.assign(new Error(`连接不存在：${connectionId}`), { code: 'CONNECTION_NOT_FOUND', status: 400 });
          }
        }
      }
      // MCP 写 scope（docs/28 D4）：allowWrite 必须在生成码时由桌面端显式勾选并绑定进配对码，
      // 客户端兑换时不能自行铸造——scope 由服务端按「码里存了什么」决定。
      const allowWrite = forMcp && req.body?.allowWrite === true;
      const code = pairingCode();
      pool.set(code, { expiresAt: Date.now() + PAIR_CODE_TTL_MS, connectionIds, allowWrite });
      for (const [k, v] of pool) if (v.expiresAt < Date.now()) pool.delete(k);
      // 移动端二维码要「客户端实际访问到的地址」；MCP CLI 要网关自身监听地址。
      const origin = forMcp ? mcpBridgeAddress(req, config) : pairingOrigin(req, config);
      res.json({
        code,
        expiresIn: PAIR_CODE_TTL_SECONDS,
        ...(withQr ? { qrPayload: JSON.stringify({ v: 1, url: origin.url, host: origin.host, port: origin.port, code }) } : {}),
        host: origin.host,
        port: origin.port,
        url: origin.url,
      });
    });
  }

  function claimPair(
    pool: Map<string, PairEntry>,
    bucket: string,
    fixedScope: 'device' | 'cli:readonly' | null,
    resolveMcpScope: (entry: PairEntry) => 'mcp:readonly' | 'mcp:write',
    defaultName: string,
  ) {
    return ah(async (req, res) => {
      if (!allowPairHit(bucket, req, 10, 5 * 60_000)) {
        pairRateLimited(res, 300);
        return;
      }
      const body = obj(req.body, 'body');
      const code = String(body.code ?? '').trim();
      const entry = pool.get(code);
      if (!entry || entry.expiresAt < Date.now()) throw Object.assign(new Error('配对码无效或已过期'), { code: 'PAIR_INVALID', status: 401 });
      pool.delete(code);
      const scope = fixedScope ?? resolveMcpScope(entry);
      const token = randomToken(32);
      const device = store.createDevice({
        name: str(body.deviceName) ?? defaultName,
        platform: str(body.platform) ?? 'unknown',
        tokenHash: hashToken(token),
        scope,
        connectionIds: entry.connectionIds,
      });
      const origin = pairingOrigin(req, config);
      res.json({
        token,
        device,
        bridge: { host: origin.host, port: origin.port, url: origin.url, version: config.version },
      });
    });
  }

  const mcpPairingEnabled = (res: Response): boolean => {
    if (store.getSettings().features.mcp) return true;
    res.status(403).json({ error: { code: 'FEATURE_DISABLED', message: 'MCP 已在设置中关闭' } });
    return false;
  };

  const cliPairingEnabled = (res: Response): boolean => {
    if (store.getSettings().features.cli) return true;
    res.status(403).json({ error: { code: 'FEATURE_DISABLED', message: 'CLI 已在设置中关闭' } });
    return false;
  };

  router.post('/pair/start', startPair(deps.pairCodes, 'start', true));
  router.post('/pair/claim', claimPair(deps.pairCodes, 'claim', 'device', () => 'mcp:readonly', '移动设备'));

  router.post('/pair/mcp/start', (req, res, next) => {
    if (!mcpPairingEnabled(res)) return;
    next();
  }, startPair(deps.mcpPairCodes, 'mcp-start', false, true));
  router.post('/pair/mcp/claim', (req, res, next) => {
    if (!mcpPairingEnabled(res)) return;
    next();
  }, claimPair(deps.mcpPairCodes, 'mcp-claim', null, (entry) => (entry.allowWrite ? 'mcp:write' : 'mcp:readonly'), 'MCP Client'));

  // CLI 配对：与移动端/MCP 完全隔离的码池，scope 服务端固定为 cli:readonly（默认只读）。
  // 出站凭据只能走只读数据接口；写操作在 /query 用 splitStatements + readonlyViolation 复查（见 routes.ts）。
  router.post('/pair/cli/start', (req, res, next) => {
    if (!cliPairingEnabled(res)) return;
    next();
  }, startPair(deps.cliPairCodes, 'cli-start', false, true));
  router.post('/pair/cli/claim', (req, res, next) => {
    if (!cliPairingEnabled(res)) return;
    next();
  }, claimPair(deps.cliPairCodes, 'cli-claim', 'cli:readonly', () => 'mcp:readonly', 'CLI Client'));

  const requireAdmin = (req: Request, res: Response, next: NextFunction): void => {
    if (res.locals.device && res.locals.device.scope !== 'admin') {
      res.status(403).json({ error: { code: 'SCOPE_DENIED', message: '仅管理员可以管理设备' } });
      return;
    }
    next();
  };

  // 本机 MCP 一键接入：admin 主令牌直建受控 scope 设备，不发码、不走码池。
  // scope 仍由服务端决定（allowWrite 只影响 read/write 二选一），调用方无法伪造 admin/device。
  router.post('/devices/mcp', requireAdmin, (req, res) => {
    if (!mcpPairingEnabled(res)) return;
    const body = obj(req.body ?? {}, 'body');
    const allowWrite = body.allowWrite === true;
    const token = randomToken(32);
    const device = store.createDevice({
      name: str(body.name) ?? 'AiDB Studio (MCP)',
      platform: str(body.platform) ?? 'mcp-client',
      tokenHash: hashToken(token),
      scope: allowWrite ? 'mcp:write' : 'mcp:readonly',
    });
    // 明文令牌只在此刻返回一次；库里只有 hashToken(token)。
    res.json({ token, device });
  });

  router.get('/devices', requireAdmin, (_req, res) => res.json({ devices: store.listDevices() }));
  router.put('/devices/:id/permissions', requireAdmin, (req, res) => {
    const body = obj(req.body, 'body');
    if (!Array.isArray(body.connectionIds) || body.connectionIds.some((id) => typeof id !== 'string' || !id.trim())) {
      throw Object.assign(new Error('connectionIds 必须是连接 id 数组'), { code: 'INVALID_INPUT', status: 400 });
    }
    const connectionIds = store.setDeviceConnectionPermissions(req.params.id, body.connectionIds.map((id: string) => id.trim()));
    res.json({ deviceId: req.params.id, connectionIds });
  });
  router.delete('/devices/:id', requireAdmin, (req, res) => {
    store.revokeDevice(req.params.id);
    res.status(204).end();
  });

  return router;
}
