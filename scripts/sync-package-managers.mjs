#!/usr/bin/env node
// D2 包管理器与便携版：把某个 GitHub Release 的资产翻译成各包管理器的清单。
//
//   Homebrew Cask  -> packaging/homebrew-cask/aidb-studio.rb
//   winget         -> packaging/winget/aidb-studio.winget.yaml
//   Scoop          -> packaging/scoop/aidb-studio.json
//
// 清单里只为「当前 release 实际发布的资产」写条目：URL 与 SHA256 都来自
// SHA256SUMS-windows / SHA256SUMS-macos（release 里的 checksum 文件），
// 找不到对应资产就跳过该渠道，绝不写一个下载回来是 404 的清单。
// 用法：
//   node scripts/sync-package-managers.mjs --tag v0.0.12 \
//     --dist dir-with-SHA256SUMS-* --owner keiskeies --repo ai-db \
//     [--out packaging] [--check]
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { pathToFileURL } from 'node:url';

const OUT_DEFAULT = 'packaging';

export function parseArgs(argv) {
  const args = { tag: null, dist: null, owner: null, repo: null, out: OUT_DEFAULT, check: false };
  for (let i = 0; i < argv.length; i += 1) {
    const value = argv[i];
    if (value === '--tag') args.tag = argv[++i] ?? null;
    else if (value === '--dist') args.dist = argv[++i] ?? null;
    else if (value === '--owner') args.owner = argv[++i] ?? null;
    else if (value === '--repo') args.repo = argv[++i] ?? null;
    else if (value === '--out') args.out = argv[++i] ?? null;
    else if (value === '--check') args.check = true;
  }
  if (!args.tag || !args.dist || !args.owner || !args.repo) {
    throw new Error('--tag, --dist, --owner and --repo are required');
  }
  return args;
}

function parseChecksums(distDir) {
  const sums = {};
  for (const name of ['SHA256SUMS-windows', 'SHA256SUMS-macos']) {
    const file = join(distDir, name);
    if (!existsSync(file)) throw new Error(`missing ${name} in --dist`);
    for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
      if (!line.trim()) continue;
      const [hash, ...rest] = line.trim().split(/\s+/);
      const target = rest.map((part) => part.replace(/^\*/, '')).join(' ');
      if (!/^[0-9a-f]{64}$/.test(hash)) throw new Error(`${name}: bad checksum line: ${line}`);
      sums[target] = hash;
    }
  }
  return sums;
}

export function artifactKey(name, version) {
  const skip = ['-migration', '.blockmap', '.yml', '.json', '.txt', '.apk', '.ipa'];
  if (skip.some((part) => name.includes(part))) return null;
  return name.replaceAll(version, '<version>');
}

function requireEntries(sums, version, keys) {
  for (const key of keys) {
    if (!Object.keys(sums).some((name) => artifactKey(name, version) === key)) {
      throw new Error(`release has no asset matching ${key}`);
    }
  }
}

export function buildManifests({ tag, owner, repo, sums, version }) {
  const release = `https://github.com/${owner}/${repo}/releases/download/${tag}`;
  const assets = Object.entries(sums)
    .map(([name, sha256]) => ({ name, sha256, key: artifactKey(name, version) }))
    .filter((entry) => entry.key);

  const byKey = (key) => assets.find((entry) => entry.key === key);
  const winSetup = byKey('AiDB-Studio-<version>-x64-setup.exe');
  const winPortable = byKey('AiDB-Studio-<version>-x64-portable.zip');
  const macDmg = byKey('AiDB-Studio-<version>-arm64.dmg');

  const cask = {
    cask: 'aidb-studio',
    version,
    homepage: `https://github.com/${owner}/${repo}`,
    desc: 'AI-native database studio with an autonomous agent',
    license: '?',
    url: macDmg ? `${release}/${macDmg.name}` : undefined,
    sha256: macDmg?.sha256,
    arch: 'arm64',
    appcast: `https://github.com/${owner}/${repo}/releases/latest`,
    auto_updates: true,
  };

  const winget = {
    Id: 'keiskeies.AiDBStudio',
    Version: version,
    Publisher: 'keiskeies',
    Homepage: `https://github.com/${owner}/${repo}`,
    License: 'Apache-2.0',
    Installers:
      winSetup || winPortable
        ? [
            ...(winSetup ? [{ Architecture: 'x64', InstallerType: 'nullsoft', InstallerUrl: `${release}/${winSetup.name}`, InstallerSha256: winSetup.sha256, Scope: 'user' }] : []),
            winPortable ? { Architecture: 'x64', InstallerType: 'zip', InstallerUrl: `${release}/${winPortable.name}`, InstallerSha256: winPortable.sha256 } : null,
          ].filter(Boolean)
        : undefined,
  };

  const scoop = winPortable
    ? {
        version,
        description: 'AI-native database studio with an autonomous agent',
        homepage: `https://github.com/${owner}/${repo}`,
        license: 'Apache-2.0',
        architecture: {
          '64bit': {
            url: `${release}/${winPortable.name}`,
            hash: winPortable.sha256,
          },
        },
        bin: ['AiDB Studio.exe'],
        notes:
          'The portable zip is the NSIS installer content without an installer: no registry entries, ' +
          'no admin rights, and uninstalling is just deleting the folder. User data still lives in ' +
          'your user profile (%APPDATA%\\AiDB Studio), so Scoop does not need to persist anything.',
      }
    : undefined;

  return { assets, release, byKey, cask, winget, scoop };
}

const caskTemplate = (cask) => `cask "aidb-studio" do
  version "${cask.version}"
  sha256 "${cask.sha256}"

  url "${cask.url}",
      verified: "github.com/keiskeies/ai-db/releases/download/"
  name "AiDB Studio"
  desc "AI-native database studio with an autonomous agent"
  homepage "${cask.homepage}"

  auto_updates true

  app "AiDB Studio.app"
end
`;

const wingetTemplate = (winget) => `# winget manifest — generated by scripts/sync-package-managers.mjs
# 提交到 microsoft/winget-pkgs 前，先运行 ` + '`winget validate`' + ` 校验。
PackageIdentifier: ${winget.Id}
PackageVersion: ${winget.Version}
PackageLocale: en-US
Publisher: ${winget.Publisher}
PublisherUrl: ${winget.Homepage}
PublisherSupportUrl: ${winget.Homepage}/issues
PackageName: AiDB Studio
PackageUrl: ${winget.Homepage}
License: ${winget.License}
ShortDescription: AI-native database studio
Tags:
  - database
  - sql
  - ai
  - agent
InstallerSwitches:
  Silent: /S
  SilentWithProgress: /S
Installers:
${winget.Installers
  .map((installer) => `  - Architecture: ${installer.Architecture}\n    InstallerType: ${installer.InstallerType}\n    InstallerUrl: ${installer.InstallerUrl}\n    InstallerSha256: ${installer.InstallerSha256}${installer.Scope ? `\n    Scope: ${installer.Scope}` : ''}`)
  .join('\n')}
ManifestType: singleton
ManifestVersion: 1.6.0
`;

const scoopTemplate = (scoop) => JSON.stringify(scoop, null, 2) + '\n';

function write(path, content) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

export function render(out, manifests) {
  const files = {};
  if (manifests.cask?.url && manifests.cask?.sha256) {
    files['homebrew-cask/aidb-studio.rb'] = caskTemplate(manifests.cask);
  }
  if (manifests.winget?.Installers?.length) {
    files['winget/aidb-studio.winget.yaml'] = wingetTemplate(manifests.winget);
  }
  if (manifests.scoop) {
    files['scoop/aidb-studio.json'] = scoopTemplate(manifests.scoop);
  }
  for (const [relativePath, content] of Object.entries(files)) {
    write(join(out, relativePath), content);
  }
  return files;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const version = args.tag.replace(/^v/, '');
  const sums = parseChecksums(args.dist);
  const manifests = buildManifests({ tag: args.tag, owner: args.owner, repo: args.repo, sums, version });
  const files = render(args.out, manifests);
  for (const [relativePath] of Object.entries(files)) {
    console.log(`generated ${relativePath}`);
  }
  if (args.check) {
    const errors = [];
    for (const [relativePath] of Object.entries(files)) {
      const full = join(args.out, relativePath);
      if (!existsSync(full)) errors.push(`missing ${relativePath}`);
    }
    if (errors.length) {
      console.error(errors.join('\n'));
      process.exit(1);
    }
    console.log(`check OK: ${Object.keys(files).length} manifest(s) existing`);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
