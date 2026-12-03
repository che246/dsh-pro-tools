/**
 * 功能开关：完整显示。
 *
 * 把工作步骤切到「完全展开」：思考过程、命令运行、工具调用不再折叠成摘要，
 * 思考行与命令行还会自动点开正文。关掉恢复原来的展示档位。
 */

/** 完整显示。 */
export const meta = {
  id: 'full-display',
  order: 40,
  defaultEnabled: false,
  title: {
    zh: '完整显示思考过程与命令运行',
    en: 'Full display for thinking and command runs',
  },
  description: {
    zh: '把工作步骤切到「完全展开」：思考、命令运行和工具调用不再折叠成摘要，思考行与命令行自动展开详情。关闭后恢复原来的展示档位。与「运行中展开 / 结束折叠」同开时，以完整显示为准。',
    en: 'Switches work details to Verbose: thinking, command runs and tool calls stay visible instead of folding into a summary, and thinking and command rows open their details automatically. Turning it off restores the previous mode. When Auto-expand is also on, Full display wins.',
  },
};
