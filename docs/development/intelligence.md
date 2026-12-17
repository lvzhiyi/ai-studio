# 本机模型与情报中心

## 文字模型

在 [模型管理](http://127.0.0.1:8780/#/models) 点 Continue with ChatGPT，在浏览器授权后点「更新账号状态」，选择账号的套餐模型，再将「文字 → 当前模型」切换到该账号。登录不会自动选中。测试连接会发送一条简短推理请求，可能消耗套餐或 API 额度。退出清除本机令牌并尝试撤销远端授权，保留注册标识用于重新登录。仅本机单实例使用，浏览器和服务需在同一台电脑。多实例不能共享同一套凭据目录。

- [OpenAI 官方授权流程](https://developers.openai.com/siwc/token-sharing-open-source/sign-in)使用本机短时回调、PKCE 和签名校验。授权页面五分钟内有效。刷新失败时退出再登录。模型目录取自账号，[推理](https://developers.openai.com/siwc/token-sharing-open-source/models-and-inference)使用 Responses 流，超限不会转付费 Key。当前不在 API 费用表估算订阅用量，请在 ChatGPT 查看。
- [Google AI 试点](https://ai.google.dev/gemini-api/docs/google-ai-plan-in-other-apps)仅开放给指定编程代理。本站使用[独立 Gemini API](https://ai.google.dev/gemini-api/docs/openai)，在「添加远端模型 → 文字」选 Google Gemini，核实模型和计费后填写对应 Key。[云抵扣与 API 计费说明](https://ai.google.dev/gemini-api/docs/google-ai-plans)。

## AI 深度研究与监控复盘流程

1. 打开[情报中心](http://127.0.0.1:8780/#/intelligence)，工作台提供「热点雷达」「AI 深度研究」「监控任务」「历史」「选题库」「作品复盘」六个标签页；「热点雷达」控制区与「AI 深度研究」表单区均实时展示当前激活文字模型及「切换模型」直达链接。
2. 在「AI 深度研究」输入自然语言研究需求（最多 240 字），选择研究模式（`视频选题`、`行业速研`、`对标拆解`）、时间范围（近 1 / 7 / 30 / 90 天）、研究深度（速览精读前 4 篇 / 标准精读前 10 篇）以及公开来源：
   - **原生公开源**（默认启用 `Bing 新闻`、`Google 新闻`、`Hacker News`）：`Bing 新闻`、`Google 新闻`、`Hacker News`、`Bluesky`、`YouTube`（需填写以 `UC` 开头的 24 位频道 ID）。
   - **站内新闻收录（经 Google 新闻 `site:`）**：`抖音`、`TikTok`、`Instagram`、`X`。
3. 后端通过 `POST /api/intelligence/stream` 推送 SSE 实时阶段进度（`progress` / `done` / `error` 及 `: ping` 心跳），依次执行：
   - **查询规划（`plan`）**：接入 `LlmService` 拆解中文 `zh` 与英文 `en` 检索词（含英文平台时自动按语言分流，YouTube 合并匹配）。
   - **多源并行检索与去重（`search`）**：抓取并提取正文摘要 `excerpt`，自动解包 Bing（`bing.com/news/apiclick.aspx`）与 Google 新闻跳转链接并做 URL 规范化去重。
   - **相关性筛选（`filter`）**：由文字模型对候选条目做相关性审核，剔除无关内容。
   - **安全正文阅读（`read`）**：通过 `article-reader` 进行严格 SSRF 校验（拦截私有/回环 IP、DNS 解析校检与逐跳重定向校验），跳过 `news.google.com` 与 `bsky.app`，兼容 HTML 编码识别（UTF-8 / GBK / GB2312 / GB18030 / Big5 等）与 RSS 摘要兜底，并实时推送 `readDone`、`readTotal`、`readSucceeded`（前端统一展示为 `精读尝试 X/Y 篇 · 成功提取正文 Z 篇`）。
   - **结构化报告与选题生成（`synthesize`）**：在生成期间按首包及 ≥1500ms 节流推送 `generatedChars` 与 `elapsedSec`，输出带 `[编号]` 原文引用溯源的核心结论、关键变化与争议点，以及含开头钩子、三段式大纲与脚本草稿的 AI 选题卡；研究全过程支持随时取消。
4. **诚实降级**：当未配置可用文字模型、本地服务未启动或上游返回异常时，研究报告会显式标注降级原因并保留已检索到的原始公开来源，同时遵守 `CostService` 的预算熔断限制。
5. **下游生产交接**：AI 选题卡可直接点击「做口播视频」「转入 Vlog」或「批量生产」，通过前端草稿交接把标题与脚本草稿预填到目标草稿区（不自动提交、不静默覆盖已有手写故事），也可先加入选题库保存。
6. **监控任务与自动定时巡检**：在「监控任务」标签页可直接「+ 新建监控」或「编辑」已有监控，支持配置自动定时巡检（开关与 6 / 12 / 24 小时频率）并展示 `lastAutoRunAt` 与 `lastAutoError`；同一账号的状态读写通过 `OwnerLock` 串行落盘，外网抓取与模型调用不持有文件锁。
7. **作品复盘**：在「作品复盘」录入或粘贴六列制表符数据（主题、平台、发布日期、作品网址、播放量、点赞数，每次 1~200 行）后，选题库按同主题合并点赞率排序。

### 深度研究与监控接口

- `GET /api/intelligence`：读取当前账号的研究历史（最多保留 30 份）、监控任务、选题库、已录入作品与主题复盘统计（`Cache-Control: no-store`）。
- `POST /api/intelligence/stream`：流式执行研究或运行监控任务（请求体 `{"action":"run","query":...}` 或 `{"action":"run","id":"监控ID"}`），通过 SSE 返回 `progress`、`done`、`error` 事件。
- `POST /api/intelligence`：统一命令接口，支持：
  - `run`：`{"action":"run","query":...}` 或 `{"action":"run","id":"监控ID"}`（保持向后兼容）。
  - `watch`：`{"action":"watch","query":...,"schedule":{"enabled":true,"intervalHours":12}}`（新建监控，上限 100 条）。
  - `update_watch`：`{"action":"update_watch","id":"监控ID","query":...,"schedule":{"enabled":boolean,"intervalHours":6|12|24}}`（编辑监控条件与巡检设置）。
  - `toggle` / `remove`：`{"action":"toggle"|"remove","id":"监控ID"}`。
  - `save` / `save_topic` / `unsave`：收藏来源、保存 AI 选题卡或取消收藏（上限 500 条）。
  - `feedback`：`{"action":"feedback","rows":[...]}`（批量录入 1~200 条作品表现）。

## 热点雷达（0→1 趋势发现）

情报中心默认提供「热点雷达」标签页，面向内置赛道与自定义赛道并行扫描公开飙升信号，帮助创作者在全网饱和前发现可拍选题：

- **内置赛道**：
  - `ai_opensource`（AI 与开源科技）：并行采集 GitHub 飙升仓库（近 14 天新建高星项目，可选 `GITHUB_TOKEN` 提高限额）、Hacker News 首页热帖、Hugging Face Daily Papers（异常时自动回退至热门模型）与 B站热门科技/知识视频（`ps=50&pn=1`）。
  - `business_global`（商业与出海）：并行采集 HN Show HN 创业与产品、GitHub 商业自动化与 Agent 工具、Google 新闻商业出海 RSS 与 B站商业财经视频。
- **自定义赛道**：每账号最多支持 10 条自定义赛道（ID 格式 `custom_[a-z0-9_-]{1,32}`），配置赛道名称（2~24 字）、简短描述（不超过 80 字）、关键词（1~8 条）及信号源多选（`bing_news`、`google_news`、`bilibili`、`github`、`hackernews`、`huggingface`）。
- **单源容错与快照对比**：每个来源独立 10 秒超时与错误隔离，单源受阻不影响其他来源返回；每次刷新与上一份快照按规范化 URL 对比，自动标注 `isNew`（新上榜）与数值变化 `delta` / `deltaLabel`。
- **AI 爆发话题聚类与诚实降级**：单次调用 `LlmService` 将前 45 条信号聚类为 5~8 个带窗口阶段（`early_window` / `breaking_out` / `mainstream`）、切入视角和深度研究提示词的话题簇，严格校验 `itemIds` 归属真实条目并遵守预算熔断；无模型或上游异常时显式降级并保留原始飙升榜。
- **外部爆款导入**：支持单条或批量导入抖音、视频号、小红书、YouTube 等外部爆款链接与播放/点赞/粉丝数，自动计算爆款倍率（`outlierScore = views / followers`）并合并参与雷达聚类。
- **后台自动定时巡检**：支持为雷达配置自动巡检（开关、6 / 12 / 24 小时频率与勾选赛道）；`IntelligenceSchedulerService` 每 15 分钟检查到期的雷达赛道与监控任务并按账号串行执行（测试环境 `NODE_ENV=test` 或 `INTELLIGENCE_SCHEDULER_DISABLED=1` 下不启动定时器），单条失败时记录 `lastAutoError` 与 `lastAutoRunAt`。

### 热点雷达接口说明

- `GET /api/intelligence/radar`：读取当前账号的雷达状态（`snapshots`、`externalItems`、`customTracks`、`schedule`，`Cache-Control: no-store`）。
- `POST /api/intelligence/radar/refresh`：请求体 `{"track": "ai_opensource" | "business_global" | "custom_..."}`，抓取多源数据、对比快照并执行 AI 聚类，返回最新 `RadarState`。
- `POST /api/intelligence/radar/tracks`：创建或编辑自定义赛道，请求体 `{"id"?: string, "label": string, "shortDesc": string, "keywords": string[], "sources": RadarSourceKind[]}`，返回最新 `RadarState`。
- `DELETE /api/intelligence/radar/tracks/:id`：删除指定自定义赛道，并同步清理对应快照、外部条目与定时巡检列表，返回最新 `RadarState`。
- `POST /api/intelligence/radar/schedule`：保存雷达定时巡检配置，请求体 `{"enabled": boolean, "intervalHours": 6 | 12 | 24, "tracks": string[]}`，返回最新 `RadarState`。
- `POST /api/intelligence/radar/ingest`：请求体 `{"items": [...]}`（每次 1~100 条），校验 `http/https` 链接与非负整数指标、按 URL 去重并上限保留 200 条。
- `POST /api/intelligence/radar/remove-external`：请求体 `{"id": "..."}`，删除指定外部爆款条目并返回最新 `RadarState`。
