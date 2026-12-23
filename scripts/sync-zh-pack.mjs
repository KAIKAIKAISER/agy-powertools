import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';
import { syncZhPackFromCloud, ZH_PACK_REPO } from '../lib/zh-pack.mjs';
import { createProxyFetcher } from '../lib/proxy.mjs';

const args = new Set(process.argv.slice(2));
const rootDir = join(dirname(fileURLToPath(import.meta.url)), '..');
const targetBundle = args.has('--bundled') || !args.has('--cache');
const dataDir = join(homedir(), '.gemini', 'antigravity', 'plugin_data', 'agy-powertools');
const writeToPath = targetBundle ? join(rootDir, 'lib', 'custom-zh-pack.json') : undefined;

const fetcher = createProxyFetcher({ home: homedir(), env: process.env });
console.log(`[agy-powertools] Syncing personal zh-pack from ${ZH_PACK_REPO}...`);
const result = await syncZhPackFromCloud(dataDir, { fetcher, timeoutMs: 20000, writeToPath });
if (!result.ok) {
  console.error(`[agy-powertools] Sync failed: ${result.error}`);
  process.exit(1);
}
console.log(JSON.stringify({
  ok: true,
  updated: result.updated,
  target: writeToPath || join(dataDir, 'zh-pack-cache.json'),
  sourceUrl: result.sourceUrl,
  appVersion: result.appVersion,
  entriesCount: result.entriesCount,
  templateRulesCount: result.templateRulesCount,
  updatedAt: result.updatedAt
}, null, 2));
