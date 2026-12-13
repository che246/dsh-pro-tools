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
import { applyAutoExpand, autoExpandStatus, resolvePackagesDir, revertAutoExpand } from '../lib/auto-expand.js';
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

check('the installation directory resolves without cwd or execPath help', () => {
  // 回归：宿主进程里 cwd 是用户数据目录、execPath 是 DeepSeek-Harness.exe，
  // 两者都解析不到 @deepseek-ai/dsh。升级到 0.3.0-rc.1 后补丁因此静默失效。
  const resolved = resolvePackagesDir({});
  if (resolved === undefined) {
    // 不在真实安装环境下跑自检时跳过，但结果必须是 undefined 而不是错的路径。
    console.log('     (skipped: @deepseek-ai/dsh is not resolvable here)');
    return;
  }
  assert(resolved.endsWith(join('node_modules', '@deepseek-ai')), `unexpected scope dir ${resolved}`);
  // 解析出的目录必须真的含有这些包，否则补丁会写进不存在的路径。
  assert(existsSync(join(resolved, 'dsh-client-ui-tool', 'lib', 'client.js')), 'ui-tool bundle is missing there');
  assert(existsSync(join(resolved, 'dsh-client-ui-chat', 'lib', 'client.js')), 'ui-chat bundle is missing there');
});

check('auto-expand patches a synthetic bundle pair and reverts it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pro-tools-auto-expand-'));
  const packagesDir = join(dir, 'node_modules', '@deepseek-ai');
  const backupDir = join(dir, 'backups');
  const toolDir = join(packagesDir, 'dsh-client-ui-tool', 'lib');
  const chatDir = join(packagesDir, 'dsh-client-ui-chat', 'lib');
  mkdirSync(toolDir, { recursive: true });
  mkdirSync(chatDir, { recursive: true });
  const toolText = [
    // ToolRow 必须原样保留：它是所有工具行的通用渲染器，改它会让每个工具都自动展开。
    'function ToolRow(){const{expanded,toggle:toggleExpand}=useDisclosure();}',
    // BashRow 靠 stateStatus 前缀定位（与 ToolRow 共用同一行锚点）。
    'function BashRow(){const status=stateStatus(state,t);const{expanded,toggle:toggleExpand}=useDisclosure();}',
    'function QuestionToolRow(){const{expanded,toggle}=useDisclosure();}',
  ].join('\n');
  const chatText = [
    'function ReasoningRow(){const{expanded,toggle}=useDisclosure();}',
    'function ChatGroupSeat(){const{expanded:open,setExpanded:setOpen}=useDisclosure();}',
  ].join('\n');
  writeFileSync(join(toolDir, 'client.js'), toolText, 'utf8');
  writeFileSync(join(chatDir, 'client.js'), chatText, 'utf8');
  try {
    const before = autoExpandStatus({ packagesDir });
    assert(before.state === 'original', `expected original, got ${before.state}`);
    const applied = applyAutoExpand({ packagesDir, backupDir });
    assert(applied.ok === true, `apply failed: ${applied.message}`);
    assert(applied.changed.length === 2, `expected 2 bundles patched, got ${String(applied.changed.length)}`);
    assert(autoExpandStatus({ packagesDir }).state === 'patched', 'status did not report patched');
    // 只有 BashRow 被改；ToolRow 与 QuestionToolRow 必须逐字保留。
    const patchedTool = readFileSync(join(toolDir, 'client.js'), 'utf8');
    assert(patchedTool.includes('function ToolRow(){const{expanded,toggle:toggleExpand}=useDisclosure();}'),
      'ToolRow was patched — every tool row would auto-expand');
    assert(patchedTool.includes('function QuestionToolRow(){const{expanded,toggle}=useDisclosure();}'),
      'QuestionToolRow was patched');
    assert(patchedTool.includes('const status=stateStatus(state,t);const{expanded:__mE'),
      'BashRow was not patched');
    const again = applyAutoExpand({ packagesDir, backupDir });
    assert(again.ok === true && again.changed.length === 0, 'apply is not idempotent');
    const reverted = revertAutoExpand({ packagesDir, backupDir });
    assert(reverted.ok === true, `revert failed: ${reverted.message}`);
    assert(readFileSync(join(toolDir, 'client.js'), 'utf8') === toolText, 'tool bundle did not round-trip');
    assert(readFileSync(join(chatDir, 'client.js'), 'utf8') === chatText, 'chat bundle did not round-trip');
    assert(autoExpandStatus({ packagesDir }).state === 'original', 'status did not report original after revert');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

check('auto-expand refuses a bundle whose anchors do not match', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pro-tools-auto-expand-miss-'));
  const packagesDir = join(dir, 'node_modules', '@deepseek-ai');
  const toolDir = join(packagesDir, 'dsh-client-ui-tool', 'lib');
  mkdirSync(toolDir, { recursive: true });
  const text = 'function ToolRow(){const{expanded,toggle}=useDisclosure();}';
  writeFileSync(join(toolDir, 'client.js'), text, 'utf8');
  try {
    const result = applyAutoExpand({ packagesDir, backupDir: join(dir, 'backups') });
    assert(result.ok === false, 'a mismatched bundle was patched anyway');
    assert(readFileSync(join(toolDir, 'client.js'), 'utf8') === text, 'a mismatched bundle was rewritten');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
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
  'lib/auto-expand.js',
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
