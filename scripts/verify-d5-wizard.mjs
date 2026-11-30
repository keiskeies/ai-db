// D5 远程访问向导 UI 验证：用 playwright-core 启动 Electron（真实 main.cjs + preload + 嵌入式网关），
// 进设置 → Bridge，断言 RemoteAccessGuide 三个路径，并对本地模拟的公网探针做
// 试连 → 保存 → 撤销 的完整交互验证（探针只回 /api/health，与真实网关行为一致）。
// 用法：node scripts/verify-d5-wizard.mjs [--shot <dir>]
import { createServer } from 'node:http';
import { mkdirSync, existsSync } from 'node:fs';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron as electron } from 'playwright-core';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const desktopDist = join(root, 'apps', 'desktop', 'dist');
if (!existsSync(desktopDist)) throw new Error('desktop dist missing');

const home = mkdtempSync(join(tmpdir(), 'aidb-d5-wizard-'));
const failures = [];
let probeServer;

async function quiet(name, fn) {
  try {
    return await fn();
  } catch (err) {
    console.error(`[${name}] FAILED`, err?.stack ?? err);
    failures.push(name);
    throw err;
  }
}

function listenFree(server) {
  return new Promise((resolvePort) => {
    server.listen(0, '127.0.0.1', () => resolvePort(server.address().port));
  });
}

try {
  // 模拟一个「已就绪的公网网关」：任何路径都回 200；被探测的 /api/health 会被真实
  // remote-access-wizard 视为连通，从而通过「保存前连通性测试」这关。
  probeServer = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"ok":true}');
  });
  const probePort = await listenFree(probeServer);
  let electronBinary = null;
  for (const candidate of [
    join(root, '.tools/electron45/node_modules/electron/dist/electron.exe'),
    join(root, 'node_modules/electron/dist/electron.exe'),
    join(root, 'node_modules/electron/dist/Electron.app/Contents/MacOS/Electron'),
    join(root, 'node_modules/electron/dist/electron'),
  ]) {
    if (existsSync(candidate)) { electronBinary = candidate; break; }
  }
  if (!electronBinary) throw new Error('no electron binary found');

  const profile = mkdtempSync(join(tmpdir(), 'aidb-d5-profile-'));
  // 让 Electron 主进程自行 startEmbeddedGateway：token 经 preload 的 gateway:event 交付，
  // 窗口由 main.cjs 等网关就绪后导航到网关 origin —— 这最接近真实用户路径。
  const app = await electron.launch({
    executablePath: electronBinary,
    args: [join(root, 'apps/desktop'), '--no-sandbox', `--user-data-dir=${profile}`],
    env: { ...process.env, AIDB_PUBLIC_URL: '' },
    timeout: 120000,
  });

  const page = await app.firstWindow();
  // 等窗口被导航到网关 origin（main.cjs 就绪后导航），再等设置按钮出现。
  await page.waitForURL(/^http:\/\/127\.0\.0\.1:\d+\//, { timeout: 60000 }).catch(() => undefined);
  await page.waitForSelector('[data-testid="open-settings"]', { state: 'visible', timeout: 30000 });

  // 打开设置：设置入口是图标按钮，有固定 testid。
  const opened = await page.evaluate(() => {
    const btn = document.querySelector('[data-testid="open-settings"]');
    if (btn && btn.offsetParent !== null) { btn.click(); return true; }
    return false;
  });
  if (!opened) console.error('settings button not found');

  // 等设置弹层与 Bridge tab 都就位后再点 tab（冷启动首开弹层可能慢）。
  await page.waitForSelector('[data-testid="settings-tab-bridge"]', { state: 'visible', timeout: 30000 });
  await page.evaluate(() => {
    const tab = document.querySelector('[data-testid="settings-tab-bridge"]');
    if (tab && tab.offsetParent !== null) tab.click();
    else {
      const tabs = [...document.querySelectorAll('[role="tab"], button, .settings-tab, [data-testid]')];
      const fallback = tabs.find((el) => /bridge|Bridge/i.test(el.textContent ?? '') && el.offsetParent !== null);
      if (fallback) fallback.click();
    }
  });
  // Bridge tab 内容（RemoteAccessGuide）就位再继续。
  await page.waitForSelector('[data-testid="remote-access-guide"]', { state: 'visible', timeout: 30000 });

  const hasGuide = await page.evaluate(() => Boolean(document.querySelector('[data-testid="remote-access-guide"]')));
  const hasTailscale = await page.evaluate(() => Boolean(document.querySelector('[data-testid="remote-path-tailscale"]')));
  const hasTunnel = await page.evaluate(() => Boolean(document.querySelector('[data-testid="remote-path-tunnel"]')));
  const hasManual = await page.evaluate(() => Boolean(document.querySelector('[data-testid="remote-path-manual"]')));
  const tests = [
    ['RemoteAccessGuide 渲染', hasGuide],
    ['Tailscale 路径', hasTailscale],
    ['Cloudflare Tunnel 路径', hasTunnel],
    ['手动路径', hasManual],
  ];
  for (const [name, ok] of tests) {
    console.log(`${ok ? 'PASS' : 'FAIL'} ${name}`);
    if (!ok) failures.push(name);
  }

  // 交互闭环：填模拟公网地址 → 试连通过 → 保存 → 已配置 → 撤销 → 未配置。
  // 保存会重启 Bridge（端口/令牌沿用，窗口不动），因此「试连」在保存前单独断言。
  const mockUrl = `http://127.0.0.1:${probePort}`;
  await quiet('试连', async () => {
    await page.fill('[data-testid="remote-url-input"]', mockUrl);
    await page.click('[data-testid="remote-test-btn"]');
    await page.waitForFunction((url) => {
      const ok = document.querySelector('[data-testid="remote-probe-ok"]');
      return ok && (ok.textContent ?? '').includes(url);
    }, mockUrl, { timeout: 15000 });
  });

  await quiet('保存公网地址', async () => {
    await page.click('[data-testid="remote-save-btn"]');
    // 保存成功后 info.publicUrl 非空 → 「已配置」徽标（类 .badge.write）；文案随语言变化，只看类。
    await page.waitForFunction(() => {
      return [...document.querySelectorAll('.badge')].some((b) => b.classList.contains('write') && b.offsetParent !== null);
    }, { timeout: 20000 });
  });

  await quiet('撤销公网地址', async () => {
    // 撤销按钮只在已配置时出现，位于手动配置行；文案随语言变化，按位置找手动配置行内的按钮。
    await page.waitForFunction(() => {
      const manual = document.querySelector('[data-testid="remote-path-manual"]');
      if (!manual) return false;
      return [...manual.querySelectorAll('button')].some((b) => b.offsetParent !== null);
    }, { timeout: 20000 });
    const revokeClicked = await page.evaluate(() => {
      const manual = document.querySelector('[data-testid="remote-path-manual"]');
      const btns = manual ? [...manual.querySelectorAll('button')] : [];
      const revoke = btns.find((b) => b.offsetParent !== null && !b.disabled);
      if (revoke) { revoke.click(); return true; }
      return false;
    });
    if (!revokeClicked) throw new Error('revoke button not found');
    await page.waitForFunction(() => {
      return [...document.querySelectorAll('.badge')].some((b) => b.classList.contains('read') && /未配置|Not configured/i.test(b.textContent ?? '') && b.offsetParent !== null);
    }, { timeout: 20000 });
  });

  const shotDir = process.argv.includes('--shot') ? join(root, process.argv[process.argv.indexOf('--shot') + 1]) : null;
  if (failures.length || process.argv.includes('--always-shot')) {
    const shot = shotDir ? join(shotDir, `d5-wizard-${Date.now()}.png`) : join(home, 'd5-wizard.png');
    mkdirSync(dirname(shot), { recursive: true });
    await page.screenshot({ path: shot, fullPage: true });
    console.error('screenshot saved:', shot);
  }

  await app.close();
} finally {
  // 嵌入式网关由 Electron 主进程管理，关窗时一并退出，无需单独清理。
  if (probeServer) {
    await new Promise((r) => probeServer.close(r)).catch(() => undefined);
  }
}

if (failures.length) {
  console.error('FAILURES:', failures.join(', '));
  process.exit(1);
}
console.log('D5 wizard UI verification passed');
process.exit(0);
