#!/usr/bin/env node
/**
 * Repository self-check: registry resolution, published state, the desktop plugin
 * contract, generated catalog freshness, and JavaScript syntax of every module.
 *
 * @module dsh-pro-tools/scripts/check
 */

import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FEATURE_IDS, FEATURES, resolveFeatureStates } from '../features/index.js';
import { Config } from '../index.js';
import { foldOnCompletion, restoreCollapseTiming } from '../lib/collapse-timing.js';
import { disableFullDisplay, enableFullDisplay, readTranscriptView } from '../lib/full-display.js';
import { resolveDshHome, resolveStatePath } from '../lib/paths.js';
import { deployDesktopPlugin, removeState, writeState } from '../lib/state-file.js';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const requireHere = createRequire(import.meta.url);
const failures = [];

/** @param {string} label @param {() => void} run */
function check(label, run) {
  try {
    run();
    console.log(`ok   ${label}`);
  } catch (error) {
    failures.push(`${label}: ${error.message}`);
    console.error(`FAIL ${label}: ${error.message}`);
  }
}

/** @param {unknown} value @param {string} message */
function assert(value, message) {
  if (!value) throw new Error(message);
}

check('registry exposes the restart switch', () => {
  assert(FEATURES.length >= 1, 'registry is empty');
  assert(FEATURE_IDS.includes('restart-tray'), 'restart-tray is missing');
  assert(FEATURE_IDS.includes('auto-expand'), 'auto-expand is missing');
});

check('Config projects a settings form', () => {
  // 回归：字段漏了 .volatile() 时 volatileForm() 返回 undefined，
  // SettingsForms.describe() 会跳过这一行，设置页只能报「没有生效的 Pro Tools 行」。
  const trayMeta = Config.dict?.tray?.meta ?? {};
  const featuresMeta = Config.dict?.features?.meta ?? {};
  assert(trayMeta.volatile === true, 'tray is not volatile — the settings page would hide this row');
  assert(featuresMeta.volatile === true, 'features is not volatile — the settings page would hide this row');
  // volatile 字段解析后是 { get() } 引用，`apply` 必须用 .get() 取值。
  const parsed = Config({ tray: false, features: { 'auto-expand': true } });
  assert(typeof parsed.tray?.get === 'function', 'tray did not resolve to a volatile reference');
  assert(parsed.tray.get() === false, 'tray.get() did not return the configured value');
  assert(parsed.features.get()['auto-expand'] === true, 'features.get() lost the switch');
});

check('settings page finds its namespace in the describe answer', () => {
  // 回归：`settings.describe()` 回的是 { writable, hasDocument, namespaces }，
  // 不是裸数组。按裸数组取会让页面永远找不到 pro-tools，显示「没有生效的 Pro Tools 行」。
  const source = readFileSync(join(root, 'client.js'), 'utf8');
  const start = source.indexOf('function pickDescriptor');
  const end = source.indexOf('function createController');
  assert(start >= 0 && end > start, 'client.js no longer declares pickDescriptor');
  // client.js 是浏览器工厂，这里只求值这一个纯函数。
  const pick = new Function('ENTRY_ID', `${source.slice(start, end)}; return pickDescriptor;`)('pro-tools');
  const namespaces = [
    { ns: 'ui-chat', value: { collapseTiming: 'completion' } },
    { ns: 'pro-tools', value: { tray: true, features: { 'auto-expand': true } }, revision: 7 },
  ];
  const found = pick({ writable: true, hasDocument: true, namespaces });
  assert(found !== undefined, 'the host describe shape was not recognized');
  assert(found.ns === 'pro-tools' && found.revision === 7, 'the wrong namespace was picked');
  assert(pick(namespaces)?.ns === 'pro-tools', 'a bare namespace array is no longer accepted');
  assert(pick({ namespaces: [] }) === undefined, 'an empty answer must not resolve a descriptor');
});

check('the page follows the active locale', () => {
  // 回归：LocaleSnapshot 的字段是 `active`，不是 `id`。读错字段会静默回退英文，
  // 中文界面里整页显示英文功能说明。
  const source = readFileSync(join(root, 'client.js'), 'utf8');
  const start = source.indexOf('function activeLocaleId');
  const end = source.indexOf('/** Shared inline styling');
  assert(start >= 0 && end > start, 'client.js no longer declares the locale helpers');
  const React = {
    useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
    useEffect: () => {},
  };
  const helpers = new Function('React', `${source.slice(start, end)}\nreturn { activeLocaleId, languageOf, useLanguage };`)(React);
  // 真实快照形状：{ active, locales, revision }
  assert(helpers.activeLocaleId({ active: 'zh-CN', locales: [], revision: 3 }) === 'zh-CN', 'active was not read');
  assert(helpers.languageOf(helpers.activeLocaleId({ active: 'zh-CN' })) === 'zh', 'zh-CN did not map to zh');
  assert(helpers.languageOf(helpers.activeLocaleId({ active: 'zh-TW' })) === 'zh', 'zh-TW did not map to zh');
  assert(helpers.languageOf(helpers.activeLocaleId({ active: 'en' })) === 'en', 'en did not map to en');
  assert(helpers.languageOf(helpers.activeLocaleId({ active: 'ja' })) === 'en', 'an unsupported locale must fall back to en');
  assert(helpers.languageOf(helpers.activeLocaleId(null)) === 'en', 'a missing snapshot must fall back to en');
  // useLanguage 本身：中文 locale 下必须返回 zh。
  const zhCtx = { locale: { getSnapshot: () => ({ active: 'zh-CN', locales: [], revision: 2 }), subscribe: () => () => {} } };
  assert(helpers.useLanguage(zhCtx) === 'zh', 'useLanguage did not follow a zh locale');
});

check('defaults enable exactly the restart and auto-expand switches', () => {
  const states = resolveFeatureStates({});
  const enabled = Object.entries(states).filter(([, on]) => on === true).map(([id]) => id).sort();
  assert(JSON.stringify(enabled) === JSON.stringify(['auto-expand', 'restart-tray']), `unexpected defaults: ${JSON.stringify(enabled)}`);
});

check('a disabled switch contributes nothing', () => {
  const states = resolveFeatureStates(Object.fromEntries(FEATURE_IDS.map((id) => [id, false])));
  assert(Object.values(states).every((on) => on === false), 'a disabled switch stayed on');
});

check('state round-trips through an atomic write', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pro-tools-state-'));
  const file = join(dir, 'state.json');
  try {
    const payload = writeState({ 'restart-tray': true }, { path: file });
    assert(payload.features['restart-tray'] === true, 'payload lost the switch');
    assert(payload.version === 2, 'unexpected state version');
    assert(removeState({ path: file }) === true, 'removal failed');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

check('desktop plugin deploys once and stays put', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pro-tools-deploy-'));
  try {
    const first = deployDesktopPlugin({ dir });
    assert(first.changed === true, 'first deploy did not copy');
    const second = deployDesktopPlugin({ dir });
    assert(second.changed === false, 'second deploy rewrote an identical file');
    const text = readFileSync(second.path, 'utf8');
    assert(text.includes('dsh-pro-tools'), 'deployed file does not look like the plugin');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

check('desktop plugin declares only known switches', () => {
  const plugin = requireHere(join(root, 'desktop', 'plugin.cjs'));
  assert(typeof plugin.trayItems === 'function', 'trayItems() is missing');
  assert(typeof plugin.id === 'string' && plugin.id.length > 0, 'plugin id is missing');
  const all = Object.fromEntries(FEATURE_IDS.map((id) => [id, true]));
  const rows = plugin.trayItems({
    state: { features: all },
    locale: 'zh',
    app: { relaunch() {}, quit() {} },
    shell: { openPath() {} },
    dataDir: 'C:/tmp/pro-tools',
  });
  assert(Array.isArray(rows) && rows.length === 2, `expected 2 rows, got ${String(rows?.length)}`);
  for (const row of rows) {
    assert(FEATURE_IDS.includes(row.feature), `row "${row.id}" names an unknown switch: ${String(row.feature)}`);
    assert(row.label.zh.length > 0 && row.label.en.length > 0, `row "${row.id}" is not bilingual`);
  }
});

check('desktop plugin respects the switch state', () => {
  const plugin = requireHere(join(root, 'desktop', 'plugin.cjs'));
  const rows = plugin.trayItems({
    state: { features: { 'restart-tray': false, 'open-state-folder': false } },
    locale: 'en',
    app: {},
    shell: {},
  });
  assert(rows.length === 0, `disabled switches produced ${String(rows.length)} row(s)`);
});

check('desktop plugin restart row relaunches and quits', () => {
  const plugin = requireHere(join(root, 'desktop', 'plugin.cjs'));
  const calls = [];
  const rows = plugin.trayItems({
    state: { features: { 'restart-tray': true } },
    locale: 'en',
    app: { relaunch: () => calls.push('relaunch'), quit: () => calls.push('quit') },
    shell: {},
    quitWithoutConfirmation: () => calls.push('quitNow'),
  });
  const handled = rows[0].run({ app: { relaunch: () => calls.push('relaunch'), quit: () => calls.push('quit') }, quitWithoutConfirmation: () => calls.push('quitNow') });
  assert(handled === true, 'restart row did not report handled');
  assert(calls.includes('relaunch') && calls.includes('quitNow'), `unexpected calls: ${JSON.stringify(calls)}`);
});

check('desktop plugin folder row needs a directory', () => {
  const plugin = requireHere(join(root, 'desktop', 'plugin.cjs'));
  const rows = plugin.trayItems({ state: { features: { 'open-state-folder': true } }, locale: 'zh', app: {}, shell: {} });
  assert(rows.length === 1, 'folder row missing');
  const opened = [];
  assert(rows[0].run({ shell: { openPath: (path) => opened.push(path) }, dataDir: 'C:/tmp/pro-tools' }) === true, 'folder row did not report handled');
  assert(opened[0] === 'C:/tmp/pro-tools', 'folder row opened the wrong path');
  assert(rows[0].run({ shell: {} }) === false, 'folder row claimed handled without a shell');
});

check('paths follow DSH_HOME', () => {
  const resolved = resolveStatePath({ DSH_HOME: 'C:/harness-home' });
  assert(resolved.endsWith(join('pro-tools', 'state.json')), `unexpected path ${resolved}`);
  assert(resolveDshHome({}).length > 0, 'default home did not resolve');
});

check('auto-expand keeps only the newest two process rows open', () => {
  // 行为在页面侧：读 DOM 标记、只留最新两个。这里用假 DOM 求值那一段纯逻辑。
  const source = readFileSync(join(root, 'client.js'), 'utf8');
  const start = source.indexOf('// ── 自动展开：只展开最新的两个过程行');
  const end = source.indexOf('    /**\n     * Read/write state for the page');
  assert(start >= 0 && end > start, 'client.js no longer declares the auto-expand watcher');

  /** 回合容器：只承载 data-chat-turn，供 turnOf() 沿祖先链向上查找。 */
  class FakeTurn {
    constructor(turn) {
      this.attrs = { 'data-chat-turn': String(turn) };
      this.parentElement = null;
    }
    hasAttribute(name) { return Object.hasOwn(this.attrs, name); }
    getAttribute(name) { return this.attrs[name] ?? null; }
  }

  /**
   * 同一回合必须共享同一个实例——真实 DOM 里它们是同一个祖先元素，
   * 过程行本身不带 data-chat-turn，要向上找。
   */
  const turns = new Map();
  const turnFor = (id) => {
    if (!turns.has(id)) turns.set(id, new FakeTurn(id));
    return turns.get(id);
  };

  class FakeRow {
    /** @param {{ variant?: string, tool?: string, state: string, turn?: string, hidden?: boolean, top?: number }} spec */
    constructor(spec) {
      this.attrs = { 'data-state': spec.state };
      if (spec.variant !== undefined) this.attrs['data-variant'] = spec.variant;
      if (spec.tool !== undefined) this.attrs['data-tool'] = spec.tool;
      if (spec.hidden === true) this.attrs.hidden = '';
      this.open = false;
      this.clicks = 0;
      this.hidden = spec.hidden === true;
      this.top = spec.top ?? 0;
      this.parentElement = spec.turn === undefined ? null : turnFor(spec.turn);
    }
    getAttribute(name) {
      if (name === 'aria-expanded') return this.open ? 'true' : 'false';
      return this.attrs[name] ?? null;
    }
    hasAttribute(name) { return Object.hasOwn(this.attrs, name); }
    querySelector(selector) { return selector === '[data-disclosure-row]' ? this : null; }
    /** 模拟可见性：隐藏的行返回空列表。 */
    getClientRects() { return this.hidden ? [] : [{}]; }
    /** 模拟纵向位置：按 top 排序要用到。 */
    getBoundingClientRect() { return { top: this.top, bottom: this.top + 20 }; }
    click() { this.clicks += 1; this.open = !this.open; }
  }
  const doc = {
    following: true,
    rows: [],
    querySelector(selector) {
      if (selector === '[data-chat-following-tail]') return doc.following ? {} : null;
      return null;
    },
    /**
     * 按真实选择器语义过滤，而不是「只要提到 data-chat-flow 就全给」。
     * 这样选择器写窄（例如只认 data-variant="bash"）时测试才会失败。
     */
    querySelectorAll(selector) {
      if (!selector.includes('data-chat-flow')) return [];
      return doc.rows.filter((row) => {
        const wantsThink = selector.includes('[data-variant="think"]');
        const wantsTool = selector.includes('[data-tool]');
        const isThink = row.attrs['data-variant'] === 'think';
        const isTool = row.attrs['data-tool'] !== undefined;
        return (wantsThink && isThink) || (wantsTool && isTool);
      });
    },
    body: {},
  };
  const fakeWindow = {
    requestAnimationFrame: (fn) => { fn(); return 1; },
    setInterval: () => 1,
    clearInterval: () => {},
  };
  const api = new Function('document', 'window', 'MutationObserver',
    `${source.slice(start, end)}\nreturn { syncNewestRows, syncAutoExpand };`)(doc, fakeWindow, class { observe() {} disconnect() {} });

  const openRows = () => doc.rows.filter((row) => row.open);
  const describeRow = (row) => row.attrs['data-tool'] ?? row.attrs['data-variant'];

  // 五个已结束的思考行 + 两个已结束的工具行：只留最后两个（都是工具行）。
  doc.rows = [
    new FakeRow({ variant: 'think', state: 'ok', turn: 't1' }),
    new FakeRow({ variant: 'think', state: 'ok', turn: 't1' }),
    new FakeRow({ variant: 'think', state: 'ok', turn: 't1' }),
    new FakeRow({ variant: 'think', state: 'ok', turn: 't1' }),
    new FakeRow({ variant: 'think', state: 'ok', turn: 't1' }),
    // 关键：工具行的 variant 是 commands，不是 bash。只认 bash 的选择器会漏掉它们。
    new FakeRow({ variant: 'commands', tool: 'pwsh', state: 'ok', turn: 't1' }),
    new FakeRow({ variant: 'commands', tool: 'cua_run_code', state: 'ok', turn: 't1' }),
  ];
  api.syncAutoExpand(true);
  api.syncNewestRows();
  assert(openRows().length === 2, `expected 2 open rows, got ${String(openRows().length)}`);
  assert(
    openRows().every((row) => row.attrs['data-tool'] !== undefined),
    `the newest rows were not the ones kept (open: ${openRows().map(describeRow).join(', ')})`,
  );

  // 工具行即使 variant 不是 bash 也必须被认出来（cua_run_code 就是这种情况）。
  doc.rows = [
    new FakeRow({ variant: 'commands', tool: 'cua_run_code', state: 'ok', turn: 't1' }),
    new FakeRow({ variant: 'commands', tool: 'cua_run_code', state: 'ok', turn: 't1' }),
    new FakeRow({ variant: 'commands', tool: 'cua_run_code', state: 'ok', turn: 't1' }),
  ];
  for (const row of doc.rows) row.open = false;
  api.syncNewestRows();
  assert(openRows().length === 2, `non-bash tool rows were not matched (open: ${String(openRows().length)})`);

  // 历史回合不参与排序：旧回合的行全部收起，只有最新回合留两个。
  // 回归：不按回合分组时，「最新两个」会落到 134 行历史里的某处，眼前这几行永远不展开。
  doc.rows = [
    new FakeRow({ variant: 'think', state: 'ok', turn: 'old1' }),
    new FakeRow({ variant: 'think', state: 'ok', turn: 'old1' }),
    new FakeRow({ variant: 'think', state: 'ok', turn: 'old2' }),
    new FakeRow({ variant: 'think', state: 'ok', turn: 'old2' }),
    new FakeRow({ variant: 'think', state: 'ok', turn: 'new' }),
    new FakeRow({ variant: 'commands', tool: 'pwsh', state: 'ok', turn: 'new' }),
    new FakeRow({ variant: 'commands', tool: 'cua_run_code', state: 'ok', turn: 'new' }),
  ];
  for (const row of doc.rows) row.open = false;
  api.syncNewestRows();
  assert(openRows().length === 2, `expected 2 open rows in the newest turn, got ${String(openRows().length)}`);
  assert(
    openRows().every((row) => row.parentElement?.attrs['data-chat-turn'] === 'new'),
    'rows from a historical turn were left open',
  );

  // 隐藏的行不参与排序：它们排在末尾会抢走「最新两个」的名额。
  // 回归：不过滤隐藏行时，选中的是两个看不见的行，眼前这几行永远不展开。
  doc.rows = [
    new FakeRow({ variant: 'think', state: 'ok', turn: 'new' }),
    new FakeRow({ variant: 'commands', tool: 'pwsh', state: 'ok', turn: 'new' }),
    new FakeRow({ variant: 'commands', tool: 'write', state: 'ok', turn: 'new', hidden: true }),
    new FakeRow({ variant: 'commands', tool: 'read', state: 'ok', turn: 'new', hidden: true }),
  ];
  api.syncNewestRows();
  assert(openRows().length === 2, `expected 2 open visible rows, got ${String(openRows().length)}`);
  assert(
    openRows().every((row) => row.hidden !== true),
    'a hidden row was opened',
  );

  // 按视觉位置排序，而不是 DOM 顺序：分组容器会让两者不一致。
  // 回归：实测 DOM 末尾是 write/pwsh，而画面上最下面的是 think/操作电脑，
  // 按 DOM 顺序取「最新两个」会选到看不见的位置。
  doc.rows = [
    // DOM 顺序：think 在前，write/pwsh 在后……
    new FakeRow({ variant: 'think', state: 'ok', turn: 'new', top: 900 }),
    new FakeRow({ variant: 'commands', tool: 'cua_run_code', state: 'ok', turn: 'new', top: 960 }),
    new FakeRow({ variant: 'commands', tool: 'write', state: 'ok', turn: 'new', top: 100 }),
    new FakeRow({ variant: 'commands', tool: 'pwsh', state: 'ok', turn: 'new', top: 200 }),
  ];
  api.syncNewestRows();
  const keptLabels = openRows().map((row) => row.attrs['data-tool'] ?? row.attrs['data-variant']).sort();
  assert(
    JSON.stringify(keptLabels) === JSON.stringify(['cua_run_code', 'think']),
    `visual order was ignored (kept: ${keptLabels.join(', ')})`,
  );

  // 正在运行的行必须保持展开，不能被「最新两个」的规则收起来。
  // 3 条已结束 + 1 条运行中 = 运行中的那条 + 最新的两条已结束，共 3 个。
  doc.rows = [
    new FakeRow({ variant: 'think', state: 'ok' }),
    new FakeRow({ variant: 'think', state: 'ok' }),
    new FakeRow({ variant: 'think', state: 'ok' }),
    new FakeRow({ variant: 'commands', tool: 'pwsh', state: 'running' }),
  ];
  api.syncNewestRows();
  const runningRow = doc.rows[3];
  assert(runningRow.open === true, 'the running row was collapsed');
  assert(openRows().length === 3,
    `expected the running row plus the newest two, got ${String(openRows().length)}`);

  // 翻历史时一行都不动。
  doc.following = false;
  doc.rows = [
    new FakeRow({ variant: 'think', state: 'ok' }),
    new FakeRow({ variant: 'think', state: 'ok' }),
    new FakeRow({ variant: 'think', state: 'ok' }),
  ];
  api.syncNewestRows();
  assert(doc.rows.every((row) => row.clicks === 0), 'rows were toggled while scrolling history');

  // 关掉开关后不再动手。
  doc.following = true;
  api.syncAutoExpand(false);
  doc.rows = [
    new FakeRow({ variant: 'think', state: 'ok' }),
    new FakeRow({ variant: 'think', state: 'ok' }),
    new FakeRow({ variant: 'think', state: 'ok' }),
  ];
  api.syncNewestRows();
  assert(doc.rows.every((row) => row.clicks === 0), 'rows were toggled while the switch was off');
});

check('collapse timing folds on completion and restores the previous value', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pro-tools-timing-'));
  const memoryPath = join(dir, 'auto-expand.json');
  let timing = 'next-input';
  let revision = 3;
  const settings = {
    describe: () => [{
      ns: 'ui-chat',
      revision,
      value: { transcriptView: 'detailed', collapseTiming: timing },
    }],
    mutate: async (ns, ops, expected) => {
      assert(ns === 'ui-chat', `unexpected namespace ${ns}`);
      assert(expected === revision, `unexpected revision ${String(expected)}`);
      for (const op of ops) {
        if (op.path[0] === 'collapseTiming') timing = op.value;
      }
      revision += 1;
    },
  };
  try {
    const folded = foldOnCompletion(settings, { memoryPath });
    assert(folded.changed === true, 'fold did not report a change');
    assert(timing === 'completion', `timing is ${timing}`);
    const again = foldOnCompletion(settings, { memoryPath });
    assert(again.changed === false, 'fold is not idempotent');
    const restored = restoreCollapseTiming(settings, { memoryPath });
    assert(restored.changed === true && restored.restored === 'next-input', `restore failed: ${JSON.stringify(restored)}`);
    assert(timing === 'next-input', `timing is ${timing} after restore`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

check('collapse timing leaves a user-chosen value alone', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pro-tools-timing-user-'));
  const memoryPath = join(dir, 'auto-expand.json');
  writeFileSync(memoryPath, JSON.stringify({ previous: 'next-input' }), 'utf8');
  let timing = 'completion';
  const settings = {
    describe: () => [{ ns: 'ui-chat', revision: 1, value: { collapseTiming: timing } }],
    mutate: async (_ns, ops) => { timing = ops[0].value; },
  };
  try {
    // 用户手动改回 next-input 后关闭开关：不应被强制写回。
    timing = 'next-input';
    const restored = restoreCollapseTiming(settings, { memoryPath });
    assert(restored.changed === false, 'a user-chosen value was overwritten');
    assert(timing === 'next-input', `timing changed to ${timing}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

check('full display switches to verbose and restores the previous mode', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pro-tools-full-display-'));
  const memoryPath = join(dir, 'full-display.json');
  let mode = 'detailed';
  let revision = 4;
  const settings = {
    describe: () => [{ ns: 'ui-chat', revision, value: { transcriptView: mode, collapseTiming: 'completion' } }],
    mutate: async (ns, ops, expected) => {
      assert(ns === 'ui-chat', `unexpected namespace ${ns}`);
      assert(expected === revision, `unexpected revision ${String(expected)}`);
      for (const op of ops) {
        if (op.path[0] === 'transcriptView') mode = op.value;
      }
      revision += 1;
    },
  };
  try {
    assert(readTranscriptView(settings).mode === 'detailed', 'readTranscriptView did not report the mode');
    const enabled = enableFullDisplay(settings, { memoryPath });
    assert(enabled.changed === true && enabled.previous === 'detailed', `enable failed: ${JSON.stringify(enabled)}`);
    assert(mode === 'verbose', `mode is ${mode} after enable`);
    const again = enableFullDisplay(settings, { memoryPath });
    assert(again.changed === false, 'enable is not idempotent');
    const disabled = disableFullDisplay(settings, { memoryPath });
    assert(disabled.changed === true && disabled.restored === 'detailed', `disable failed: ${JSON.stringify(disabled)}`);
    assert(mode === 'detailed', `mode is ${mode} after disable`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

check('full display falls back to detailed when no previous mode was recorded', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pro-tools-full-display-fallback-'));
  const memoryPath = join(dir, 'full-display.json');
  let mode = 'verbose';
  const settings = {
    describe: () => [{ ns: 'ui-chat', revision: 2, value: { transcriptView: mode } }],
    mutate: async (_ns, ops) => { mode = ops[0].value; },
  };
  try {
    // 没有记忆文件：仍要能关掉，退回 detailed 而不是留在 verbose。
    const disabled = disableFullDisplay(settings, { memoryPath });
    assert(disabled.changed === false, 'nothing to restore without a memory file');
    // 写入记忆后再关，确认走的是 detailed 兜底。
    enableFullDisplay(settings, { memoryPath });
    assert(mode === 'verbose', 'enable did not switch to verbose');
    writeFileSync(memoryPath, JSON.stringify({ previous: null }), 'utf8');
    const restored = disableFullDisplay(settings, { memoryPath });
    assert(restored.changed === true && restored.restored === 'detailed', `fallback failed: ${JSON.stringify(restored)}`);
    assert(mode === 'detailed', `mode is ${mode}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

check('full display leaves a user-chosen mode alone', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pro-tools-full-display-user-'));
  const memoryPath = join(dir, 'full-display.json');
  writeFileSync(memoryPath, JSON.stringify({ previous: 'standard' }), 'utf8');
  let mode = 'compact';
  const settings = {
    describe: () => [{ ns: 'ui-chat', revision: 1, value: { transcriptView: mode } }],
    mutate: async (_ns, ops) => { mode = ops[0].value; },
  };
  try {
    // 用户手动改成 compact 后关开关：不该被强制写回 standard。
    const restored = disableFullDisplay(settings, { memoryPath });
    assert(restored.changed === false, 'a user-chosen mode was overwritten');
    assert(mode === 'compact', `mode changed to ${mode}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

check('generated client catalog is current', () => {
  execFileSync(process.execPath, [join(root, 'scripts', 'build-catalog.mjs'), '--check'], { stdio: 'inherit' });
});

const syntaxTargets = [
  'index.js',
  'client.js',
  'features/index.js',
  'features/restart-tray.js',
  'features/open-state-folder.js',
  'features/auto-expand.js',
  'lib/paths.js',
  'lib/state-file.js',
  'lib/collapse-timing.js',
  'desktop/plugin.cjs',
  'desktop/tray-hook.js',
  'scripts/build-catalog.mjs',
  'desktop/apply-desktop-hook.mjs',
  'desktop/hook-test.mjs',
];
for (const file of syntaxTargets) {
  check(`syntax: ${file}`, () => {
    const target = join(root, file);
    const dir = mkdtempSync(join(tmpdir(), 'pro-tools-syntax-'));
    try {
      // Copy as .mjs for module sources and .cjs for CommonJS, whatever the package type.
      const esm = !file.endsWith('.cjs');
      const copy = join(dir, `${file.replaceAll('/', '_')}${esm ? '.mjs' : '.cjs'}`);
      cpSync(target, copy);
      execFileSync(process.execPath, ['--check', copy], { stdio: 'inherit' });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

if (failures.length > 0) {
  console.error(`\n${String(failures.length)} check(s) failed`);
  process.exitCode = 1;
} else {
  console.log('\nall checks passed');
}
