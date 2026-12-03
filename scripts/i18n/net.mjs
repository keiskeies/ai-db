// 翻译管线里与「产物结构」无关的部分：网络取词、分片、品牌词保护、校验、按语言缓存。
//
// translate.mjs（整表重生成）与 fill-missing.mjs（只补指定语言的缺口）共用这一份，
// 两边写入同一套 `data/cache-<locale>.json`，所以补译过的词条在后续全量重生成里会被复用。
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const ROOT = path.resolve(new URL('../..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
export const DATA = path.join(ROOT, 'scripts/i18n/data');
export const PROXY = process.env.I18N_PROXY || 'http://127.0.0.1:7890';
export const MARKER = '\n@@AIDB@@\n';
export const CONCURRENCY = Number(process.env.I18N_CONCURRENCY || 2);

export const CJK = /[\u4e00-\u9fff]/;

export const KEEP_AS_IS = new Set([
  'AI', 'Agent', 'AiDB', 'Bridge', 'SQL', 'MCP', 'API', 'URL', 'CSV', 'JSON', 'DDL', 'PNG', 'SVG', 'SSH',
  'HTTP', 'HTTPS', 'PDF', 'Excel', 'PPT', 'Redis', 'MongoDB', 'MySQL', 'PostgreSQL', 'SQLite', 'Oracle',
  'DuckDB', 'ClickHouse', 'Elasticsearch', 'Neo4j', 'Qdrant', 'Milvus', 'Weaviate', 'ArangoDB', 'Cassandra',
  'FalkorDB', 'InfluxDB', 'MariaDB', 'OpenAI', 'Anthropic', 'Claude', 'GPT', 'Webhook', 'Token', 'Skill',
]);

export function protectBrands(text) {
  const tokens = [];
  let out = text;
  const brands = [...KEEP_AS_IS].sort((a, b) => b.length - a.length);
  for (const brand of brands) {
    const re = new RegExp(`(^|[^A-Za-z0-9])(${brand.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})(?=[^A-Za-z0-9]|$)`, 'g');
    out = out.replace(re, (_whole, prefix) => {
      const token = `AIDBTOKEN${tokens.length}AIDB`;
      tokens.push({ token, brand });
      return prefix + token;
    });
  }
  return { text: out, tokens };
}

export function restoreBrands(text, tokens) {
  let out = text;
  for (const { token, brand } of tokens) out = out.split(token).join(brand);
  return out;
}

export function cacheFile(locale) {
  return path.join(DATA, `cache-${locale}.json`);
}

export function loadCache(locale) {
  try {
    return JSON.parse(fs.readFileSync(cacheFile(locale), 'utf8'));
  } catch {
    return {};
  }
}

export function saveCache(locale, cache) {
  fs.mkdirSync(DATA, { recursive: true });
  fs.writeFileSync(cacheFile(locale), JSON.stringify(cache, null, 0));
}

const BING_LANG = {
  'zh-CN': 'zh-Hans',
  'zh-TW': 'zh-Hant',
  'pt-BR': 'pt',
};

let bingSession = null;
let googleBlocked = false;

async function getBingSession(force = false) {
  if (!force && bingSession && Date.now() - bingSession.at < 45 * 60_000) return bingSession;
  const args = ['-sL', ...(PROXY ? ['-x', PROXY] : []), 'https://www.bing.com/translator', '-H', 'User-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'];
  const { stdout } = await execFileAsync('curl', args, { maxBuffer: 64 * 1024 * 1024, timeout: 90000 });
  const ig = /IG:"([^"]+)"/.exec(stdout)?.[1];
  const helper = /params_AbusePreventionHelper\s*=\s*\[(\d+),"([^"]+)",\d+\]/.exec(stdout);
  const iid = /data-iid="(translator\.\d+)"/.exec(stdout)?.[1] ?? 'translator.5023';
  if (!ig || !helper) throw new Error('bing session tokens missing');
  bingSession = { ig, key: helper[1], token: helper[2], iid, at: Date.now() };
  return bingSession;
}

export async function requestBing(text, from, to) {
  const source = BING_LANG[from] ?? from;
  const target = BING_LANG[to] ?? to;
  let lastError;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const session = await getBingSession(attempt > 0);
    const url = `https://cn.bing.com/ttranslatev3?isVertical=1&&IG=${session.ig}&IID=${session.iid}.1`;
    const args = [
      '-s',
      ...(PROXY ? ['-x', PROXY] : []),
      '-X',
      'POST',
      url,
      '-H',
      'User-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
      '-H',
      'Content-Type: application/x-www-form-urlencoded',
      '--data-urlencode',
      `fromLang=${source}`,
      '--data-urlencode',
      `to=${target}`,
      '--data-urlencode',
      `text=${text}`,
      '--data-urlencode',
      `token=${session.token}`,
      '--data-urlencode',
      `key=${session.key}`,
    ];
    try {
      const { stdout } = await execFileAsync('curl', args, { maxBuffer: 32 * 1024 * 1024, timeout: 90000 });
      const data = JSON.parse(stdout);
      const translated = data?.[0]?.translations?.[0]?.text;
      if (typeof translated !== 'string' || !translated) throw new Error('bing empty translation');
      return translated;
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 600));
    }
  }
  throw lastError ?? new Error('bing translation failed');
}

export async function requestGoogle(text, from, to) {
  const url = 'https://translate.googleapis.com/translate_a/single';
  const base = ['-s', '--get', url, '--data-urlencode', 'client=gtx', '--data-urlencode', `sl=${from}`, '--data-urlencode', `tl=${to}`, '--data-urlencode', 'dt=t', '--data-urlencode', `q=${text}`, '-H', 'User-Agent: Mozilla/5.0'];
  const attempts = [PROXY ? ['-x', PROXY, ...base] : base, base];
  let lastError;
  for (const args of attempts) {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const { stdout } = await execFileAsync('curl', args, { maxBuffer: 32 * 1024 * 1024, timeout: 90000 });
        const data = JSON.parse(stdout);
        return data[0].map((segment) => segment[0]).join('');
      } catch (error) {
        lastError = error;
        await new Promise((resolve) => setTimeout(resolve, 800 * (attempt + 1)));
      }
    }
  }
  throw lastError ?? new Error('translation request failed');
}

export async function requestTranslate(text, from, to) {
  if (process.env.I18N_PROVIDER === 'bing' || googleBlocked) return requestBing(text, from, to);
  try {
    return await requestGoogle(text, from, to);
  } catch (error) {
    googleBlocked = true;
    console.log('google unavailable, switching to bing');
    return requestBing(text, from, to);
  }
}

export function chunkTexts(texts, maxChars = Number(process.env.I18N_BATCH_CHARS || 2600), maxItems = Number(process.env.I18N_BATCH_ITEMS || 28)) {
  const chunks = [];
  let current = [];
  let chars = 0;
  for (const text of texts) {
    if (current.length && (chars + text.length > maxChars || current.length >= maxItems)) {
      chunks.push(current);
      current = [];
      chars = 0;
    }
    current.push(text);
    chars += text.length;
  }
  if (current.length) chunks.push(current);
  return chunks;
}

export function placeholderSet(text) {
  return new Set([...String(text).matchAll(/\{\w+\}/g)].map((match) => match[0]));
}

export function validTranslation(source, translated) {
  if (!translated || !translated.trim()) return false;
  const sourcePlaceholders = placeholderSet(source);
  const targetPlaceholders = placeholderSet(translated);
  if (sourcePlaceholders.size !== targetPlaceholders.size) return false;
  for (const placeholder of sourcePlaceholders) if (!targetPlaceholders.has(placeholder)) return false;
  return true;
}

export async function translateOne(text, from, to) {
  const { text: protectedText, tokens } = protectBrands(text);
  let translated;
  try {
    translated = await requestTranslate(protectedText, from, to);
  } catch (error) {
    if (tokens.length) {
      try {
        translated = await requestTranslate(text, from, to);
        tokens.length = 0;
      } catch {
        throw error;
      }
    } else {
      throw error;
    }
  }
  if (tokens.length && /AIDBTOKEN\d+AIDB/.test(translated)) {
    translated = restoreBrands(translated, tokens);
  }
  return translated.replace(/\u00a0/g, ' ').trim();
}

/** 批量取词：命中缓存的直接跳过，整批分片对不上时逐条重试，结果写回 `cache` 并按分片落盘。 */
export async function translateBatch(texts, from, to, cache, label, cacheName) {
  const unique = [...new Set(texts)].filter((text) => text && text.trim());
  const missing = unique.filter((text) => cache[text] === undefined);
  const chunks = chunkTexts(missing);
  let done = 0;
  const workers = Array.from({ length: Math.min(CONCURRENCY, chunks.length) }, async () => {
    while (chunks.length) {
      const chunk = chunks.shift();
      try {
        const parts = chunk.map((item) => protectBrands(item));
        const payload = parts.map((part) => part.text).join(MARKER);
        let translated = await requestTranslate(payload, from, to);
        let pieces = translated.split(MARKER);
        if (pieces.length !== chunk.length) {
          pieces = [];
          for (const item of chunk) pieces.push(await translateOne(item, from, to));
          pieces = parts.map((part, index) => restoreBrands(pieces[index] ?? '', part.tokens));
        } else {
          pieces = parts.map((part, index) => restoreBrands(pieces[index] ?? '', part.tokens));
        }
        pieces = pieces.map((piece) => piece.replace(/\u00a0/g, ' ').replace(/^\n+|\n+$/g, '').trim());
        chunk.forEach((source, index) => {
          const target = pieces[index];
          cache[source] = validTranslation(source, target) ? target : undefined;
          if (cache[source] === undefined) delete cache[source];
        });
      } catch (error) {
        for (const source of chunk) {
          try {
            const target = await translateOne(source, from, to);
            cache[source] = validTranslation(source, target) ? target : undefined;
            if (cache[source] === undefined) delete cache[source];
          } catch {
            /* keep missing for a later run */
          }
        }
      }
      done += chunk.length;
      if (cacheName) saveCache(cacheName, cache);
      if (done % 140 < chunk.length) console.log(`  ${label}: ${done}/${missing.length}`);
    }
  });
  await Promise.all(workers);
  const failed = missing.filter((text) => cache[text] === undefined);
  if (failed.length) console.log(`  ${label}: ${failed.length} untranslated`);
  return cache;
}

/** 键本身的前后空白要跟着进译文（界面靠它做间距），所以先拆出来再回填。 */
export function trimEdges(text) {
  const match = /^(\s*)([\s\S]*?)(\s*)$/.exec(text);
  return { lead: match[1], core: match[2], trail: match[3] };
}

export function applyWhitespace(key, coreTranslation) {
  const { lead, trail } = trimEdges(key);
  if (!coreTranslation) return coreTranslation;
  return lead + coreTranslation.replace(/^\s+|\s+$/g, '') + trail;
}

/** 中文源码里的全角标点会跟着进入译文；除中日文外统一换成半角标点。 */
export const FULLWIDTH = [
  ['（', ' ('],
  ['）', ') '],
  ['：', ': '],
  ['，', ', '],
  ['；', '; '],
  ['、', ', '],
  ['！', '!'],
  ['？', '?'],
  ['。', '. '],
];

export const KEEP_FULLWIDTH = new Set(['zh-CN', 'zh-TW', 'ja']);

export function normalizePunctuation(locale, value) {
  if (!value || KEEP_FULLWIDTH.has(locale)) return value;
  let out = value;
  for (const [from, to] of FULLWIDTH) out = out.split(from).join(to);
  return out.replace(/\s{2,}/g, ' ').replace(/\s+([,.;:!?])/g, '$1').trim();
}

/** 与非中日文语言判定「整条漏译」：混进汉字就退回英文，而不是留下脏译文。 */
export function hasHan(value) {
  return !!value && /[㐀-䶿一-鿿]/.test(value);
}

