/**
 * 折叠时机联动：`auto-expand` 开关同时把 `ui-chat.collapseTiming` 切到
 * `completion`，这样“回答结束”那一刻就折叠；关掉开关时还原成原来的值。
 *
 * 为什么要联动：`collapseTiming: next-input` 会让最近一轮在收到下一条消息前
 * 一直保持展开态（`deferCollapse`），和“回答完自动折叠”正好相反。
 *
 * 原值记在 `~/.dsh/pro-tools/auto-expand.json`，还原时写回；没有记录就退回
 * DSH 的默认值 `completion`（那本来就是“结束即折叠”）。
 *
 * @module dsh-pro-tools/collapse-timing
 */

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { resolveProToolsDir } from './paths.js';

/** 承载折叠时机的设置命名空间（ui-chat 插件行的 id）。 */
export const CHAT_NAMESPACE = 'ui-chat';
/** 字段名。 */
export const COLLAPSE_TIMING_FIELD = 'collapseTiming';
/** 开关打开时写入的值。 */
export const FOLD_ON_COMPLETION = 'completion';

/**
 * 记录原值的文件。
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function resolveMemoryPath(env = process.env) {
  return join(resolveProToolsDir(env), 'auto-expand.json');
}

/**
 * 读取 `ui-chat` 当前的折叠时机，顺带返回 revision。
 * @param {{ describe: (options?: { redactSecrets?: boolean }) => Array<any> }} settings
 * @returns {{ timing: string | undefined, revision: number | undefined }}
 */
export function readCollapseTiming(settings) {
  const descriptor = settings.describe({ redactSecrets: true })
    .find((row) => row.ns === CHAT_NAMESPACE);
  if (descriptor === undefined) return { timing: undefined, revision: undefined };
  const value = descriptor.value ?? {};
  const timing = typeof value[COLLAPSE_TIMING_FIELD] === 'string' ? value[COLLAPSE_TIMING_FIELD] : undefined;
  return { timing, revision: descriptor.revision };
}

/**
 * 把折叠时机改成 `next`，并保留原值。
 * @param {{ describe: Function, mutate: Function }} settings
 * @param {{ memoryPath?: string, env?: NodeJS.ProcessEnv }} [options]
 * @returns {{ changed: boolean, previous: string | undefined, message: string }}
 */
export function foldOnCompletion(settings, options = {}) {
  const { timing, revision } = readCollapseTiming(settings);
  if (timing === FOLD_ON_COMPLETION) return { changed: false, previous: timing, message: '' };
  const memoryPath = options.memoryPath ?? resolveMemoryPath(options.env);
  mkdirSync(dirname(memoryPath), { recursive: true });
  writeFileSync(memoryPath, `${JSON.stringify({ previous: timing ?? null }, null, 2)}\n`, 'utf8');
  return {
    changed: true,
    previous: timing,
    message: applyTiming(settings, FOLD_ON_COMPLETION, revision),
  };
}

/**
 * 还原折叠时机：有记录、且当前值仍是本插件写下的 `completion` 时才还原，
 * 这样用户自己改过的值不会被覆盖。
 * @param {{ describe: Function, mutate: Function }} settings
 * @param {{ memoryPath?: string, env?: NodeJS.ProcessEnv }} [options]
 * @returns {{ changed: boolean, restored: string | undefined, message: string }}
 */
export function restoreCollapseTiming(settings, options = {}) {
  const memoryPath = options.memoryPath ?? resolveMemoryPath(options.env);
  if (!existsSync(memoryPath)) return { changed: false, restored: undefined, message: '' };
  let previous;
  try {
    previous = JSON.parse(readFileSync(memoryPath, 'utf8'))?.previous;
  } catch {
    previous = undefined;
  }
  rmSync(memoryPath, { force: true });
  const { timing, revision } = readCollapseTiming(settings);
  // 用户已改成别的值：尊重用户，不再回写。
  if (timing !== FOLD_ON_COMPLETION) return { changed: false, restored: timing, message: '' };
  if (typeof previous !== 'string' || previous.length === 0) {
    // 原值缺失：DSH 的默认就是 completion，无需改写。
    return { changed: false, restored: undefined, message: '' };
  }
  return { changed: true, restored: previous, message: applyTiming(settings, previous, revision) };
}

/**
 * 写一个折叠时机值。
 * @returns {string} 失败原因，成功为空串。
 */
function applyTiming(settings, value, revision) {
  try {
    // mutate 是异步的；调用方不需要等待，失败会在 Host 日志里出现。
    void Promise.resolve(settings.mutate(
      CHAT_NAMESPACE,
      [{ op: 'set', path: [COLLAPSE_TIMING_FIELD], value }],
      revision,
    )).catch(() => {});
    return '';
  } catch (error) {
    return String(error?.message ?? error);
  }
}
