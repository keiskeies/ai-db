import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, renameSync, unlinkSync, chmodSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { atomicWriteCredentials } from '../bin/credentials.mjs';

test('atomicWriteCredentials 原子写入并保持有效内容', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aidb-cli-cred-'));
  try {
    const file = join(dir, 'creds.json');
    const io = { writeFileSync, renameSync, unlinkSync, chmodSync };
    atomicWriteCredentials(file, { url: 'http://127.0.0.1:8787', token: 't1', deviceId: 'd1', pairedAt: '2026-11-29T00:00:00Z' }, io);
    assert.equal(existsSync(file), true);
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal(parsed.url, 'http://127.0.0.1:8787');
    assert.equal(parsed.token, 't1');
    assert.equal(parsed.deviceId, 'd1');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('rename 失败时旧凭据不丢失且抛出错误', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aidb-cli-cred-'));
  try {
    const file = join(dir, 'creds.json');
    const io = { writeFileSync, renameSync: () => { throw new Error('rename blocked'); }, unlinkSync, chmodSync };
    assert.throws(() => atomicWriteCredentials(file, { url: 'x', token: 'y' }, io), /rename blocked/);
    assert.equal(existsSync(join(dir, 'creds.json.0.tmp')), false, '临时文件应被清理');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
