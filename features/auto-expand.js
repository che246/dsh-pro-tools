/**
 * 功能开关：只展开最新的两个过程行。
 *
 * 行为在页面侧（`client.js` 的 auto-expand watcher）实现：读 `data-variant` 与
 * `data-state` 这两个 DOM 标记，让思考行和命令行里最新的两个保持展开、更早的
 * 收起来；正在运行的那一行始终展开。关掉开关即停止。这里只提供设置页要展示的
 * 元数据。
 */

/** 展开策略。 */
export const meta = {
  id: 'auto-expand',
  order: 30,
  defaultEnabled: true,
  title: {
    zh: '只展开最新的两个过程行',
    en: 'Keep the newest two process rows open',
  },
  description: {
    zh: '思考过程和命令运行里，只有最新的两个保持展开，更早的自动收起；正在运行的那一行始终展开，方便看实时输出。翻历史时不改动，不会造成布局跳动。',
    en: 'Keeps only the newest two reasoning and command rows open and folds the rest. The row that is currently running always stays open so live output is visible. Scrolling history leaves every row alone.',
  },
};
