import { useState } from 'react';
import { Check, Copy, ShieldQuestion } from 'lucide-react';
import { t as tr } from '../i18n';
import { desktopBridge } from '../lib/desktop';

type Cmd = { label: string; cmd: string };

/**
 * 应用内离线安装指引（A6 验收 5）：断网也能看到「首启被拦怎么办 + 怎么自证来源」。
 * 内容与发布页顶部的 “First launch & integrity” 保持一致，只是搬进应用内、可复制。
 * 未签名是当前的预期状态（零预算，签名 blocked-on-funding），文案如实写，不假装能自动更新。
 */
export function InstallGuide() {
  const [copied, setCopied] = useState<string | null>(null);
  const platform = desktopBridge?.platform ?? (typeof navigator === 'undefined' ? undefined : /win/i.test(navigator.platform) ? 'win32' : /mac/i.test(navigator.platform) ? 'darwin' : 'linux');

  const copy = async (id: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(id);
      window.setTimeout(() => setCopied((c) => (c === id ? null : c)), 1800);
    } catch {
      /* 剪贴板被拒（如 http 页）就静默，用户仍可手动复制 */
    }
  };

  const macOs: Cmd[] = [
    { label: tr("校验下载（在保存目录执行）"), cmd: "shasum -a 256 -c SHA256SUMS-macos" },
    { label: tr("被拦截时（校验通过后）去除隔离标记"), cmd: 'xattr -dr com.apple.quarantine "/Applications/AiDB Studio.app"' },
  ];
  const win: Cmd[] = [
    { label: tr("校验下载（PowerShell，在保存目录执行）"), cmd: "Get-FileHash AiDB-Studio-*-setup.exe -Algorithm SHA256" },
    { label: tr("对照 SHA256SUMS-windows 中对应文件的哈希"), cmd: "findstr /I \"-setup.exe\" SHA256SUMS-windows" },
  ];
  const linux: Cmd[] = [
    { label: tr("让 AppImage 可执行"), cmd: "chmod +x AiDB-Studio-*-AppImage && ./AiDB-Studio-*.AppImage" },
    { label: tr("校验下载"), cmd: "sha256sum -c SHA256SUMS-linux" },
  ];

  const blocks: Array<{ key: string; title: string; steps: string[]; cmds: Cmd[]; show: boolean }> = [
    {
      key: 'mac',
      title: tr("macOS · 三步"),
      steps: [
        tr("下载 .dmg，打开后把 AiDB Studio 拖进「应用程序」。"),
        tr("首启被 Gatekeeper 拦截：右键应用 → 打开 → 打开，或「系统设置 → 隐私与安全性 → 仍要打开」（macOS 15+）。不要 spctl --master-disable 全局关 Gatekeeper。"),
      ],
      cmds: macOs,
      show: platform === 'darwin',
    },
    {
      key: 'win',
      title: tr("Windows · 三步"),
      steps: [
        tr("下载 setup.exe。"),
        tr("SmartScreen 提示「未知发布者」→ 更多信息 → 仍要运行。「未知发布者」是未签名包的预期状态，安装包没坏。"),
      ],
      cmds: win,
      show: platform === 'win32',
    },
    {
      key: 'linux',
      title: tr("Linux · 两步"),
      steps: [
        tr("AppImage 赋可执行权限后运行；deb/rpm 走包管理器安装。"),
      ],
      cmds: linux,
      show: platform === 'linux',
    },
  ];

  // 断网/无 platform 信息时把三块都列出来，让用户按自己系统挑。
  const visible = blocks.filter((b) => b.show);
  const shownBlocks = visible.length ? visible : blocks;

  const provenance: Cmd = {
    label: tr("构建来源证明（可选，任选平台）"),
    // 这是给用户复制粘贴的 shell 命令，占位符保持非 CJK，避免被当作未包裹文案。
    cmd: 'gh auth login && gh attestation verify <artifact> --repo keiskeies/ai-db',
  };

  const macManualUpdate = tr("未签名 macOS 包不能原地更新。出现新版本时，手动下载新 .dmg 重新打开即可——不会自动下载安装，这是未签名构建的预期行为，不是故障。");

  return (
    <div className="install-guide" data-testid="install-guide">
      <div className="install-guide-head">
        <ShieldQuestion size={14} />
        <span>{tr("安装前先看一步")}</span>
        <span className="badge">{tr("未签名发布")}</span>
      </div>
      <p className="desc">
        {tr("当前版本未做代码签名：macOS 首次启动会被 Gatekeeper 拦一下、Windows 会提示未知发布者，这是预期状态，不是安装包损坏。按下面步骤放行，并用校验和自证来源。")}
      </p>

      {shownBlocks.map((block) => (
        <div className="install-block" key={block.key} data-testid={`install-${block.key}`}>
          <div className="install-block-title">{block.title}</div>
          {block.steps.map((step, i) => (
            <div className="install-step" key={i}>
              <span className="install-step-num">{i + 1}</span>
              <span>{step}</span>
            </div>
          ))}
          {block.cmds.map((c, i) => (
            <div className="cmd-row" key={block.key + '-' + i}>
              <div className="cmd-row-top">
                <span className="cmd-label">{c.label}</span>
                <button
                  className="link-btn"
                  onClick={() => void copy(block.key + '-' + i, c.cmd)}
                  data-testid={`install-copy-${block.key}-${i}`}
                >
                  {copied === block.key + '-' + i ? <Check size={11} /> : <Copy size={11} />} {copied === block.key + '-' + i ? tr("已复制") : tr("复制")}
                </button>
              </div>
              <pre className="code-block-small">{c.cmd}</pre>
            </div>
          ))}
        </div>
      ))}

      <div className="cmd-row">
        <div className="cmd-row-top">
          <span className="cmd-label">{provenance.label}</span>
          <button className="link-btn" onClick={() => void copy('provenance', provenance.cmd)} data-testid="install-copy-provenance">
            {copied === 'provenance' ? <Check size={11} /> : <Copy size={11} />} {copied === 'provenance' ? tr("已复制") : tr("复制")}
          </button>
        </div>
        <pre className="code-block-small">{provenance.cmd}</pre>
      </div>

      <p className="hint">{macManualUpdate}</p>
    </div>
  );
}
