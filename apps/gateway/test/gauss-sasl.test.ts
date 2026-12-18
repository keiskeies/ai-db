/**
 * gauss-sasl 的测试：纯算法向量 + 用真实 net.Server 扮演 openGauss，驱动真实 pg.Client
 * 走完「私有 sha256 认证 → 认证成功 → 透传查询」全链路。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import net from 'node:net';
import tls from 'node:tls';
import pg from 'pg';
import {
  resolveIteration,
  createGaussStreamFactory,
  gaussMd5Sha256Payload,
  gaussSha256Md5Payload,
  gaussSha256Payload,
  gaussSm3Payload,
} from '../src/drivers/gauss-sasl';
import { PostgresDriver } from '../src/drivers/postgres';

const { Client: PgClient } = pg;

type PgClientInstance = InstanceType<typeof PgClient>;

const USER = 'omm';
const PASSWORD = 'Passw0rd@123';
/** 服务端下发的 64 字符 hex 随机数与 8 字符 token（固定值，便于逐字节断言）。 */
const R64 = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const TOKEN = 'aabbccdd';
const SALT = Buffer.from([0x41, 0x42, 0x43, 0x44]);

const hex = (b: Buffer): string => b.toString('hex');
const hmac = (key: Buffer, data: Buffer | string): Buffer => crypto.createHmac('sha256', key).update(data).digest();
const sha = (b: Buffer): Buffer => crypto.createHash('sha256').update(b).digest();
const md5 = (b: Buffer): Buffer => crypto.createHash('md5').update(b).digest();

/**
 * 同语言镜像 reference：只是把 src 的算法在测试里重写一遍，能挡住「src 改动跑偏」，
 * 但与被测代码同源同库，不能背书「与官方 JDBC / openGauss 服务端一致」。跨实现一致性由下面的 KAT 断言负责。
 */
function referenceSha256(password: string, r64: string, token: string, iteration: number): string {
  const k = crypto.pbkdf2Sync(password, Buffer.from(r64, 'hex'), iteration, 32, 'sha1');
  const clientKey = hmac(k, 'Client Key');
  const storedKey = sha(clientKey);
  const sig = hmac(storedKey, Buffer.from(token, 'hex'));
  const out = Buffer.alloc(sig.length);
  for (let i = 0; i < out.length; i++) out[i] = (sig[i] as number) ^ (clientKey[i] as number);
  return hex(out);
}

function referenceMd5Sha256(password: string, r64: string, salt: Buffer): string {
  const k = crypto.pbkdf2Sync(password, Buffer.from(r64, 'hex'), 2048, 32, 'sha1');
  // "Sever Key" 的拼写错误来自 openGauss 服务端，改成 Server Key 就认证不过。
  const enc = Buffer.from(r64 + hex(hmac(k, 'Sever Key')) + hex(sha(hmac(k, 'Client Key'))), 'utf8');
  return 'md5' + hex(md5(Buffer.concat([enc, salt])));
}

function referenceSha256Md5(user: string, password: string, salt: Buffer): string {
  const md5Hex = Buffer.from(hex(md5(Buffer.concat([Buffer.from(password, 'utf8'), Buffer.from(user, 'utf8')]))));
  return 'sha256' + hex(sha(Buffer.concat([md5Hex, salt])));
}

/** R/13 SM3 的同语言镜像：与 referenceSha256 唯一差异是 storedKey 换成 SM3。 */
function referenceSm3(password: string, r64: string, token: string, iteration: number): string {
  const k = crypto.pbkdf2Sync(password, Buffer.from(r64, 'hex'), iteration, 32, 'sha1');
  const clientKey = hmac(k, 'Client Key');
  const storedKey = crypto.createHash('sm3').update(clientKey).digest();
  const sig = hmac(storedKey, Buffer.from(token, 'hex'));
  const out = Buffer.alloc(sig.length);
  for (let i = 0; i < out.length; i++) out[i] = (sig[i] as number) ^ (clientKey[i] as number);
  return hex(out);
}

/**
 * 外部 KAT：按 openGauss 官方 JDBC MD5Digest 的算法，用 JVM 自带 crypto provider
 * （PBKDF2WithHmacSHA1 / HmacSHA256 / SHA-256 / MD5，与 Node crypto 不同的库）对同一组
 * 固定输入独立复算，与 Node 侧逐字节一致后固化。它回归的是「跨密码库/跨语言的实现正确性」，
 * 能排除 Node crypto 或本文件 TS 代码的巧合偏差；但两份都基于同一份「对官方算法的转写」，
 * 因此仍不等于真机 openGauss 的端到端验证（真机验证需连实例，见 docs/09 §10.4 opt-in）。
 */
const KAT = {
  sha256_2048: 'dd176b79cd08713901886d3969bc3b8a0592e31fc299864baef922b8db002b1c',
  // openGauss GUC auth_iteration_count 默认 10000（docker 真机 SHOW 实证），真机默认迭代下的固化值
  sha256_10000: '9010e10726d36c08ed92f636d060e6beb3f8dc98a42d0740e5cd52eab73f7d90',
  sha256_4096: '2a5c5789ab5ef43d464f106278c4dae8c7e2fa0051e21fbad77b35eddebbfce1',
  md5sha256: 'md590a49ec49bbf06558cedaf1431b35ffa',
  sha256md5: 'sha2564494326fa69cdc2c66e7d66afd194659f395281e602eeee93a65a6260a08740c',
};

/**
 * SM3 侧的外部 KAT（跨语言/跨密码库背书）：
 * - sm3_abc：GB/T 32905-2016 附录 A.1 示例向量（'abc' 的 SM3 摘要），钉住运行时 sm3 本身。
 * - proof_go：go-opengauss v0.3.1 TestSM3ProofKnownAnswer 的已知应答（Go 标准库 x/crypto/sm3
 *   复算），输入与其测试常量逐字节相同，钉住整条 clientProof 推导链与上游实现一致。
 *   来源：gitee.com/opengauss/openGauss-connector-go-pq sm3_test.go。
 * - fixed_2048/fixed_4096：与本文件固定输入（PASSWORD/R64/TOKEN）绑定的固化值（真实 Node
 *   v24.14.0 / OpenSSL 3.5.5 复算），供全链路断言引用；同库复算只作回归钉，不背书跨实现。
 */
const KAT_SM3 = {
  sm3_abc: '66c7f0f462eeedd9d1f2d46bdc10e4e24167c4875cf2f7a2297da02b8f4ba8e0',
  proof_go: '5ac942bc74b003ab3d818ac2bd1ef3fcc40becc45bf393d550e8aa9f7932f7e3',
  fixed_2048: '4239708502f18378be296a9516cba084eda712590c30bb80f7671ec263beb241',
  fixed_4096: '6b9a0a47f00f6bcb1037d67b8f41494b9da3c54a809e4d4c2affdfdf8ef0bacc',
  fixed_10000: '50e8512843e0aaa185afd0e0904e0b1e2f562029e4022d0eaf7c424364280286',
  // docker openGauss 5.100 真机抓包（u_sm3、password_encryption_type=3 实例）：官方 JDBC
  // （BouncyCastle）单会话完整挑战-应答对，gaussSm3Payload 推导链与真机逐字节一致的回归钉。
  live_rand: '6a2e7c1f935b735d1addb4c62a714c59ff554e142be9542ad397afce4a9eaf97',
  live_token: '73ecbd94',
  live_iteration: 10_000,
  live_password: 'Aidb@Sm3_2026x',
  live_proof: '47dca2f7dd5e08f583db3e41a81e95f715dc75275c8863a95035bcecf248e187',
};

// ---------------------------------------------------------------------------
// 服务端侧的报文编解码
// ---------------------------------------------------------------------------

const cstr = (s: string): Buffer => Buffer.concat([Buffer.from(s, 'utf8'), Buffer.from([0])]);

/** type + Int32(len = 4 + body) + body。 */
function frame(type: string, body: Buffer): Buffer {
  const out = Buffer.allocUnsafe(5 + body.length);
  out[0] = type.charCodeAt(0);
  out.writeInt32BE(body.length + 4, 1);
  body.copy(out, 5);
  return out;
}

/** Authentication('R')：body 以 4 字节认证子码开头。 */
function auth(code: number, rest: Buffer = Buffer.alloc(0)): Buffer {
  const body = Buffer.allocUnsafe(4 + rest.length);
  body.writeInt32BE(code, 0);
  rest.copy(body, 4);
  return frame('R', body);
}

const readyForQuery = (): Buffer => frame('Z', Buffer.from('I'));

const parameterStatus = (key: string, value: string): Buffer => frame('S', Buffer.concat([cstr(key), cstr(value)]));

function backendKeyData(): Buffer {
  const b = Buffer.allocUnsafe(8);
  b.writeInt32BE(4242, 0);
  b.writeInt32BE(9696, 4);
  return frame('K', b);
}

function errorMessage(severity: string, message: string): Buffer {
  return frame('E', Buffer.concat([cstr('S'), cstr(severity), cstr('C'), cstr('28P01'), cstr('M'), cstr(message), Buffer.from([0])]));
}

/** RowDescription + DataRow + CommandComplete + ReadyForQuery：够 pg 返回一行一列。 */
function queryResponse(value: string): Buffer[] {
  const field = Buffer.allocUnsafe(18);
  field.writeInt32BE(0, 0); // 表 OID
  field.writeInt16BE(0, 4); // 属性编号
  field.writeInt32BE(25, 6); // text
  field.writeInt16BE(-1, 10);
  field.writeInt32BE(-1, 12);
  field.writeInt16BE(0, 16);
  const rd = Buffer.concat([Buffer.from([0, 1]), cstr('v'), field]);
  const payload = Buffer.from(value, 'utf8');
  const len = Buffer.allocUnsafe(4);
  len.writeInt32BE(payload.length, 0);
  const dr = Buffer.concat([Buffer.from([0, 1]), len, payload]);
  return [frame('T', rd), frame('D', dr), frame('C', cstr('SELECT 1')), readyForQuery()];
}

/** 144 布局尾部 server_signature：hex(HMAC(SHA256, HMAC(SHA256(PBKDF2(pwd,R64,it),label), TOKEN))）。 */
function serverSignature(password: string, label: string, iteration: number): Buffer {
  const k = crypto.pbkdf2Sync(password, Buffer.from(R64, 'hex'), iteration, 32, 'sha1');
  return Buffer.from(hex(hmac(hmac(k, label), Buffer.from(TOKEN, 'hex'))), 'ascii');
}

/** R/10 的三种报文体布局：80（3.50 无尾部）、84（3.51 尾部 Int32 迭代）、144（3.0 尾部 64 字节签名）。 */
function sha256Challenge(layout: 80 | 84 | 144, iteration = 10_000): Buffer {
  const method = Buffer.allocUnsafe(4);
  method.writeInt32BE(2, 0); // storedMethod = 2（sha256 存储）
  const head = Buffer.concat([method, Buffer.from(R64, 'ascii'), Buffer.from(TOKEN, 'ascii')]);
  if (layout === 80) return auth(10, head);
  if (layout === 84) {
    const it = Buffer.allocUnsafe(4);
    it.writeInt32BE(iteration, 0);
    return auth(10, Buffer.concat([head, it]));
  }
  // 真机 3.0 布局的尾部是真公式签名（sha256 存储用错拼 "Sever Key"，真机抓包对拍证实），
  // 兼容层靠它反推迭代；填垃圾字节只能测兜底路径（见 sigGarbage 用例）。
  return auth(10, Buffer.concat([head, serverSignature(PASSWORD, 'Sever Key', iteration)]));
}

/**
 * R/13 的三种报文体布局：与 sha256Challenge 逐字段同构，差别只有子码 13 与 storedMethod=3
 * （服务端 auth.cpp 在 R/13 里恒回 3）。迭代次数在 84 尾部显式给出（测「不可信迭代」分支），
 * 在 144 尾部编进真公式 server_signature（sm3 存储用正确拼写 "Server Key"，供客户端反推）。
 */
function sm3Challenge(layout: 80 | 84 | 144, iteration = 10_000): Buffer {
  const method = Buffer.allocUnsafe(4);
  method.writeInt32BE(3, 0); // storedMethod = 3（sm3 存储）
  const head = Buffer.concat([method, Buffer.from(R64, 'ascii'), Buffer.from(TOKEN, 'ascii')]);
  if (layout === 80) return auth(13, head);
  if (layout === 84) {
    const it = Buffer.allocUnsafe(4);
    it.writeInt32BE(iteration, 0);
    return auth(13, Buffer.concat([head, it]));
  }
  return auth(13, Buffer.concat([head, serverSignature(PASSWORD, 'Server Key', iteration)]));
}

/**
 * 测试用自签证书（CN=localhost，RSA 2048，有效期 20 年）内联在文件里：不落盘、不依赖外部路径。
 * 勾选「不校验证书」的用例靠它跑真 TLS；不勾选的用例正是拿它验证「自签证书必须被拒」。
 */
const TEST_TLS_CERT = [
  "-----BEGIN CERTIFICATE-----",
  "MIICzzCCAbegAwIBAgIBATANBgkqhkiG9w0BAQsFADAUMRIwEAYDVQQDEwlsb2Nh",
  "bGhvc3QwHhcNMjYxMjE3MDcwNzA2WhcNNDYxMjEzMDcwNzA2WjAUMRIwEAYDVQQD",
  "Ewlsb2NhbGhvc3QwggEiMA0GCSqGSIb3DQEBAQUAA4IBDwAwggEKAoIBAQC4ctct",
  "PYOLN3Lq8cPPVtO2/ASpeF+h0Fzdo2YX1Z46XPAguEAxpR7evh6ZqkgoSom2sazA",
  "TihDFyuceg1RDFMQJfeanLX3EsfLN13NsTisFgQQJaPF+DZjfX1CWQH9v7t71/ZF",
  "7NHHbaVBkSbdt2F+/6NA5aNnuCJ9343H6Oym1THVP1KGWEkLYBX7N7x4kTvbRCWt",
  "JgHMBW2JggKbNY2X5JvnPbJebjPEU2ZaKGx70mpllqwhuR6aBvePTZt4CGKNwdZ4",
  "RuhG4tJVFzRQxWujkpg6BZolRSOcf9IW4yIL4QtcVe0nqzo5XSFuNapn7uC7kS73",
  "xW3nHog7ePY6UP/VAgMBAAGjLDAqMAwGA1UdEwQFMAMBAf8wGgYDVR0RBBMwEYIJ",
  "bG9jYWxob3N0hwR/AAABMA0GCSqGSIb3DQEBCwUAA4IBAQAK9iZhB1KBarHYT/E9",
  "oahNVU3ZGHnZMOLA9nTL6rGOvLZie7aEhaHca5NSdwroMq51B6MO06pFqJuMu2Kx",
  "HGMSs2FR/MdQp3U/jlEren/kpo43iLXddtZmH9aoZEnznOEOvl69mjo6zv2E0B1g",
  "5FoILD2iGh5mmdnW4cJBwIB5h3TgBKn1MtIsnB7R1uCrdPIL0kDO83rAmdfnEaPn",
  "yLfuB/4teb0DCgR3ySFX0zmmcBo+E3V6DIpECtK7TeU5y2B2xsV46Vrwqvds8oFM",
  "Ow+aPYe4bDymTthbJ1mK+6J6IOM7DWMt5MMyKk5CuLYkZ+lnPeTq56XaQqgyBjhX",
  "c1lK",
  "-----END CERTIFICATE-----",
].join('\n');

const TEST_TLS_KEY = [
  "-----BEGIN RSA PRIVATE KEY-----",
  "MIIEpAIBAAKCAQEAuHLXLT2Dizdy6vHDz1bTtvwEqXhfodBc3aNmF9WeOlzwILhA",
  "MaUe3r4emapIKEqJtrGswE4oQxcrnHoNUQxTECX3mpy19xLHyzddzbE4rBYEECWj",
  "xfg2Y319QlkB/b+7e9f2RezRx22lQZEm3bdhfv+jQOWjZ7gifd+Nx+jsptUx1T9S",
  "hlhJC2AV+ze8eJE720QlrSYBzAVtiYICmzWNl+Sb5z2yXm4zxFNmWihse9JqZZas",
  "Ibkemgb3j02beAhijcHWeEboRuLSVRc0UMVro5KYOgWaJUUjnH/SFuMiC+ELXFXt",
  "J6s6OV0hbjWqZ+7gu5Eu98Vt5x6IO3j2OlD/1QIDAQABAoIBACdVxFo/R1WR6GW+",
  "09eciG96TOM4Ssq3JQrWPSBBm+oN5l7P9E6yDESLznpOVG+VP8uwler38AGoyBHp",
  "fHwHkRI9SpHUMEEl5epKXyyNygx28HxiDoxaS/0JJsSWt0Q+VpUJYBmW8MDjOu4h",
  "7qQzZq0fBtmA74lfvSlTWsjifU9xg4KFP5h7D8VX60t68DtnHL6fTXbEhlKOZPvt",
  "ZpyNFJ828O3Rp1NudkTvfjjxr0Q/2oArAym+XYTyVFdbof1LZbRRb4RThj4R7M0E",
  "tvZ1vXiKJpq+lNgdSm1Oh1DYOUZooDgiZxnHxTxnufl4nwqw32DVIeAyDuHzMt0O",
  "OS6gDAECgYEA/qYYGCB+hj3VynGoP6WLoA8zMKsnVwEo1cgUHjwGH8ABILdwBcMW",
  "qFHTCfZqSwcYs0UcWGVSdC4bpHT+Xf8H+7ruBsrXfBv9nmuAHpwc9TQN9uRgrSxX",
  "CZ9fUKrNy1oCbIWd1FVl01tFHo6VTOarY2nZsACITYtaMXIomOHK3AECgYEAuW1j",
  "khXUs26pDQ5ZLdOwUX7Qd3aXK8vL5EgkZluXdxswGi5Lm9FijKdKSEK4H53Hw6oQ",
  "bCp0+bfnlS1Zrc07v4FBblsIJraRIY9hNNBFf5DkxI9FIJOLUFG0nzwvKcLkbdra",
  "Fq8h+Odx+MSpkIskfLJ/dzY2jcc5uJIKmvmz89UCgYEAhEbM/0Np1durAVUW27Dn",
  "nYYnxiEx9zzv9FTRNn9hgv6e11rSQvv6+gY/BM7OmhiemQjOV5CSSy1kSIJJW5RN",
  "llKcsESPuLVlgfQ/gib/19NpaZVqLqp4r9PslB+VdQtVdP/XY2PU1/xyJBRWs7Ki",
  "1qo2XPl51CYN/N9a/UdUtAECgYAGxUjCd8uZdav0jxaQhs9EWoYQJqNkdP+P6VZy",
  "6ltAfRyniBM4sE+R5TXgJ5eDiAZYTahl2rMEv0NUfiBtKTZKStTxy58jkrz/5bVd",
  "8VDoVIkV6ElU5C5NE36t5cuvEa+3lyspcuGhrgnKVJwAbCQ77WScHL2nNaQU6jg6",
  "6m04tQKBgQDcuLdCiFSDhapMi3Rovqh+eI9R9szMdDUYav2CnIilbHQLs7LpDqZu",
  "hjYDGiRsyrQwPOrBUjWo9hamBxDIsffwBWD/QgNiY/RSzvp7d2dtA61wf1oTUBfh",
  "kgYcKpwbBKRUU8t4B3Lk8hvhzGoClJWj/dFvOjBQhq9v4qmUlehVLA==",
  "-----END RSA PRIVATE KEY-----",
].join('\n');

// ---------------------------------------------------------------------------
// 假 openGauss 服务端
// ---------------------------------------------------------------------------

type AuthMode = 'sha256' | 'sha256-md5' | 'md5sha256' | 'sm3' | 'pg-md5' | 'ssl-only';

interface Seen {
  connections: number;
  startup: string;
  sslRequestSeen: boolean;
  passwordPayload: Buffer | null;
  queries: string[];
}

const newSeen = (): Seen => ({ connections: 0, startup: '', sslRequestSeen: false, passwordPayload: null, queries: [] });

interface FakeServer {
  port: number;
  close(): Promise<void>;
}

/** 按布局构造挑战；144 布局可用 sigGarbage 换成垃圾签名（测反推失败兜底 10000）。 */
function challengeFor(
  mode: 'sha256' | 'sm3',
  layout: 80 | 84 | 144,
  iteration: number,
  sigGarbage?: '7f' | 'short',
): Buffer {
  const garbage = sigGarbage === 'short' ? Buffer.alloc(16, 0x7f) : sigGarbage === '7f' ? Buffer.alloc(64, 0x7f) : null;
  if (layout !== 144 || !garbage) return mode === 'sha256' ? sha256Challenge(layout, iteration) : sm3Challenge(layout, iteration);
  const method = Buffer.allocUnsafe(4);
  method.writeInt32BE(mode === 'sha256' ? 2 : 3, 0);
  return auth(mode === 'sha256' ? 10 : 13, Buffer.concat([method, Buffer.from(R64, 'ascii'), Buffer.from(TOKEN, 'ascii'), garbage]));
}

function startFakeServer(
  mode: AuthMode,
  seen: Seen,
  opts: {
    sslAnswer?: 'S' | 'N';
    layout?: 80 | 84 | 144;
    /** 收到 SSLRequest 后一个字节都不回：验证客户端的 TLS 看门狗按 connectTimeoutMs 超时。 */
    sslStopBeforeAnswer?: boolean;
    /** 收到口令应答后再重放一次同布局挑战：验证客户端的重复挑战守卫。 */
    replayChallenge?: boolean;
    /** 下发认证挑战后立即断开：模拟「非兼容客户端拿到私有挑战后失败退出」。 */
    closeAfterChallenge?: boolean;
    /** 迭代次数：84 写进尾部 Int32，144 编进真公式 server_signature；用于下发不可信迭代值。 */
    iteration?: number;
    /** 144 布局尾部改填垃圾字节（测签名反推失败兜底）：7f×64 或 0x7f×16。 */
    sigGarbage?: '7f' | 'short';
  } = {},
): Promise<FakeServer> {
  return new Promise((resolve, reject) => {
    const server = net.createServer((socket) => {
      seen.connections += 1;
      let buf: Buffer = Buffer.alloc(0);
      let state: 'startup' | 'auth' | 'running' = 'startup';
      // SSLRequest 应答 'S' 之后，PG 报文改走 TLS 上的 io；明文 socket 只用于握手前。
      let io: net.Socket | tls.TLSSocket = socket;
      socket.on('error', () => undefined);
      const onData = (chunk: Buffer): void => {
        buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
        for (;;) {
          if (state === 'startup') {
            if (buf.length < 8) return;
            // SSLRequest 是 8 字节特例：Int32(8) + 80877103，只可能在首包。
            if (buf.readInt32BE(0) === 8 && buf.readInt32BE(4) === 80877103) {
              seen.sslRequestSeen = true;
              buf = Buffer.alloc(0);
              if (opts.sslStopBeforeAnswer) return; // 故意不回 'S'/'N'，让客户端看门狗超时
              if (opts.sslAnswer === 'S') {
                // 真升级 TLS：先摘明文监听，回 'S'，再在同一 socket 上套服务端 TLS，
                // 之后的 StartupMessage/认证/查询全部走 secure，状态机不变。
                socket.removeListener('data', onData);
                socket.write(Buffer.from([0x53]));
                const secure = new tls.TLSSocket(socket, {
                  isServer: true,
                  secureContext: tls.createSecureContext({ cert: TEST_TLS_CERT, key: TEST_TLS_KEY }),
                  requestCert: false,
                  rejectUnauthorized: false,
                });
                // 客户端可能中途断开（例如自签证书被拒的用例），握手错误在这里吞掉。
                secure.on('error', () => undefined);
                io = secure;
                secure.on('data', onData);
                return;
              }
              socket.write(Buffer.from([0x4e]));
              state = 'running';
              if (opts.sslAnswer) return;
              continue;
            }
            const len = buf.readInt32BE(0);
            if (buf.length < len) return;
            seen.startup = buf.subarray(4, len).toString('utf8');
            buf = buf.subarray(len);
            state = 'auth';
            if (mode === 'sha256') io.write(challengeFor('sha256', opts.layout ?? 80, opts.iteration ?? 10_000, opts.sigGarbage));
            else if (mode === 'sha256-md5') {
              const rest = Buffer.allocUnsafe(8);
              rest.writeInt32BE(1, 0); // storedMethod = 1（md5 存储）
              SALT.copy(rest, 4);
              io.write(auth(10, rest));
            } else if (mode === 'md5sha256') io.write(auth(11, Buffer.concat([Buffer.from(R64, 'ascii'), SALT])));
            else if (mode === 'sm3') io.write(challengeFor('sm3', opts.layout ?? 80, opts.iteration ?? 10_000, opts.sigGarbage));
            else io.write(auth(5, SALT));
            if (opts.closeAfterChallenge) io.end();
            continue;
          }
          if (buf.length < 5) return;
          const type = String.fromCharCode(buf[0] as number);
          const len = buf.readInt32BE(1);
          if (len < 4 || len > 1 << 20) {
            io.destroy();
            return;
          }
          if (buf.length < 1 + len) return;
          const body = buf.subarray(5, 1 + len);
          buf = buf.subarray(1 + len);
          if (type === 'X') {
            io.end();
            continue;
          }
          if (state === 'auth') {
            if (type !== 'p') {
              io.write(errorMessage('FATAL', 'expected password message, got ' + type));
              io.end();
              return;
            }
            seen.passwordPayload = Buffer.from(body.subarray(0, body.length - 1));
            if (opts.replayChallenge) {
              // 口令应答后重放同一挑战：正常客户端必须识别为重放并断开（GAUSS_AUTH_REPLAY）。
              io.write(challengeFor('sha256', opts.layout ?? 80, opts.iteration ?? 10_000, opts.sigGarbage));
              continue;
            }
            if (mode === 'pg-md5') {
              const digest = hex(md5(Buffer.concat([Buffer.from(PASSWORD + USER, 'utf8')])));
              const want = 'md5' + hex(md5(Buffer.concat([Buffer.from(digest, 'ascii'), SALT])));
              if (seen.passwordPayload.toString('utf8') !== want) {
                io.write(errorMessage('FATAL', 'password authentication failed'));
                io.end();
                return;
              }
            }
            state = 'running';
            io.write(auth(0));
            io.write(parameterStatus('server_version', '9.2.4 openGauss 5.0.0'));
            io.write(parameterStatus('client_encoding', 'UTF8'));
            io.write(backendKeyData());
            io.write(readyForQuery());
            continue;
          }
          if (type === 'Q') {
            const text = body.subarray(0, body.indexOf(0)).toString('utf8');
            seen.queries.push(text);
            for (const m of queryResponse(text.includes('version') ? 'openGauss' : '42')) io.write(m);
            continue;
          }
          if (type === 'S') io.write(readyForQuery());
          // Parse/Bind/Describe/Execute 等扩展协议报文本用例用不到，忽略即可。
        }
      };
      socket.on('data', onData);
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (addr === null || typeof addr === 'string') {
        reject(new Error('fake server 没有拿到端口'));
        return;
      }
      resolve({ port: addr.port, close: () => new Promise<void>((res, rej) => server.close((err) => (err ? rej(err) : res()))) });
    });
  });
}

const delay = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function makeClient(
  port: number,
  extra: { user?: string; password?: string | null; ssl?: boolean; sslInsecure?: boolean; connectTimeoutMs?: number; engineLabel?: string } = {},
): PgClientInstance {
  const user = extra.user ?? USER;
  // password: null 表示「连接设置里没填口令」：pg 与兼容流两侧都不给口令。
  const password = extra.password === null ? undefined : (extra.password ?? PASSWORD);
  return new PgClient({
    host: '127.0.0.1',
    port,
    user,
    password,
    database: 'postgres',
    // TLS 与认证都在兼容流内部完成，pg 侧必须保持 ssl:false。
    ssl: false,
    stream: createGaussStreamFactory({
      host: '127.0.0.1',
      port,
      user,
      password,
      ssl: extra.ssl,
      sslInsecure: extra.sslInsecure,
      // 仅测试注入更短看门狗以快速验证超时路径；缺省仍是生产的 10 秒。
      connectTimeoutMs: extra.connectTimeoutMs,
      engineLabel: extra.engineLabel,
    }),
  });
}

// ---------------------------------------------------------------------------
// 算法
// ---------------------------------------------------------------------------

test('sha256 载荷与独立实现逐字节一致，且是 64 个小写 hex 字符', () => {
  const payload = gaussSha256Payload(PASSWORD, R64, TOKEN, 2048);
  assert.equal(payload.length, 64);
  assert.match(payload.toString('ascii'), /^[0-9a-f]{64}$/);
  assert.equal(payload.toString('ascii'), referenceSha256(PASSWORD, R64, TOKEN, 2048));
  // 外部 KAT：与 JVM crypto 独立复算的固定向量一致（跨密码库），非镜像自证。
  assert.equal(payload.toString('ascii'), KAT.sha256_2048);
  // 迭代次数（3.51 布局从尾部取值）与 token 都必须参与结果。
  assert.equal(gaussSha256Payload(PASSWORD, R64, TOKEN, 4096).toString('ascii'), KAT.sha256_4096);
  assert.notEqual(gaussSha256Payload(PASSWORD, R64, TOKEN, 4096).toString('ascii'), payload.toString('ascii'));
  assert.notEqual(gaussSha256Payload(PASSWORD, R64, '11223344', 2048).toString('ascii'), payload.toString('ascii'));
});

test('md5sha256 载荷是 md5 + 32 位小写 hex，共 35 字节', () => {
  const payload = gaussMd5Sha256Payload(PASSWORD, R64, SALT);
  assert.equal(payload.length, 35);
  assert.match(payload.toString('ascii'), /^md5[0-9a-f]{32}$/);
  assert.equal(payload.toString('ascii'), referenceMd5Sha256(PASSWORD, R64, SALT));
  // 外部 KAT：JVM crypto 独立复算的固定向量。
  assert.equal(payload.toString('ascii'), KAT.md5sha256);
  const k = crypto.pbkdf2Sync(PASSWORD, Buffer.from(R64, 'hex'), 2048, 32, 'sha1');
  const enc = Buffer.from(R64 + hex(hmac(k, 'Server Key')) + hex(sha(hmac(k, 'Client Key'))), 'utf8');
  // 拼写纠正后结果不同 —— 断言实现用的是服务端那个拼错的 Sever Key。
  assert.notEqual(payload.toString('ascii'), 'md5' + hex(md5(Buffer.concat([enc, SALT]))));
});

test('sha256 通道里的 md5 存储载荷是 sha256 + 64 位 hex，共 70 字节', () => {
  const payload = gaussSha256Md5Payload(USER, PASSWORD, SALT);
  assert.equal(payload.length, 70);
  assert.match(payload.toString('ascii'), /^sha256[0-9a-f]{64}$/);
  assert.equal(payload.toString('ascii'), referenceSha256Md5(USER, PASSWORD, SALT));
  // 外部 KAT：JVM crypto 独立复算的固定向量。
  assert.equal(payload.toString('ascii'), KAT.sha256md5);
});

test('SM3 载荷：运行时 sm3 摘要、go-opengauss 官方 KAT、与 sha256 链的差异性', () => {
  // 运行时 sm3 本身必须等于国标示例向量（OpenSSL no-sm3 构建会在 createHash 就抛，这里等于隐式断言可用性）。
  assert.equal(crypto.createHash('sm3').update('abc').digest('hex'), KAT_SM3.sm3_abc);
  const payload = gaussSm3Payload(PASSWORD, R64, TOKEN, 2048);
  assert.equal(payload.length, 64);
  assert.match(payload.toString('ascii'), /^[0-9a-f]{64}$/);
  assert.equal(payload.toString('ascii'), referenceSm3(PASSWORD, R64, TOKEN, 2048));
  assert.equal(payload.toString('ascii'), KAT_SM3.fixed_2048);
  assert.equal(gaussSm3Payload(PASSWORD, R64, TOKEN, 4096).toString('ascii'), KAT_SM3.fixed_4096);
  // 跨实现背书：与 go-opengauss v0.3.1 官方已知应答逐字节一致（Go x/crypto/sm3 复算）。
  assert.equal(
    gaussSm3Payload('sm3@abc123', '5ae737626add65f8da1b063104a6c4e2dc25b7343d8512a74826dc5b5e3e5188', '01020304', 10000).toString('ascii'),
    KAT_SM3.proof_go,
  );
  // 与 sha256 链唯一差异是 storedKey：结果必须不同，防止复制粘贴漏换摘要。
  assert.notEqual(payload.toString('ascii'), gaussSha256Payload(PASSWORD, R64, TOKEN, 2048).toString('ascii'));
  assert.notEqual(gaussSm3Payload(PASSWORD, R64, '11223344', 2048).toString('ascii'), payload.toString('ascii'));
});

// ---------------------------------------------------------------------------
// 全链路（真实 pg.Client + 假 openGauss）
// ---------------------------------------------------------------------------

test('R/10 sha256：pg.Client 经兼容流完成认证，之后的报文原样交给 pg 解析器', async (t) => {
  const seen = newSeen();
  const srv = await startFakeServer('sha256', seen, { layout: 80 });
  const client = makeClient(srv.port);
  t.after(async () => {
    await client.end().catch(() => undefined);
    await srv.close();
  });

  await client.connect();
  const res = await client.query('SELECT 42 AS v');
  assert.deepEqual(res.rows, [{ v: '42' }]);

  assert.equal(seen.connections, 1);
  assert.match(seen.startup, /user/);
  assert.equal(seen.sslRequestSeen, false);
  // 服务端收到的 PasswordMessage 载荷必须与算法结果逐字节相同（无 NUL、小写 hex）。
  assert.equal(seen.passwordPayload?.length, 64);
  assert.equal(seen.passwordPayload?.toString('utf8'), referenceSha256(PASSWORD, R64, TOKEN, 10_000));
  assert.deepEqual(seen.queries, ['SELECT 42 AS v']);
});

test('R/10 的 84/144 布局（显式迭代次数、server_signature）同样通过', async (t) => {
  for (const layout of [84, 144] as const) {
    const seen = newSeen();
    const srv = await startFakeServer('sha256', seen, { layout });
    const client = makeClient(srv.port);
    t.after(async () => {
      await client.end().catch(() => undefined);
      await srv.close();
    });
    await client.connect();
    // 84 尾部 Int32 与 144 尾部真签名都指向 10000，与 80 布局的兜底迭代一致。
    assert.equal(seen.passwordPayload?.toString('utf8'), referenceSha256(PASSWORD, R64, TOKEN, 10_000), 'layout ' + layout);
  }
});

test('R/10 storedMethod=1：sha256 通道套 md5 口令存储', async (t) => {
  const seen = newSeen();
  const srv = await startFakeServer('sha256-md5', seen);
  const client = makeClient(srv.port);
  t.after(async () => {
    await client.end().catch(() => undefined);
    await srv.close();
  });
  await client.connect();
  assert.equal(seen.passwordPayload?.length, 70);
  assert.equal(seen.passwordPayload?.toString('utf8'), referenceSha256Md5(USER, PASSWORD, SALT));
});

test('R/11 md5sha256：35 字节载荷', async (t) => {
  const seen = newSeen();
  const srv = await startFakeServer('md5sha256', seen);
  const client = makeClient(srv.port);
  t.after(async () => {
    await client.end().catch(() => undefined);
    await srv.close();
  });
  await client.connect();
  assert.equal(seen.passwordPayload?.length, 35);
  assert.equal(seen.passwordPayload?.toString('utf8'), referenceMd5Sha256(PASSWORD, R64, SALT));
});

test('R/13 SM3（80 布局）：pg.Client 经兼容流认证成功，载荷与官方 KAT 链一致', async (t) => {
  const seen = newSeen();
  const srv = await startFakeServer('sm3', seen, { layout: 80 });
  const client = makeClient(srv.port);
  t.after(async () => {
    await client.end().catch(() => undefined);
    await srv.close();
  });

  await client.connect();
  const res = await client.query('SELECT 42 AS v');
  assert.deepEqual(res.rows, [{ v: '42' }]);
  assert.equal(seen.passwordPayload?.length, 64);
  // 80 布局不带迭代，兜底 DEFAULT_ITERATIONS=10000（真机 GUC 默认值），与 fixed_10000 对齐。
  assert.equal(seen.passwordPayload?.toString('utf8'), referenceSm3(PASSWORD, R64, TOKEN, 10_000));
  assert.equal(seen.passwordPayload?.toString('utf8'), KAT_SM3.fixed_10000);
});

test('R/13 的 84/144 布局：显式迭代次数与 server_signature 反推', async (t) => {
  // 84 尾部 2048/4096 换值必须换结果（迭代真的参与推导）；144 的尾部签名按 2048 生成，
  // 客户端必须反推出 2048，结果与 84/2048 一致。
  const cases = [
    { layout: 84 as const, iteration: 2048, want: KAT_SM3.fixed_2048 },
    { layout: 84 as const, iteration: 4096, want: KAT_SM3.fixed_4096 },
    { layout: 144 as const, iteration: 2048, want: KAT_SM3.fixed_2048 },
  ];
  for (const c of cases) {
    const seen = newSeen();
    const srv = await startFakeServer('sm3', seen, { layout: c.layout, iteration: c.iteration });
    const client = makeClient(srv.port);
    t.after(async () => {
      await client.end().catch(() => undefined);
      await srv.close();
    });
    await client.connect();
    assert.equal(seen.passwordPayload?.toString('utf8'), c.want, `layout ${c.layout}/${c.iteration}`);
  }
});

test('144 布局用 server_signature 反推迭代次数；签名不认识时兜底 10000', async (t) => {
  // 真机 3.0 布局（pg 默认就走这条）不带迭代字段，服务端把迭代编进了尾部签名。
  // 假服务端按 2048 生成真公式签名，兼容层必须反推出 2048 而不是用兜底 10000。
  const seen = newSeen();
  const srv = await startFakeServer('sha256', seen, { layout: 144, iteration: 2048 });
  const client = makeClient(srv.port);
  t.after(async () => {
    await client.end().catch(() => undefined);
    await srv.close();
  });
  await client.connect();
  assert.equal(seen.passwordPayload?.toString('utf8'), referenceSha256(PASSWORD, R64, TOKEN, 2048));
  assert.notEqual(seen.passwordPayload?.toString('utf8'), KAT.sha256_10000);

  // 尾部是垃圾签名（长度仍 144）：反推全不命中，兜底 DEFAULT_ITERATIONS=10000 继续认证，
  // 不因个别版本改了签名公式而硬失败。
  const seen2 = newSeen();
  const srv2 = await startFakeServer('sha256', seen2, { layout: 144, sigGarbage: '7f' });
  const client2 = makeClient(srv2.port);
  t.after(async () => {
    await client2.end().catch(() => undefined);
    await srv2.close();
  });
  await client2.connect();
  assert.equal(seen2.passwordPayload?.toString('utf8'), KAT.sha256_10000);
});

test('144 布局尾部长度残缺按非法长度断开（不得静默兜底）', async (t) => {
  const seen = newSeen();
  const srv = await startFakeServer('sha256', seen, { layout: 144, sigGarbage: 'short' });
  t.after(() => srv.close());
  const client = makeClient(srv.port);
  await assert.rejects(client.connect(), (err: unknown) => {
    assert.equal((err as { code?: string }).code, 'GAUSS_AUTH_MALFORMED');
    return true;
  });
  assert.equal(seen.passwordPayload, null);
});

test('真机向量：docker openGauss 抓包的 R/13 挑战-应答对逐字节复现', () => {
  // 复现：docker 起 openGauss（password_encryption_type=3），以 sm3 存储账号抓 R/13。
  // rand/token/iteration/proof 取自官方 JDBC（BouncyCastle）单会话，钉住 gaussSm3Payload
  // 的推导链（PBKDF2-HMAC-SHA1 + SM3(storedKey)）与 resolveIteration 的签名公式。
  const { live_rand: r64, live_token: token, live_iteration: it, live_password: pw, live_proof: proof } = KAT_SM3;
  assert.equal(gaussSm3Payload(pw, r64, token, it).toString('ascii'), proof);
  const k = crypto.pbkdf2Sync(pw, Buffer.from(r64, 'hex'), it, 32, 'sha1');
  const sig = Buffer.from(hex(hmac(hmac(k, 'Server Key'), Buffer.from(token, 'hex'))), 'ascii');
  assert.equal(resolveIteration(pw, 'Server Key', r64, token, sig), it);
  // 交叉钉：sha256 存储用错拼 label，正确拼写在这里必须反推失败（兜底 10000 恰好等于真机迭代）。
  const sigWrongLabel = Buffer.from(hex(hmac(hmac(k, 'Sever Key'), Buffer.from(token, 'hex'))), 'ascii');
  assert.equal(resolveIteration(pw, 'Sever Key', r64, token, sigWrongLabel), 10_000);
});

test('R/13 下发不可信迭代次数必须断开（与 sha256 分支同一护栏）', async (t) => {
  const seen = newSeen();
  const srv = await startFakeServer('sm3', seen, { layout: 84, iteration: 2147483647 });
  t.after(() => srv.close());
  const client = makeClient(srv.port);
  await assert.rejects(client.connect(), (err: unknown) => {
    const e = err as Error & { code?: string };
    assert.match(e.message, /迭代次数不可信/);
    assert.equal(e.code, 'GAUSS_AUTH_ITERATIONS');
    return true;
  });
  // 护栏在算 PBKDF2 之前生效，口令不会发上线。
  assert.equal(seen.passwordPayload, null);
});

test('未提供口令时直接拒绝私有认证，不把空口令发上线', async (t) => {
  const seen = newSeen();
  const srv = await startFakeServer('sha256', seen);
  t.after(() => srv.close());
  const client = makeClient(srv.port, { password: null });
  await assert.rejects(client.connect(), (err: unknown) => {
    const e = err as Error & { code?: string };
    assert.match(e.message, /口令/);
    assert.equal(e.code, 'GAUSS_NO_PASSWORD');
    return true;
  });
  assert.equal(seen.passwordPayload, null);
});

test('标准认证（R/5 md5）原样透传，pg 自带逻辑照常工作', async (t) => {
  const seen = newSeen();
  const srv = await startFakeServer('pg-md5', seen);
  const client = makeClient(srv.port);
  t.after(async () => {
    await client.end().catch(() => undefined);
    await srv.close();
  });
  await client.connect();
  assert.match(seen.passwordPayload?.toString('utf8') ?? '', /^md5[0-9a-f]{32}$/);
  const res = await client.query('SELECT version() AS v');
  assert.equal(res.rows[0]?.v, 'openGauss');
});

test('服务端拒绝 SSLRequest 时给出中文提示，绝不退回明文', async (t) => {
  const seen = newSeen();
  const srv = await startFakeServer('ssl-only', seen, { sslAnswer: 'N' });
  t.after(() => srv.close());
  const client = makeClient(srv.port, { ssl: true });
  await assert.rejects(client.connect(), (err: unknown) => {
    const e = err as Error & { code?: string };
    assert.match(e.message, /SSL/);
    assert.equal(e.code, 'GAUSS_SSL_REFUSED');
    return true;
  });
  assert.equal(seen.sslRequestSeen, true);
  assert.equal(seen.startup, '', '被拒绝后不能再发 StartupMessage');
});

test('socket 兼容面：writable / ref / unref 与 connect 再入（pg 的 cancel 会复用同一条流）', async (t) => {
  const seen = newSeen();
  const srv = await startFakeServer('sha256', seen);
  const factory = createGaussStreamFactory({ host: '127.0.0.1', port: srv.port, user: USER, password: PASSWORD });
  const stream = factory();
  t.after(async () => {
    stream.destroy();
    await srv.close();
  });

  stream.setNoDelay(true);
  assert.equal(stream.writable, false);
  // pg 的 Connection.connect 之后，Client.cancel 会对同一条流再调一次 connect()。
  stream.connect(srv.port, '127.0.0.1');
  stream.connect(srv.port, '127.0.0.1');
  await delay(300);
  assert.equal(seen.connections, 1, '重复 connect 不应再开一条 socket');
  assert.equal(stream.writable, true);
  assert.equal(stream.ref(), stream);
  assert.equal(stream.unref(), stream);
  stream.destroy();
  await delay(50);
  assert.equal(stream.writable, false);
  assert.equal(stream.destroyed, true);
});

// ---------------------------------------------------------------------------
// 评审回归：环境变量劫持、TLS 全链路、证书校验、TLS 看门狗、挑战重放
// ---------------------------------------------------------------------------

test('#1 pg 环境变量不能劫持 gauss 的 TLS 协商（强制 ssl:false + sslnegotiation:postgres）', async () => {
  const seen = newSeen();
  const srv = await startFakeServer('sha256', seen);
  // pg 的 Client 在构造时读取 PGSSLMODE/PGSSLNEGOTIATION；gauss 分支必须显式传值压过它们，
  // 否则连接会被迫走 pg 自己的 TLS/direct 协商而绕开兼容流的 SSLRequest 流程。
  process.env.PGSSLMODE = 'require';
  process.env.PGSSLNEGOTIATION = 'direct';
  const driver = new PostgresDriver(
    { host: '127.0.0.1', port: srv.port, user: USER, password: PASSWORD, database: 'postgres' },
    'gaussdb',
  );
  try {
    const r = await driver.test();
    assert.equal(r.ok, true, '连接测试必须走兼容流成功：' + JSON.stringify(r));
    // 走的是兼容流：服务端没收到 SSLRequest（该服务端未开 TLS，若被劫持则连不上）。
    assert.equal(seen.sslRequestSeen, false);
    assert.match(seen.startup, /user/);
  } finally {
    delete process.env.PGSSLMODE;
    delete process.env.PGSSLNEGOTIATION;
    await driver.close();
    await srv.close();
  }
});

test('ssl:true 勾选不校验证书：SSLRequest→TLS 升级→sha256 认证→查询全链路', async (t) => {
  const seen = newSeen();
  const srv = await startFakeServer('sha256', seen, { sslAnswer: 'S' });
  // 自签证书只有勾选「不校验证书」（sslInsecure）才连得上。
  const client = makeClient(srv.port, { ssl: true, sslInsecure: true });
  t.after(async () => {
    await client.end().catch(() => undefined);
    await srv.close();
  });

  await client.connect();
  const res = await client.query('SELECT version() AS v');
  assert.match(String(res.rows[0]?.v), /openGauss/);
  assert.equal(seen.sslRequestSeen, true);
  // 认证发生在 TLS 之内：服务端解密后拿到的载荷仍与算法结果逐字节一致。
  assert.equal(seen.passwordPayload?.toString('utf8'), referenceSha256(PASSWORD, R64, TOKEN, 10_000));
});

test('#7 未勾选「不校验证书」时自签证书必须拒绝（GAUSS_SSL_HANDSHAKE 并提示勾选）', async (t) => {
  const seen = newSeen();
  const srv = await startFakeServer('sha256', seen, { sslAnswer: 'S' });
  const client = makeClient(srv.port, { ssl: true, sslInsecure: false });
  t.after(async () => {
    await client.end().catch(() => undefined);
    await srv.close();
  });

  await assert.rejects(client.connect(), (err: unknown) => {
    const e = err as { message?: string; code?: string };
    assert.match(String(e.message), /不校验证书/);
    assert.equal(e.code, 'GAUSS_SSL_HANDSHAKE');
    return true;
  });
  // TLS 握手失败发生在认证之前：服务端从未收到口令。
  assert.equal(seen.passwordPayload, null);
});

test('#2 TLS 看门狗：服务端不回 SSLRequest 应答时按 connectTimeoutMs 断开（GAUSS_SSL_TIMEOUT）', async (t) => {
  const seen = newSeen();
  const srv = await startFakeServer('sha256', seen, { sslStopBeforeAnswer: true });
  // 注入 300 毫秒看门狗（生产缺省 10 秒），顺带覆盖亚秒超时文案的「毫秒」分支。
  const client = makeClient(srv.port, { ssl: true, sslInsecure: true, connectTimeoutMs: 300 });
  t.after(async () => {
    await client.end().catch(() => undefined);
    await srv.close();
  });

  await assert.rejects(client.connect(), (err: unknown) => {
    const e = err as { message?: string; code?: string };
    assert.match(String(e.message), /建立加密连接超时/);
    assert.match(String(e.message), /300 毫秒/);
    assert.equal(e.code, 'GAUSS_SSL_TIMEOUT');
    return true;
  });
  assert.equal(seen.sslRequestSeen, true);
});

test('#4 服务端重放认证挑战必须断开（GAUSS_AUTH_REPLAY，不能无限重答）', async (t) => {
  const seen = newSeen();
  const srv = await startFakeServer('sha256', seen, { replayChallenge: true });
  const client = makeClient(srv.port);
  t.after(async () => {
    await client.end().catch(() => undefined);
    await srv.close();
  });

  await assert.rejects(client.connect(), (err: unknown) => {
    const e = err as { message?: string; code?: string };
    assert.match(String(e.message), /重复下发认证挑战/);
    assert.equal(e.code, 'GAUSS_AUTH_REPLAY');
    return true;
  });
  // 只答过一次挑战：第二次挑战被守卫挡住而不是再写一份 PasswordMessage。
  assert.notEqual(seen.passwordPayload, null);
});

// ---------------------------------------------------------------------------
// WP-A（docs/37）：Vastbase 纳入兼容流 + 报错文案按引擎插值
// ---------------------------------------------------------------------------

test('WP-A#1 vastbase 走兼容流：sha256 认证全链路成功（与 gaussdb 同一路径）', async () => {
  const seen = newSeen();
  const srv = await startFakeServer('sha256', seen);
  const driver = new PostgresDriver(
    { host: '127.0.0.1', port: srv.port, user: USER, password: PASSWORD, database: 'postgres' },
    'vastbase',
  );
  try {
    const r = await driver.test();
    assert.equal(r.ok, true, 'vastbase 必须走兼容流认证成功：' + JSON.stringify(r));
    assert.match(seen.startup, /user/);
    assert.equal(seen.passwordPayload?.toString('utf8'), referenceSha256(PASSWORD, R64, TOKEN, 10_000));
  } finally {
    await driver.close();
    await srv.close();
  }
});

test('WP-A#2 engineLabel 插值：Vastbase 的报错不得出现 openGauss（跨品牌误导）', async () => {
  const seen = newSeen();
  // sslAnswer 'N'：兼容流在 SSL 协商阶段就失败，验证该条报错的品牌名。
  // 走 PostgresDriver('vastbase') 生产路径而非直连 makeClient：这样断言同时覆盖
  // engineMeta(this.engine).label → engineLabel 的注入接线（删掉 postgres.ts 的注入会翻红）。
  const srv = await startFakeServer('sha256', seen, { sslAnswer: 'N' });
  const driver = new PostgresDriver(
    { host: '127.0.0.1', port: srv.port, user: USER, password: PASSWORD, database: 'postgres', ssl: true },
    'vastbase',
  );
  try {
    const r = await driver.test();
    assert.equal(r.ok, false);
    assert.match(String(r.message), /Vastbase/, '文案应带用户实际连接的引擎名');
    assert.doesNotMatch(String(r.message), /openGauss|GaussDB/, '不得出现其它品牌名');
  } finally {
    await driver.close();
    await srv.close();
  }
});

test('WP-A#3 highgo 不在兼容集合内：私有挑战不被误接管，也不会发出兼容应答', async () => {
  const seen = newSeen();
  // 挑战下发即断开：pg（未接管）只能以连接终止收场；若兼容流越权接管了 highgo，
  // 它会先把 PasswordMessage 发上线，seen.passwordPayload 就不为 null。
  const srv = await startFakeServer('sha256', seen, { closeAfterChallenge: true });
  const driver = new PostgresDriver(
    { host: '127.0.0.1', port: srv.port, user: USER, password: PASSWORD, database: 'postgres' },
    'highgo',
  );
  try {
    const r = await driver.test();
    // 瀚高安全版布局未经真机取证（docs/37 不做清单），故意不接管：pg 直连失败如实上报。
    // 这条断言把「highgo 不进 GAUSS_COMPAT_ENGINES」的决定固化为回归。
    assert.equal(r.ok, false);
    assert.equal(seen.passwordPayload, null, 'highgo 不得被兼容流接管应答');
  } finally {
    await driver.close();
    await srv.close();
  }
});
