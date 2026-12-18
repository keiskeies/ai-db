import test from 'node:test';
import assert from 'node:assert/strict';
import { PostgresDriver } from '../src/drivers/postgres';
import type { Engine } from '@aidb/core';

/**
 * openGauss / Vastbase 真机冒烟（docs/37 WP-D）：opt-in，缺省全 skip，不进公开 CI。
 *
 * 这两个引擎没有可公开 self-host 的官方镜像（openGauss 镜像非官方且启动依赖
 * gs_preinstall 等主机前置；Vastbase 商用授权），所以不学 mysql/pg 挂 CI services，
 * 而是留给开发者本地/私有 runner 指向一套已装好的实例：
 *   AIDB_TEST_OPENGAUSS_PORT / AIDB_TEST_OPENGAUSS_PASSWORD
 *   AIDB_TEST_VASTBASE_PORT  / AIDB_TEST_VASTBASE_PASSWORD
 * 用户默认 omm（openGauss 安装账号）/ vastbase(或 omm)，请按实例改 env：
 *   AIDB_TEST_OPENGAUSS_USER / AIDB_TEST_VASTBASE_USER、AIDB_TEST_*_DATABASE。
 * 注意 openGauss 要求测试口令避开弱口令策略黑名单，且 sha256 存储下改口令需
 * 重新 ALTER USER 才生效（docs/37 §2）。
 */

interface LiveTarget {
  engine: Engine;
  port: number | undefined;
  user: string;
  password: string;
  database: string;
}

function target(engine: Engine, prefix: string, defaults: { user: string; database: string }): LiveTarget {
  const env = (suffix: string): string | undefined => process.env[`${prefix}_${suffix}`];
  return {
    engine,
    port: env('PORT') ? Number(env('PORT')) : undefined,
    user: env('USER') ?? defaults.user,
    password: env('PASSWORD') ?? 'Testpass@123',
    database: env('DATABASE') ?? defaults.database,
  };
}

const TARGETS: LiveTarget[] = [
  target('opengauss', 'AIDB_TEST_OPENGAUSS', { user: 'omm', database: 'postgres' }),
  target('vastbase', 'AIDB_TEST_VASTBASE', { user: 'vastbase', database: 'vastbase' }),
];

for (const t of TARGETS) {
  // 只做认证与最小查询面：真机存在的表结构不可假设，故不建表（omm 常禁 DDL 于
  // postgres 库，写入型断言会引入与认证无关的失败噪声）。
  test(`${t.engine} live: sha256 认证兼容 + version 查询`, { skip: !t.port }, async () => {
    const driver = new PostgresDriver(
      { host: '127.0.0.1', port: t.port!, user: t.user, password: t.password, database: t.database },
      t.engine,
    );
    try {
      const r = await driver.test();
      assert.equal(r.ok, true, `认证/握手失败：${r.code ?? ''} ${r.message ?? ''}`);
      assert.ok(String(r.version).length > 0, '应返回 server_version');
      // 兼容流认证成功后元数据通道必须照常可用（R/0 后直通不吞报文）。
      const tables = await driver.listDatabases();
      assert.ok(Array.isArray(tables) && tables.length > 0, '至少有一个可列的库/schema');
    } finally {
      await driver.close();
    }
  });
}
