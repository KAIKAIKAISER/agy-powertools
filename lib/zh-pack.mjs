import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { atomicWriteFile } from './atomic-fs.mjs';

export const ZH_PACK_REPO = 'KAIKAIKAISER/antigravity-zh-asar';
export const ZH_PACK_URLS = Object.freeze([
  `https://github.com/${ZH_PACK_REPO}/releases/latest/download/zh-pack.json`,
  `https://raw.githubusercontent.com/${ZH_PACK_REPO}/main/zh-pack.json`
]);
export const DEFAULT_ZH_WHITELIST = Object.freeze([
  'Skill', 'Skills', 'Token', 'Tokens', 'LLM', 'LLMs', 'Prompt', 'Prompts', 'MCP',
  'High', 'Medium', 'Low', 'Fast', 'Turbo', 'New', '+ New', 'Notice', 'Note', 'Note:'
]);

const MAX_ZH_PACK_BYTES = 8 * 1024 * 1024;
const MAX_ZH_PACK_ENTRIES = 50_000;
const MAX_ZH_PACK_TEMPLATES = 5_000;
const BUNDLED_PACK_PATH = join(dirname(fileURLToPath(import.meta.url)), 'custom-zh-pack.json');

let cachedBundledPack;
let cachedDataFile = new Map();

function parseUpdatedAtMs(value) {
  const ms = typeof value === 'string' ? Date.parse(value) : Number.NaN;
  return Number.isFinite(ms) ? ms : 0;
}

export function validateZhPack(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (!raw.entries || typeof raw.entries !== 'object' || Array.isArray(raw.entries)) return null;

  const entries = {};
  let entryCount = 0;
  for (const [k, v] of Object.entries(raw.entries)) {
    if (entryCount >= MAX_ZH_PACK_ENTRIES) break;
    if (typeof k !== 'string' || typeof v !== 'string') continue;
    const key = k.trim();
    if (!key) continue;
    entries[key] = v;
    entryCount += 1;
  }
  if (entryCount === 0) return null;

  const templateRules = [];
  if (Array.isArray(raw.templateRules)) {
    for (const rule of raw.templateRules) {
      if (templateRules.length >= MAX_ZH_PACK_TEMPLATES) break;
      if (!Array.isArray(rule) || rule.length < 3) continue;
      const [anchor, regexSrc, repl] = rule;
      if (typeof anchor !== 'string' || typeof regexSrc !== 'string' || typeof repl !== 'string') continue;
      if (!regexSrc || regexSrc.length > 512) continue;
      try {
        new RegExp(regexSrc, 'i');
      } catch {
        continue;
      }
      templateRules.push([anchor.toLowerCase(), regexSrc, repl]);
    }
  }

  const whitelist = Array.isArray(raw.whitelist) && raw.whitelist.length
    ? [...new Set(raw.whitelist.filter(item => typeof item === 'string' && item.trim()).map(item => item.trim()))]
    : [...DEFAULT_ZH_WHITELIST];

  return {
    schema: Number(raw.schema) || 1,
    appVersion: typeof raw.appVersion === 'string' && raw.appVersion.trim() ? raw.appVersion.trim() : 'unknown',
    updatedAt: typeof raw.updatedAt === 'string' && raw.updatedAt.trim() ? raw.updatedAt.trim() : '',
    source: typeof raw.source === 'string' && raw.source.trim() ? raw.source.trim() : ZH_PACK_REPO,
    entriesCount: entryCount,
    templateRulesCount: templateRules.length,
    whitelist,
    entries,
    templateRules
  };
}

export function loadBundledZhPack() {
  if (cachedBundledPack !== undefined) return cachedBundledPack;
  try {
    if (!existsSync(BUNDLED_PACK_PATH)) {
      cachedBundledPack = null;
      return null;
    }
    const raw = JSON.parse(readFileSync(BUNDLED_PACK_PATH, 'utf8'));
    cachedBundledPack = validateZhPack(raw);
    return cachedBundledPack;
  } catch {
    cachedBundledPack = null;
    return null;
  }
}

export function zhPackCachePath(dataDir) {
  return join(dataDir, 'zh-pack-cache.json');
}

function loadCachedZhPackFile(filePath) {
  try {
    if (!existsSync(filePath)) return null;
    const st = statSync(filePath);
    if (!st.isFile() || st.size <= 0 || st.size > MAX_ZH_PACK_BYTES) return null;
    const stamp = `${st.mtimeMs}:${st.size}`;
    const prev = cachedDataFile.get(filePath);
    if (prev && prev.stamp === stamp) return prev.pack;
    const parsed = validateZhPack(JSON.parse(readFileSync(filePath, 'utf8')));
    cachedDataFile.set(filePath, { stamp, pack: parsed });
    return parsed;
  } catch {
    return null;
  }
}

function isPackNewer(candidate, baseline) {
  if (!candidate) return false;
  if (!baseline) return true;
  const candMs = parseUpdatedAtMs(candidate.updatedAt);
  const baseMs = parseUpdatedAtMs(baseline.updatedAt);
  if (candMs > 0 && baseMs > 0 && candMs !== baseMs) return candMs > baseMs;
  if (candidate.entriesCount !== baseline.entriesCount) return candidate.entriesCount > baseline.entriesCount;
  return candidate.templateRulesCount > baseline.templateRulesCount;
}

export function loadZhPack(dataDir, language = 'zh-CN') {
  if (language !== 'zh-CN' && language !== 'zh-TW') return null;
  const bundled = loadBundledZhPack();
  if (!dataDir) return bundled;
  const cached = loadCachedZhPackFile(zhPackCachePath(dataDir));
  return isPackNewer(cached, bundled) ? cached : bundled;
}

export async function syncZhPackFromCloud(dataDir, {
  fetcher = globalThis.fetch,
  timeoutMs = 15000,
  urls = ZH_PACK_URLS,
  writeToPath
} = {}) {
  if (typeof fetcher !== 'function') {
    return { ok: false, updated: false, error: 'fetch unavailable' };
  }
  const current = dataDir ? loadZhPack(dataDir, 'zh-CN') : loadBundledZhPack();
  let lastError = 'no source succeeded';

  for (const url of urls) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error(`Timeout after ${timeoutMs}ms`)), timeoutMs);
    try {
      const res = await fetcher(url, {
        headers: { 'Accept': 'application/json', 'User-Agent': 'agy-powertools-zh-sync' },
        signal: controller.signal
      });
      if (!res?.ok) {
        lastError = `HTTP ${res?.status ?? 'error'} from ${url}`;
        continue;
      }
      const text = await res.text();
      if (!text || text.length > MAX_ZH_PACK_BYTES) {
        lastError = `invalid payload size from ${url}`;
        continue;
      }
      const validated = validateZhPack(JSON.parse(text));
      if (!validated) {
        lastError = `schema validation failed from ${url}`;
        continue;
      }
      const targetPath = writeToPath || (dataDir ? zhPackCachePath(dataDir) : null);
      const updated = isPackNewer(validated, current);
      if (targetPath && (updated || writeToPath)) {
        atomicWriteFile(targetPath, JSON.stringify(validated));
        cachedDataFile.delete(targetPath);
        if (targetPath === BUNDLED_PACK_PATH) cachedBundledPack = validated;
      }
      return {
        ok: true,
        updated,
        sourceUrl: url,
        appVersion: validated.appVersion,
        entriesCount: validated.entriesCount,
        templateRulesCount: validated.templateRulesCount,
        updatedAt: validated.updatedAt,
        pack: validated
      };
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    } finally {
      clearTimeout(timer);
    }
  }
  return { ok: false, updated: false, error: lastError };
}
