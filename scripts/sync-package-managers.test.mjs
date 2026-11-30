#!/usr/bin/env node
// D2 包管理器清单生成器的单元测试：纯函数级覆盖 artifactKey / buildManifests / render。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { artifactKey, buildManifests, render } from './sync-package-managers.mjs';

const VERSION = '0.0.12';
const SUMS = {
  'AiDB-Studio-0.0.12-x64-setup.exe': 'a'.repeat(64),
  'AiDB-Studio-0.0.12-arm64-setup.exe': 'b'.repeat(64),
  'AiDB-Studio-0.0.12-x64-portable.zip': 'c'.repeat(64),
  'AiDB-Studio-0.0.12-arm64.dmg': 'd'.repeat(64),
  'AiDB-Studio-0.0.12-x64.dmg': 'e'.repeat(64),
  'latest.yml': 'f'.repeat(64),
  'latest-linux.yml': 'g'.repeat(64),
  'AiDB-Studio-0.0.12-x86_64.AppImage': 'h'.repeat(64),
  'AiDB-Studio-0.0.12-amd64.deb': 'i'.repeat(64),
  'AiDB-Studio-0.0.12-x86_64.rpm': 'j'.repeat(64),
  'signing-windows.json': 'k'.repeat(64),
  'SHA256SUMS-windows': 'l'.repeat(64),
  'AiDB-Studio-0.0.12-x64-setup.exe.blockmap': 'm'.repeat(64),
  'AiDB-Studio-0.0.12-android.apk': 'n'.repeat(64),
  'AiDB-Studio-0.0.12-ios.ipa': 'o'.repeat(64),
};

test('artifactKey normalizes version to <version> and filters non-installer assets', () => {
  assert.equal(artifactKey('AiDB-Studio-0.0.12-x64-setup.exe', VERSION), 'AiDB-Studio-<version>-x64-setup.exe');
  assert.equal(artifactKey('AiDB-Studio-0.0.12-arm64.dmg', VERSION), 'AiDB-Studio-<version>-arm64.dmg');
  assert.equal(artifactKey('AiDB-Studio-0.0.12-x64.dmg', VERSION), 'AiDB-Studio-<version>-x64.dmg');
  assert.equal(artifactKey('latest.yml', VERSION), null);
  assert.equal(artifactKey('signing-windows.json', VERSION), null);
  assert.equal(artifactKey('AiDB-Studio-0.0.12-x64-setup.exe.blockmap', VERSION), null);
  assert.equal(artifactKey('AiDB-Studio-0.0.12-android.apk', VERSION), null);
});

test('buildManifests produces cask/winget/scoop entries only for published assets', () => {
  const manifests = buildManifests({ tag: `v${VERSION}`, owner: 'keiskeies', repo: 'ai-db', sums: SUMS, version: VERSION });
  assert.equal(manifests.cask.url, `https://github.com/keiskeies/ai-db/releases/download/v${VERSION}/AiDB-Studio-0.0.12-arm64.dmg`);
  assert.equal(manifests.cask.sha256, 'd'.repeat(64));
  assert.equal(manifests.winget.Installers.length, 2);
  const [nsis, zip] = manifests.winget.Installers;
  assert.equal(nsis.InstallerType, 'nullsoft');
  assert.equal(nsis.InstallerUrl.includes('-x64-setup.exe'), true);
  assert.equal(nsis.InstallerSha256, 'a'.repeat(64));
  assert.equal(zip.InstallerType, 'zip');
  assert.equal(zip.InstallerUrl.includes('-x64-portable.zip'), true);
  const scoop = manifests.scoop;
  assert.equal(scoop.architecture['64bit'].url.includes('-x64-portable.zip'), true);
  assert.equal(scoop.architecture['64bit'].hash, 'c'.repeat(64));
  assert.deepEqual(scoop.bin, ['AiDB Studio.exe']);
  assert.equal(scoop.persist, undefined);
});

test('buildManifests skips cask/scoop when the platform asset is missing', () => {
  const partial = { ...SUMS };
  delete partial['AiDB-Studio-0.0.12-arm64.dmg'];
  delete partial['AiDB-Studio-0.0.12-x64.dmg'];
  delete partial['AiDB-Studio-0.0.12-x64-portable.zip'];
  const manifests = buildManifests({ tag: `v${VERSION}`, owner: 'keiskeies', repo: 'ai-db', sums: partial, version: VERSION });
  assert.equal(manifests.cask.url, undefined);
  assert.equal(manifests.scoop, undefined);
  // Windows 资产还在 → winget 只出 NSIS。
  assert.equal(manifests.winget.Installers.length, 1);
  assert.equal(manifests.winget.Installers[0].InstallerType, 'nullsoft');
});

test('render writes exactly the files for the present manifests', () => {
  const out = mkdtempSync(join(tmpdir(), 'aidb-pm-'));
  const manifests = buildManifests({ tag: `v${VERSION}`, owner: 'keiskeies', repo: 'ai-db', sums: SUMS, version: VERSION });
  const files = render(out, manifests);
  const expected = [
    'homebrew-cask/aidb-studio.rb',
    'winget/aidb-studio.winget.yaml',
    'scoop/aidb-studio.json',
  ];
  assert.deepEqual(Object.keys(files).sort(), expected.sort());
  for (const [relativePath, content] of Object.entries(files)) {
    assert.ok(content.includes(VERSION), `${relativePath} embeds the version`);
  }
});

test('render with no cask asset leaves homebrew out', () => {
  const out = mkdtempSync(join(tmpdir(), 'aidb-pm-'));
  const partial = { ...SUMS };
  delete partial['AiDB-Studio-0.0.12-arm64.dmg'];
  delete partial['AiDB-Studio-0.0.12-x64.dmg'];
  delete partial['AiDB-Studio-0.0.12-x64-portable.zip'];
  const manifests = buildManifests({ tag: `v${VERSION}`, owner: 'keiskeies', repo: 'ai-db', sums: partial, version: VERSION });
  const files = render(out, manifests);
  assert.ok(!files['homebrew-cask/aidb-studio.rb']);
  assert.ok(!files['scoop/aidb-studio.json']);
  assert.ok(files['winget/aidb-studio.winget.yaml']);
});
