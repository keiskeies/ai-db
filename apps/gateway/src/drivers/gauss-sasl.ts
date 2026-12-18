/**
 * openGauss / GaussDB / Vastbase 私有 sha256 认证兼容层。
 *
 * Vastbase G100 沿用 openGauss 的私有 sha256 认证（默认口令存储即 sha256，报文布局与
 * openGauss 一致，docs/37 §5 WP-A），复用本兼容流；报错文案中的产品名按实际连接引擎
 * 插值（engineLabel），不让 Vastbase 用户看到「openGauss」而误以为连错库。
 *
 * 背景：openGauss 沿用了 PostgreSQL `Authentication('R')` 的子码位承载自己的私有载荷：
 *   10 = AuthenticationSHA256（PG 协议里该码位是 SASL）、11 = AuthenticationMD5SHA256
 *  （PG 里是 SASLContinue）、13 = AuthenticationSM3。标准 pg 驱动会把 10 当 SCRAM 协商，
 *  读到的机制列表为空，最终抛出 `SASL: Only mechanism(s) SCRAM-SHA-256 are supported`。
 * 报文结构完全不同，不存在「改 Reader 编码」级别的修法，只能在传输层接管。
 *
 * 做法：给 pg 注入自定义 stream（pg 的 Connection 支持 config.stream 工厂）。兼容流自己
 * 做 TCP（+ 可选 SSLRequest 协商 + TLS），在报文边界上截获 R/10、R/11、R/13，按 openGauss JDBC
 * （org.postgresql.util.MD5Digest / ConnectionFactoryImpl）的算法直接回写 PasswordMessage，
 * 再把后续 R/0 及之后的报文原样交给 pg 解析器——pg 只知道「认证成功」了。
 * 认证码 3（cleartext）/ 5（md5）等标准流程原样透传，pg 自带逻辑照常工作。
 *
 * 算法要点（与服务端 auth.c 及 JDBC 对齐，注意都是小写 hex）：
 * - R/10 sha256：K = PBKDF2-HMAC-SHA1(password, hex2bytes(random64code), iteration, 32)；
 *   clientKey = HMAC(K, "Client Key")；storedKey = SHA256(clientKey)；
 *   payload = hexLower(HMAC(storedKey, hex2bytes(token)) XOR clientKey)。
 *   尾部 int32 = 3.51 布局用服务端值；64 字节 server_signature（3.0 布局）先反推迭代
 *   次数（resolveIteration），反推不出回退 DEFAULT_ITERATIONS=10000——openGauss 服务端
 *   GUC auth_iteration_count 默认就是 10000（docker 真机 SHOW 实证），固定 2048 是官方
 *   JDBC 文档注释的历史误传，真机对 3.0 布局按 GUC 校验、按 2048 应答必 28P01；
 *   无尾部的 80 字节布局（真机 3.0 实测回 144 而非 80）同样兜底 DEFAULT_ITERATIONS。
 * - R/10 且 storedMethod=1（sha256 通道里套 md5 存储）：payload = "sha256" +
 *   hexLower(SHA256(hexLower(md5(password+user)) + salt))，共 70 字节（JDBC SHA256_MD5encode）。
 * - R/11 md5sha256：K 同上但迭代固定 2048；enc = random64code + hexLower(HMAC(K,"Sever Key"))
 *   + hexLower(SHA256(HMAC(K,"Client Key")))；payload = "md5" + hexLower(MD5(enc + salt))。
 *   "Sever Key" 的拼写错误是服务端行为，必须原样保留。
 * - R/13 SM3（国密，password_encryption_type=3）：报文体布局与 R/10 逐字段同构
 *   （storedMethod 恒为 3），推导链也同 RFC 5802，全链唯一的摘要替换点是
 *   storedKey = SM3(clientKey)（服务端 sha25.cpp GsSm3Encrypt 的 clientProof 路径；
 *   PBKDF2 仍 HMAC-SHA1、clientKey/clientSignature 仍 HMAC-SHA256）。迭代次数按布局
 *   判定（含 144 布局的签名反推），与 sha256 分支一致。R/13 的 server_signature 用
 *   "Server Key"（拼写正确），R/10 sha256 存储路径用错拼的 "Sever Key"——两个常量在
 *   服务端源码里本就不同（docker 真机 144 布局尾部签名逐迭代对拍命中证实），勿互改。
 */
import crypto from 'node:crypto';
import net from 'node:net';
import tls from 'node:tls';
import { Duplex } from 'node:stream';
import { nodeTlsOptions } from './ssl';
import { DbError } from './types';

/** R 子码：openGauss 私有认证。 */
const AUTH_SHA256 = 10;
const AUTH_MD5_SHA256 = 11;
const AUTH_SM3 = 13;
const AUTH_OK = 0;
/** R/10 / R/13 内的 password-stored method。 */
const STORED_PLAIN = 0;
const STORED_MD5 = 1;
const STORED_SHA256 = 2;
/** R/13 的 password-stored method（sm3 存储）。服务端 auth.cpp 在 R/13 里恒回 3。 */
const STORED_SM3 = 3;

/** 单条服务端报文的上限；超过就放弃截获、原样透传，防畸形长度字段撑爆内存。 */
const MAX_MESSAGE_BYTES = 64 * 1024 * 1024;
/** 服务端回传入代次数的可信区间，超出直接拒绝（防被恶意/异常服务端拖死 CPU）。 */
const MAX_ITERATIONS = 10_000_000;
/**
 * 布局不带迭代、也无法从签名反推时的兜底迭代次数。openGauss 服务端 GUC
 * `auth_iteration_count` 默认 10000（docker 真机 SHOW 实证），不带尾部 int32 的布局下
 * 服务端就按它校验 PBKDF2。老注释里的 2048 是官方 JDBC 文档的历史误传：按 2048 应答
 * 真机判 Invalid username/password（28P01）。
 */
const DEFAULT_ITERATIONS = 10_000;
/**
 * 144 布局 server_signature 反推迭代的候选值（历史上出现过的 auth_iteration_count
 * 取值）。全部试算约 13.7 万次 HMAC-SHA1（毫秒级），远小于防异常服务端的
 * MAX_ITERATIONS；全不命中回退 DEFAULT_ITERATIONS，不因个别版本改了签名公式硬失败。
 */
const ITERATION_CANDIDATES = [10_000, 2_048, 4_096, 1_024, 20_000, 100_000] as const;
/** R/10 sha256 存储的 server_signature HMAC 字面量：服务端源码就是错拼的 "Sever Key"。 */
const SERVER_KEY_LABEL_SHA256 = 'Sever Key';
/** R/13 sm3 存储的 server_signature HMAC 字面量：这条路径服务端拼写正确。 */
const SERVER_KEY_LABEL_SM3 = 'Server Key';

const hexLower = (buf: Buffer): string => buf.toString('hex');
const hmacSha256 = (key: Buffer, data: Buffer | string): Buffer =>
  crypto.createHmac('sha256', key).update(data).digest();
const sha256 = (data: Buffer): Buffer => crypto.createHash('sha256').update(data).digest();
const md5 = (data: Buffer): Buffer => crypto.createHash('md5').update(data).digest();
/**
 * 国密 SM3。Node ≥18 捆绑 OpenSSL 3.x 即内建 sm3，但个别精简构建（如某些嵌入发行版
 * 的 Node）以 no-sm3 编译，createHash('sm3') 会直接抛错——运行时能力在此一次性探测，
 * 缺失时走 GAUSS_SM3_UNSUPPORTED 的引导文案，而不是让摘要调用炸在握手中途。
 * 本仓基线 Node ≥22.13（OpenSSL 3.x 含 sm3）；GB/T 32905-2016 示例向量见测试 KAT_SM3.sm3_abc。
 */
const sm3Available: boolean = (() => {
  try {
    crypto.createHash('sm3');
    return true;
  } catch {
    return false;
  }
})();
const sm3 = (data: Buffer): Buffer => crypto.createHash('sm3').update(data).digest();

/**
 * R/10（storedMethod plain/sha256）的 PasswordMessage 载荷：64 个小写 hex 字符。
 * 对应 JDBC MD5Digest.RFC5802Algorithm（sha256 分支，忽略 server_signature）。
 */
export function gaussSha256Payload(password: string, random64code: string, token: string, iteration: number): Buffer {
  const k = crypto.pbkdf2Sync(password, Buffer.from(random64code, 'hex'), iteration, 32, 'sha1');
  const clientKey = hmacSha256(k, 'Client Key');
  const storedKey = sha256(clientKey);
  const clientSignature = hmacSha256(storedKey, Buffer.from(token, 'hex'));
  const h = Buffer.alloc(clientSignature.length);
  for (let i = 0; i < h.length; i++) h[i] = clientSignature[i] ^ clientKey[i];
  return Buffer.from(hexLower(h), 'ascii');
}

/**
 * R/13（storedMethod=3）的 PasswordMessage 载荷：64 个小写 hex 字符，无 "sm3" 前缀
 * （区别于 R/11 的 "md5" 前缀与 sha256-md5 的 "sha256" 前缀）。
 * 与 gaussSha256Payload 的唯一差异是 storedKey 换成 SM3 摘要；跨实现固定向量见
 * 测试 KAT_SM3（go-opengauss v0.3.1 TestSM3ProofKnownAnswer 同输入）。
 */
export function gaussSm3Payload(password: string, random64code: string, token: string, iteration: number): Buffer {
  const k = crypto.pbkdf2Sync(password, Buffer.from(random64code, 'hex'), iteration, 32, 'sha1');
  const clientKey = hmacSha256(k, 'Client Key');
  const storedKey = sm3(clientKey);
  const clientSignature = hmacSha256(storedKey, Buffer.from(token, 'hex'));
  const h = Buffer.alloc(clientSignature.length);
  for (let i = 0; i < h.length; i++) h[i] = clientSignature[i] ^ clientKey[i];
  return Buffer.from(hexLower(h), 'ascii');
}

/**
 * R/11 md5sha256 载荷："md5" + 32 位小写 hex，共 35 字节。
 * 对应 JDBC MD5Digest.MD5_SHA256encode；"Sever Key" 拼写错误是服务端约定，勿改。
 * 这里的 2048 是官方 JDBC 两参 generateKFromPBKDF2 的硬编码（字节码 sipush 2048），该线路
 * 不随 auth_iteration_count 变；但 R/11 整体**真机未验证**——docker openGauss 5.100 对
 * et=1 存储 + pg_hba md5 的账号实际下发 R/10，官方 JDBC 同账号亦 28P01（docs/37 §11）。
 */
export function gaussMd5Sha256Payload(password: string, random64code: string, md5Salt: Buffer): Buffer {
  const k = crypto.pbkdf2Sync(password, Buffer.from(random64code, 'hex'), 2048, 32, 'sha1');
  const serverKey = hmacSha256(k, 'Sever Key');
  const clientKey = hmacSha256(k, 'Client Key');
  const storedKey = sha256(clientKey);
  const enc = Buffer.from(random64code + hexLower(serverKey) + hexLower(storedKey), 'utf8');
  return Buffer.from('md5' + hexLower(md5(Buffer.concat([enc, md5Salt]))), 'ascii');
}

/**
 * R/10 且 storedMethod=1 的载荷："sha256" + 64 位小写 hex，共 70 字节。
 * 对应 JDBC MD5Digest.SHA256_MD5encode（先 md5(password+user) 取 hex 再 sha256+salt）。
 */
export function gaussSha256Md5Payload(user: string, password: string, md5Salt: Buffer): Buffer {
  const md5Hex = Buffer.from(hexLower(md5(Buffer.concat([Buffer.from(password, 'utf8'), Buffer.from(user, 'utf8')]))), 'ascii');
  const sha = sha256(Buffer.concat([md5Hex, md5Salt]));
  return Buffer.from('sha256' + hexLower(sha), 'ascii');
}

/**
 * 用 144 布局尾部 64 字节 server_signature（ascii 小写 hex）反推服务端 PBKDF2 迭代次数：
 * signature = hexLower(HMAC-SHA256(HMAC-SHA256(PBKDF2(pwd, hex2bytes(rand), it, 32),
 * serverKeyLabel), hex2bytes(token)))。label 由调用方按存储类型传入（sha256 存储 =
 * 错拼 "Sever Key"，sm3 存储 = 正确 "Server Key"）。命中返回该候选，全不命中返回
 * DEFAULT_ITERATIONS，把「猜错迭代」从必死降级为对真机默认值正确的兜底。
 */
export function resolveIteration(
  password: string,
  serverKeyLabel: string,
  random64code: string,
  token: string,
  signature: Buffer,
): number {
  for (const it of ITERATION_CANDIDATES) {
    const k = crypto.pbkdf2Sync(password, Buffer.from(random64code, 'hex'), it, 32, 'sha1');
    const sig = hexLower(hmacSha256(hmacSha256(k, serverKeyLabel), Buffer.from(token, 'hex')));
    if (signature.toString('ascii') === sig) return it;
  }
  return DEFAULT_ITERATIONS;
}

export interface GaussStreamOptions {
  user?: string;
  password?: string;
  ssl?: boolean;
  sslInsecure?: boolean;
  /**
   * 报错文案里的产品名（docs/37 WP-A）：兼容流同时服务 openGauss/GaussDB/Vastbase，
   * 每条报错都应报用户实际连的库。连接层传 core `engineMeta().label`；缺省用
   * DEFAULT_ENGINE_LABEL，保持兼容层最初的文案口径（直接构造流的调用方与测试）。
   */
  engineLabel?: string;
  /** TCP 建链 / TLS 协商看门狗时长，默认 CONNECT_TIMEOUT_MS；仅测试注入更短值以快速验证超时路径。 */
  connectTimeoutMs?: number;
}

// ---------------------------------------------------------------------------
// 传输层兼容流
// ---------------------------------------------------------------------------

type IoStream = net.Socket | tls.TLSSocket;

/** PostgreSQL SSLRequest：Int32(8) + 80877103，服务端应答单字节 'S'/'N'。 */
const SSL_REQUEST = Buffer.from([0x00, 0x00, 0x00, 0x08, 0x04, 0xd2, 0x16, 0x2f]);
/** TCP 建链超时；服务端不可达时比 pg 的 connectionTimeoutMillis 先给出中文错误。 */
const CONNECT_TIMEOUT_MS = 10_000;
/** 把看门狗时长写成中文：整秒以上显秒，亚秒（仅测试注入）显毫秒，避免文案出现「0 秒」。 */
const timeoutText = (ms: number): string => (ms >= 1000 ? `${Math.round(ms / 1000)} 秒` : `${ms} 毫秒`);
/** 认证完成前客户端出向数据上限（正常只有 StartupMessage 的几百字节，防御性兜底）。 */
const MAX_OUTBOUND_BYTES = 1 << 20;
/** engineLabel 未注入时的兜底称呼：兼容层诞生时只服务 openGauss/GaussDB。 */
const DEFAULT_ENGINE_LABEL = 'openGauss/GaussDB';

/**
 * 伪装成 net.Socket 的 Duplex。pg 对 stream 的全部要求（逐一核对 pg/lib/connection.js
 * 与 pg/lib/client.js）：connect/setNoDelay/setKeepAlive/ref/unref/writable/write/end/
 * destroy 加 'connect'/'data'/'error'/'close' 事件，其余交给 Duplex 本行。
 *
 * 生命周期：connect() → TCP 'connect' →（可选 SSLRequest 协商 + TLS）→ beginTap 绑定承载
 * PG 报文的 io → emit('connect')（pg 在回调里同步写 StartupMessage）→ 认证阶段的 R 报文在
 * 报文边界上截获、直接回写 PasswordMessage → 收到 R/0 后整条链路转为原样透传，pg 只知道
 * 「认证成功」了。
 */
class GaussDuplex extends Duplex {
  private raw: net.Socket | null = null;
  /** 承载 PG 报文的流：非 SSL 时即 raw，SSL 时是 TLS socket。 */
  private tap: IoStream | null = null;
  private pending: Buffer = Buffer.alloc(0);
  /** tap 就绪前 pg 的写入先排队（正常时序用不到，防御 StartupMessage 早到）。 */
  private outbound: Buffer[] = [];
  private outboundBytes = 0;
  private connectEmitted = false;
  private eofPushed = false;
  /** 认证成功（R/0）后不再拆包，字节直通 pg 解析器。 */
  private passThrough = false;
  private tcpTimer: NodeJS.Timeout | null = null;
  /** SSLRequest 已发出、但还没拿到 'S'/'N'（或 TLS 握手未成）的看门狗。 */
  private sslTimer: NodeJS.Timeout | null = null;
  /** 已经回答过一次认证挑战：同一连接上再来 R/10、R/11 即重放/死循环，直接断开。 */
  private authAnswered = false;

  constructor(private host: string, private port: number, private opts: GaussStreamOptions) {
    super({ allowHalfOpen: true });
    Object.defineProperty(this, 'writable', {
      configurable: true,
      enumerable: true,
      get: () => !this.destroyed && Boolean((this.tap ?? this.raw)?.writable),
      // 只读语义；Node 内部偶尔会回写该属性，忽略即可（真实状态只取决于 io）。
      set: () => {},
    });
  }

  // ---- net.Socket 兼容面（pg 直接调用） ----------------------------------------

  connect(port?: number | string, host?: string): void {
    if (typeof port === 'number' && Number.isFinite(port)) this.port = port;
    else if (typeof port === 'string' && port) {
      // unix socket：pg 传的是 /path/.s.PGSQL.5432 这种完整路径。
      this.host = port;
      this.port = 0;
    }
    if (typeof host === 'string' && host) this.host = host;
    this.start();
  }

  setNoDelay(noDelay = true): void {
    this.raw?.setNoDelay(noDelay);
  }

  setKeepAlive(enable = true, initialDelay?: number): void {
    (this.tap ?? this.raw)?.setKeepAlive(enable, initialDelay);
  }

  ref(): this {
    (this.tap ?? this.raw)?.ref();
    return this;
  }

  unref(): this {
    (this.tap ?? this.raw)?.unref();
    return this;
  }

  /**
   * pg 的 _send/flush/end 都先看 stream.writable，必须反映真实 io（TCP/TLS）的状态而不是
   * Duplex 内部状态：startup() 是无检查直写，Terminate 走 write(endBuffer, cb)，_send 则在
   * writable 为假时静默丢包——两边语义都得与 net.Socket 一致。Duplex 把 writable 声明成普通
   * 属性（TS2611 不许用 accessor 覆盖），所以这里声明字段、在构造器里 defineProperty。
   */
  declare writable: boolean;

  // ---- Duplex 实现 -------------------------------------------------------------

  _read(): void {
    // 入向数据始终由 'data' 监听喂给我们（pg 挂监听前 push 会缓在 Duplex 内部缓冲，实测不
    // 丢）；这里只需在消费端恢复时解除对 socket 的暂停。
    (this.tap ?? this.raw)?.resume();
  }

  _write(chunk: unknown, _encoding: BufferEncoding, cb: (error?: Error | null) => void): void {
    const buf: Buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
    const tap = this.tap;
    if (tap) {
      if (tap.writable) {
        tap.write(buf, (err?: Error | null) => cb(err ?? null));
        return;
      }
      cb(new DbError(`${this.label} 连接已关闭，数据写入失败。`, { code: 'GAUSS_STREAM_CLOSED' }));
      return;
    }
    if (this.outboundBytes + buf.length > MAX_OUTBOUND_BYTES) {
      cb(new DbError(`${this.label} 握手期间客户端出向数据超限，已断开连接。`, { code: 'GAUSS_HANDSHAKE_OVERFLOW' }));
      return;
    }
    this.outbound.push(buf);
    this.outboundBytes += buf.length;
    cb();
  }

  _final(cb: (error?: Error | null) => void): void {
    const io = this.tap ?? this.raw;
    if (io && io.writable) io.end();
    cb();
  }

  _destroy(error: Error | null, cb: (error?: Error | null) => void): void {
    if (this.tcpTimer) {
      clearTimeout(this.tcpTimer);
      this.tcpTimer = null;
    }
    if (this.sslTimer) {
      clearTimeout(this.sslTimer);
      this.sslTimer = null;
    }
    // 先 TLS 后 TCP（同一对象时第二次 destroy 无害）；摘掉监听避免重入 onData/onClosed。
    for (const io of [this.tap, this.raw]) {
      if (io) {
        io.removeAllListeners();
        io.destroy();
      }
    }
    this.raw = null;
    this.tap = null;
    cb(error);
  }

  // ---- 建链与 TLS 协商 ---------------------------------------------------------

  private targetLabel(): string {
    return this.port > 0 ? `${this.host}:${this.port}` : this.host;
  }

  /** 用户可见文案里的产品名；由连接层按实际引擎注入，避免跨品牌误导（docs/37 WP-A）。 */
  private get label(): string {
    return this.opts.engineLabel ?? DEFAULT_ENGINE_LABEL;
  }

  private start(): void {
    // pg 的 cancel() 会对同一个 stream 再调一次 connect()：主连接已在服务，忽略。
    if (this.raw || this.tap || this.destroyed) return;
    this.eofPushed = false;
    this.passThrough = false;
    this.authAnswered = false;
    this.pending = Buffer.alloc(0);
    const raw = this.port > 0 ? net.connect({ host: this.host, port: this.port }) : net.connect({ path: this.host });
    this.raw = raw;
    raw.setNoDelay(true);
    raw.on('error', (err: Error) => this.fail(err));
    raw.once('close', () => this.onClosed());
    const timeoutMs = this.opts.connectTimeoutMs ?? CONNECT_TIMEOUT_MS;
    this.tcpTimer = setTimeout(() => {
      this.tcpTimer = null;
      this.fail(
        new DbError(`连接 ${this.label} ${this.targetLabel()} 超时（${timeoutText(timeoutMs)}），请检查地址、端口与防火墙。`, {
          code: 'GAUSS_CONNECT_TIMEOUT',
          status: 504,
        }),
      );
    }, timeoutMs);
    this.tcpTimer.unref();
    raw.once('connect', () => {
      if (this.tcpTimer) {
        clearTimeout(this.tcpTimer);
        this.tcpTimer = null;
      }
      if (this.destroyed) return;
      if (this.opts.ssl) this.negotiateSsl(raw);
      else this.beginTap(raw);
    });
  }

  private negotiateSsl(raw: net.Socket): void {
    // SSLRequest 发出后到 TLS 握手完成前的看门狗：服务端不回 'S'/'N' 或握手悬挂时给中文超时
    // （TCP 阶段的 tcpTimer 已在 'connect' 回调里清掉）。进 beginTap 或 fail(destroy) 时清除。
    const timeoutMs = this.opts.connectTimeoutMs ?? CONNECT_TIMEOUT_MS;
    this.sslTimer = setTimeout(() => {
      this.sslTimer = null;
      this.fail(
        new DbError(`${this.label} ${this.targetLabel()} 建立加密连接超时（${timeoutText(timeoutMs)}），请检查服务端 ssl 配置与网络。`, {
          code: 'GAUSS_SSL_TIMEOUT',
          status: 504,
        }),
      );
    }, timeoutMs);
    this.sslTimer.unref();
    raw.once('data', (chunk: Buffer) => {
      if (this.destroyed) return;
      // 服务端必须在 SSLRequest 之后、TLS 之前单独回 1 字节；粘包即协议异常。
      if (chunk.length !== 1) {
        this.fail(new DbError(`${this.label} SSLRequest 应答长度异常，已断开连接。`, { code: 'GAUSS_SSL_MALFORMED' }));
        return;
      }
      const answer = String.fromCharCode(chunk[0] as number);
      if (answer === 'S') {
        const secure = tls.connect({
          socket: raw,
          host: this.host,
          ...(nodeTlsOptions(this.opts) ?? {}),
          // 与 pg 一致：IP 直连不发 SNI，只有域名才带 servername。
          servername: this.port > 0 && net.isIP(this.host) === 0 ? this.host : undefined,
        });
        // 证书错误（自签 / 主机名不匹配）在未勾选「不校验证书」时是常态路径：包成中文，
        // 别把裸 Node 英文（self-signed certificate 等）抛给用户。
        secure.on('error', (err: Error) =>
          this.fail(
            new DbError(
              `与 ${this.label} ${this.targetLabel()} 建立加密连接失败：${err.message}。若服务端为自签证书或证书与地址不符，请在连接设置中勾选「不校验证书」后重试。`,
              { code: 'GAUSS_SSL_HANDSHAKE' },
            ),
          ));
        secure.once('secureConnect', () => this.beginTap(secure));
      } else if (answer === 'N') {
        this.fail(
          new DbError(`${this.label} ${this.targetLabel()} 拒绝建立 SSL 连接（服务端 ssl 参数未开启）。请在连接设置中关闭「加密传输」，或在服务端开启 SSL 后重试。`, {
            code: 'GAUSS_SSL_REFUSED',
          }),
        );
      } else {
        this.fail(new DbError(`${this.label} SSLRequest 应答异常，已断开连接。`, { code: 'GAUSS_SSL_MALFORMED' }));
      }
    });
    raw.write(SSL_REQUEST);
  }

  private beginTap(io: IoStream): void {
    if (this.sslTimer) {
      clearTimeout(this.sslTimer);
      this.sslTimer = null;
    }
    if (this.destroyed) {
      io.destroy();
      return;
    }
    this.tap = io;
    if (io === this.raw) {
      io.removeAllListeners('error');
      io.on('error', (err: Error) => this.fail(err));
      // 'close' 沿用 start() 里挂的那份 once。
    } else {
      // TLS 已接管底层 socket：错误/关闭改由 TLS 层汇报，摘掉 raw 上的旧监听避免双份。
      this.raw?.removeAllListeners('error');
      this.raw?.removeAllListeners('close');
      io.removeAllListeners('error');
      io.on('error', (err: Error) => this.fail(err));
      io.once('close', () => this.onClosed());
    }
    // 入向统一进 onData：在报文边界上截获认证报文，其余原样 push 给 pg。
    // secureConnect 之后才在 TLS socket 上挂 data（握手期挂了会截走未解密字节）。
    io.on('data', (chunk: Buffer) => this.onData(chunk));
    this.flushOutbound();
    this.emitConnectOnce();
  }

  private flushOutbound(): void {
    const tap = this.tap;
    if (!tap || this.outbound.length === 0) return;
    const chunks = this.outbound;
    this.outbound = [];
    this.outboundBytes = 0;
    for (const c of chunks) tap.write(c);
  }

  private emitConnectOnce(): void {
    if (this.connectEmitted || this.destroyed) return;
    this.connectEmitted = true;
    // pg 在 'connect' 回调里同步写 StartupMessage；此时 tap 已就绪，_write 直接落 socket。
    this.emit('connect');
  }

  // ---- 入向报文拆包与认证截获 --------------------------------------------------

  private onData(chunk: Buffer): void {
    if (this.destroyed || this.eofPushed) return;
    if (this.passThrough) {
      if (!this.push(chunk)) this.tap?.pause();
      return;
    }
    this.pending = this.pending.length ? Buffer.concat([this.pending, chunk]) : chunk;
    this.consume();
  }

  /** 在报文边界上拆包：认证完成前逐条处理，R/0 之后剩余字节直通。 */
  private consume(): void {
    for (;;) {
      if (this.passThrough) {
        if (this.pending.length > 0) {
          const rest = this.pending;
          this.pending = Buffer.alloc(0);
          if (!this.push(rest)) this.tap?.pause();
        }
        return;
      }
      if (this.pending.length < 5) return;
      const len = this.pending.readInt32BE(1);
      if (len < 4 || len - 4 > MAX_MESSAGE_BYTES) {
        this.fail(new DbError(`${this.label} 握手报文的长度字段异常，已断开连接。`, { code: 'GAUSS_HANDSHAKE_MALFORMED' }));
        return;
      }
      const total = 1 + len;
      if (this.pending.length < total) return;
      const msg = this.pending.subarray(0, total);
      this.pending = this.pending.subarray(total);
      if (!this.handleMessage(msg)) return;
    }
  }

  private pushMessage(msg: Buffer): boolean {
    if (this.destroyed || this.eofPushed) return false;
    if (!this.push(msg)) this.tap?.pause();
    return !this.destroyed;
  }

  /** 返回 false 表示已 fail/destroy，调用方立即停止拆包。 */
  private handleMessage(msg: Buffer): boolean {
    // body 约定：msg.subarray(5)，即从 4 字节认证子码本身开始。
    if (String.fromCharCode(msg[0] as number) === 'R' && msg.length >= 9) {
      const body = msg.subarray(5);
      const code = body.readInt32BE(0);
      if (code === AUTH_SHA256) return this.handleSha256(body);
      if (code === AUTH_MD5_SHA256) return this.handleMd5Sha256(body);
      if (code === AUTH_SM3) return this.handleSm3(body);
      // 认证成功：R/0 本身照常交给 pg，之后的字节直通。
      if (code === AUTH_OK) this.passThrough = true;
      return this.pushMessage(msg);
    }
    // R/3（cleartext）、R/5（md5）、'E'、'Z' 等标准流程原样透传，pg 自带逻辑照常工作。
    return this.pushMessage(msg);
  }

  /** R/10 sha256。body = Int32(10) + 私有载荷。 */
  private handleSha256(body: Buffer): boolean {
    const storedMethod = body.length >= 8 ? body.readInt32BE(4) : -1;
    if (storedMethod === STORED_MD5) {
      // sha256 通道内嵌 md5 口令存储：Int32(10) + Int32(1) + 4 字节盐，共 12 字节。
      if (body.length !== 12) return this.badAuthLength(body.length, '12');
      const password = this.requirePassword();
      if (password === null) return false;
      return this.reply(gaussSha256Md5Payload(this.opts.user ?? '', password, body.subarray(8, 12)));
    }
    if (storedMethod !== STORED_PLAIN && storedMethod !== STORED_SHA256) {
      this.fail(
        new DbError(`${this.label} 返回了未知的 sha256 口令存储类型（${storedMethod}），无法完成认证。`, { code: 'GAUSS_AUTH_UNSUPPORTED' }),
      );
      return false;
    }
    // 布局按报文体长度区分（pg 以协议 3.0 发起握手，服务端按版本回不同形状）：
    // 80 = 3.50：64 字节 random64code + 8 字节 token，迭代兜底 DEFAULT_ITERATIONS；
    // 84 = 3.51：同上但尾部 Int32 显式给迭代次数；
    // 144 = 3.0（pg 实际走的这条）：多 64 字节 server_signature，用它反推迭代次数。
    if (body.length !== 80 && body.length !== 84 && body.length !== 144) {
      return this.badAuthLength(body.length, '80/84/144');
    }
    const password = this.requirePassword();
    if (password === null) return false;
    const random64code = body.toString('ascii', 8, 72);
    const token = body.toString('ascii', 72, 80);
    let iteration: number;
    if (body.length === 84) iteration = body.readInt32BE(80);
    else if (body.length === 144)
      iteration = resolveIteration(password, SERVER_KEY_LABEL_SHA256, random64code, token, body.subarray(80, 144));
    else iteration = DEFAULT_ITERATIONS;
    if (!Number.isInteger(iteration) || iteration <= 0 || iteration > MAX_ITERATIONS) {
      this.fail(new DbError(`${this.label} 下发的 PBKDF2 迭代次数不可信（${iteration}），已断开连接。`, { code: 'GAUSS_AUTH_ITERATIONS' }));
      return false;
    }
    // 注意：服务端 auth.c 与 JDBC 都以 UTF-8 字节序算 PBKDF2（JDBC 的 PBEKeySpec(char[]) 在
    // 非 ASCII 口令上与 Node 有差异）；ASCII 口令两端与 openGauss 实测一致。
    return this.reply(gaussSha256Payload(password, random64code, token, iteration));
  }

  /** R/13 SM3。body = Int32(13) + Int32(3) + 64 字节 random64code + 8 字节 token（+ 布局尾部）。 */
  private handleSm3(body: Buffer): boolean {
    if (!sm3Available) {
      this.fail(
        new DbError(
          `${this.label} 的 SM3 认证（password_encryption_type=3）依赖国密 SM3 摘要，当前 Node 运行时未提供 sm3 算法。请改用完整版 Node ≥22（OpenSSL 3.x）重启网关；或临时在服务端改用 sha256（password_encryption_type=2）或 md5sha256（=1）存储口令并重新执行 ALTER USER 设置口令（openGauss 无 scram-sha-256 认证方法，pg_hba 写它会导致服务端拒绝加载配置）。`,
          { code: 'GAUSS_SM3_UNSUPPORTED' },
        ),
      );
      return false;
    }
    const storedMethod = body.length >= 8 ? body.readInt32BE(4) : -1;
    if (storedMethod !== STORED_SM3) {
      this.fail(
        new DbError(`${this.label} 返回了未知的 SM3 口令存储类型（${storedMethod}），无法完成认证。`, { code: 'GAUSS_AUTH_UNSUPPORTED' }),
      );
      return false;
    }
    // 报文体布局与 R/10 sha256 逐字段同构（服务端 auth.cpp 两条路径共用同一组字段拼装）：
    // 80 = 3.50：64 字节 random64code + 8 字节 token，迭代兜底 DEFAULT_ITERATIONS；
    // 84 = 3.51：同上但尾部 Int32 显式给迭代次数；
    // 144 = 3.0（pg 实际走的这条）：多 64 字节 server_signature，用它反推迭代次数。
    if (body.length !== 80 && body.length !== 84 && body.length !== 144) {
      return this.badAuthLength(body.length, '80/84/144');
    }
    const password = this.requirePassword();
    if (password === null) return false;
    const random64code = body.toString('ascii', 8, 72);
    const token = body.toString('ascii', 72, 80);
    let iteration: number;
    if (body.length === 84) iteration = body.readInt32BE(80);
    else if (body.length === 144)
      iteration = resolveIteration(password, SERVER_KEY_LABEL_SM3, random64code, token, body.subarray(80, 144));
    else iteration = DEFAULT_ITERATIONS;
    // 迭代次数来自对端，与 sha256 分支同样做可信区间校验，防被异常服务端拖死 CPU。
    if (!Number.isInteger(iteration) || iteration <= 0 || iteration > MAX_ITERATIONS) {
      this.fail(new DbError(`${this.label} 下发的 PBKDF2 迭代次数不可信（${iteration}），已断开连接。`, { code: 'GAUSS_AUTH_ITERATIONS' }));
      return false;
    }
    return this.reply(gaussSm3Payload(password, random64code, token, iteration));
  }

  /** R/11 md5sha256。body = Int32(11) + 64 字节 random64code + 4 字节盐，共 72 字节。 */
  private handleMd5Sha256(body: Buffer): boolean {
    if (body.length !== 72) return this.badAuthLength(body.length, '72');
    const password = this.requirePassword();
    if (password === null) return false;
    const random64code = body.toString('ascii', 4, 68);
    return this.reply(gaussMd5Sha256Payload(password, random64code, body.subarray(68, 72)));
  }

  private requirePassword(): string | null {
    const pw = this.opts.password;
    if (pw === undefined || pw === null || pw === '') {
      this.fail(
        new DbError(`${this.label} 的 sha256/md5sha256/SM3 认证必须提供口令，请在连接设置中填写密码。`, { code: 'GAUSS_NO_PASSWORD' }),
      );
      return null;
    }
    return pw;
  }

  private badAuthLength(actual: number, expected: string): false {
    this.fail(new DbError(`${this.label} 认证报文长度异常（收到 ${actual} 字节，期望 ${expected} 字节）。`, { code: 'GAUSS_AUTH_MALFORMED' }));
    return false;
  }

  private reply(payload: Buffer): boolean {
    // 同一连接只答一次认证挑战：服务端重复下发 R/10、R/11 即重放或协商死循环，
    // 入向又不经 push 所以不触发背压，必须在此挡住，否则会无限重写 PasswordMessage。
    if (this.authAnswered) {
      this.fail(new DbError(`${this.label} 重复下发认证挑战，已断开连接。`, { code: 'GAUSS_AUTH_REPLAY' }));
      return false;
    }
    this.authAnswered = true;
    this.sendPayload(payload);
    return !this.destroyed;
  }

  /** PasswordMessage：'p' + Int32(4+payload+1) + payload + NUL（hex 载荷已是小写，同 JDBC）。 */
  private sendPayload(payload: Buffer): void {
    const tap = this.tap;
    if (!tap || !tap.writable) {
      this.fail(new DbError(`${this.label} 认证应答发送失败：连接已关闭。`, { code: 'GAUSS_STREAM_CLOSED' }));
      return;
    }
    const frame = Buffer.allocUnsafe(6 + payload.length);
    frame[0] = 0x70; // 'p'
    frame.writeInt32BE(payload.length + 5, 1);
    payload.copy(frame, 5);
    frame[5 + payload.length] = 0x00;
    tap.write(frame);
  }

  // ---- 终止 -------------------------------------------------------------------

  private fail(err: Error): void {
    if (this.destroyed) return;
    this.eofPushed = true; // 不再向 pg 交付任何数据
    this.destroy(err);
  }

  private onClosed(): void {
    if (this.destroyed) return;
    if (!this.eofPushed) {
      this.eofPushed = true;
      this.push(null);
    }
    // 读端 EOF 先让 pg 消费完缓冲，再异步一帧收尾销毁（pg 收到 stream 'close' → 连接终止）。
    setImmediate(() => this.destroy());
  }
}

/**
 * 生成 pg 的 config.stream 工厂（pg 会 new Connection(config) 后调用它）。
 * 调用方必须给 pg 传 ssl:false —— TLS 在兼容流内部完成（SSLRequest + tls.connect），认证发生
 * 在 TLS 之内，pg 不需要再走 requestSsl 分支。
 */
export function createGaussStreamFactory(opts: GaussStreamOptions & { host: string; port: number }): () => GaussDuplex {
  return () => new GaussDuplex(opts.host, opts.port, opts);
}
