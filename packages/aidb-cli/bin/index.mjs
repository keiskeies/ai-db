/** 库入口：供脚本与测试复用网关客户端与表格渲染。CLI 本体在 aidb.mjs。 */
export { createClient, loadedClient, printResult } from './client.mjs';
export { renderTable } from './table.mjs';
export { readCredentials, writeCredentials, credentialsPath } from './credentials.mjs';
export { runPair, credentialsFromClaim } from './pair.mjs';
