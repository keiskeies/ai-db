# 国产数据库认证兼容调研与优化计划

> 版本基线:对应应用 0.0.12(提交 `e860384` 起算)· 日期:2026-12-19 · 状态:待评审
> 关联:[多引擎矩阵](./09-multi-engine.md) · [交付与验证](./06-delivery-and-verification.md) · [术语表](./29-glossary.md) · 代码落点 [gauss-sasl.ts](../apps/gateway/src/drivers/gauss-sasl.ts) · [postgres.ts](../apps/gateway/src/drivers/postgres.ts) · [dm.ts](../apps/gateway/src/drivers/dm.ts)
>
> **本文定位**:openGauss/GaussDB 的 sha256 认证兼容流已合入(`e860384`)。本文回答三个问题:**其余数据库(尤其国产)还有没有同类认证兼容问题、每种问题的解决办法是什么、按什么顺序落地**。每条结论标证据级别:「实测」= 本机跑过代码或构建;「一手」= 厂商官方文档/源码;「旁证」= 社区案例;「不足」= 未找到可靠来源,动手前必须补验。

## 0. 一句话结论

同类问题真实存在且集中在 **openGauss 谱系**(Vastbase、GBase 8c、MogDB 全部继承私有认证子码);**MySQL 协议系国产库全部安全**;**专有协议系的风险是驱动可得性而非认证子码**,唯一实锤缺口是达梦实例要求通信加密变体时没有逃生门。本轮实测推翻了「SM3 需要外部国密依赖」的旧判断——Node 自带 OpenSSL 3.5.5 原生支持 SM3 摘要、HMAC-SM3 与 PBKDF2-SM3,**R/13 可以纯 JS 内置**。落地顺序:WP-A(Vastbase 纳入兼容流,低风险先行)→ WP-B(达梦 loginEncrypt 逃生门)→ WP-C(SM3 内置,先算法对照)→ WP-D(opt-in 真机集成)→ WP-E(文档收口)。

## 1. 方法与证据分级

- 调研范围:[engines.ts](../packages/core/src/engines.ts) 全部 41 个引擎(以 `id:` 行盘点,实测枚举),其中 PG 协议系 9 个、MySQL 协议系 11 个、专有/HTTP/文件系 21 个(按 `transport` 字段实测统计)。
- 每库三问:默认认证方式是什么 → 标准驱动(我们实际依赖的 npm 包)直连是否可行 → 失败形态与官方/社区的解决办法。
- 证据级别:「实测」优先于「一手」优先于「旁证」;「不足」项一律进计划的前置任务而不是直接开工。
- 与本轮无关但易混淆的两类问题不在此列:方言/系统表差异(由 docs/09 能力位约束)与网络层 TLS(已由 `ssl.ts` 的 `nodeTlsOptions` 统一)。

## 2. 仓库现状盘点

| 面 | 现状 | 落点 |
|---|---|---|
| PG 系认证 | `pg@8.13.1`;仅 `gaussdb`/`opengauss` 注入兼容流,其余 PG 系直接裸 `pg` | [postgres.ts:96](../apps/gateway/src/drivers/postgres.ts#L96) `const gauss = this.engine === 'gaussdb' \|\| this.engine === 'opengauss'` |
| 兼容流能力 | R/10(80/84/144 三种布局 × plain/md5/sha256 存储)、R/11 已内置;R/13 明确拒绝并给出服务端调整指引 | [gauss-sasl.ts:37-39](../apps/gateway/src/drivers/gauss-sasl.ts#L37-L39) 子码常量、[:440-448](../apps/gateway/src/drivers/gauss-sasl.ts#L440-L448) `GAUSS_SM3_UNSUPPORTED` |
| MySQL 系认证 | `mysql2@3.12.0`,支持 `mysql_native_password` 与 `caching_sha2_password`(TLS/RSA 两条路) | gateway `package.json` 依赖表(实测) |
| 达梦 | `dmdb@1.0.52452` 纯 JS(唯一依赖 iconv-lite),连接串 `dm://user:pass@host:port`,未暴露任何加密属性 | [dm.ts:60](../apps/gateway/src/drivers/dm.ts#L60)、[index.ts:153-161](../apps/gateway/src/drivers/index.ts#L153-L161)(实测) |
| 打包注意 | 网关独立启动与 Electron 子进程都带 `--openssl-legacy-provider`(dmdb DES-CFB 登录加密需要) | [package.json](../apps/gateway/package.json) `start` 脚本、[main.cjs:1078](../apps/desktop/electron/main.cjs#L1078)(实测) |
| CI 真机面 | 公开 CI 仅 mysql:8.4.6 / postgres:17.6 / mongo:8 / redis-stack 四个服务 | [external-engines.yml:27-86](../.github/workflows/external-engines.yml#L27-L86)(实测) |

> 落地补记(同日):上表是开工前的现状盘点。本轮按 §6 结论已落地——R/13 SM3 内置(见 WP-C 落地状态)、兼容集合扩为 `gaussdb`/`opengauss`/`vastbase`、达梦 loginEncrypt 显式逃生门、WP-D opt-in 真机用例(`gauss-live.test.ts`)。瀚高维持不接管。

## 3. PG 协议系:逐库结论

### 3.1 openGauss / GaussDB(已解决,残留两项)

- 四种口令存储由 `password_encryption_type` 决定:0=md5、1=sha256+md5(与 PG 客户端兼容)、2=sha256(默认)、3=sm3(国密)。一手:[openGauss 参数文档](https://docs.opengauss.org/zh/docs/latest/database_reference/security_and_authentication_postgresql_conf.html)、[设置密码安全策略](https://docs.opengauss.org/zh/docs/latest/database_administration_guide/setting_password_security_policies.html)、[连接和认证使用介绍](https://opengauss.org/zh/blogs/zhangxb/openGauss%E8%BF%9E%E6%8E%A5%E5%92%8C%E8%AE%A4%E8%AF%81%E4%BD%BF%E7%94%A8%E4%BB%8B%E7%BB%8D.html)(明确「通过 md5 认证的用户可以用 pg 的工具、驱动连接」)。
- 兼容流已覆盖 0/1/2 全部线路;R/13 见 WP-C。落地补记(docker 真机):`password_encryption_type=1` 存储 + pg_hba `md5` 的线路实测服务端下发 R/10(storedMethod=1 的 sha256-套-md5 载荷)而非 R/11,R/11 触发条件真机未复现(见 §11)。DWS 变体默认允许 SSL 也允许非 SSL,强制 SSL 是集群可选开关,兼容流的 SSLRequest+TLS 路径已测通(实测 17/17 用例)。一手:[DWS 集群安全](https://bbs.huaweicloud.cn/blogs/205961)、[GaussDB ssl 参数](https://support.huaweicloud.com/centralized-devg-v8-gaussdb/gaussdb-40-0321.html)。
- GaussDB 商用版与 openGauss 同源、版本存在映射关系,认证行为一致是强推断但**未连真实商用实例**——残留风险记录于此,不阻塞计划。一手:[GaussDB 安全管理](https://support.huawei.com/enterprise/zh/doc/EDOC1100543054/489bf77a);旁证:[版本对应讨论](https://discuss.opengauss.org/t/topic/233)。

### 3.2 Vastbase G100(下一个要吃的客户)

- openGauss fork,口令加密参数完全同名同语义(0/1/2/3,默认 2=sha256)。一手:[Vastbase 设置安全策略](https://docs.vastdata.com.cn/zh/docs/VastbaseG100Ver2.2.5/doc/%E5%BC%80%E5%8F%91%E8%80%85%E6%8C%87%E5%8D%97/%E7%AE%A1%E7%90%86%E6%95%B0%E6%8D%AE%E5%BA%93%E5%AE%89%E5%85%A8/%E8%AE%BE%E7%BD%AE%E5%AE%89%E5%85%A8%E7%AD%96%E7%95%A5.html);其 V2.2 手册明确 pg_hba 的 md5「不推荐使用,默认不支持」(一手:[V2.2 手册 PDF](https://mkp-res.hc-cdn.com/marketplace/public/app/attachment/20221221/85c19211-62da-4ce8-9958-667b29c07b11/2208090109284062.pdf))。
- 官方给第三方工具的路线是把 pg_hba 配成 md5(一手:[Vastbase 连接数据库](https://docs.vastdata.com.cn/zh_CN/VastbaseG100/V3.0.8/1/6ddc9e24a5b74b91b9a020ee92b5cc15)),但默认 sha256 部署下裸 `pg` 会撞上与我们修复前一模一样的 `SASL: Only mechanism(s)...` 报错——同谱系推断,级别:一手文档 + 谱系推断,**待真机复核**(WP-D)。
- 结论:进兼容流的收益大、失败面安全(兼容流对不认识的报文只会明确报错断开,不会更糟)。

### 3.3 GBase 8c(不在矩阵,证据实锤问题存在)

- openGauss 系。官方 FAQ 实锤:默认配置下标准客户端报 `Invalid or unsupported by client SCRAM mechanisms`,官方解法 `gs_guc` 把 `password_encryption_type` 调回 1、pg_hba 写 `sha256`(即 PG 兼容的 md5 通道)。一手:[GBase 官方 FAQ](https://www.gbase.cn/community/post/1121)、[开发者手册 PDF](https://cdn.gbase.cn/products/34/Pr3MGDrcOeeWwC9kdNEjM/GBase%208c%20V5_3.0.1_%E5%BC%80%E5%8F%91%E8%80%85%E6%89%8B%E5%86%8C_V1.1_20240119.pdf)。
- 是否入矩阵是产品决策(需要新增 engine id、docs/09 表、能力位三处契约同步),本文只登记证据;若入,直接复用兼容流,成本≈0。

### 3.4 瀚高 HighGo(基础版安全,安全版撞 SM3 墙)

- 基础版/V9 走 PG 标准认证(md5/scram),裸 `pg` 可用;官方 Node 接入文档即以 PG 驱动为模板(一手:[瀚高 NodeJs 文档](https://www.highgo.com/document/zh-cn/application/NodeJs.html))。
- 安全版默认 SM3。Navicat/SQLyog 均直连失败(旁证:[51CTO 对接笔记](https://blog.51cto.com/u_12895411/12930691)、[Navicat 连 SM3 瀚高专题](https://damodev.csdn.net/68637c02b93e2f4179622479.html)、[ruoyi-vue-pro 信创文档提示 DBeaver 连瀚高注意 SM3](https://doc.iocoder.cn/xinchuang-db))。
- 官方解法是把加密算法从 SM3 改回 md5 并重设口令(一手:[瀚高官方操作文档](https://www.highgo.com/document/zh-cn/way/SM3_MD5.html))。我们的形态与 openGauss 完全同构:**SM3 若内置(WP-C),瀚高安全版顺带解锁**——前提是其 SM3 与 openGauss 位兼容,瀚高是否原样继承属「不足」,列入 WP-C 前置核验。

### 3.5 人大金仓 KingbaseES(基本可用,保留观察项)

- `password_encryption` 为 PG 标准枚举,**V8/V9 默认值均为 md5**(一手:[V8 手册](https://help.kingbase.com.cn/v8/safety/safety-guide/Managing-User-Authentication.html)、[V9 手册](https://help.kingbase.com.cn/v9/admin/reference/ref-database-parameter/initialization-parameters/runtime-config-connection.html)),md5/scram 都是 pg 原生支持的子码 → 裸 `pg` 可直连。
- 官方仍发布 [Node.js 驱动](https://help.kingbase.com.cn/v8/development/client-interfaces/nodejs/node-kingbase-3.html),npm 包 [`kingbasedb`](https://www.npmjs.com/package/kingbasedb) 自述「基于 node-postgres pg@8.22.0 二次开发,纯 JS」——它本身是 pg 的 fork,侧面证明协议层大体兼容、差异在边角。不引入该依赖;留一个观察项:国密合规部署形态(如有)证据不足,列入 WP-F 清单。

### 3.6 IvorySQL / PolarDB(PG 版) / TDSQL PG 版(TBase)

- IvorySQL:自称 100% PG 兼容,认证无私有扩展,裸 pg 可用(一手:[官方文档 PDF](https://docs.ivorysql.org/en/ivorysql-doc/v4.5/ivorysql.pdf))。
- PolarDB PG 版:pg_hba 认证配置与 PG 一致(一手:[阿里云文档](https://help.aliyun.com/zh/polardb/polardb-for-postgresql/data-security));个别「密码正确仍报错」为配置类案例(旁证:[digoal 案例](https://github.com/digoal/blog/blob/master/202412/20241226_01.md)),非协议破坏。
- TDSQL PG 版:官方主推 JDBC,Node 直连正反证均缺(一手:[JDBC 文档](https://cloud.tencent.com/document/product/1129/116487)),级别「不足」,不排任务、客户报障再验。
- MogDB(矩阵外):openGauss 商业发行,认证体系同谱系(一手:[MogDB 客户端接入认证](https://docs.mogdb.io/zh/mogdb/v3.0/1-client-access-authentication/)),与 3.2 同解。

## 4. MySQL 协议系:一张表说完

| 库 | 默认/可选认证 | mysql2 直连 | 证据 |
|---|---|---|---|
| OceanBase(MySQL 模式) | 默认 `mysql_native_password`;4.x 可选 caching_sha2 | ✅ | 一手:[官方 TechNote](https://www.oceanbase.com/knowledge-base/oceanbase-database-1000000000210059)、[4.4.2 参数](https://docs.oceanbase.com/oceanbase-database/V4.4.2-caching_sha2_password_digest_rounds-global) |
| TiDB | 同 MySQL,native 为默认 | ✅ | 一手:[issue #54138(已关闭,参数措辞级差异)](https://github.com/pingcap/tidb/issues/54138) |
| Doris / StarRocks | native 为主,Doris 有 caching_sha2 服务端实现 | ✅ | 一手:[CachingSha2PasswordExchange.java](https://github.com/apache/doris/blob/master/fe/fe-core/src/main/java/org/apache/doris/mysql/CachingSha2PasswordExchange.java)、[issue #5384(已关闭)](https://github.com/apache/doris/issues/5384) |
| GBase 8a | MySQL 协议,native | ✅(社区 mysql2/pymysql 长期实践) | 旁证:[node 连接示例](https://developer.aliyun.com/article/1642570)、[go-sql-driver 实践](https://www.gbase.cn/community/post/989) |
| GoldenDB | 按 MySQL 8 标准部署 | ✅ | 旁证:[部署文档「当做 MySQL8 标准部署即可」](https://open.seeyoncloud.com/v5doc/142/1185/1941.html) |
| GreatSQL / PolarDB(MySQL 版) / TDSQL(MySQL 版) | MySQL 协议 | ✅(未检索到反例,不等同确认) | 级别:不足 |
| SequoiaDB 巨杉(矩阵外,调研登记) | 3.0 起协议级兼容 MySQL | ✅ | 一手:[官方发布文](https://www.sequoiadb.com/cn/News-detail-id-75) |

对比基准(为何 MySQL 系没有 openGauss 式问题):MySQL 的认证插件走**协商机制**——服务端要求的插件客户端不支持时,协议允许 AuthSwitch 或直接报 `Client does not support authentication protocol`(1251),不存在「复用别的认证类型的编号」这种破坏。mysql2 对 `caching_sha2_password` 的 TLS/RSA 两条路都完整支持。一手:[MySQL 官方 caching_sha2 文档](https://dev.mysql.com/doc/refman/en/caching-sha2-pluggable-authentication.html);旁证:[mysql2 #991](https://github.com/sidorares/node-mysql2/issues/991)。**结论:MySQL 系不开认证类任务。**

## 5. 专有协议系:风险形态不同

### 5.1 达梦 DM8(实锤缺口:通信加密无逃生门)

- `dmdb` 是私有协议唯一 Node 路线(一手:[官方 Node.js 编程指南](https://eco.dameng.com/document/dm/zh-cn/pm/nodejs-rogramming-guide.html);实测 npm 元数据:纯 JS,依赖仅 iconv-lite)。
- dmdb 默认开启登录通信加密 `loginEncrypt=true`(DES-CFB 系),连接属性支持显式关闭:`loginEncrypt?: boolean`(一手:[dmdb 类型定义](https://cdn.jsdelivr.net/npm/dmdb@1.0.52452/index.d.ts) L626-629,另有 dmkey 公钥与 sslPath 属性)。
- 实例加密配置与驱动协商不上时报「消息加密失败」,社区解法是连接串加 `?loginEncrypt=false`(旁证:[博客园案例](https://www.cnblogs.com/fangzpa/p/17285543.html);另一工具选择自动降级重试,见 [PR](https://github.com/mengqi1436/dsh-db-tool/pull/12))。我们 [dm.ts:60](../apps/gateway/src/drivers/dm.ts#L60) 的连接串没有任何加密属性 → 这类实例现在连不上且报错不可行动。落地见 WP-B。
- 打包态的 `--openssl-legacy-provider` 已就位(实测 [main.cjs:1078](../apps/desktop/electron/main.cjs#L1078)),不是缺口。

### 5.2 GBase 8s / 神通 / 巨杉(不开任务,登记边界)

- GBase 8s 是 Informix 协议:官方接口只有 CSDK/ODBC/JDBC/Python(一手:[官方接口文档](https://www.gbase.cn/docs/gbase-8s/02%20%E6%8A%80%E6%9C%AF%E7%99%BD%E7%9A%AE%E4%B9%A6/01%20%E6%A0%87%E5%87%86%E7%89%88/07%20%E6%8E%A5%E5%8F%A3%E5%8F%8A%E7%AE%A1%E7%90%86%E5%B7%A5%E5%85%B7)、[JDBC 下载](https://gbase.host/01_Quick-Start/05_Development/051_JDBC.html);旁证:[8a 与 8s 访问方式对比](https://blog.elvisiky.com/archives/wN2iqpfZ))。Node 无驱动且逆协议成本高,**不进矩阵**。
- 神通 Oscar:公开接入全部 JDBC/ODBC(旁证:[达梦 DTS 驱动表](https://eco.dameng.com/document/dm/zh-cn/pm/default_driver_information.html)、[FineReport 信创文档](https://help.fanruan.com/fineXC/doc-view-60.html)),Node 层证据不足,不开任务。
- 巨杉走 MySQL 兼容口即可(见第 4 节),其专有 BSQL 协议不碰。

## 6. 解法总览

### 6.1 两条路线的共同结构

每一起 PG 系认证不兼容,可选解法都只有两类:

1. **服务端迁就客户端**(厂商官方口径):改 `password_encryption(_type)` + 重建用户口令,或 pg_hba 降 md5。GBase 8c FAQ、瀚高 SM3→MD5 文档、openGauss「md5 用户可用 pg 工具驱动」都是这条路线。产品侧应把它做成**报错文案里的可执行指引**(我们已对 openGauss 这么做,见 [gauss-sasl.ts:443](../apps/gateway/src/drivers/gauss-sasl.ts#L443))。
2. **客户端迁就服务端**(我们的兼容流路线):免改客户环境多支持一种默认部署。两者互补,不是替代。

### 6.2 本轮实测:SM3 可以纯 JS 内置(推翻旧前提)

- 此前「SM3 需国密依赖,不做」的记录写进了 docs/09 与报错文案。本轮实测(本机 Node v24.14.0 / OpenSSL 3.5.5):`createHash('sm3')`、`createHmac('sm3')`、`pbkdf2(..., 'sm3')` 三个 API 全部可用且输出正确摘要值(实测)。Electron 与打包链路的 Node 与本机同源,无需新增任何依赖。
- 参照实现存在且许可宽松:官方 [openGauss-connector-nodejs](https://gitcode.com/opengauss/openGauss-connector-nodejs)(MIT,自述基于 node-postgres、支持 SHA256 与 SM3;论坛官方推荐帖 [discuss #489](https://discuss.opengauss.org/t/topic/489));Go 驱动 [go-opengauss auth 包](https://github.com/cocosip/go-opengauss/blob/v0.3.1/internal/auth/auth.go) 亦可对照。算法权威定义在 openGauss 源码 [crypt.cpp](https://atomgit.com/opengauss/openGauss-server/blob/c9dc76a20486d1f1aea71cdd847e40d05c8a8d65/src/common/backend/libpq/crypt.cpp) / [fe-auth.cpp](https://atomgit.com/opengauss/openGauss-server/blob/bcf5523a8b7667f3033bcd1d4e09500e8b96234a/src/common/interfaces/libpq/fe-auth.cpp),另见[官方源码解析系列](https://www.hikunpeng.com/developer/techArticles/20251202-5?envFlag=1)与[SM3 支持说明](https://opengauss.org/zh/blogs/douxin/sm3_for_openGauss.html)、[JDBC SM3 实测记录](https://opengauss.org/zh/blogs/eygle/%E4%BD%BF%E7%94%A8openGauss%20jdbc%203.0%E6%B5%8B%E8%AF%95%E5%9B%BD%E5%AF%86SM3%E7%94%A8%E6%88%B7%E8%AE%A4%E8%AF%81.html)。
- **前置闸门(未过不开工)**:R/13 报文体布局、迭代方案、载荷前缀必须先从上述源码钉死并做双实现 KAT 对照(参照 sha256 四向量的做法),严禁凭猜测写进认证路径。

## 7. 落地计划

| WP | 内容 | 规模 | 风险 | 验收 |
|---|---|---|---|---|
| A | Vastbase 纳入兼容流 + 报错文案通用化 | 小 | 低(fail-safe) | 见下 |
| B | 达梦 `loginEncrypt` 逃生门 | 小 | 低(默认值不变) | 见下 |
| C | R/13 SM3 内置(先 KAT 对照闸门) | 中 | 中(算法细节) | 见下 |
| D | openGauss opt-in 真机集成 | 小-中 | 低(不进公开 CI) | 见下 |
| E | 文档与文案收口 | 小 | 低 | 见下 |

### WP-A:Vastbase 纳入兼容流(先行,收益/风险比最高)

1. [postgres.ts:96](../apps/gateway/src/drivers/postgres.ts#L96) 的引擎判定改为集合:新增 `vastbase`(`highgo` **不加**——基础版裸 pg 就好,SM3 场景兼容流也帮不上,等 WP-C)。
2. `GaussStreamOptions` 增加引擎显示名,报错文案从「openGauss/GaussDB」改为按连接引擎插值(Vastbase 用户看到 openGauss 字样会以为连错库)。
3. 测试:fake server 用现有 `layout` 参数模拟 vastbase 默认 sha256 报文,断言走兼容流成功;现有 17 用例零回归。
4. 真机复核挂起项:Vastbase 若对 R/10 有自定义扩展会握手失败,失败形态是明确报错不断连——出现即记录子码,不改代码结构。

### WP-B:达梦 loginEncrypt 逃生门

1. 连接选项新增显式开关(命名从 `dmLoginEncrypt`,缺省 `true` = 现行为完全不变),`dm.ts` 连接串按值追加 `?loginEncrypt=false`。
2. 失败引导:dmdb 报「消息加密失败」类错误时,在 DbError 文案中提示「实例可能要求非默认通信加密配置,可在连接设置中关闭达梦登录加密后重试(会降级口令传输保护)」。**不做自动降级重试**——安全弱化必须由用户显式确认,与 sslInsecure 的产品口径一致。
3. UI 侧开关与 i18n 提取随本 WP 一起(涉及用户可见中文,走 `i18n:extract`)。

### WP-C:SM3(R/13)内置

> 落地状态(本轮已完成):闸门 1 通过——R/13 报文体布局与 R/10 逐字段同构(storedMethod 恒 3),推导链唯一摘要替换点 storedKey=SM3(clientKey),KAT 与 go-opengauss v0.3.1 官方已知应答逐字节一致;`gaussSm3Payload`/`handleSm3` 已进 [gauss-sasl.ts](../apps/gateway/src/drivers/gauss-sasl.ts),80/84/144 布局与迭代护栏同 sha256 分支。闸门 2 同步完成:engines notes、docs/09 §2/§11、CHANGELOG 均已改为已支持;`GAUSS_SM3_UNSUPPORTED` 按上述设计保留为运行时 sm3 缺失兜底。瀚高按既定口径维持不接管。真机补记:R/13 已在 docker openGauss(password_encryption_type=3 + pg_hba sm3)真机登录通过,3.0(144 布局)与 3.51(84 布局)两条握手均 PASS,官方 JDBC(BouncyCastle)同会话挑战-应答对已固化为回归向量(§11)。

- 闸门 1(算法):从 openGauss 源码与官方 nodejs connector 抄出 R/13 报文布局与口令推导,双实现各出一组 KAT,字节级一致才进实现;两实现不一致则整包降级为「继续指引」。
- 闸门 2(产品):报错文案与 docs/09 的「暂不支持 SM3」表述届时一并改写;`GAUSS_SM3_UNSUPPORTED` 保留为「算法不可用」兜底(如运行在裁剪了 SM3 的 OpenSSL 构建上,启动探测降级)。
- 覆盖声明:openGauss/GaussDB/Vastbase 的 `password_encryption_type=3`;瀚高安全版是否位兼容,待真机,不预先承诺。

### WP-D:opt-in 真机集成(不进公开 CI)

- 本地集成脚本按既有约定新增 `AIDB_TEST_OPENGAUSS_PORT`/`AIDB_TEST_VASTBASE_PORT`,形态对齐 [docs/09 测试矩阵](./09-multi-engine.md) 的 DM opt-in。
- openGauss 官方容器化镜像可用(环境变量 `GS_PASSWORD`,一手:[单节点容器化安装](https://docs.opengauss.org/zh/docs/6.0.0/docs/GettingStarted/%E5%8D%95%E8%8A%82%E7%82%B9%E5%AE%B9%E5%99%A8%E5%8C%96%E5%AE%89%E8%A3%85.html)),默认 sha256 口令存储 → 兼容流首条真机端到端用例;KingbaseES 有官方 docker 手册但镜像需登记下载(一手:[PDF](https://help.kingbase.com.cn/v8/PDF/KingbaseES%E6%95%B0%E6%8D%AE%E5%BA%93docker%E9%83%A8%E7%BD%B2%E6%89%8B%E5%86%8C.pdf)),列人工清单不上脚本。
- 公开 CI 维持四服务不变:openGauss 镜像体积与架构限制不值得进 CI,与达梦同口径。

### WP-E:文档与文案收口

- [engines.ts](../packages/core/src/engines.ts) notes:`vastbase`/`highgo` 行补认证说明;`gaussdb` 行现文案「不同版本认证方式不同」补「sha256/md5sha256 已内置」;改 engines 必同步 [docs/09](./09-multi-engine.md) 表(契约门禁)。
- docs/09 §11 增补:Vastbase 条目、达梦 loginEncrypt 条目、(WP-C 后)SM3 状态改写。

## 8. 明确不做(防止返工)

| 不做 | 理由 |
|---|---|
| 引入 kingbasedb / openGauss-connector-nodejs 作为依赖 | 自研兼容流已建立测试与 KAT 基线;换依赖=丢控制 + 双维护。参照实现只抄算法不抄包 |
| GBase 8s / 神通驱动 | 无 Node 协议生态,逆 Informix/私有协议超出产品边界 |
| 达梦自动降级 loginEncrypt | 安全弱化必须显式确认(与不自动放宽 TLS 校验同理) |
| MySQL 系任何认证改造 | 第 4 节:协议协商机制不存在此类破坏,mysql2 覆盖完整 |
| Kerberos/LDAP/Radius 等企业外部认证 | 信创场景确有(一手:[KingbaseES 安全指南](https://help.kingbase.com.cn/v8/PDF/KingbaseES%E5%AE%89%E5%85%A8%E6%8C%87%E5%8D%97.pdf)),但属独立 epic,进本报告会稀释主线 |
| TDSQL PG / GoldenDB 等「不足」项的预防性改造 | 无证据不改造,报障驱动 |

## 9. 门禁与验证清单(每个 WP 收尾必跑)

```
npm run typecheck
npm run verify:docs          # engines 文案改动必查 docs/09 同步
npm run verify:terms
npm test                     # 网关全套含 gauss-sasl.test.ts
# WP-D 环境就绪时:
$env:AIDB_TEST_OPENGAUSS_PORT='8000'; node --import tsx --test apps/gateway/test/gauss-live.test.ts
```

- 兼容性红线:`loginEncrypt`、引擎判定集合、SM3 开关三处改动都必须**默认行为不变**,新能力全部 opt-in。
- 本文件新增后 `verify:terms` 会扫 docs 全目录:后续改写本文时继续避开 `docs/29-glossary.md` 的禁用同义词。

## 10. 事实底账(勿改项)

- 兼容流上游事实(服务端约定,非我方选择):PBKDF2 用 sha1;`'Sever Key'` 拼写是服务端字面量(仅限 sha256 存储路径;sm3 存储的 R/13 用正确拼写 `'Server Key'`,两常量并存);迭代上限 1e7;~~协议 3.0 握手 144 字节布局恒 2048 轮~~(已推翻:144 布局迭代 = 服务端 GUC `auth_iteration_count`,默认 **10000**,2048 是官方 JDBC 文档注释的误传,写死 2048 对真机必 28P01);`server_signature` 由「不校验」改为「用作迭代次数反推 oracle,反推不出兜底 10000」(公式与取证见 §11)。
- pg8 的 cancel 在兼容流下为静默 no-op,网关靠服务端 `statement_timeout`(57014)取消——已记录于 docs/09,本文不重复展开。
- 本轮所有真机结论仅覆盖本机 fake server 与算法层;openGauss/GaussDB/Vastbase 真实实例联调在 WP-D 前一律视为未验证。
  > **WP-D 已完成(docker openGauss 真机,§11)**:R/10 sha256、R/13 sm3(3.0 与 3.51 两布局)真机 PASS;迭代默认值翻案为 10000 并落地;R/11 未能取证(官方 JDBC 亦登录失败,服务端侧问题)。

## 11. WP-D 真机验证记录(2026-12-19,docker openGauss 5.100)

- 环境:docker 容器 `aidb-og-test`(宿主机 127.0.0.1:18000),gs_ctl 手管;真机用例 `apps/gateway/test/gauss-live.test.ts` 以 `AIDB_TEST_OPENGAUSS_PORT` opt-in 运行,公开 CI 不依赖。
- 迭代次数翻案:服务端 `SHOW auth_iteration_count` = **10000**(source=default;`sha256_iterations` 参数不存在)。此前「144 布局恒 2048」为误传,兼容层曾因此在真机上必 28P01。修复后:144 布局先按签名公式反推迭代(候选 1024/2048/4096/10000/20000/100000,全不命中兜底 10000),80 布局直接兜底,84 布局取服务端显式值。
- 签名公式(真机对拍 + 官方 JDBC 字节码双重证实):`sig = hex(HMAC-SHA256(HMAC-SHA256(PBKDF2-HMAC-SHA1(pwd, hex2bytes(rand), it, 32), label), hex2bytes(token)))`;R/10 的 sha256 存储 label = 错拼 `Sever Key`,R/13 sm3 存储 label = `Server Key`。两常量在 JDBC 字节码中同现于 `MD5Digest`(RFC5802Algorithm 用错拼,SM3 路径用正确拼写)。
- 真机矩阵(全部 PASS):u_sha(sha256 存储,hba sha256)协议 3.0→144 布局(迭代 10000)PASS、协议 3.51→84 布局(尾部迭代=10000)PASS;u_sm3(sm3 存储,hba sm3)3.51→84 PASS、3.0→144(10000)PASS。官方 JDBC(协议 3.51)对两账号同样 PASS。
- R/11 未取证:构造 et=1(sha256+md5)存储 + hba `md5` 后,服务端实际下发 R/10(storedMethod=1)而非 R/11——et=1 的存储串(实测 209 字节 sha256 头)不含 md5 成分,该版本服务端可能已不再按 hba md5 走 R/11 线路。且**官方 JDBC 对同账号同样登录失败(28P01)**,失败点与服务端口令存储校验一致,属服务端侧限制,非兼容层缺陷;R/11 代码路径维持「算法按 JDBC 字节码复刻 + fake server 布局覆盖,真机未验证」的登记状态,遇真机冲突再取证。
- 兼容流验证方式:裸 socket 探针(非驱动)逐字段抓 R/10/R/13/R/11 报文 + `gauss-live.test.ts` 走 PostgresDriver 生产路径;签名/证明向量已固化进 `test/gauss-sasl.test.ts`(KAT_SM3.live_* 与 sha256_10000)。
