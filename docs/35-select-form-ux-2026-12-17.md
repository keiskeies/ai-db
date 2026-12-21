# 下拉与表单交互体验优化计划（可筛选 Select 二期）

> 版本基线：对应应用 0.0.12（提交 `5b788c5` 起算）· 日期：2026-12-17 · 状态：待评审
> 关联：[UI/UX 设计](./03-ui-ux-design.md) · [产品与体验优化方案](./28-product-ux-optimization-plan.md) · [术语表](./29-glossary.md) · [交付与验证](./06-delivery-and-verification.md)
> 落地范围：仅 `apps/desktop`（渲染层）；`Combo` 与网关侧不在本计划内。
> 本文所有「实测」均在 2026-12-17 本机对源码复核，行号可直接跳转。

---

## 0. 背景与动机

`5b788c5` 给共享 `Select` 加了自带匹配搜索（选项 ≥8 显示搜索框、命中分组名整组可见）。上线后复盘了 27 个组件文件里的 **92 处 `<Select>` 用法**与弹层键盘链路，发现同类摩擦还散落着：命中不高亮、中文打不出拼音、误点丢表单、打错字不能一键清空、键盘光标读屏器读不到。

本计划把这些「同一个味道」的小改进收成一个连贯方案：**让选项多的地方找得到，让填了半天的表单丢不掉。**

### 0.1 实测现状（立项依据，行号已复核）

| 事实 | 证据 |
|---|---|
| `<Select>` 在渲染层共 **92 处**、跨 27 个文件 | `grep -c "<Select" apps/desktop/src` |
| 引擎选择器 **41 个引擎 / 13 个非空分组**（候选 14 组，「其它」为空） | `ConnectionModal.tsx:17-32` `GROUP_ORDER`、`:56` `GROUPED_ENGINES`；解析 `packages/core/src/engines.ts` 实测分布：PostgreSQL 系 9、MySQL 系 8、图 4、OLAP 4、向量 3，其余 1–2 |
| 搜索命中**不做高亮**，只过滤 | `ui.tsx:221-231` `visible`；`:422` `.select-item-label` 直接输出 `{node.label}` |
| 中文 label **无法用拼音命中** | `ui.tsx` `readSelectNodes`：`text` 仅当子节点是 `string` 或 `number` 时才参与匹配，富文本回退成 `value`；匹配只有 `toLowerCase().includes` |
| 搜索框阈值硬编码 8 项 | `ui.tsx:217` `items.length >= 8` |
| `Modal` **没有任何未保存守卫**，遮罩 / × / `Esc` 直接丢内容 | `ui.tsx:47-78`，全库无 `dirty` 相关实现 |
| `Esc` 会**同时关掉外层弹窗**：弹窗在 `window` 上以**捕获相位**监听，下拉在 React 冒泡阶段监听 | `ui.tsx:74` `addEventListener('keydown', onKey, true)` 对 `ui.tsx:306-314` |
| 搜索框**没有一键清除** | 全库无 `type="search"`；`Sidebar.tsx` 侧栏搜索、`Select` 搜索框均无清除按钮 |
| 键盘光标只视觉高亮，**读屏器不播报** | 弹层无 `aria-activedescendant`（全库 0 处），仅 `.cursor` 类 |
| 多选无共享原语：「列显示管理」是 `DataView.tsx:173/970` 手写弹窗 | `grep visibleColumns` |

---

## 1. 目标与非目标

**目标**

1. 搜索命中可见：命中片段在选项里高亮，一眼看清这条为什么被留下。
2. 中文可用：打拼音（首字母优先）能命中中文 label 与分组名。
3. 不丢数据：有未保存内容的弹窗关闭前必须确认，复用既有 `askConfirm`，不新造对话框。
4. 输入可反悔：搜索框一键清空并保持焦点。
5. 常用可辨识：长列表能标出「最近使用」。
6. 补一个共享多选原语，替掉手搓的列显隐弹窗（后续敏感列 / 导出列复用）。
7. 无障碍补齐：键盘光标项对读屏器可见。

**非目标**

- 不改 `Combo`：它有自由输入语义，另有 e2e 断言（`e2e.mjs:1049-1060`），改了波及检索历史。
- 不引入组件库（Radix / Headless UI / MUI）。`docs/03` §5.1 的既定原则是**绘制权在应用手里**，换库等于重做一遍主题。
- 不做虚拟列表改造：`DataGrid` 已有窗口化渲染（`rows.slice(visibleStart, visibleEnd)`）+ sticky 表头。
- 不动 SQL 编辑器：已是 CodeMirror 6 + SQL 补全 + 格式化，没有缺口。
- 不改网关接口、权限模式或任何安全边界。
- 不改触发器（`.select-trigger`）形态与 `data-testid`，避免视觉错位与 e2e 断言漂移。

---

## 2. 兼容性与回归防线（动手前必读）

共享 `Select` 被 `scripts/e2e.mjs` 直接按 DOM 断言。下面四条是**硬约束**，任何工作项都不得违反——**注意三类选择器语义不同，混淆就会写出「本地绿、CI 红」的改动**：

| # | e2e 断言 | 匹配语义 | 对本计划的限制 |
|---|---|---|---|
| C1 | `e2e.mjs:914-915` 引擎菜单 `[data-value]` 计数**恰好 41** | Playwright `locator()` 匹配**所有后代** | 任何新增节点（最近使用段、清除按钮、分组别名容器）**一律不得带 `data-value`**；带了就 >41，直接失败 |
| C2 | `e2e.mjs:916-933` 分组归属：`el.children` 逐个走，遇 `.select-group` 开新组，后续 `[data-value]` 归入当前组；断言 `groups.length >= 8` 且「文档→mongodb」「向量→qdrant」「图→neo4j」在各自组里 | 只走**直接子节点** | 新增分组头类节点会把后续选项**错挂**到新组名下 → 「向量→qdrant」失败。所以「最近使用」**禁止**复用 `.select-group` 类名，**且禁止把选项移到它原本所在分组之前** |
| C3 | `e2e.mjs:4515-4526` 取 `.select-menu` **自身** computed `backgroundColor` 的 RGB 均值，断言暗色主题下是深色底（防系统白底回归） | 元素自身样式 | 不得把背景挪到子节点或换掉 `.select-menu` 底色 |
| C4 | `e2e.mjs:211-226` `pick()` 点 `[data-value=…]`、按 `hasText` 点 `.select-menu-item` | 后代 / 文本包含 | 命中高亮的 `<mark>` 包在文本内**不影响** `hasText`；但禁止把 label 拆成多个兄弟节点，或把可点区域挪出 `.select-menu-item` |

另有一条既有结构事实，决定了 W3 的技术路线：

- **`Select` 弹层不是 portal**：`ui.tsx` 未用 `createPortal`（全库仅 `DashboardView` / `ChartView` 用），弹层 `<div class="select-menu">` 渲染在 `Select` 原位置（`ui.tsx:369-374`），在弹窗里时它就在 `.modal` 子树内。因此事件仍会冒泡到 `window`——W3 靠这一点修，见 §3-W3。

---

## 3. 工作项分解

W1、W4、W7 互不冲突可并行；W3 因牵动 e2e 关闭路径，单独一个提交。

### W1 搜索命中片段高亮（P0，约 0.5 天）

**设计**：查询非空时把选项文本里命中的连续片段包进 `<mark class="hit">`，底色 `--accent-soft`、字色 `--text-primary`。

**实现要点**

- 新增**模块内私有**纯函数 `highlight(text, q): ReactNode`。大小写不敏感、命中多次全部高亮；`q` 为空时**原样返回文本节点**，不产生额外 DOM——保证未搜索时的 DOM 与现在逐字节一致（C1/C2/C4 全部安全）。
- 命中判定复用 `visible` 的三级匹配（label / `value` / 分组名）：命中哪级高亮哪级。**分组名命中时不给整组加 `<mark>`**（否则满屏底色）；分组头自身若命中可高亮，其 `textContent` 不变，C2 的 `label.includes(...)` 不受影响。
- 只处理纯文本 label（`text` 已是 `string`）；富文本 label 原样返回。
- CSS：`.select-item-label mark { background: var(--accent-soft); color: var(--text-primary); border-radius: 2px; }`。**只准用已定义 token**，`verify:controls` 会静态查 `var(--x)` 是否有定义。

**涉及文件**：`apps/desktop/src/components/ui.tsx`、`apps/desktop/src/styles/app.css`

**验收**

- 引擎菜单输 `mon` → 只剩 MongoDB 且 `Mon` 有底色；
- 空查询时 `document.querySelectorAll('.select-menu mark').length === 0`；
- `npm run e2e` 的 C1（41 项）与 C2（分组归属）仍通过。

### W2 中文拼音匹配（P0，分两步）

**W2a 分组拼音别名（P0，约 0.5 天，零依赖）**：分组 label 只有 14 个候选，维护一张显式别名表（「向量」→ `xl`、「文档」→ `wd`、「图」→ `t`、「键值」→ `jz`、「时序」→ `sx`、「关系型 · MySQL 系」→ `gxx`/`mysql`…），在 `visible` 的 `groupHit`（`ui.tsx:225`）旁并联一路别名比对。零依赖零体积，直接覆盖最痛的「整组」场景。别名表按 `GROUP_ORDER` 的字面量建，加一条单测：**每个分组 label 都必须在别名表里出现**，防止将来加分组忘配别名。

**W2b 选项全量拼音（P1，约 1 天，先决策）**：

| 路线 | 做法 | 代价 |
|---|---|---|
| A 引拼音匹配库 | 依赖方提供汉字→拼音索引 | **体积必须实测再决策**：安装器现约 146.6 MB，`docs/d1-budget.json` 上限 180,000,000 字节（余量约 26 MB）；须给出引入前后 `dist` 与安装器字节差实测，不许拍脑袋填数 |
| B 自持紧凑索引 | 只对**实际出现在 UI 的中文串**离线生成拼音首字母表，构建期产出常量映射 | 无运行期依赖，但需要一个生成脚本 + 一条「索引与源码中文串不漂移」的静态检查（与 `verify:controls` 同族思路） |

**默认建议**：先做 W2a；W2b 走路线 B，覆盖率不足（引擎名多语言混排）时再议 A。**决策点见 §7-D1。**

**涉及文件**：`components/ui.tsx`、新增 `apps/desktop/src/lib/pinyinAlias.ts` + 对应测试。注意 `apps/desktop/package.json` 的 `test` 是**显式文件白名单**（非 glob），新测试不登记就永远不跑——这是本仓库的已知坑。

### W3 弹窗未保存守卫 + `Esc` 冒泡修复（P0，约 1.5 天）

**本计划唯一的丢数据风险修复。** 实现路线按源码实况修正过一次：

> ❌ **不采用的写法**：在 `onMenuKeyDown` 的 `Escape` 分支加 `event.stopPropagation()`。
> 原因：`Modal` 的监听是 `window.addEventListener('keydown', onKey, true)`（`ui.tsx:74`，**捕获相位**），捕获相位从 window 往下走，**先于** `.select-menu` 上 React 的冒泡阶段处理器执行。在冒泡阶段调 `stopPropagation()` 时，弹窗早就关完了。

**采用的写法**：把弹窗监听从捕获相位改为**冒泡相位**，并让「已被下层消费」的事件不再触发关闭：

1. `ui.tsx:74` → `window.addEventListener('keydown', onKey)`（去掉 `true`）；
2. `onKey` 的 `Escape` 分支加放行条件：`if (event.defaultPrevented) return;`，并按下一小节补上浮层信号（**仅这一条不够，见下方两类消费者**），否则才 `onCloseRef.current()`；
3. 下拉侧**无需改动**——`ui.tsx:310` 本来就调了 `event.preventDefault()`，改成冒泡相位后这个既有调用正好成为「本层已消费」的信号。
4. 弹层在 `.modal` 子树内（§2 末），冒泡相位一定能收到，不依赖 portal。

**必须一并处理的两类 Esc 消费者**。`defaultPrevented` 只对「弹窗子树内部」的处理器有效（事件要先冒泡过子树才到 window）：

| 消费者 | 监听位置 | 改相位后的表现 | 处理 |
|---|---|---|---|
| `Select` 弹层（`ui.tsx:309-313`）、`Combo`（`ui.tsx:539-542`） | React 冒泡，挂在弹窗子树内的元素上 | ✅ 天然修好：二者的 `preventDefault()` 在事件抵达 window 之前发生 | 不改 |
| `AskDialog`（`AskDialog.tsx:90-94`）、`ContextMenu`（`ContextMenu.tsx:33-37`） | **window 冒泡**，且注册晚于弹窗（浮层总是后打开） | ❌ 同一目标上的同相位监听按**注册顺序**执行：弹窗的先跑，此时 `defaultPrevented` 仍是 false → 在确认框上按 Esc，底层弹窗跟着关，比现状更糟 | 见下 |

所以下拉那一类不用动，浮层这一类必须补一个「谁在消费 Esc」的信号。两种写法，选其一即可：

- **推荐（约 20 行，通用）**：`ui.tsx` 导出模块级 Esc 层计数（`pushEscLayer()` 返回卸载函数），`AskDialog` 与 `ContextMenu` 在打开期间注册；`Modal` 的 `Escape` 分支改为 `if (event.defaultPrevented || escLayers() > 0) return;`。语义直白：「有比自己更高层的浮层在处理 Esc，就不关」。
- **最小（约 5 行，只解本项）**：`Modal` 内加 `confirmingRef`，发起确认前置真、结算后清零，`Escape` 分支遇到为真直接 return。能挡住「确认框打开后再按 Esc」这条路径，但挡不住弹窗内右键菜单的 Esc。

选最小写法就要在提交说明里写明「弹窗内右键菜单的 Esc 仍会连带关窗」这个残留边界，别让它变成隐形回归。

**⚠️ 本项最大风险：e2e 的关闭路径会变。** `scripts/e2e.mjs` 有 **30 处**通过 `.modal-head .icon-btn` 关弹窗、**17 处**按 `Escape`，其中至少 3 处（`:966`、`:1179`、`:4640`）是在**已经填过字段**的连接弹窗上点的。加守卫后这些点会先弹出「放弃更改？」，后续步骤全部走偏。两种处理，**开工前先选定**：

| 方案 | 做法 | 评价 |
|---|---|---|
| 甲（推荐） | 守卫只接**新建连接**一处；同提交内把这 3 处 e2e 关闭点改为「点关闭 → 若出现 `[data-testid="ask-confirm"]` 则确认」的小 helper | 改动可控、覆盖最痛场景；helper 可复给后续弹窗 |
| 乙 | 一次接 5 个弹窗 + 全面改 e2e 关闭路径 | 面大，容易在无关用例上连环红，不建议与守卫同批 |

**未保存守卫的设计**

1. `Modal` 新增可选 `dirty?: boolean`；为真时关闭动作（遮罩 / × / `Esc`）不立即 `onClose`，而是 `await askConfirm({ message: tr('放弃更改？'), confirmLabel: tr('放弃更改'), danger: true })`，确认后才关。 `AskOptions` 现有字段（`AskDialog.tsx:1-9`：`title? / message / detail? / confirmLabel? / cancelLabel? / danger`）**已够用，`AskDialog` 自身零改动**。
2. **复用 `AskDialog` 的 `askConfirm`**（`components/AskDialog.tsx`），不新造确认框：它已有 `.modal.ask-modal` 外观、`data-testid="ask-confirm"`、`z-index 105`，语言与主题都跟手。
3. **dirty 判定纪律**：不在各表单手写字段比对。提供 `useDirty(initial)` 小 hook，打开时拍一次快照、`JSON.stringify` 浅比对。**宁可漏报不可误报**——误报会让用户每次都多点一下确认，比不守卫更烦。
4. 首批接入（方案甲只接第 1 项，其余按乙另批）：`ConnectionModal`、`CreateObjectDialog`、`RedisKeyCreateDialog`、`DocumentEditDialog`、`SettingsModal` 表单页。

**已知取舍**：`Esc` 改为「只退一层」，手感变化是**故意的**（对齐原生菜单），写进 `docs/03` §5。

**涉及文件**：`components/ui.tsx`（`Modal` + Esc 层计数）、`AskDialog.tsx` 与 `ContextMenu.tsx`（各加一行注册调用）、首批弹窗、`scripts/e2e.mjs`、`docs/03-ui-ux-design.md`

**验收**：新建连接填一半 → 点遮罩 → 出现「放弃更改？」，选「保留编辑」内容仍在；下拉打开时按 `Esc` 只收下拉、弹窗留着；`npm run e2e` 全绿。

### W4 搜索框一键清除（P1，约 0.3 天）

- `query` 非空时在搜索框右侧显示 × 按钮（`lucide-react` 的 `X`，11px），点击清空并**保持输入框焦点**。
- 该按钮**不带 `data-value` / `.select-group`**（C1/C2）。它在搜索框容器里，不进 `.select-menu-item`。
- `Esc` 语义不变（仍是「关弹层」），避免与 W3 的确认逻辑互相纠缠。
- 侧栏搜索框同步加 ×（`Sidebar.tsx`，保留 `data-testid="sidebar-search"` 不变）。
- 文案：`清除`（19 个语言目录**已存在**，零目录改动）。

### W5 最近使用（P1，约 1 天）

**⚠️ 直觉做法会撞 C1/C2，先说清楚。** 最常见实现是「在列表顶部再渲染一遍最近项」——那会新增 `[data-value]` 节点，C1 的 41 变成 41+N，**必红**；「把最近项移到列表最前」则会把 `qdrant` 之类移出原分组，C2 的「向量→qdrant」**必红**。两条路都不能默认用。

**采用的设计（零 DOM 结构变化）**

1. 选中一项时把 `(Select 的 data-testid, value)` 记入偏好，走 `store.ts` 既有的 `readUiPrefs` / `saveUiPrefs`（与 `hiddenColumns` 同一套 `localStorage` 通道），**每个 Select 上限 6 条**，LRU 淘汰。
2. 渲染上**只给命中的既有 `.select-menu-item` 加一枚小图标 / 类名**（`.is-recent` + `Clock` 图标，放在 label 之后、不新增 `data-value`），**不重排、不复制、不加分组头**。搜索框保持原有顺序与分组归属。
3. 触发条件：`recent` 显式开启 + 选项 ≥8 + 无查询词 + 已有历史记录（首次使用时无任何 DOM 变化，e2e 首屏断言完全不受影响）。

**进阶变体（默认不做，需拍板）**：真要「置顶」就必须同批改 `e2e.mjs:916-933` 的分组断言，并说明为何分组归属可以让位给排序——这把一个体验小利换成了改契约，性价比明显更差。若坚持置顶，另立计划，不要塞进本项。

- 提供「清空最近使用」入口（在搜索框 placeholder 右侧或搜索行尾部一个小按钮）。
- 文案：`最近使用`（**已存在**）、`清空最近使用`（**新增**）。
- 开关：`Select` 加 `recent?: boolean`，默认 `false`，**只在引擎选择器与模型选择器上开启**，其余保持现状。

### W6 共享多选 Select（P2，约 1.5 天）

- 新增 `MultiSelect`（与 `Select` 同文件、同主题，弹层复用 `.select-menu` 以继承 C3 的底色约束），带搜索、全选 / 清空，已选项在触发器上以计数显示（`已选 3 项`），不撑高行内布局。
- 键盘：`↑↓` 移动、**空格勾选且不关闭弹层**、`Enter` 提交关闭——与单选语义不同，必须在 `docs/03` §5 分列写清，否则后续会照单选改坏多选。
- 首个用户：`DataView.tsx:970` 的「列显示管理」换成 `MultiSelect`，删掉手写弹窗；`hiddenColumns` 的按表记忆与「恢复默认列」语义不变。
- 注意 C1 的教训同样适用：勾选项**不要**用 `data-value` 之外的第二套身份属性，保持 `data-value` 为唯一身份。

### W7 无障碍补齐（P1，约 0.5 天）

- 选项补稳定 `id`，弹层加 `aria-activedescendant={当前光标项 id}`，搜索框加 `role="combobox"` + `aria-expanded` + `aria-controls`。
- `id` 必须**每实例唯一**（`useId()`），否则同屏两个 Select 会串。
- `aria-activedescendant` 指向既有 `.select-menu-item`，不新增 DOM；属性不是 class 也不是 `data-value`，C1–C4 全安全。

---

## 4. 交互规范补充（落地后并入 `docs/03` §5）

| 控件 | 规范 |
|---|---|
| 下拉 | …（原文不动）… 选项 ≥8 自动在弹层顶部提供匹配搜索框，命中片段 accent 底色高亮；命中分组名时整组可见；查询非空时出现 × 清除 |
| 下拉键盘 | `↑↓` 移动、`Enter` 选中、空格选中（搜索框内空格 = 打字）、`Home`/`End` 跳首尾（搜索框内留给文本光标）、`Esc` 关闭并回焦**且不关闭外层弹窗** |
| 多选下拉 | 同上，但空格 = 勾选、`Enter` = 提交关闭；触发器显示「已选 N 项」 |
| 弹窗 | 有未保存内容时关闭需确认（复用 `askConfirm`）：确认文案「放弃更改？」，主按钮「放弃更改」、次按钮「保留编辑」 |

---

## 5. i18n 影响

| 文案 | 19 个语言目录 | 动作 |
|---|---|---|
| `输入关键词`、`无结果`、`清除`、`最近使用`、`取消`、`确定` | **已存在** | 直接用 |
| `放弃更改`、`保留编辑`、`清空最近使用`、`已选 {n} 项` | **缺失** | 落地时 `npm run i18n:extract` 生成，并补 18 个非中英语种译文 |

> ⚠️ **既有债务不在本计划内**：`npm run verify:i18n` 当前有 **198 个缺口**，全部来自仓库另一批未提交的「本机 MCP / 固定端口」改动（`本机 MCP 客户端`、`启用本机 MCP`、`固定端口` 等键缺 18 个语种译文），与本计划无关。开工前先决定那批债怎么还（补译或回退），否则门禁一路红，本计划的增量无法自证清白。见 §7-D4。

---

## 6. 术语、体积与样式约束

- 术语按 `docs/29-glossary.md`：用「仪表板 / 工具箱 / 权限模式 / 审批 / AI 助手」，`npm run verify:terms` 会扫源码、`scripts/e2e.mjs` 与 `docs/`（本次实测 202 文件 0 违规）。
- 体积红线见 `docs/d1-budget.json`：安装器上限 180,000,000 字节（0.0.12 x64 setup 实测约 146.6 MB），冷启动回归上限 5000 ms。W2b 引依赖前必须先出实测字节差。
- 样式只准用已定义 token（`--accent-soft`、`--bg-elevated`、`--bg-panel`、`--border-strong`、`--text-muted` 等）；`verify:controls` 静态查 `var(--x)` 定义，且禁止原生 `select` / 系统对话框。

---

## 7. 待决策（开工前需要拍板）

| # | 问题 | 我的建议 |
|---|---|---|
| D1 | W2b 走零依赖索引（B）还是引库（A）？ | 先 W2a；W2b 走 B，覆盖率不足再议 A |
| D2 | W5 要「标记」还是「置顶」？置顶需要同批改 `e2e.mjs` 分组断言 | 只做标记；置顶另立计划 |
| D3 | W3 走方案甲（只接新建连接 + 改 3 处 e2e）还是乙（5 个弹窗 + 全面改 e2e）？ | 甲 |
| D4 | `verify:i18n` 的 198 个既有缺口归属 | 独立小提交先还，或明确挂账；不要混进本计划提交 |
| D5 | 版本号 | 功能合入前 bump 到 0.0.13，否则同版本覆盖安装时 latest.yml 认为「已最新」，自动更新拿不到包 |

---

## 8. 实施顺序与提交切分

| 提交 | 内容 | 依赖 | 门禁 |
|---|---|---|---|
| 1 | W1 命中高亮 | — | typecheck / verify:controls / verify:terms / e2e（验 C1、C2、C4） |
| 2 | W4 一键清除 | — | 同上 + 手工验证焦点不丢 |
| 3 | W7 无障碍 | W1（同文件，先合 W1 减冲突） | typecheck / verify:controls |
| 4 | W2a 分组拼音别名 + 测试 | 需登记 `apps/desktop` 测试白名单 | test / typecheck |
| 5 | W3 脏表单守卫 + `Esc` 冒泡修复（方案甲） | 需同步改 `scripts/e2e.mjs` | **必须跑 `npm run e2e`**（会写脏 `docs/screenshots/`，属预期） |
| 6 | W6 MultiSelect + 列显隐改造 | — | e2e 的网格相关断言需复跑 |

每个提交的固定动作：`npm run typecheck` → `npm run verify:controls` → `npm run verify:terms`；涉及文案再 `npm run i18n:extract` + `npm run verify:i18n`。W1 / W4 / W5 会碰到引擎下拉，务必确认 C1 计数仍是 41、C2 分组归属未变。

---

## 9. 明确不做（避免范围蔓延）

- 虚拟列表 / 网格性能改造：现有窗口化渲染够用。
- 触发器视觉改版：`docs/03` §5 尺寸规范不动。
- 同 `value` 重复选项会一起高亮：这是 `Select` 自有的身份模型（`data-value` 即身份），本计划不动。
- 搜索阈值 8 的参数化：目前没有真实诉求，先不为「灵活性」加开关。
- 把「最近使用」做成置顶：见 W5 与 D2。

---

## 10. 定义完成

1. 引擎选择器输 `mon` → 只剩 MongoDB 且命中的三个字符有 accent 底色；输 `xl` → 向量组整组出现；
2. 新建连接填一半误点遮罩 → 出现「放弃更改？」，选「保留编辑」内容不丢；下拉打开时按 `Esc` 只退一层；
3. 搜索框可一键清空且焦点留在框内；
4. `npm run typecheck`、`npm run verify:controls`、`npm run verify:terms` 全绿；`verify:i18n` 无**本计划新增**缺口；
5. `npm run e2e` 的 C1（41 项）、C2（分组归属）、C3（弹层深底色）、C4（选项可点）四条断言全部保持通过；
6. `docs/03` §5 已并入 §4 内容，且 §5.1「绘制权在应用手里」原则未被破坏（无系统控件回归）。

