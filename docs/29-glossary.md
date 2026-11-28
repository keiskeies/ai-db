# 用户可见术语表

本表是 `docs/28-product-ux-optimization-plan.md` 第 B7 项的交付物：同一个概念在桌面、移动与文档里只用一个词。
`npm run verify:terms` 会扫描源码、e2e 与文档，命中「禁止混用」列即失败。

## 术语

| 概念 | 中文 | English | 禁止混用 |
|---|---|---|---|
| Agent | AI 助手 | AI Assistant | AI 数据库搭档 / AI Database Partner、AI 伙伴、AI 搭档、AI 助理、AI Helper |
| Offline model | 离线演示模型 | Offline demo model | Demo Reasoner、Local Reasoner、内置离线推理 |
| Dashboard | 仪表板 | Dashboard | 仪表盘、看板 |
| Toolbox | 工具箱 | Toolbox | 工具中心 |
| Permission mode | 权限模式 | Permission mode | 授权模式 |
| Approval | 审批 | Approval | 授权确认 |

## 规则

- 新增中文文案先定术语，再写进组件；组件里不硬编码未入库的中文（`npm run verify:i18n` 会把关）。
- 英文文案的权威来源是 `scripts/i18n/overrides-en.json`：机器翻译把「显示 AI 助手」译成 Show AI Helper、把「转为评测题」译成 Switch to assessment question 这类情况，都在这里改一次，避免下次翻译又冲掉。
- 本表约束的是**会被读到**的文字：界面文案、提示、错误信息、README 与文档。类名、事件名、provider 内部 id 不受约束——用户看不见的东西不需要统一。
- 「BI 看板」这类外部品类名（指别的软件）也在禁用语里，统一写「BI 报表」：读的人不需要知道我们内部叫它什么。
- 确实必须保留旧词时（例如引用别处的原文），在该行末尾加 `<!-- verify-terms-allow -->`，让豁免是可搜索的，而不是把整条规则关掉。

## 扫描范围

`scripts/verify-terms.mjs` 只扫会被读到的东西：

- 源码：`apps/desktop/src`、`apps/mobile/src`（跳过 `i18n`、`node_modules`、`dist`、`.expo`、`build`）；
- 验收：`scripts/e2e.mjs`（断言里的中文就是用户界面的一部分）；
- 文档：`README.md` 与 `docs/*.md`，但排除本表自身与 `docs/28-product-ux-optimization-plan.md`（那份文档正是用这些旧名字描述「要改掉什么」）。

翻译词库（`apps/desktop/src/i18n/locales/*.json`、`apps/mobile/src/i18n/*.json`）是 `npm run i18n:extract` 的产物：中文键必然来自源码，源码这一关把住即可；旧词随着下一轮 extract 自动消失。

## 已落地的一致性处理

- 「AI 数据库搭档」与旧的 `emptyAgentTitle` 词条已删除，桌面/移动的空状态标题统一用「AI 助手」（19 套词库早就有这个词，不需要新翻译）。
- provider preset 与错误信息由「内置离线推理」改为「离线演示模型」，与 `providers/local.ts` 的 label 对齐。
- 状态栏原来写死 `AI: Local` / `AI: <model>`，现在走 `tr("AI: {0}")`，离线时显示「离线演示模型」。
