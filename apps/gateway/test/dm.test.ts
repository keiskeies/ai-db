import test from 'node:test';
import assert from 'node:assert/strict';
import { DmDriver, dmHint } from '../src/drivers/dm';

const DM_PORT = process.env.AIDB_TEST_DM_PORT ? Number(process.env.AIDB_TEST_DM_PORT) : undefined;
const DM_PASSWORD = process.env.AIDB_TEST_DM_PASSWORD ?? 'SYSDBA';

// dmHint 的分支口径（docs/37 WP-B 评审回归）。dmHint 被连接/查询/事务全路径复用，
// 两个分支的文案指向完全不同的处置（改 Node 启动参数 vs 关连接开关），必须钉死：
test('dmHint：OpenSSL legacy 缺失优先于登录加密提示（两正则同时命中时）', () => {
  // OpenSSL 3 无 legacy provider 时，dmdb 把 ERR_OSSL_EVP_UNSUPPORTED 包进 [6071] 消息加密失败，
  // 两条正则同时命中；只有第一分支先 return 才不会被误指向「关登录加密」。
  const both = new Error('[6071] 消息加密失败\nerror:030000A8:digital envelope routines::unsupported');
  assert.match(String(dmHint(both)), /--openssl-legacy-provider/);
});

test('dmHint：dmdb 加密类错误给出登录加密逃生门指引', () => {
  const cases = [
    '[6071] 消息加密失败',
    '[6072] 消息解密失败',
    '[6069] 不支持的加密类型',
    '[6071] Fail to encrypt message',
    '[6072] Fail to decrypt message',
    '[6069] Invalid cipher type',
    'unsupported property loginEncrypt',
  ];
  for (const m of cases) {
    assert.match(String(dmHint(new Error(m))), /登录加密（DM）/, m);
  }
});

test('dmHint：查询期出现裸 encrypt 字样不得误导去关登录加密', () => {
  // TDE/表空间加密类报错、SQL 文本含 ENCRYPT() 等与登录握手无关（评审应修#1）。
  const cases = [
    'ORA-like: Transparent Data Encryption is not enabled',
    'at statement SELECT ENCRYPT(NAME, ?) FROM T: invalid function',
  ];
  for (const m of cases) {
    assert.equal(dmHint(new Error(m)), undefined, m);
  }
});

// dmdb 使用 DES-CFB 登录加密，运行时需要 NODE_OPTIONS=--openssl-legacy-provider
test('DM8 driver contract', { skip: !DM_PORT }, async () => {
  const driver = new DmDriver({
    host: '127.0.0.1',
    port: DM_PORT!,
    user: 'SYSDBA',
    password: DM_PASSWORD,
  });

  const ping = await driver.test();
  assert.equal(ping.ok, true, ping.message);
  assert.match(String(ping.version), /DM8/);

  const databases = await driver.listDatabases();
  assert.ok(databases.includes('SYSDBA'), `schemas: ${databases.join(',')}`);

  await driver.run('DROP TABLE AIDB_TEST_T').catch(() => undefined);
  await driver.run(`
    CREATE TABLE AIDB_TEST_T (
      ID INT PRIMARY KEY,
      NAME VARCHAR(50) NOT NULL,
      AMOUNT NUMBER(10,2)
    )
  `);
  await driver.runParams('INSERT INTO AIDB_TEST_T (ID, NAME, AMOUNT) VALUES (?, ?, ?)', [1, 'Ada', 12.5]);
  await driver.runParams('INSERT INTO AIDB_TEST_T (ID, NAME, AMOUNT) VALUES (?, ?, ?)', [2, 'Linus', 7]);

  const rows = await driver.runParams('SELECT ID, NAME, AMOUNT FROM AIDB_TEST_T ORDER BY ID', []);
  assert.equal(rows.rowCount, 2);
  assert.deepEqual(rows.rows, [
    [1, 'Ada', 12.5],
    [2, 'Linus', 7],
  ]);

  const tables = await driver.describe('SYSDBA');
  const table = tables.find((item) => item.name === 'AIDB_TEST_T');
  assert.ok(table, 'AIDB_TEST_T listed');
  assert.equal(table.schema, 'SYSDBA');
  assert.ok(table.columns?.some((column) => column.name === 'ID' && column.primaryKey));
  assert.ok(table.columns?.some((column) => column.name === 'NAME' && column.nullable === false));
  assert.ok(table.columns?.some((column) => column.name === 'AMOUNT' && /NUMBER/.test(column.type)));

  await driver.run('DROP TABLE AIDB_TEST_T');
  await driver.close();
});
