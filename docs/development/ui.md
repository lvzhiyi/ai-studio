# UI 规范

## 设计来源

- 项目没有设计工具和设计稿，界面规则以本文件和 `web/src/styles.css` 为准。

## 主题与样式入口

- 主题/样式入口：`web/src/styles.css`（深色主题，`:root` 下的 CSS 变量），共用组件在 `web/src/components/ui.tsx`。
- 原则：内容（图、视频）是主角，界面退后；状态色（`--good`、`--warning`、`--critical`）只用于状态，并且总是配图标或文字。

## 色彩、字体、间距

- 色彩与字体：见 `web/src/styles.css` 的 `:root` 变量，不在页面里写死颜色。
- 间距：卡片内竖向区块使用 `.stack`（`gap: 16px`）与 `.stack.tight`（`gap: 8px`）；表单横向排布使用 `.form-row`（`gap: 12px 16px`），多列栅格使用 `.form-grid`（`gap: 12px 16px`），过滤条使用 `.filter-bar`（`gap: 10px 12px`）。

## 表单布局与控件宽度规范

- 核心原则：**按内容设定控件宽度**，禁止让短字段（数字、时长、天数、人数、seed、短下拉等）撑满整行；`.field` 默认 `flex: 0 1 auto`（不再 `flex: 1` 贪婪拉伸），所有表单字段优先使用 `web/src/components/ui.tsx` 的 `<Field size="...">` 参数或对应的 `.field-*` / `.ctrl-*` 样式类。
- 控件宽度档位（定义在 `web/src/styles.css` `:root`）：
  - `xs`（`--field-xs: 7.5rem`，约 `120px`）：极短数字与短选项（天数、人数、镜头数、时长秒数、短语种下拉等）。
  - `sm`（`--field-sm: 12rem`，约 `192px`）：短下拉（语言、状态、主体类型、镜头类型、筛选下拉）、`seed`、弹窗短搜索框、滑块（`input[type="range"]`）。
  - `md`（`--field-md: 20rem`，约 `320px`）：名称/标题（项目名、角色名、场景名、剧本名、连载名）、语气、文件选择器与常规下拉（角色、场景、音色、服务商、模型、安全区、BGM 等）。
  - `lg`（`--field-lg: 34rem`，约 `544px`）：较长单行文本（台词/旁白、钩子公式、动作/文案补充要求、故事灵感、当前模型长下拉等）。
  - `full`（`--field-full: 100%`）：多行 `<textarea>`（故事正文、画面/动作描述、外貌与背景设定、首帧提示词、发布文案等）、编辑器，以及在 `.form-grid` 等宽栅格中需要撑满当前列的控件。
- 控件类型例外：
  - `checkbox` / `radio` 保持 `width: auto; flex: none;`，搭配 `.check-opt`（`inline-flex`、最小点击高度 `32px`）保证复选/单选与文字对齐。
  - `input[type="file"]` 默认 `width: auto; max-width: 100%;`，在窄卡片（如 `.portrait-grid`）内通过 `<Field size="full">` 适配容器宽度。
  - 独立工具栏 `<select>`（未包裹在 `.field` 内）默认 `width: auto; max-width: 100%;`，避免占满标题栏。
  - `.shell` 下的深色输入框覆写与基础规则均显式排除 `[class*="ant-input"]` 及 `checkbox`/`radio`/`file`/`range`，避免与 Ant Design `<Input>` / `<Input.Password>`（`.ant-input-affix-wrapper`）产生双边框或样式冲突；`<Field size="...">` 已同步兼容 `.ant-input` 与 `.ant-input-affix-wrapper`。
- 布局容器与对齐：
  - `.form-row`：`display: flex; flex-wrap: wrap; align-items: flex-end;`，用于字段与行内操作按钮混排，保证输入框、下拉框与按钮底边对齐。
  - `.filter-bar`：`display: flex; flex-wrap: wrap; align-items: flex-end;`，用于列表页紧凑筛选栏，筛选控件与「重置筛选」按钮自动贴合换行。
  - `.form-grid`：2 列栅格（`repeat(2, minmax(0, 1fr))`，`align-items: start`）；`.form-grid.cols-3` 为 3 列栅格；需要跨全行的字段或提示使用 `.form-span-full`（`grid-column: 1 / -1`）。

## 状态与适配

- 普通、聚焦、错误、禁用、加载状态分别核对；未接入的操作不给出“成功”反馈。
- 响应式断点（`web/src/styles.css`）：
  - `<= 900px`：侧边栏切换为顶部横向导航，`.split` 与 `.preview-layout` 改为纵向堆叠，`.form-grid.cols-3` 降为 2 列。
  - `<= 760px`：`.vlog-beat-columns`、`.form-grid` 与 `.form-grid.cols-3` 均降为单列。
  - `<= 600px`：`.model-settings fieldset` 降为单列；`.field-md` / `.field-lg` / `.ctrl-md` / `.ctrl-lg` 自动展开为 `100%` 适应窄屏，`.field-xs` / `.field-sm` 保持紧凑宽度且受 `max-width: 100%` 约束不溢出。
