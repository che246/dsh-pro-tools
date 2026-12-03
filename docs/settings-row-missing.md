# 增强工具设置页：三个连环缺陷与修复

## 症状演进

| 版本 | 用户看到 | 当轮修掉的缺陷 |
|---|---|---|
| 0.2.1 | 「当前 profile 里没有生效的 Pro Tools 行」 | 行被 `disabled: true`，属正常 |
| 0.3.1 | 同一句提示 | A：Config 没有 `.volatile()` |
| 0.3.2 | 开关出现了，但全是英文 | B：`describe()` 返回值被当裸数组 |
| 0.3.3 | 中文 | C：`LocaleSnapshot` 读错字段 |

三个缺陷互相遮挡，每修一个才露出下一个。

---

## 缺陷 A（0.3.1）：Config 没有 `.volatile()`

不是 bundle 没启用（`include:pro-tools` 一直是 active），而是 **Config 没有可编辑字段**，
于是 Host 的 `describe()` 直接把这一行跳过。

调用链：

```
设置页 ctx.remote.settings.describe()
  → SettingsController.describe()
    → SettingsForms.describe()
      → volatileForm(schema)          ← 只保留 volatile 字段
        → 两个字段都没有 .volatile()  → 返回 undefined
      → form === undefined → 该命名空间被 continue 跳过   ← 从这里消失
  → 页面找不到 ns === 'pro-tools' → 显示 unavailableEntry 文案
```

`volatileForm()` 的判定（`dsh-settings/src/schema.ts:37`）：

```ts
export function volatileForm(schema: z): z | undefined {
  if (schema.meta.volatile) return plainSchema(schema)
  if (schema.type === 'object') { /* 递归收集 volatile 子字段 */ }
  return undefined            // ← 一个 volatile 字段都没有就是 undefined
}
```

`SettingsForms.describe()` 拿到 undefined 就跳过（`dsh-settings/src/index.ts:309`）：

```ts
const form = volatileForm(schema)
if (form === undefined) return []
```

修法：

```js
export const Config = Schema.object({
  tray: Schema.boolean().default(true).volatile(),
  features: Schema.dict(Schema.boolean()).default({}).volatile(),
});
```

### 配套：volatile 的读取与重算

`volatile()` 让输出变成 `Volatile<T>` 引用（`{ get() }`），并且**开关不再重启插件**：
Loader 走 `_commitVolatile()` 提交引用后只发 `loader/volatile-update`，不会重新 `apply`。
所以 `index.js` 必须：

- 用 `.get()` 读 `config.tray` / `config.features`；
- 监听 `ctx.on('loader/volatile-update', reconcile)`，每次开关变更后重新发布托盘状态、
  重新跑 `auto-expand` 的补丁/还原。否则「点开关没反应」会变成新的 bug。

`readField()` 同时兼容普通值，避免非 volatile 调用方（测试、旧配置）报错。

---

## 缺陷 B（0.3.2）：`describe()` 返回值被当裸数组

Host 返回的是**对象**（`dsh-api-settings-controller/src/index.ts:98`）：

```ts
describe(): SettingsDescribeValue {
  return { writable, hasDocument: true, namespaces: [...] }   // ← 对象
}
```

页面却当裸数组用（0.3.1 及更早的 `client.js`）：

```js
function pickDescriptor(list) {
  if (!Array.isArray(list)) return undefined    // ← 恒成立，直接返回 undefined
  ...
}
```

于是 `describe()` 再怎么正确，`pickDescriptor(response.value)` 恒为 `undefined`，
`publish({ status: 'unavailableEntry' })`，页面继续显示那句提示。

修法：先取 `answer.namespaces`，同时保留对裸数组的兼容（旧 provider / 测试桩）。

```js
const list = Array.isArray(answer)
  ? answer
  : answer !== null && typeof answer === 'object' && Array.isArray(answer.namespaces)
    ? answer.namespaces
    : undefined
```

---

## 缺陷 C（0.3.3）：语言判断读错字段

开关渲染出来后文案是英文，因为 `useLanguage()` 永远回退到 `en`：

```js
// 0.3.2 及更早
const state = ctx.locale.getSnapshot();
if (state !== null && typeof state === 'object' && typeof state.id === 'string') id = state.id;
//                                                              ^^^^^^ 快照里没有 id
```

`LocaleSnapshot` 的实际形状（`dsh-client-locale/src/client/index.ts:75`）：

```ts
export interface LocaleSnapshot {
  active: LocaleId        // ← 活动语言在这里
  locales: readonly LocaleDefinition[]
  revision: number
}
```

`state.id` 恒为 `undefined`，`id` 保持 `'en'`，`languageOf('en')` 返回 `'en'`。
中文词典一直都在（`nav: '增强工具'` 等），只是永远没被选中。

修法：

```js
function activeLocaleId(state) {
  if (state === null || typeof state !== 'object') return 'en';
  for (const key of ['active', 'id', 'locale']) {          // active 优先，兼容旧形状
    const value = state[key];
    if (typeof value === 'string' && value.length > 0) return value;
  }
  return 'en';
}
function languageOf(id) { return id.toLowerCase().startsWith('zh') ? 'zh' : 'en'; }
```

`useLanguage` 改为调用这两个函数，并保留订阅返回的取消函数（原来丢弃了）。

---

## 回归测试

`scripts/check.mjs` 现在有三项针对性检查，任何一项退化都会直接失败：

| 检查 | 防的是 |
|---|---|
| `Config projects a settings form` | 字段再漏 `.volatile()`；顺带断言解析结果是 `{ get() }` 引用 |
| `settings page finds its namespace in the describe answer` | 把 `pickDescriptor` 抽出来求值，喂 Host 真实对象形状，断言能命中；裸数组仍兼容、空列表返回 undefined |
| `the page follows the active locale` | 用真实 `{ active }` 快照断言 `zh-CN`/`zh-TW` → `zh`、`en`/`ja`/`null` → `en`，并直接调 `useLanguage` |

## 验证（0.3.3）

| 检查 | 结果 |
|---|---|
| `include:pro-tools` 状态 | `schema` |
| Config `x-cordis.volatile` | `tray` ✓ `features` ✓ |
| `pickDescriptor({namespaces})` | 命中 `pro-tools`，revision 正确 |
| `useLanguage({active:'zh-CN'})` | `zh` |
| 自检 18 项 | 全过 |
| 已安装版本 | 0.3.3 |
| 中文词条 | `nav: '增强工具'`、`对话过程自动展开` 等齐全 |

## 现在该看到什么

设置 →「增强工具」：

- 标题：增强工具
- 说明：为桌面端与工作区加料的实验功能，一个功能一个开关……
- 桌面托盘（开关）
- 功能：托盘「重启 DeepSeek Harness」/ 托盘「打开 Pro Tools 数据目录」/ 对话过程自动展开 / 结束折叠

## 如果文案仍是英文

按顺序确认：

1. **页面是否刷新过** —— 客户端 bundle 变了要重新拉，Ctrl+R。
2. 界面上方语言是否为中文（设置 → 通用 → 语言）。`active` 为 `ja`/`es` 等本插件未收录的语言时，
   按设计回退英文——本插件只有中英两套词典。
3. DevTools 里看 `/plugins/dsh-pro-tools/client.js` 的响应是否含 `activeLocaleId`；没有就是旧 bundle。
