import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { AddressInfo } from 'node:net';
import { createGateway } from '../../src/server';
import { listenRandom } from '../helpers';

const home = process.env.AIDB_CLI_HOME!;
const gateway = await createGateway({
  home,
  dbPath: join(home, 'aidb.db'),
  secret: 'aidb-cli-e2e-secret',
  token: process.env.AIDB_CLI_TOKEN ?? 't',
  demoDir: join(home, 'demo'),
  exportDir: join(home, 'exports'),
  importDir: join(home, 'imports'),
  backupDir: join(home, 'backups'),
  attachmentDir: join(home, 'attachments'),
  staticDir: join(home, 'static-missing'),
  port: 0,
  host: '127.0.0.1',
  production: false,
});

// 种一个真实 SQLite 库 + 连接，让 `aidb query/schema/export` 有数据可读。
const dbFile = join(home, 'cli-e2e.sqlite');
const seed = new DatabaseSync(dbFile);
seed.exec('CREATE TABLE orders (id INTEGER PRIMARY KEY, product TEXT NOT NULL, qty INTEGER NOT NULL)');
seed.exec("INSERT INTO orders (product, qty) VALUES ('widget', 3), ('gadget', 7), ('gadget', 2)");
seed.close();
gateway.store.createConnection({ name: 'CLI e2e', engine: 'sqlite', database: dbFile });

const port = await listenRandom(gateway.server);
writeFileSync(process.env.AIDB_CLI_PORT_FILE!, String(port));
process.on('SIGTERM', () => { gateway.close().then(() => process.exit(0)); });
