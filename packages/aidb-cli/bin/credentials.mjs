import { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync, renameSync, unlinkSync } from 'node:fs';
import { homedir, platform } from 'node:os';
import { dirname, join, resolve } from 'node:path';

/** 本地 CLI 凭据文件。与 MCP 用同一套存储语义，但目录/变量名独立，避免两个通道互相踩凭据。 */
export function credentialsPath() {
  if (process.env.AIDB_CLI_CREDENTIALS) return resolve(process.env.AIDB_CLI_CREDENTIALS);
  if (platform() === 'win32') {
    const base = process.env.APPDATA || join(homedir(), 'AppData', 'Roaming');
    return join(base, 'aidb-cli', 'credentials.json');
  }
  const base = process.env.XDG_CONFIG_HOME || join(homedir(), '.config');
  return join(base, 'aidb-cli', 'credentials.json');
}

export function readCredentials() {
  const file = credentialsPath();
  if (!existsSync(file)) {
    throw new Error('未找到 CLI 配对凭据，请先运行：npx -y @aidb-studio/cli pair');
  }
  let data;
  try {
    data = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    throw new Error('CLI 配对凭据已损坏，请重新运行：npx -y @aidb-studio/cli pair');
  }
  for (const key of ['url', 'token', 'deviceId', 'pairedAt']) {
    if (typeof data[key] !== 'string' || !data[key]) {
      throw new Error('CLI 配对凭据字段不完整，请重新运行：npx -y @aidb-studio/cli pair');
    }
  }
  return { url: data.url, token: data.token, deviceId: data.deviceId, pairedAt: data.pairedAt };
}

const fsIo = { writeFileSync, renameSync, unlinkSync, chmodSync };

/** 原子替换：先写同目录临时文件，再 rename 覆盖；rename 失败时旧凭据不丢失。 */
export function atomicWriteCredentials(file, value, io = fsIo) {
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

export function writeCredentials(value) {
  const file = credentialsPath();
  const dir = dirname(file);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  atomicWriteCredentials(file, value);
  if (platform() !== 'win32') {
    try { chmodSync(dir, 0o700); } catch { /* best effort */ }
  }
  return file;
}
