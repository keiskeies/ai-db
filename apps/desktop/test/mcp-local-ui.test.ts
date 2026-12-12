import test from 'node:test';
import assert from 'node:assert/strict';
import { buildMcpClientConfig } from '../src/lib/mcpLocal';

test('buildMcpClientConfig emits run-as-node form (readonly)', () => {
  const cfg = JSON.parse(
    buildMcpClientConfig({
      exePath: 'C:\\Program Files\\AiDB Studio\\AiDB Studio.exe',
      entryPath: 'C:\\Program Files\\AiDB Studio\\resources\\electron\\mcp\\serve-entry.cjs',
      allowWrite: false,
    }),
  );
  assert.equal(cfg.mcpServers.aidb.command, 'C:\\Program Files\\AiDB Studio\\AiDB Studio.exe');
  assert.deepEqual(cfg.mcpServers.aidb.args, ['C:\\Program Files\\AiDB Studio\\resources\\electron\\mcp\\serve-entry.cjs']);
  assert.equal(cfg.mcpServers.aidb.env.ELECTRON_RUN_AS_NODE, '1');
});

test('buildMcpClientConfig appends --allow-write when write mode', () => {
  const cfg = JSON.parse(
    buildMcpClientConfig({
      exePath: 'C:\\AiDB\\AiDB Studio.exe',
      entryPath: 'C:\\AiDB\\resources\\electron\\mcp\\serve-entry.cjs',
      allowWrite: true,
    }),
  );
  assert.deepEqual(cfg.mcpServers.aidb.args, ['C:\\AiDB\\resources\\electron\\mcp\\serve-entry.cjs', '--allow-write']);
  assert.equal(cfg.mcpServers.aidb.env.ELECTRON_RUN_AS_NODE, '1');
});

test('buildMcpClientConfig is parseable JSON with a single aidb server', () => {
  const cfg = JSON.parse(buildMcpClientConfig({ exePath: '/opt/aidb/AiDB Studio', entryPath: '/opt/aidb/mcp/serve-entry.cjs', allowWrite: false }));
  assert.deepEqual(Object.keys(cfg.mcpServers), ['aidb']);
});
