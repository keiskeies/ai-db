import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isPlainHttpPublicOrigin, loadConfig } from '../src/config';

function tempHome(): string {
  return mkdtempSync(join(tmpdir(), 'aidb-public-url-'));
}

function clean(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    /* Windows 句柄释放延迟 */
  }
}

test('isPlainHttpPublicOrigin：公网主机名被识别为公网明文 http', () => {
  assert.equal(isPlainHttpPublicOrigin('http://db.example.com'), true);
  assert.equal(isPlainHttpPublicOrigin('http://41.168.0.99'), true);
});

test('isPlainHttpPublicOrigin：回环/局域网/私网地址不算公网', () => {
  assert.equal(isPlainHttpPublicOrigin('http://localhost:8787'), false);
  assert.equal(isPlainHttpPublicOrigin('http://127.0.0.1:8787'), false);
  assert.equal(isPlainHttpPublicOrigin('http://10.0.0.5:8787'), false);
  assert.equal(isPlainHttpPublicOrigin('http://192.168.1.5:8787'), false);
  assert.equal(isPlainHttpPublicOrigin('http://172.16.0.9:8787'), false);
  assert.equal(isPlainHttpPublicOrigin('http://[::1]:8787'), false);
  assert.equal(isPlainHttpPublicOrigin('http://raspberry.local'), false);
  assert.equal(isPlainHttpPublicOrigin('http://nas.internal'), false);
});

test('isPlainHttpPublicOrigin：https 一律不算公网明文', () => {
  assert.equal(isPlainHttpPublicOrigin('https://db.example.com'), false);
  assert.equal(isPlainHttpPublicOrigin('https://41.168.0.99'), false);
});

test('loadConfig：AIDB_PUBLIC_URL=http 公网域名被拒绝并给出明确错误', () => {
  const dir = tempHome();
  try {
    assert.throws(
      () => loadConfig({ home: dir, publicUrl: 'http://db.example.com' }),
      (err: any) =>
        err instanceof Error
        && /http/.test(err.message)
        && /不安全/.test(err.message)
        && /HTTPS/.test(err.message),
    );
  } finally {
    clean(dir);
  }
});

test('loadConfig：AIDB_PUBLIC_URL=http 公网 IP 被拒绝', () => {
  const dir = tempHome();
  try {
    assert.throws(
      () => loadConfig({ home: dir, publicUrl: 'http://41.168.0.99' }),
      (err: any) => err instanceof Error && /不安全/.test(err.message),
    );
  } finally {
    clean(dir);
  }
});

test('loadConfig：局域网 http 配对地址仍然允许', () => {
  const dir = tempHome();
  try {
    const config = loadConfig({ home: dir, publicUrl: 'http://192.168.1.5:8787' });
    assert.equal(config.publicUrl, 'http://192.168.1.5:8787');
  } finally {
    clean(dir);
  }
});

test('loadConfig：回环 http 与 https 公网地址仍然允许', () => {
  const dir = tempHome();
  try {
    const loopback = loadConfig({ home: dir, publicUrl: 'http://127.0.0.1:5180' });
    assert.equal(loopback.publicUrl, 'http://127.0.0.1:5180');
    const https = loadConfig({ home: dir, publicUrl: 'https://db.example.com' });
    assert.equal(https.publicUrl, 'https://db.example.com');
  } finally {
    clean(dir);
  }
});
