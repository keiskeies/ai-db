const { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync, renameSync, unlinkSync } = require('node:fs');
const { homedir, platform } = require('node:os');
const { dirname, join, resolve } = require('node:path');

// 与 Electron app.getPath('userData') 对齐：linux/mac 用 app 数据目录的子目录。
function defaultUserDataDir() {
  if (platform() === 'win32') return join(process.env.APPDATA || join(homedir(), 'AppData', 'Roaming'), '@aidb', 'desktop');
  if (platform() === 'darwin') return join(homedir(), 'Library', 'Application Support', '@aidb', 'desktop');
  return join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), '@aidb', 'desktop');
}

function credentialsPath(dirOverride) {
  if (process.env.AIDB_MCP_CREDENTIALS) return resolve(process.env.AIDB_MCP_CREDENTIALS);
  return join(dirOverride || defaultUserDataDir(), 'mcp-credentials.json');
}

function readCredentials(dirOverride) {
  const file = credentialsPath(dirOverride);
  if (!existsSync(file)) throw new Error('未找到本机 MCP 凭据，请先在 AiDB Studio 设置 → MCP 客户端 点「启用本机 MCP」');
  let data;
  try { data = JSON.parse(readFileSync(file, 'utf8')); } catch { throw new Error('本机 MCP 凭据已损坏，请在设置 → MCP 客户端 重新生成'); }
  for (const key of ['url', 'token', 'deviceId', 'pairedAt']) {
    if (typeof data[key] !== 'string' || !data[key]) throw new Error('本机 MCP 凭据字段不完整，请在设置 → MCP 客户端 重新生成');
  }
  return { url: data.url, token: data.token, deviceId: data.deviceId, pairedAt: data.pairedAt, scope: typeof data.scope === 'string' ? data.scope : 'mcp:readonly' };
}

const fsIo = { writeFileSync, renameSync, unlinkSync, chmodSync };
function atomicWriteCredentials(file, value, io = fsIo) {
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    io.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
    io.renameSync(tmp, file);
  } catch (err) {
    try { io.unlinkSync(tmp); } catch { /* best effort */ }
    throw err;
  }
  io.chmodSync(file, 0o600);
  return file;
}

function writeCredentials(value, dirOverride) {
  const file = credentialsPath(dirOverride);
  const dir = dirname(file);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  atomicWriteCredentials(file, value);
  if (platform() !== 'win32') { try { chmodSync(dir, 0o700); } catch { /* best effort */ } }
  return file;
}

// 吊销成功后移除本机凭据：留着只会让 MCP 客户端拿着死令牌反复报错。缺文件视为已清理。
function clearCredentials(dirOverride) {
  try {
    unlinkSync(credentialsPath(dirOverride));
  } catch (err) {
    if (!err || err.code !== 'ENOENT') throw err;
  }
}

module.exports = { credentialsPath, readCredentials, writeCredentials, atomicWriteCredentials, clearCredentials, defaultUserDataDir };
