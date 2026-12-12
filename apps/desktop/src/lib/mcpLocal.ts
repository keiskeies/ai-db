/**
 * 本机 MCP 一键接入：构造给 stdio MCP 客户端（Claude Code / Cursor / Cline 等）
 * 的 mcpServers 配置。
 *
 * 走 run-as-node 形态（docs/34 + R5）：命令是打包 exe，用 ELECTRON_RUN_AS_NODE=1
 * 让 Electron 以纯 Node 方式拉起 resources/electron/mcp/serve-entry.cjs，避免 GUI
 * 子系统 exe 经管道拉起时 stdout 被 Chromium 污染（--mcp 直接 GUI 启动已被烟测证伪）。
 * entryPath 由主进程 IPC 侧算好（打包 = exeDir/resources/electron/mcp/serve-entry.cjs，
 * dev = 仓库内 apps/desktop/electron/mcp/serve-entry.cjs）后传入，本函数保持纯函数可测。
 */
export function buildMcpClientConfig(input: { exePath: string; entryPath: string; allowWrite: boolean }): string {
  const args: string[] = [input.entryPath];
  if (input.allowWrite) args.push('--allow-write');
  return JSON.stringify(
    {
      mcpServers: {
        aidb: {
          command: input.exePath,
          args,
          env: { ELECTRON_RUN_AS_NODE: '1' },
        },
      },
    },
    null,
    2,
  );
}
