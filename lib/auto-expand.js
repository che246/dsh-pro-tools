/**
 * 运行中展开 / 结束自动折叠 —— Host 侧执行器。
 *
 * 增强工具页面上的 `auto-expand` 开关由本模块落地：开关打开时，把两个已安装的
 * 客户端 bundle（`dsh-client-ui-tool`、`dsh-client-ui-chat`）里“是否展开”的判定
 * 改写成“进行中自动展开、落定后自动收起”；开关关闭时按备份或逆向替换还原。
 *
 * 为什么改 bundle 而不是注册 Slot：工具行与思考行的展开状态是这两个包内部的
 * 局部状态（`useDisclosure`），没有对外暴露的 Slot 可以接管；`conversation.chat.node`
 * 的 keyed 槽只能整块替换渲染器，代价远大于收益。
 *
 * 安全约束：
 *   - 只做精确锚点替换，命中数不符即判定“版本不匹配”，不写任何文件；
 *   - 每次从未打补丁状态写入前，先把原文件备份到 `~/.dsh/pro-tools/backups/auto-expand/`；
 *   - 重复执行是幂等的：已打过补丁就跳过。
 *
 * @module dsh-pro-tools/auto-expand
 */

import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveProToolsDir } from './paths.js';

/** 进行中判定：工具行用 `state`，思考行用 `running`，过程组用 `closed === false`。 */
const TOOL_LIVE = 'state===`running`||state===`preparing`';

/** ToolRow / BashRow 的替换体（保留 `toggleExpand` 这个名字）。 */
const TOOL_ROW_PATCH = [
  'const{expanded:__mE,toggle:__mT}=useDisclosure();',
  'const[__aC,__aS]=(0,react.useState)(false);',
  `const __live=${TOOL_LIVE};`,
  'const expanded=__mE||(__live&&!__aC);',
  'const toggleExpand=(0,react.useCallback)(()=>{if(__live){__aS(v=>!v);return}__mT()},[__live,__mT]);',
].join('');

/** QuestionToolRow 的替换体（同一个 `toggle` 名字）。 */
const QUESTION_ROW_PATCH = [
  'const{expanded:__mE,toggle:__mT}=useDisclosure();',
  'const[__aC,__aS]=(0,react.useState)(false);',
  `const __live=${TOOL_LIVE};`,
  'const expanded=__mE||(__live&&!__aC);',
  'const toggle=(0,react.useCallback)(()=>{if(__live){__aS(v=>!v);return}__mT()},[__live,__mT]);',
].join('');

/** ReasoningRow 的替换体：流式期间自动展开。 */
const REASONING_ROW_PATCH = [
  'const{expanded:__mE,toggle:__mT}=useDisclosure();',
  'const[__aC,__aS]=(0,react.useState)(false);',
  'const expanded=__mE||(running&&!__aC);',
  'const toggle=(0,react.useCallback)(()=>{if(running){__aS(v=>!v);return}__mT()},[running,__mT]);',
].join('');

/** ChatGroupSeat 的替换体：Turn 未关闭时组体自动展开。 */
const GROUP_SEAT_PATCH = [
  'const{expanded:__mO,setExpanded:__sO}=useDisclosure();',
  'const[__aC,__aS]=(0,react.useState)(false);',
  'const open=__mO||(closed===false&&!__aC);',
  'const setOpen=(0,react.useCallback)(v=>{if(closed===false&&!__mO){__aS(!v);return}__sO(v)},[closed===false,__mO,__sO]);',
].join('');

/**
 * 每个 bundle 的替换表。`count` 是期望命中数：不符就整体放弃，绝不猜。
 * 顺序有意义：先处理 `toggleExpand` 变体，再处理裸 `toggle` 变体。
 */
const BUNDLES = [
  {
    packageName: '@deepseek-ai/dsh-client-ui-tool',
    edits: [
      { label: 'ToolRow + BashRow', find: 'const{expanded,toggle:toggleExpand}=useDisclosure();', count: 2, replace: TOOL_ROW_PATCH },
      { label: 'QuestionToolRow', find: 'const{expanded,toggle}=useDisclosure();', count: 1, replace: QUESTION_ROW_PATCH },
    ],
  },
  {
    packageName: '@deepseek-ai/dsh-client-ui-chat',
    edits: [
      { label: 'ReasoningRow', find: 'const{expanded,toggle}=useDisclosure();', count: 1, replace: REASONING_ROW_PATCH },
      { label: 'ChatGroupSeat', find: 'const{expanded:open,setExpanded:setOpen}=useDisclosure();', count: 1, replace: GROUP_SEAT_PATCH },
    ],
  },
];

/** 备份目录。 */
export function resolveBackupDir(env = process.env) {
  return join(resolveProToolsDir(env), 'backups', 'auto-expand');
}

/**
 * 统计子串出现次数（split 长度差，避免正则转义问题）。
 * @param {string} text @param {string} needle
 * @returns {number}
 */
function countOf(text, needle) {
  return text.split(needle).length - 1;
}

/**
 * 定位已安装的 DSH 包目录（`.../node_modules/@deepseek-ai`）。
 *
 * 锚点按可靠性排序，第一个能解析出 `@deepseek-ai/dsh` 的胜出：
 *
 *   1. `DSH_INSTALL_DIR` —— 宿主显式导出时最可信。
 *   2. 宿主进程里 `process.cwd()` 与 `process.execPath` 都**不是**安装目录
 *      （Electron 的 cwd 是用户数据目录，execPath 是 `DeepSeek-Harness.exe`），
 *      所以还要沿这两个锚点向上逐级试，以及试 `resources/app/dsh`。
 *   3. 最后从本模块自身位置向上找 —— profile 里的副本通常离安装目录很远，
 *      但只要宿主把 node_modules 链接在一起就能命中。
 *
 * 全都失败时返回 undefined，由调用方报告“找不到安装目录”，而不是默默什么都不做。
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string | undefined}
 */
export function resolvePackagesDir(env = process.env) {
  const installDir = env?.DSH_INSTALL_DIR;
  if (typeof installDir === 'string' && installDir.trim().length > 0) {
    const resolved = tryResolveFrom(installDir.trim());
    if (resolved !== undefined) return resolved;
  }
  for (const anchor of resolveAnchors()) {
    const resolved = tryResolveFrom(anchor);
    if (resolved !== undefined) return resolved;
  }
  return undefined;
}

/**
 * 从某个目录解析 `@deepseek-ai/dsh`，返回其所在的 `@deepseek-ai` 作用域目录。
 *
 * `resolve()` 给的是 `<...>/@deepseek-ai/dsh/package.json`；两次 `dirname` 才到
 * `<...>/@deepseek-ai`，也就是 `bundlePath()` 期望的父目录。
 * @param {string} dir
 * @returns {string | undefined}
 */
function tryResolveFrom(dir) {
  try {
    const requireHere = createRequire(join(dir, 'noop.js'));
    return dirname(dirname(requireHere.resolve('@deepseek-ai/dsh/package.json')));
  } catch {
    return undefined;
  }
}

/**
 * 候选锚点：cwd 与 execPath 逐级向上，外加 Electron 的 `resources/app/dsh`。
 * @returns {string[]}
 */
function resolveAnchors() {
  const anchors = [];
  const push = (dir) => {
    if (typeof dir === 'string' && dir.length > 0 && !anchors.includes(dir)) anchors.push(dir);
  };
  for (const start of [process.cwd(), dirname(process.execPath)]) {
    let dir = start;
    for (let depth = 0; depth < 6; depth += 1) {
      push(dir);
      push(join(dir, 'resources', 'app', 'dsh'));
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  push(dirname(fileURLToPath(import.meta.url)));
  return anchors;
}

/**
 * 包目录 → 该包 `lib/client.js` 的路径。`packagesDir` 指向作用域目录
 * （`.../node_modules/@deepseek-ai`），所以包名只取作用域后的那一段。
 * @param {string} packagesDir @param {{ packageName: string }} bundle
 * @returns {string}
 */
function bundlePath(packagesDir, bundle) {
  const dirName = bundle.packageName.split('/').pop() ?? bundle.packageName;
  return join(packagesDir, dirName, 'lib', 'client.js');
}

/**
 * 读取一个 bundle 的当前状态，不做任何写入。
 * @param {string} file
 * @param {{ edits: Array<{ find: string, replace: string, count: number }> }} bundle
 * @returns {{ state: 'patched' | 'original' | 'mismatch', details: string }}
 */
function inspectBundle(file, bundle) {
  if (!existsSync(file)) return { state: 'mismatch', details: `missing ${file}` };
  const text = readFileSync(file, 'utf8');
  const patched = bundle.edits.every((edit) => countOf(text, edit.replace) === edit.count
    && countOf(text, edit.find) === 0);
  if (patched) return { state: 'patched', details: 'already patched' };
  for (const edit of bundle.edits) {
    const found = countOf(text, edit.find);
    if (found !== edit.count) {
      return {
        state: 'mismatch',
        details: `${edit.label}: anchor matched ${String(found)} of ${String(edit.count)} — bundle version differs`,
      };
    }
  }
  return { state: 'original', details: 'ready' };
}

/**
 * 报告当前状态，不写文件。
 * @param {{ packagesDir?: string, env?: NodeJS.ProcessEnv }} [options]
 * @returns {{ state: 'patched' | 'original' | 'unavailable', bundles: Array<{ packageName: string, state: string, details: string }>, message: string }}
 */
export function autoExpandStatus(options = {}) {
  const env = options.env ?? process.env;
  const packagesDir = options.packagesDir ?? resolvePackagesDir(env);
  if (packagesDir === undefined) {
    return { state: 'unavailable', bundles: [], message: 'DSH package directory was not found' };
  }
  const bundles = BUNDLES.map((bundle) => {
    const result = inspectBundle(bundlePath(packagesDir, bundle), bundle);
    return { packageName: bundle.packageName, state: result.state, details: result.details };
  });
  const state = bundles.every((row) => row.state === 'patched') ? 'patched'
    : bundles.every((row) => row.state === 'original') ? 'original'
      : 'unavailable';
  const message = state === 'unavailable'
    ? bundles.filter((row) => row.state === 'mismatch').map((row) => `${row.packageName}: ${row.details}`).join('; ')
    : '';
  return { state, bundles, message };
}

/**
 * 打补丁。已打过的 bundle 跳过；任一处锚点不符则不写任何文件。
 * @param {{ packagesDir?: string, env?: NodeJS.ProcessEnv, backupDir?: string }} [options]
 * @returns {{ ok: boolean, changed: string[], skipped: string[], message: string }}
 */
export function applyAutoExpand(options = {}) {
  const env = options.env ?? process.env;
  const packagesDir = options.packagesDir ?? resolvePackagesDir(env);
  if (packagesDir === undefined) return { ok: false, changed: [], skipped: [], message: 'DSH package directory was not found' };
  const backupDir = options.backupDir ?? resolveBackupDir(env);
  const changed = [];
  const skipped = [];

  // 先全部检查，再统一写入：一个 bundle 版本不符就不动任何文件。
  const planned = [];
  for (const bundle of BUNDLES) {
    const file = bundlePath(packagesDir, bundle);
    const status = inspectBundle(file, bundle);
    if (status.state === 'mismatch') {
      return { ok: false, changed: [], skipped: [], message: `${bundle.packageName}: ${status.details}` };
    }
    if (status.state === 'patched') {
      skipped.push(bundle.packageName);
      continue;
    }
    planned.push({ bundle, file, text: readFileSync(file, 'utf8') });
  }

  for (const { bundle, file, text } of planned) {
    mkdirSync(backupDir, { recursive: true });
    copyFileSync(file, join(backupDir, `${bundle.packageName.replaceAll('/', '__')}__client.js`));
    let next = text;
    for (const edit of bundle.edits) next = next.split(edit.find).join(edit.replace);
    writeFileSync(file, next);
    // 写入后回读校验，防止部分写入留下半截状态。
    const check = inspectBundle(file, bundle);
    if (check.state !== 'patched') {
      return { ok: false, changed, skipped, message: `${bundle.packageName}: post-write verification failed (${check.details})` };
    }
    changed.push(bundle.packageName);
  }

  return { ok: true, changed, skipped, message: '' };
}

/**
 * 还原补丁：优先用备份，备份缺失时做逆向替换。
 * @param {{ packagesDir?: string, env?: NodeJS.ProcessEnv, backupDir?: string }} [options]
 * @returns {{ ok: boolean, changed: string[], skipped: string[], message: string }}
 */
export function revertAutoExpand(options = {}) {
  const env = options.env ?? process.env;
  const packagesDir = options.packagesDir ?? resolvePackagesDir(env);
  if (packagesDir === undefined) return { ok: false, changed: [], skipped: [], message: 'DSH package directory was not found' };
  const backupDir = options.backupDir ?? resolveBackupDir(env);
  const changed = [];
  const skipped = [];

  for (const bundle of BUNDLES) {
    const file = bundlePath(packagesDir, bundle);
    const status = inspectBundle(file, bundle);
    if (status.state === 'original') {
      skipped.push(bundle.packageName);
      continue;
    }
    if (status.state === 'mismatch') {
      return { ok: false, changed, skipped, message: `${bundle.packageName}: ${status.details}` };
    }
    const backup = join(backupDir, `${bundle.packageName.replaceAll('/', '__')}__client.js`);
    if (existsSync(backup)) {
      copyFileSync(backup, file);
    } else {
      let next = readFileSync(file, 'utf8');
      for (const edit of [...bundle.edits].reverse()) next = next.split(edit.replace).join(edit.find);
      writeFileSync(file, next);
    }
    const check = inspectBundle(file, bundle);
    if (check.state !== 'original') {
      return { ok: false, changed, skipped, message: `${bundle.packageName}: revert verification failed (${check.details})` };
    }
    changed.push(bundle.packageName);
  }

  return { ok: true, changed, skipped, message: '' };
}
