import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import vm from 'node:vm';
import { JSDOM } from 'jsdom';
import { loadBundledZhPack, loadZhPack, syncZhPackFromCloud, validateZhPack, zhPackCachePath } from '../lib/zh-pack.mjs';
import { nativeSource, swarmI18nSource } from '../lib/native-host.mjs';
import { collectPackage, validatePackage } from '../lib/package.mjs';
import { toZhTw } from '../lib/zh-tw.mjs';

const repoRoot = resolve('.');
const nativeI18nSource = readFileSync(join(repoRoot, 'lib', 'native-i18n.js'), 'utf8');

function createElementStub(attrs = {}, { tagName = 'BUTTON', role = null } = {}) {
  const map = new Map(Object.entries(attrs));
  return {
    nodeType: 1,
    tagName,
    isConnected: true,
    childNodes: [],
    closest(selector) {
      if (!selector) return null;
      const parts = selector.split(',').map(s => s.trim());
      if (tagName === 'BUTTON' && parts.includes('button')) return this;
      if (role && parts.includes(`[role="${role}"]`)) return this;
      return null;
    },
    matches(selector) {
      if (!selector) return false;
      return selector.split(',').some(sel => {
        const attrMatch = sel.trim().match(/^\[([a-z0-9-]+)\]$/i);
        return attrMatch ? map.has(attrMatch[1]) : false;
      });
    },
    getAttribute(name) {
      return map.has(name) ? map.get(name) : null;
    },
    hasAttribute(name) {
      return map.has(name);
    },
    setAttribute(name, value) {
      map.set(name, String(value));
    },
    removeAttribute(name) {
      map.delete(name);
    }
  };
}

function createTextNodeStub(text, parentElement) {
  return {
    nodeType: 3,
    nodeValue: text,
    isConnected: true,
    parentElement
  };
}

function createI18nContext({
  nodes = [],
  elements = [],
  language = 'zh-CN',
  zhPack = loadBundledZhPack(),
  customI18n = undefined
} = {}) {
  const document = {
    nodeType: 9,
    createTreeWalker() {
      let i = 0;
      return { nextNode: () => nodes[i++] || null };
    },
    querySelectorAll() {
      return elements;
    }
  };
  const context = vm.createContext({
    document,
    NodeFilter: { SHOW_TEXT: 4 },
    __agyToZhTw: toZhTw,
    __agyInitialSettings: { language },
    __agyZhPack: zhPack,
    ...(customI18n !== undefined ? { __agyCustomI18n: customI18n } : {}),
    MutationObserver: class {
      observe() {}
      disconnect() {}
    }
  });
  vm.runInContext(nativeI18nSource, context);
  return context;
}

test('loadBundledZhPack returns valid bundled pack with expected schema and counts', () => {
  const pack = loadBundledZhPack();
  assert.ok(pack, 'bundled zh pack should be loaded');
  assert.equal(pack.schema, 1);
  assert.ok(pack.entriesCount > 6500, `expected > 6500 entries, got ${pack.entriesCount}`);
  assert.ok(pack.templateRulesCount > 900, `expected > 900 template rules, got ${pack.templateRulesCount}`);
  assert.ok(Array.isArray(pack.whitelist) && pack.whitelist.length > 0);
  assert.equal(typeof pack.entries, 'object');
  assert.equal(Object.keys(pack.entries).length, pack.entriesCount);
  assert.ok(Array.isArray(pack.templateRules));
  assert.equal(pack.templateRules.length, pack.templateRulesCount);
});

test('loadZhPack returns pack for zh-CN/zh-TW and null for non-Chinese languages', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-zh-pack-lang-'));
  try {
    const bundled = loadBundledZhPack();
    const zhCn = loadZhPack(dir, 'zh-CN');
    const zhTw = loadZhPack(dir, 'zh-TW');
    assert.ok(zhCn && zhCn.entriesCount === bundled.entriesCount);
    assert.ok(zhTw && zhTw.entriesCount === bundled.entriesCount);
    for (const lang of ['en', 'ja', 'fr', 'de', 'ko', 'es']) {
      assert.equal(loadZhPack(dir, lang), null, `expected null for ${lang}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('syncZhPackFromCloud validates, writes cache, prefers newer cache, and safely rejects malformed payloads', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-zh-pack-sync-'));
  try {
    const cacheFile = zhPackCachePath(dir);
    const newerPack = {
      schema: 1,
      appVersion: '2.99.0',
      updatedAt: '2099-01-01T00:00:00.000Z',
      source: 'test/mock-repo',
      whitelist: ['Skill', 'Skills', 'Token', 'MCP'],
      entries: {
        'Pair a new device': '配对全新设备（云端）',
        'Custom Cloud Entry': '云端自定义词条'
      },
      templateRules: [
        ['cloud sync ', '^Cloud sync (\\d+)$', '云端同步 $1'],
        ['broken', '[unclosed(', '非法正则应被安全忽略']
      ]
    };

    const okRes = await syncZhPackFromCloud(dir, {
      urls: ['https://example.test/zh-pack.json'],
      fetcher: async () => ({
        ok: true,
        status: 200,
        text: async () => JSON.stringify(newerPack)
      })
    });

    assert.equal(okRes.ok, true);
    assert.equal(okRes.updated, true);
    assert.equal(okRes.appVersion, '2.99.0');
    assert.equal(okRes.entriesCount, 2);
    assert.equal(okRes.templateRulesCount, 1, 'invalid regex rule should be dropped safely');
    assert.equal(existsSync(cacheFile), true);

    const loaded = loadZhPack(dir, 'zh-CN');
    assert.ok(loaded);
    assert.equal(loaded.appVersion, '2.99.0');
    assert.equal(loaded.entries['Custom Cloud Entry'], '云端自定义词条');
    assert.equal(loaded.templateRulesCount, 1);

    const snapshotBeforeBad = readFileSync(cacheFile, 'utf8');

    // 1. Malformed JSON should fail cleanly without touching existing cache
    const badJsonRes = await syncZhPackFromCloud(dir, {
      urls: ['https://example.test/bad.json'],
      fetcher: async () => ({
        ok: true,
        status: 200,
        text: async () => '{"schema":1, broken json'
      })
    });
    assert.equal(badJsonRes.ok, false);
    assert.equal(badJsonRes.updated, false);
    assert.equal(readFileSync(cacheFile, 'utf8'), snapshotBeforeBad);

    // 2. Empty entries should be rejected without touching existing cache
    const emptyEntriesRes = await syncZhPackFromCloud(dir, {
      urls: ['https://example.test/empty.json'],
      fetcher: async () => ({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          schema: 1,
          appVersion: '3.0.0',
          updatedAt: '2099-12-31T00:00:00.000Z',
          entries: {},
          templateRules: []
        })
      })
    });
    assert.equal(emptyEntriesRes.ok, false);
    assert.equal(emptyEntriesRes.updated, false);
    assert.equal(readFileSync(cacheFile, 'utf8'), snapshotBeforeBad);

    // 3. Direct validateZhPack check on invalid regex and empty entries
    assert.equal(validateZhPack({ entries: {} }), null);
    const validatedWithBadRegex = validateZhPack({
      entries: { Hello: '你好' },
      templateRules: [
        ['bad', '(unclosed', '坏正则'],
        ['good', '^Good (\\d+)$', '好 $1']
      ]
    });
    assert.ok(validatedWithBadRegex);
    assert.equal(validatedWithBadRegex.templateRulesCount, 1);
    assert.equal(validatedWithBadRegex.templateRules[0][0], 'good');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('nativeSource and swarmI18nSource inject __agyZhPack only for zh-CN/zh-TW when localizeHostUi is enabled', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-zh-pack-inject-'));
  try {
    for (const language of ['zh-CN', 'zh-TW']) {
      const nativeJs = nativeSource('https://example.test', [], {
        dataDir: dir,
        settingsObj: { language, localizeHostUi: true }
      });
      assert.match(nativeJs, /globalThis\.__agyZhPack=\{"schema":1,/);
      assert.ok(nativeJs.includes('"Pair a new device":"配对新设备"'), `nativeSource(${language}) should include zhPack entries`);

      const swarmJs = swarmI18nSource({ language, localizeHostUi: true }, { dataDir: dir });
      assert.match(swarmJs, /globalThis\.__agyZhPack=\{"schema":1,/);
      assert.ok(swarmJs.includes('"Pair a new device":"配对新设备"'), `swarmI18nSource(${language}) should include zhPack entries`);
    }

    const disabledCases = [
      { language: 'zh-CN', localizeHostUi: false },
      { language: 'zh-TW', localizeHostUi: false },
      { language: 'en', localizeHostUi: true },
      { language: 'ja', localizeHostUi: true }
    ];
    for (const settingsObj of disabledCases) {
      const nativeJs = nativeSource('https://example.test', [], { dataDir: dir, settingsObj });
      assert.ok(nativeJs.includes('globalThis.__agyZhPack=null;'), `nativeSource should inject null for ${JSON.stringify(settingsObj)}`);
      assert.equal(nativeJs.includes('"Pair a new device":"配对新设备"'), false, `nativeSource should not leak zhPack for ${JSON.stringify(settingsObj)}`);

      const swarmJs = swarmI18nSource(settingsObj, { dataDir: dir });
      assert.ok(swarmJs.includes('globalThis.__agyZhPack=null;'), `swarmI18nSource should inject null for ${JSON.stringify(settingsObj)}`);
      assert.equal(swarmJs.includes('"Pair a new device":"配对新设备"'), false, `swarmI18nSource should not leak zhPack for ${JSON.stringify(settingsObj)}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('native-i18n.js with __agyZhPack enforces whitelist, Model/Models, v2.42.0 entries, and templateRules', () => {
  const buttonParent = createElementStub({}, { tagName: 'BUTTON' });
  const whitelistTerms = [
    'Skill', 'Skills', 'Token', 'Tokens', 'LLM', 'Prompt', 'MCP',
    'New', '+ New', 'Notice', 'Note', 'High', 'Medium', 'Low', 'Fast', 'Turbo'
  ];
  const whitelistNodes = whitelistTerms.map(term => createTextNodeStub(term, buttonParent));

  const context = createI18nContext({ nodes: whitelistNodes, language: 'zh-CN' });
  const { t } = context.__agyI18n;

  // Whitelist terms stay in English both in t() and in DOM text nodes (overriding upstream Skills->技能, New->新, Notice->提示)
  for (let i = 0; i < whitelistTerms.length; i++) {
    const term = whitelistTerms[i];
    assert.equal(t(term, 'zh-CN'), term, `t(${term}, zh-CN) should stay English`);
    assert.equal(whitelistNodes[i].nodeValue, term, `DOM node for ${term} should stay English`);
  }

  // Model / Models -> 模型
  assert.equal(t('Model', 'zh-CN'), '模型');
  assert.equal(t('Models', 'zh-CN'), '模型');

  // v2.42.0 static entries from custom-zh-pack.json
  assert.equal(t('Pair a new device', 'zh-CN'), '配对新设备');
  assert.equal(t('Stop & send', 'zh-CN'), '停止并发送');
  assert.equal(t('Permissions & domains', 'zh-CN'), '权限与域名');
  assert.equal(t('New Personal Agent', 'zh-CN'), '新建个人智能体');
  assert.equal(t('Ask anything', 'zh-CN'), '随便问点什么');

  // templateRules dynamic regex translations
  assert.equal(
    t('Imported 5 cookies for github.com from Chrome Default.', 'zh-CN'),
    '已从 Chrome Default 导入 github.com 的 5 个 Cookie。'
  );
  assert.equal(
    t('Using computer · Chrome (8s)', 'zh-CN'),
    '正在操控计算机 · Chrome (8s)'
  );
  assert.equal(
    t('Updated 3 plugins', 'zh-CN'),
    '已更新 3 个插件'
  );
  assert.equal(
    t('Welcome back, Alex. Where should we pick up?', 'zh-CN'),
    '欢迎回来，Alex。要从哪里继续？'
  );
  assert.equal(
    t('Site data cleared for example.com.', 'zh-CN'),
    '已清除 example.com 的网站数据。'
  );
});

test('native-i18n.js translates data-tooltip without mis-translating aria-label, handles splitText, zh-TW, custom-i18n priority, and clean restore', () => {
  const genericParent = createElementStub({}, { tagName: 'DIV' });
  const tooltipEl1 = createElementStub({
    'data-tooltip': 'Toggle Thumbnails',
    'aria-label': 'Toggle Thumbnails'
  });
  const tooltipEl2 = createElementStub({
    'data-tooltip': 'Zoom In',
    'aria-label': 'Zoom In'
  });

  const resetHost = createElementStub({}, { tagName: 'BUTTON' });
  const resetParts = [
    createTextNodeStub('Reset (', resetHost),
    createTextNodeStub('3', resetHost),
    createTextNodeStub(' cleared)', resetHost)
  ];
  resetHost.childNodes = resetParts;

  const staticNode = createTextNodeStub('Pair a new device', genericParent);
  const templateNode = createTextNodeStub('Updated 3 plugins', genericParent);
  const nodes = [staticNode, templateNode, ...resetParts];
  const elements = [tooltipEl1, tooltipEl2];

  const context = createI18nContext({ nodes, elements, language: 'zh-CN' });

  // data-tooltip translated, aria-label untouched
  assert.equal(tooltipEl1.getAttribute('data-tooltip'), '切换缩略图显示');
  assert.equal(tooltipEl1.getAttribute('aria-label'), 'Toggle Thumbnails');
  assert.equal(tooltipEl2.getAttribute('data-tooltip'), '放大');
  assert.equal(tooltipEl2.getAttribute('aria-label'), 'Zoom In');

  // splitText multi-text-node fragment translation
  assert.equal(resetParts.map(n => n.nodeValue).join(''), '重置 (已清除 3 项)');
  assert.equal(staticNode.nodeValue, '配对新设备');
  assert.equal(templateNode.nodeValue, '已更新 3 个插件');

  // zh-TW mode via toZhTw
  context.__agyLocalization.apply('zh-TW', false);
  assert.equal(staticNode.nodeValue, toZhTw('配对新设备'));
  assert.equal(templateNode.nodeValue, toZhTw('已更新 3 个插件'));
  assert.equal(tooltipEl1.getAttribute('data-tooltip'), toZhTw('切换缩略图显示'));
  assert.equal(tooltipEl1.getAttribute('aria-label'), 'Toggle Thumbnails');
  assert.equal(resetParts.map(n => n.nodeValue).join(''), toZhTw('重置 (已清除 3 项)'));

  // custom-i18n.json takes higher priority than __agyZhPack
  context.__agyCustomI18n = {
    'Pair a new device': '自定义配对设备',
    'Skills': '自定义技能'
  };
  context.__agyLocalization.apply('zh-CN', false, true);
  assert.equal(staticNode.nodeValue, '自定义配对设备');
  assert.equal(context.__agyI18n.t('Pair a new device', 'zh-CN'), '自定义配对设备');
  assert.equal(context.__agyI18n.t('Skills', 'zh-CN'), '自定义技能');

  // Switching to 'en' cleanly restores all original English text & attributes
  context.__agyLocalization.apply('en', false);
  assert.equal(staticNode.nodeValue, 'Pair a new device');
  assert.equal(templateNode.nodeValue, 'Updated 3 plugins');
  assert.equal(tooltipEl1.getAttribute('data-tooltip'), 'Toggle Thumbnails');
  assert.equal(tooltipEl1.getAttribute('aria-label'), 'Toggle Thumbnails');
  assert.equal(tooltipEl2.getAttribute('data-tooltip'), 'Zoom In');
  assert.deepEqual(resetParts.map(n => n.nodeValue), ['Reset (', '3', ' cleared)']);

  // Re-apply zh-CN then dispose() cleanly restores everything as well
  context.__agyCustomI18n = {};
  context.__agyLocalization.apply('zh-CN', false);
  assert.equal(staticNode.nodeValue, '配对新设备');
  assert.equal(resetParts.map(n => n.nodeValue).join(''), '重置 (已清除 3 项)');
  context.__agyLocalization.dispose();
  assert.equal(staticNode.nodeValue, 'Pair a new device');
  assert.equal(templateNode.nodeValue, 'Updated 3 plugins');
  assert.equal(tooltipEl1.getAttribute('data-tooltip'), 'Toggle Thumbnails');
  assert.equal(tooltipEl2.getAttribute('data-tooltip'), 'Zoom In');
  assert.deepEqual(resetParts.map(n => n.nodeValue), ['Reset (', '3', ' cleared)']);
});

test('native-i18n.js normalizes Unicode punctuation, translates slash commands/marketplace/Updated timestamps, and spares project-name while translating sidebar machine/offline meta', () => {
  const dom = new JSDOM(`<!DOCTYPE html><body>
    <button data-testid="project-header" data-project-label="Settings">
      <span data-testid="project-header-name">Settings</span>
      <span data-testid="project-header-machine">This computer</span>
      <span data-testid="project-header-offline">· Offline</span>
    </button>
    <div id="extra">
      <span id="updated">Updated 19:30</span>
      <span id="ellipsis">Checking Remote Control…</span>
      <span id="slash-a11y">Uses Chrome DevTools MCP for accessibility (a11y) debugging and auditing based on web.dev guidelines. Use when testing semantic HTML, ARIA labels, focus states, keyboard navigation, tap targets, and color contrast.</span>
      <span id="mp-cat">Productivity</span>
      <span id="mp-tpl">Plugins in Featured</span>
    </div>
  </body>`);
  const { window } = dom;
  const context = vm.createContext({
    document: window.document,
    NodeFilter: window.NodeFilter,
    __agyToZhTw: toZhTw,
    __agyInitialSettings: { language: 'zh-CN' },
    __agyZhPack: loadBundledZhPack(),
    MutationObserver: window.MutationObserver
  });
  vm.runInContext(nativeI18nSource, context);
  const { t } = context.__agyI18n;

  // Unicode ellipsis & smart apostrophe normalization
  assert.notEqual(t('Checking Remote Control…', 'zh-CN'), 'Checking Remote Control…');
  assert.notEqual(t('Working…', 'zh-CN'), 'Working…');
  assert.notEqual(
    t('Couldn’t verify this app with the host. Allow stays disabled — deny this request.', 'zh-CN'),
    'Couldn’t verify this app with the host. Allow stays disabled — deny this request.'
  );

  // Updated HH:MM dynamic rule
  assert.equal(t('Updated 19:30', 'zh-CN'), '更新于 19:30');
  assert.equal(window.document.getElementById('updated').textContent, '更新于 19:30');

  // Slash command descriptions (/a11y-debugging, /theme, /automation) & Marketplace
  assert.match(window.document.getElementById('slash-a11y').textContent, /[\u4e00-\u9fff]/);
  assert.match(window.document.getElementById('slash-a11y').textContent, /MCP/);
  for (const cmdDesc of [
    'Create, customize, and package UI theme plugins (color palettes, syntax highlighting, and optional Home and Chat wallpapers). Use when the user types /theme or asks to create, make, customize, change, tune, or fix a UI theme, restyle how the app looks, pick custom colors, or add a Home or Chat wallpaper. Don\'t use for general plugin lifecycle (use plugin) or styling standalone web apps.',
    'Interactive guide to design, create, verify, and troubleshoot scheduled background automations. Use this skill when the user wants to create an automated or recurring scheduled task (e.g. "summarize my emails every morning", "every Monday send me a to-do list") or diagnose why an existing scheduled automation missed or failed to deliver. Also triggered by the /automation slash command.'
  ]) {
    const out = t(cmdDesc, 'zh-CN');
    assert.match(out, /[\u4e00-\u9fff]/, `slash description should translate: ${cmdDesc.slice(0, 40)}`);
  }
  assert.equal(window.document.getElementById('mp-cat').textContent, '效率工具');
  assert.equal(window.document.getElementById('mp-tpl').textContent, 'Featured 中的插件');
  assert.equal(t('Marketplaces', 'zh-CN'), '插件市场');

  // Sidebar project-header: project-name stays untouched while machine & offline translate cleanly
  const projName = window.document.querySelector('[data-testid="project-header-name"]');
  const projMachine = window.document.querySelector('[data-testid="project-header-machine"]');
  const projOffline = window.document.querySelector('[data-testid="project-header-offline"]');
  assert.equal(projName.textContent, 'Settings', 'project-header-name inside [data-project-label] must stay untranslated');
  assert.equal(projMachine.textContent, '此计算机');
  assert.equal(projOffline.textContent, '· 离线');

  // Clean restore on switching to 'en'
  context.__agyLocalization.apply('en', false);
  assert.equal(projName.textContent, 'Settings');
  assert.equal(projMachine.textContent, 'This computer');
  assert.equal(projOffline.textContent, '· Offline');
  assert.equal(window.document.getElementById('updated').textContent, 'Updated 19:30');
});

test('collectPackage and validatePackage include zh-pack runtime, bundled data, and sync script', () => {
  const bundle = collectPackage(repoRoot);
  const validated = validatePackage(bundle);
  const paths = new Set(validated.files.map(f => f.path));
  assert.equal(paths.has('lib/zh-pack.mjs'), true);
  assert.equal(paths.has('lib/custom-zh-pack.json'), true);
  assert.equal(paths.has('scripts/sync-zh-pack.mjs'), true);
});
