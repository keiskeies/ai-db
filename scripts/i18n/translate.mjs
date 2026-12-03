import fs from 'node:fs';
import path from 'node:path';
import { DATA, KEEP_AS_IS, KEEP_FULLWIDTH, ROOT, applyWhitespace, loadCache, normalizePunctuation, translateBatch, trimEdges } from './net.mjs';

const locales = process.argv.includes('--all')
  ? ['en', 'zh-TW', 'ja', 'ko', 'de', 'fr', 'es', 'pt-BR', 'it', 'ru', 'ar', 'hi', 'id', 'vi', 'th', 'tr', 'nl', 'pl', 'uk']
  : (process.argv.find((arg) => arg.startsWith('--locales='))?.slice('--locales='.length).split(',') ?? ['en']);

const sources = JSON.parse(fs.readFileSync(path.join(DATA, 'sources.json'), 'utf8'));
const overrides = JSON.parse(fs.readFileSync(path.join(ROOT, 'scripts/i18n/overrides-en.json'), 'utf8'));
const senseMap = JSON.parse(fs.readFileSync(path.join(ROOT, 'scripts/i18n/sense-en.json'), 'utf8'));
/** 裸英文单词在小语种里歧义很大（Run→走る），翻译目标语言时先注入语境，再剥掉括号注释。 */
const plainToAnnotated = {};
for (const annotated of Object.values(senseMap)) {
  const plain = annotated.replace(/\s*\([^()]*\)\s*$/, '');
  if (plain !== annotated && !plainToAnnotated[plain]) plainToAnnotated[plain] = annotated;
}
const stripSense = (value) => value.replace(/\s*[（(][^（）()]*[)）]\s*$/, '').trim();
const mobileEnglish = sources.mobileEnglish;
const legacyZh = sources.legacyZh;
const legacyEn = sources.legacyEn;

const jsxKeys = new Set(sources.jsx);
const desktopKeys = [...new Set([...sources.desktop, ...Object.keys(legacyZh)])];
const mobileKeys = [...new Set([...sources.mobile, ...Object.keys(mobileEnglish)])];

const legacyZhToEn = {};
for (const [key, zh] of Object.entries(legacyZh)) {
  if (legacyEn[key]) legacyZhToEn[zh] = legacyEn[key];
}

function capitalizeEnglish(text) {
  if (!text) return text;
  if (/^[a-z]/.test(text)) return text[0].toUpperCase() + text.slice(1);
  return text;
}

const LOWER_AFTER_PLACEHOLDER = new Set([
  'minutes', 'hours', 'days', 'seconds', 'rows', 'items', 'files', 'tables', 'objects', 'sessions',
  'accounts', 'tools', 'models', 'cards', 'statements', 'entries', 'views', 'messages', 'results',
  'records', 'selected', 'file', 'row', 'table',
]);

function adjustEnglishSentence(key, value) {
  const { core } = trimEdges(key);
  if (!/^\{\w+\}/.test(core) || !value) return value;
  return value.replace(/^(\{\w+\}[\s:：·()\-]*)([A-Za-z][a-z]+)/, (whole, prefix, word) =>
    LOWER_AFTER_PLACEHOLDER.has(word.toLowerCase()) ? prefix + word.toLowerCase() : whole,
  );
}

function buildEnglish() {
  const cache = loadCache('en');
  const pending = [];
  const values = {};
  const keys = [...new Set([...desktopKeys, ...mobileKeys])];
  for (const key of keys) {
    if (legacyEn[key]) {
      values[key] = legacyEn[key];
      continue;
    }
    const { core } = trimEdges(key);
    const preset = overrides[core] ?? mobileEnglish[core] ?? legacyZhToEn[core];
    if (preset !== undefined) values[key] = preset;
    else if (core) pending.push(core);
  }
  return { values, pending: [...new Set(pending)], cache, keys };
}

function writeJson(file, object) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const sorted = {};
  for (const key of Object.keys(object).sort()) sorted[key] = object[key];
  fs.writeFileSync(file, JSON.stringify(sorted, null, 2) + '\n');
}

/** 目标语言的翻译源：中文直译（zh-TW）或带语境的英文，避免裸词歧义。 */
function mtSource(key, englishValues, fromZh) {
  if (fromZh) return { text: legacyZh[key] ?? key, annotated: false };
  const edges = trimEdges(key);
  const annotated = senseMap[edges.core];
  if (annotated) return { text: edges.lead + annotated + edges.trail, annotated: true };
  const base = englishValues[key] ?? key;
  const plain = base.trim();
  if (plainToAnnotated[plain]) {
    const baseEdges = trimEdges(base);
    return { text: baseEdges.lead + plainToAnnotated[plain] + baseEdges.trail, annotated: true };
  }
  return { text: base, annotated: false };
}

async function buildLocale(locale, englishValues) {
  const isEnglish = locale === 'en';
  const fromZh = locale === 'zh-TW';
  const cache = isEnglish ? loadCache('en') : loadCache(locale);
  if (!isEnglish) {
    const pending = [];
    for (const key of [...desktopKeys, ...mobileKeys]) {
      const { text: source } = mtSource(key, englishValues, fromZh);
      const { core } = trimEdges(source);
      if (!core || cache[core] !== undefined) continue;
      if (!fromZh && KEEP_AS_IS.has(core)) {
        cache[core] = core;
        continue;
      }
      if (!fromZh && !/[A-Za-z\u00C0-\u024F\u0400-\u04FF\u0600-\u06FF\u0900-\u097F]/.test(core)) {
        cache[core] = core;
        continue;
      }
      pending.push(core);
    }
    await translateBatch(pending, fromZh ? 'zh-CN' : 'en', locale === 'pt-BR' ? 'pt' : locale, cache, locale, locale);
  }

  const resolve = (key, source, annotated, fallback) => {
    const { core } = trimEdges(source);
    let value = cache[core];
    if (!value) return fallback;
    if (annotated) value = stripSense(value);
    // 机翻偶尔会把汉字混进非汉字语言（如印地语），这类条目退回英文而不是留下脏译文。
    if (!KEEP_FULLWIDTH.has(locale) && /[一-鿿]/.test(value)) return fallback;
    return applyWhitespace(key, normalizePunctuation(locale, value));
  };

  const desktopCatalog = {};
  for (const key of desktopKeys) {
    if (isEnglish) {
      desktopCatalog[key] = normalizePunctuation('en', legacyEn[key] ?? englishValues[key] ?? key);
      continue;
    }
    const { text: source, annotated } = mtSource(key, englishValues, fromZh);
    desktopCatalog[key] = resolve(key, source, annotated, fromZh ? key : source);
  }
  writeJson(path.join(ROOT, 'apps/desktop/src/i18n/locales', `${locale}.json`), desktopCatalog);

  const mobileCatalog = {};
  for (const key of mobileKeys) {
    if (isEnglish) {
      mobileCatalog[key] = normalizePunctuation('en', englishValues[key] ?? mobileEnglish[key] ?? legacyZhToEn[key] ?? key);
      continue;
    }
    const { text: source, annotated } = mtSource(key, englishValues, fromZh);
    mobileCatalog[key] = resolve(key, source, annotated, fromZh ? key : source);
  }
  writeJson(path.join(ROOT, 'apps/mobile/src/i18n', `${locale}.json`), mobileCatalog);
  console.log(`wrote ${locale}`);
}

const english = buildEnglish();
if (english.pending.length) {
  console.log(`english pending ${english.pending.length}`);
  await translateBatch(english.pending, 'zh-CN', 'en', english.cache, 'en', 'en');
}
for (const key of english.keys) {
  if (legacyEn[key]) continue;
  const { core, lead, trail } = trimEdges(key);
  let value = english.values[key] ?? english.cache[core] ?? key;
  if (!lead && !trail && !jsxKeys.has(key)) value = capitalizeEnglish(value);
  value = adjustEnglishSentence(key, value);
  english.values[key] = applyWhitespace(key, value);
}

for (const locale of locales) {
  if (locale === 'en') {
    await buildLocale('en', english.values);
    continue;
  }
  const base = {};
  for (const key of [...desktopKeys, ...mobileKeys]) base[key] = english.values[key] ?? key;
  await buildLocale(locale, base);
}
console.log('done');
