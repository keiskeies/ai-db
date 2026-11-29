import { readCredentials } from './credentials.mjs';
import { renderTable } from './table.mjs';

/**
 * 统一 API 客户端。所有错误都带网关的错误信封（{ error: { code, message } }），
 * 退出码约定：0 成功 / 1 网关或执行错误 / 2 用法错误。
 */
export function createClient({ url, token, fetchImpl = fetch }) {
  const base = (url ?? 'http://127.0.0.1:8787').replace(/\/+$/, '');
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const apiBase = `${base}/api`;
  return {
    base,
    token,
    headers,
    async api(path, { method = 'GET', body } = {}) {
      let response;
      try {
        response = await fetchImpl(`${apiBase}${path}`, {
          method,
          headers,
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        });
      } catch (err) {
        throw Object.assign(new Error(`无法连接 AiDB 网关（${base}）：${err.message}`), { exitCode: 1 });
      }
      const text = await response.text().catch(() => '');
      let data;
      try {
        data = text ? JSON.parse(text) : {};
      } catch {
        data = {};
      }
      if (!response.ok) {
        const envelope = data?.error ?? {};
        const message = envelope.message ?? `HTTP ${response.status}`;
        const err = new Error(`${message}${envelope.code ? `（${envelope.code}）` : ''}`);
        err.exitCode = 1;
        err.code = envelope.code;
        throw err;
      }
      return data;
    },
  };
}

/** 缺省输出：JSON 原样输出；--format table 时把第一条结果集渲染成表格。 */
export function printResult(data, format) {
  if (format === 'table' && data?.batch?.sets?.[0]) {
    const set = data.batch.sets[0];
    process.stdout.write(renderTable(set.columns.map((c) => c.name), set.rows) + '\n');
    if (data.batch.sets.length > 1) {
      process.stdout.write(`（共 ${data.batch.sets.length} 个结果集，仅展示第一个）\n`);
    }
    return;
  }
  process.stdout.write(JSON.stringify(data, null, 2) + '\n');
}

/**
 * 从网关读取已配对凭据；AIDB_URL / AIDB_TOKEN 环境变量允许 CI 里绕过凭据文件
 * （等价于直接用主令牌调用，服务端仍按主令牌权限裁决）。
 */
export function loadedClient({ url, token, fetchImpl } = {}) {
  if (url || token) return createClient({ url, token, fetchImpl });
  const credentials = readCredentials();
  return createClient({ url: credentials.url, token: credentials.token, fetchImpl });
}
