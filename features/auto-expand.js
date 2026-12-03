/**
 * 功能开关：对话过程「运行中展开、回答完自动折叠」。
 *
 * 行为在 Host 半（`lib/auto-expand.js`）实现：开关打开时给两个已安装的客户端
 * bundle 打精确补丁，关掉时还原。这里只提供设置页要展示的元数据。
 */

/** 展开/折叠策略。 */
export const meta = {
  id: 'auto-expand',
  order: 30,
  defaultEnabled: true,
  title: {
    zh: '对话过程自动展开 / 结束折叠',
    en: 'Auto-expand work details while running',
  },
  description: {
    zh: '助手思考、执行命令、调用工具时自动展开过程内容；本轮回答结束后自动折叠，只留最终回答。运行中仍可手动点开或收起。',
    en: 'Expands reasoning, command output and tool details while the turn runs, then folds them once the answer finishes. Manual toggling still works while running.',
  },
};
