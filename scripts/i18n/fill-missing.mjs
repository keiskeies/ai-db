// 只补「英文目录里有、目标语言目录里缺」的词条：不动已有译文、不删多余键、不重排键序。
// 取值口径与 translate.mjs 一致（语境注、品牌词保护、全角归一、非中日文语言混汉字即回落英文），
// 并写同一份 data/cache-<locale>.json，所以补过的词条下次全量重生成会直接命中缓存。
//
// 为什么不直接跑 `translate.mjs`：它会把整份 locale 产物重新生成并**按键排序**——
// 在没有翻译缓存的机器上等于把人工校订过的译文重机翻一遍（docs/33 落地时实测 +21,422/−3,283）。
// 补几条新词条不该付这个代价。
//
// 用法：
//   node scripts/i18n/fill-missing.mjs                  # 18 个非英文语言
//   node scripts/i18n/fill-missing.mjs --locales=ja,de  # 指定语言
//   node scripts/i18n/fill-missing.mjs --check          # 只报缺口，有缺口/有坏转义就退出码 1（CI 门禁）
//   I18N_PROVIDER=bing node scripts/i18n/fill-missing.mjs --locales=zh-TW --force
import fs from 'node:fs';
import path from 'node:path';
import {
  KEEP_AS_IS,
  KEEP_FULLWIDTH,
  ROOT,
  applyWhitespace,
  hasHan,
  loadCache,
  normalizePunctuation,
  saveCache,
  trimEdges,
  translateBatch,
} from './net.mjs';

const DESKTOP = (locale) => path.join(ROOT, 'apps/desktop/src/i18n/locales', `${locale}.json`);
const MOBILE = (locale) => path.join(ROOT, 'apps/mobile/src/i18n', `${locale}.json`);
const LOCALES = ['zh-TW', 'ja', 'ko', 'de', 'fr', 'es', 'pt-BR', 'it', 'ru', 'ar', 'hi', 'id', 'vi', 'th', 'tr', 'nl', 'pl', 'uk'];

const argLocales = process.argv.find((a) => a.startsWith('--locales='));
const targets = argLocales ? argLocales.slice('--locales='.length).split(',').filter(Boolean) : LOCALES;
const checkOnly = process.argv.includes('--check');
/** 忽略这批键的缓存，重新请求（配合 I18N_PROVIDER=bing 换一家再试一轮）。 */
const force = process.argv.includes('--force');

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return {};
  }
}

/**
 * 值里出现字面 `\uXXXX` ＝ 有人用脚本往目录里写文案时多包了一层转义（真实踩过：
 * en 目录里躺着 "Turn on \\u201c局域网访问\\u201d"，界面就照原样显示）。
 * 目录是 JSON 文本，真换行/真引号才会被序列化，出现字面转义一定是写坏了。
 */
function findLiteralEscapes(file) {
  const text = fs.readFileSync(file, 'utf8');
  return [...new Set([...text.matchAll(/\\{2,}u[0-9a-fA-F]{4}/g)].map((m) => m[0].replace(/\\/g, '')))];
}

// 语境注（sense-en.json）与生成器同一份：裸词在小语种歧义大（Run→走る），先加语境再剥括号
const senseMap = readJson(path.join(ROOT, 'scripts/i18n/sense-en.json'));
const plainToAnnotated = {};
for (const annotated of Object.values(senseMap)) {
  const plain = annotated.replace(/\s*\([^()]*\)\s*$/, '');
  if (plain !== annotated && !plainToAnnotated[plain]) plainToAnnotated[plain] = annotated;
}
const stripSense = (value) => value.replace(/\s*[（(][^（）()]*[)）]\s*$/, '').trim();

/** 按插入序追加，不排序——排序会让整份文件在 diff 里重写一遍（实测 +1675/−1364）。 */
function writeJson(file, object) {
  fs.writeFileSync(file, JSON.stringify(object, null, 2) + '\n');
}

/** 与生成器同口径：品牌/缩写/纯符号（正则、文件名）无可译内容，原样保留、不发请求。 */
function keepAsIs(core) {
  return KEEP_AS_IS.has(core) || !/[A-Za-zÀ-ɏ؀-ۿऀ-ॿ]/.test(core);
}

function fill(file, en, locale, from) {
  const rel = path.relative(ROOT, file);
  if (!fs.existsSync(file)) return { missing: 0, added: 0, fallback: 0, missingFile: rel };
  const catalog = readJson(file);
  const missing = Object.keys(en).filter((key) => catalog[key] === undefined && en[key] !== undefined);
  if (!missing.length) return { missing: 0, added: 0, fallback: 0 };
  if (checkOnly) {
    console.log(`${locale}: ${rel} 缺 ${missing.length}`);
    return { missing: missing.length, added: 0, fallback: 0 };
  }

  const zhTw = from === 'zh-CN';
  /** 翻译源文：繁中用中文键，其余用已定稿英文；短词套 sense-en.json 的语境注。 */
  const sourceOf = (key) => {
    const base = zhTw ? key : en[key] ?? key;
    const { lead, core, trail } = trimEdges(base);
    if (zhTw) return { text: base, core, annotated: false };
    const annotated = plainToAnnotated[core] ?? senseMap[core];
    return annotated
      ? { text: lead + annotated + trail, core: trimEdges(annotated).core, annotated: true }
      : { text: base, core, annotated: false };
  };

  // 与生成器同一份缓存（按翻译源文的 trim 形态存），补过的词条下次全量重生成会直接命中
  const cache = loadCache(locale);
  if (force) for (const key of missing) delete cache[sourceOf(key).core];
  const pending = [];
  for (const key of missing) {
    const { core } = sourceOf(key);
    if (!core || cache[core] !== undefined) continue;
    if (zhTw || !keepAsIs(core)) pending.push(core);
    else cache[core] = core;
  }
  return translateBatch(pending, from, locale === 'pt-BR' ? 'pt' : locale, cache, rel, locale).then(() => {
    const values = {};
    let fellBack = 0;
    for (const key of missing) {
      const { text, core, annotated } = sourceOf(key);
      let value = cache[core];
      if (value && annotated) value = stripSense(value);
      // 与生成器同一判定：非中日文语言里混进汉字＝整条漏译，退回英文源文（比运行时回落中文键好）
      const rejected = !value || (!KEEP_FULLWIDTH.has(locale) && hasHan(value));
      if (rejected) {
        value = zhTw ? key : stripSense(text);
        fellBack += 1;
      }
      values[key] = applyWhitespace(key, normalizePunctuation(locale, value));
    }
    saveCache(locale, cache);
    writeJson(file, { ...catalog, ...values });
    console.log(`${locale}: ${rel} 补 ${Object.keys(values).length}${fellBack ? `（${fellBack} 条回落英文）` : ''}`);
    return { missing: missing.length, added: Object.keys(values).length, fallback: fellBack };
  });
}

const enDesktop = readJson(DESKTOP('en'));
const enMobile = readJson(MOBILE('en'));
const rows = [];
const escapes = [];
for (const locale of targets) {
  // 繁中从中文源文直译（简繁同源，绕英文会丢原意），其余语言从已定稿的英文译——与生成器同口径
  const from = locale === 'zh-TW' ? 'zh-CN' : 'en';
  for (const file of [DESKTOP(locale), MOBILE(locale)]) {
    if (fs.existsSync(file)) {
      const found = findLiteralEscapes(file);
      if (found.length) escapes.push(`${path.relative(ROOT, file)}: ${found.join(' ')}`);
    }
  }
  rows.push({ locale, file: 'desktop', ...(await fill(DESKTOP(locale), enDesktop, locale, from)) });
  rows.push({ locale, file: 'mobile', ...(await fill(MOBILE(locale), enMobile, locale, from)) });
}
const added = rows.reduce((sum, row) => sum + row.added, 0);
const fellBack = rows.reduce((sum, row) => sum + row.fallback, 0);
const missingTotal = rows.reduce((sum, row) => sum + row.missing, 0);
console.log(`\n合计：缺口 ${missingTotal}，补入 ${added}${fellBack ? `，其中 ${fellBack} 条回落英文/原句` : ''}`);
if (escapes.length) {
  console.log('值里出现字面 \\uXXXX 转义（界面会原样显示），需要修：');
  for (const line of escapes) console.log('  ' + line);
  process.exitCode = 1;
}
if (checkOnly && missingTotal) {
  console.log('补齐：node scripts/i18n/fill-missing.mjs');
  process.exitCode = 1;
}
const notFound = rows.filter((row) => row.missingFile).map((row) => row.missingFile);
if (notFound.length) {
  console.log(`目录缺失：${notFound.join(', ')}`);
  process.exitCode = 1;
}
