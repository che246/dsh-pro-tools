/**
 * 功能开关：完整显示。
 *
 * 「完整显示」由两半组成，缺一不可：
 *
 *   1. Host 半（本文件）：把 `ui-chat.transcriptView` 切到 `verbose`。该档位让
 *      Turn 不再折叠过程行，历史回合也直接平铺，思考/命令/工具结果常驻可见。
 *      关掉时按记录的原档位还原；没有记录就退回 `detailed`。
 *
 *   2. Client 半（`client.js` 的 watcher）：verbose 只保证「行不折叠」，但单个
 *      思考行、命令行仍是收起的披露行，需要把正文点开。watcher 在聊天跟随底部
 *      时自动点开这些行，翻历史时不动，避免布局跳动。
 *
 * 与 `auto-expand` 的关系：两者不冲突但取向相反。
 *   - `auto-expand`：运行中展开、回答结束折叠（需要折叠能力）。
 *   - `full-display`：永不折叠，全部常驻。
 *   同时开启时 verbose 的 `foldCompletedTurns: false` 生效，即「完整显示」压过
 *   「结束折叠」——这是有意的：选了完整显示就是要看全。
 *
 * @module dsh-pro-tools/full-display
 */

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { resolveProToolsDir } from './paths.js';

/** 承载工作步骤展示档位的命名空间。 */
export const CHAT_NAMESPACE = 'ui-chat';
/** 字段名。 */
export const TRANSCRIPT_VIEW_FIELD = 'transcriptView';
/** 开关打开时写入的档位。 */
export const FULL_DISPLAY_MODE = 'verbose';
/** 关闭时若没有记录，退回的档位。 */
export const FALLBACK_MODE = 'detailed';

/**
 * 记录原档位的文件。
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function resolveMemoryPath(env = process.env) {
  return join(resolveProToolsDir(env), 'full-display.json');
}

/**
 * 读取 `ui-chat` 当前的展示档位，顺带返回 revision。
 * @param {{ describe: (options?: { redactSecrets?: boolean }) => Array<any> }} settings
 * @returns {{ mode: string | undefined, revision: number | undefined }}
 */
export function readTranscriptView(settings) {
  const descriptor = settings.describe({ redactSecrets: true })
    .find((row) => row.ns === CHAT_NAMESPACE);
  if (descriptor === undefined) return { mode: undefined, revision: undefined };
  const value = descriptor.value ?? {};
  const mode = typeof value[TRANSCRIPT_VIEW_FIELD] === 'string' ? value[TRANSCRIPT_VIEW_FIELD] : undefined;
  return { mode, revision: descriptor.revision };
}

/**
 * 切到完整显示，并保留原档位。
 * @param {{ describe: Function, mutate: Function }} settings
 * @param {{ memoryPath?: string, env?: NodeJS.ProcessEnv }} [options]
 * @returns {{ changed: boolean, previous: string | undefined, message: string }}
 */
export function enableFullDisplay(settings, options = {}) {
  const { mode, revision } = readTranscriptView(settings);
  if (mode === FULL_DISPLAY_MODE) return { changed: false, previous: mode, message: '' };
  const memoryPath = options.memoryPath ?? resolveMemoryPath(options.env);
  mkdirSync(dirname(memoryPath), { recursive: true });
  writeFileSync(memoryPath, `${JSON.stringify({ previous: mode ?? null }, null, 2)}\n`, 'utf8');
  return {
    changed: true,
    previous: mode,
    message: applyMode(settings, FULL_DISPLAY_MODE, revision),
  };
}

/**
 * 还原档位：当前仍是本插件写的 `verbose` 时才回写，避免覆盖用户手选。
 * @param {{ describe: Function, mutate: Function }} settings
 * @param {{ memoryPath?: string, env?: NodeJS.ProcessEnv }} [options]
 * @returns {{ changed: boolean, restored: string | undefined, message: string }}
 */
export function disableFullDisplay(settings, options = {}) {
  const memoryPath = options.memoryPath ?? resolveMemoryPath(options.env);
  if (!existsSync(memoryPath)) return { changed: false, restored: undefined, message: '' };
  let previous;
  try {
    previous = JSON.parse(readFileSync(memoryPath, 'utf8'))?.previous;
  } catch {
    previous = undefined;
  }
  rmSync(memoryPath, { force: true });
  const { mode, revision } = readTranscriptView(settings);
  if (mode !== FULL_DISPLAY_MODE) return { changed: false, restored: mode, message: '' };
  const target = typeof previous === 'string' && previous.length > 0 && previous !== FULL_DISPLAY_MODE
    ? previous
    : FALLBACK_MODE;
  return { changed: true, restored: target, message: applyMode(settings, target, revision) };
}

/**
 * 写一个展示档位。
 * @returns {string} 失败原因，成功为空串。
 */
function applyMode(settings, value, revision) {
  try {
    void Promise.resolve(settings.mutate(
      CHAT_NAMESPACE,
      [{ op: 'set', path: [TRANSCRIPT_VIEW_FIELD], value }],
      revision,
    )).catch(() => {});
    return '';
  } catch (error) {
    return String(error?.message ?? error);
  }
}
