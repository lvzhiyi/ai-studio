# 本机模型与情报中心

## 文字模型

在 [模型管理](http://127.0.0.1:8780/#/models) 点 Continue with ChatGPT，在浏览器授权后点「更新账号状态」，选择账号的套餐模型，再将「文字 → 当前模型」切换到该账号。登录不会自动选中。测试连接会发送一条简短推理请求，可能消耗套餐或 API 额度。退出清除本机令牌并尝试撤销远端授权，保留注册标识用于重新登录。仅本机单实例使用，浏览器和服务需在同一台电脑。多实例不能共享同一套凭据目录。

- [OpenAI 官方授权流程](https://developers.openai.com/siwc/token-sharing-open-source/sign-in)使用本机短时回调、PKCE 和签名校验。授权页面五分钟内有效。刷新失败时退出再登录。模型目录取自账号，[推理](https://developers.openai.com/siwc/token-sharing-open-source/models-and-inference)使用 Responses 流，超限不会转付费 Key。当前不在 API 费用表估算订阅用量，请在 ChatGPT 查看。
- [Google AI 试点](https://ai.google.dev/gemini-api/docs/google-ai-plan-in-other-apps)仅开放给指定编程代理。本站使用[独立 Gemini API](https://ai.google.dev/gemini-api/docs/openai)，在「添加远端模型 → 文字」选 Google Gemini，核实模型和计费后填写对应 Key。[云抵扣与 API 计费说明](https://ai.google.dev/gemini-api/docs/google-ai-plans)。

## AI 选题研究与复盘流程

1. 打开[情报中心](http://127.0.0.1:8780/#/intelligence)，直接输入自然语言研究需求（最多 240 字），选择研究模式（`视频选题`、`行业速研`、`对标拆解`）、时间范围、研究深度（速览精读前 4 篇 / 标准精读前 10 篇）以及公开来源。
2. 后端通过 `POST /api/intelligence/stream` 推送 SSE 实时阶段进度，依次执行：
   - **查询规划**：接入 `LlmService` 将自然语言需求拆解为 2~3 组检索词（含英文平台时自动包含英文检索词）。
   - **多源并行检索与去重**：支持 Hacker News、Bluesky、Google 新闻及 YouTube（需 UC 开头的频道 ID）等公开来源。
   - **相关性筛选**：由文字模型对候选标题做相关性审核，剔除无关内容。
   - **安全正文阅读**：通过 `article-reader` 进行严格 SSRF 校验（拦截私有/回环 IP 与内网域名、逐跳校严重定向）并提取正文摘录。
   - **结构化报告与选题生成**：输出带 `[编号]` 原文引用溯源的核心结论、关键变化与争议点，以及含开头钩子、三段式大纲与脚本草稿的 AI 选题卡。
3. **诚实降级**：当未配置可用文字模型、本地服务未启动或上游返回异常时，研究报告会显式标注降级原因并保留已检索到的原始公开来源，同时遵守 `CostService` 的预算熔断限制。
4. **下游生产交接**：AI 选题卡可直接点击「转入 Vlog」或「批量生产」，通过前端草稿交接把标题与脚本草稿预填到目标草稿区（不自动提交、不静默覆盖已有手写故事），也可先加入选题库保存。
5. **监控与复盘**：保存监控后可手动运行或由外部 Agent 触发；`POST /api/intelligence` 保持向后兼容（`{"action":"run","id":"监控ID"}`）。在作品复盘录入或粘贴六列制表符数据（主题、平台、日期、网址、播放量、点赞数）后，选题库按同主题合并点赞率排序。

## 热点雷达（0→1 趋势发现）

情报中心默认提供「热点雷达」标签页，面向两条固定赛道并行扫描公开飙升信号，帮助创作者在全网饱和前发现可拍选题：

- **`ai_opensource`（AI 与开源科技）**：并行采集 GitHub 飙升仓库（近 14 天新建高星项目，可选 `GITHUB_TOKEN` 提高限额）、Hacker News 首页热帖、Hugging Face Daily Papers（异常时自动回退至热门模型）与 B站热门科技/知识视频。
- **`business_global`（商业与出海）**：并行采集 HN Show HN 创业与产品、GitHub 商业自动化与 Agent 工具、Google 新闻商业出海 RSS 与 B站商业财经视频。
- **单源容错与快照对比**：每个来源独立 10 秒超时与错误隔离，单源受阻不影响其他来源返回；每次刷新与上一份快照按规范化 URL 对比，自动标注 `isNew`（新上榜）与数值变化 `delta` / `deltaLabel`。
- **AI 爆发话题聚类与诚实降级**：单次调用 `LlmService` 将前 45 条信号聚类为 5~8 个带窗口阶段（`early_window` / `breaking_out` / `mainstream`）、切入视角和深度研究提示词的话题簇，严格校验 `itemIds` 归属真实条目并遵守预算熔断；无模型或上游异常时显式降级并保留原始飙升榜。
- **外部爆款导入**：支持单条或批量导入抖音、视频号、小红书、YouTube 等外部爆款链接与播放/点赞/粉丝数，自动计算爆款倍率（`outlierScore = views / followers`）并合并参与雷达聚类。

### 接口说明

- `GET /api/intelligence/radar`：读取当前账号的雷达状态（`snapshots` 与 `externalItems`，`Cache-Control: no-store`）。
- `POST /api/intelligence/radar/refresh`：请求体 `{"track": "ai_opensource" | "business_global"}`，抓取多源数据、对比快照并执行 AI 聚类，返回最新 `RadarState`。
- `POST /api/intelligence/radar/ingest`：请求体 `{"items": [...]}`（每次 1~100 条），校验 `http/https` 链接与非负整数指标、按 URL 去重并上限保留 200 条。
- `POST /api/intelligence/radar/remove-external`：请求体 `{"id": "..."}`，删除指定外部爆款条目并返回最新 `RadarState`。
