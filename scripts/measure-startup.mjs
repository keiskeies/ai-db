#!/usr/bin/env node
// D1 冷启动基线：spawn 打包好的 gateway dist，测「进程探活 → 就绪 → bootstrap 载荷」三个阶段的耗时。
// 只读测量，不修改仓库任何业务状态；用完即删临时 AIDB_HOME。输出 JSON（默认 stdout，或 --out <相对路径>）。
// 用途：为 docs/d1-budget.json 的冷启动基线提供真实数据，并在 verify:ci 的 budget:d1 门里复跑验证。
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const gatewayEntry = join(root, 'apps', 'gateway', 'dist', 'index.js');
const args = process.argv.slice(2);
const outFlag = args.indexOf('--out');
const outFile = outFlag >= 0 ? args[outFlag + 1] : undefined;

function freePort() {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.unref();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      server.close((err) => (err ? reject(err) : resolvePort(port)));
    });
  });
}

function waitForJson(url, { token, timeoutMs, accept }) {
  const startedAt = Date.now();
  return new Promise((resolveJson, reject) => {
    const attempt = () => {
      if (Date.now() - startedAt > timeoutMs) {
        reject(new Error(`timeout waiting for ${url}`));
        return;
      }
      fetch(url, {
        headers: token ? { authorization: `Bearer ${token}` } : {},
        cache: 'no-store',
        signal: AbortSignal.timeout(1500),
      })
        .then((res) => res.json())
        .then((body) => {
          if (accept(body)) resolveJson({ body, elapsedMs: Date.now() - startedAt });
          else setTimeout(attempt, 100);
        })
        .catch(() => setTimeout(attempt, 100));
    };
    attempt();
  });
}

function terminateChild(child) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    child.once('exit', resolve);
    child.kill('SIGTERM');
    setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }, 3_000).unref();
  });
}

async function main() {
  if (!existsSync(gatewayEntry)) {
    console.error(`[d1] gateway dist not found: ${gatewayEntry}`);
    console.error('[d1] run `npm --workspace apps/gateway run build` first');
    process.exit(1);
  }
  const home = mkdtempSync(join(tmpdir(), 'aidb-d1-home-'));
  const port = await freePort();
  const token = randomBytes(24).toString('hex');
  const startedAt = Date.now();
  const child = spawn(process.execPath, ['--openssl-legacy-provider', gatewayEntry], {
    env: {
      ...process.env,
      NODE_ENV: 'production',
      AIDB_HOME: home,
      AIDB_PORT: String(port),
      AIDB_TOKEN: token,
      AIDB_ALLOW_LOCAL_KEY: '1',
    },
    stdio: ['ignore', 'ignore', 'pipe'],
    windowsHide: true,
  });
  let stderr = '';
  child.stderr?.on('data', (chunk) => {
    stderr += chunk;
  });

  const base = `http://127.0.0.1:${port}`;
  const result = {};
  let measurementFailed = false;
  try {
    const liveness = await waitForJson(`${base}/api/health`, {
      timeoutMs: 30_000,
      accept: (body) => body?.ok === true,
    });
    result.spawnToLivenessMs = liveness.elapsedMs;

    const ready = await waitForJson(`${base}/api/health/ready`, {
      token,
      timeoutMs: 20_000,
      accept: (body) => body?.status === 'alive',
    });
    result.livenessToReadyMs = ready.elapsedMs;
    result.gatewayUptimeAtReadyMs = ready.body?.uptimeMs;

    const bootstrap = await waitForJson(`${base}/api/bootstrap`, {
      token,
      timeoutMs: 10_000,
      accept: (body) => Array.isArray(body?.connections),
    });
    result.readyToBootstrapMs = bootstrap.elapsedMs;
    result.totalMs = Date.now() - startedAt;
  } catch (err) {
    measurementFailed = true;
    const tail = stderr.trim().split('\n').slice(-30).join('\n');
    console.error(`[d1] cold-start measurement failed: ${err?.message ?? err}`);
    if (tail) console.error(`[d1] gateway stderr tail:\n${tail}`);
  } finally {
    await terminateChild(child);
    rmSync(home, { recursive: true, force: true });
  }
  if (measurementFailed) {
    process.exitCode = 1;
    return;
  }

  const report = {
    measuredAt: new Date().toISOString(),
    platform: process.platform,
    arch: process.arch,
    node: process.version,
    ...result,
  };
  const text = `${JSON.stringify(report, null, 2)}\n`;
  if (outFile) {
    const outPath = resolve(root, outFile);
    mkdirSync(resolve(outPath, '..'), { recursive: true });
    writeFileSync(outPath, text);
    console.log(`[d1] startup report written to ${outFile}`);
  } else {
    console.log(text);
  }
}

main().catch((err) => {
  console.error('[d1] unexpected error:', err);
  process.exit(1);
});
