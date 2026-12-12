# 架构说明

ai-studio 由三个子项目组成：`web/`（工作台前端）、`server/`（Agent 后端）、`engine/`（执行引擎）。三者各自管理依赖、各自启动、各自测试，只通过 HTTP 通信，不跨目录 import 代码。

## 目标架构

```
web（Vite + React + TS）
  │  REST + SSE（Last-Event-ID 续传），JWT
server（NestJS）                      对外唯一入口
  │  agent-core：运行循环、工具注册、checkpoint、审批节点、预算
  │  plugins/drama：短剧工具、校验规则、提示词
  │  llm 网关 · auth · BullMQ 队列 · Postgres · Redis · MinIO
  │  HTTP（engine adapter，可换成 mock 引擎）
engine（Python studio-engine）        只监听 127.0.0.1
     出图 · 人脸质检 · 配音 · 图生视频 · 预览视频 · MCP Server
     ComfyUI · LM Studio · MLX
```

| 子项目 | 负责 | 不负责 |
|---|---|---|
| web | 交互、流式状态展示、审批、媒体预览 | 直接访问引擎 |
| server | 鉴权、Agent 编排、持久化、推送、调用 LLM、统计成本 | 运行本地大模型 |
| engine | 执行重活：模型轮流加载、出图、质检、配音、视频 | 用户、权限、业务状态 |

## 现状

```
web ──REST + SSE──▶ server（对外入口：鉴权、业务编排、LLM 网关、成本与发布中心）
                      │
                      ├──HTTP（StudioEngineAdapter）──▶ engine（127.0.0.1:8780）
                      │                                  出图/质检/配音/视频/多比例封面与转码
                      └──内部回调 /internal/model-media/* ◀── engine 远端媒体代理

本地运维/兼容入口：web ──/api、/files──▶ engine 控制台接口（127.0.0.1:8780，同时托管 web 构建产物）
```

| 子项目 | 已有能力 | 来源 / 模块位置 |
|---|---|---|
| web | 短剧 Agent、频道孵化（8 平台）、Vlog 连载与一鱼多吃、动作复刻与选材池、批量生产（`/batches`）、矩阵总览与成本看板（`Dashboard`/`Models`）、发布中心 L1/L2（7 平台工作台、流式 ZIP、账号矩阵、排期日历与提醒角标）；保留原引擎控制台 | `web/src/pages/`、`web/src/*-api.ts` |
| server | 流式分镜（SSE）、OpenAI 兼容 LLM 网关与加密模型管理；托管多账号鉴权与 API Token；短剧后台运行恢复（`RunWorker`）；频道孵化、Autopilot、8 平台矩阵聚合（`ChannelMatrixService`）；动作复刻与选材池（`dance`）；批量任务组（`batch`：`/api/batches`）；成本计量与三级预算熔断（`cost`：`/api/cost/*`）；发布中心 L1/L2（`publish`：`/api/publish/*`，含多平台规则校验、文案适配、流式 ZIP、无密钥账号矩阵、防撞车排期、定时扫描与脱敏 Webhook；L3 自动发布暂缓）；指数退避重试（`common/retry`） | `server/src/{agent,auth,batch,common,cost,dance,llm,plugins,publish,storyboard,vlog}/` |
| engine | 流水线、双轨任务队列（`jobs.py`：`.worker.lock` 本地 GPU 串行队列 + 信号量控制的远端云 API 有界并发队列）+ SSE 日志、SFace/VLM 质检、声音克隆/VC、动作复刻与选材池筛选、`packaging.py` 后期包装与五种比例封面衍生（`6:7`/`3:4`/`16:9`/`4:3`/`9:16`，支持 `fit`）、本机媒体适配接口（`/api/media/{probe,check-spec,adapt-cover,transcode-spec,bundle}`）、MCP Server、命令行 | `engine/studio/`（含 `engine/studio/web/`） |

### 现状补充说明（Server 新增模块与 Engine 新增接口）

- **`server/src/batch/`**：`BatchStore` + `BatchService` + `BatchController`（`/api/batches`），编排 `vlog_topics`、`vlog_template`、`dance_variants` 三类批量任务并聚合子任务进度与失败重试。
- **`server/src/cost/`**：`CostStore` + `CostService` + `CostController`（`/api/cost/*`），拦截 `LlmService` 与 `ModelMediaController` 记录 Token/出图/视频用量与估算费用，落盘按日/账号/项目台账并实现日、单批、单任务三级预算熔断。
- **`server/src/publish/`**：
  - L1：`PublishPackStore`、`PlatformSpecValidator`（覆盖视频号、抖音、小红书、快手、B站、YouTube Shorts、TikTok）、`PublishService`（支持 Vlog 与动作复刻导入、LLM 多平台文案改写与兜底、对接 Engine 封面衍生与规格转码）、`zip-stream.ts` 服务端流式 ZIP 导出。
  - L2：`PublishAccountStore`（无密钥账号档案，禁止存储任何平台 Token/密钥）与 `PublishScheduleService`（关联 `ChannelProfile.cadenceDays` 断更计算、同账号排期防撞车校验、后台定时器到期转 `reminded` 并投递脱敏 Webhook、人工确认外链留档与待发角标汇总）。
- **`server/src/vlog/channel-matrix.service.ts` 与 `server/src/common/retry.ts`**：`GET /api/channels/matrix` 聚合 8 平台频道状态与库存/断更预警；`retry.ts` 为 `AutopilotService`、`RunWorker` 与 Webhook 投递提供超时/5xx/429 指数退避重试及单段细粒度恢复。
- **`engine/studio/web/jobs.py` 与 `engine/studio/packaging.py`**：双轨并发队列将本地 GPU 重负载任务与远端云 API 任务隔离调度；`engine/studio/web/app.py` 暴露 `/api/media/probe`、`/api/media/check-spec`、`/api/media/adapt-cover`、`/api/media/transcode-spec`、`/api/media/bundle` 供 `server` 的 `StudioEngineAdapter` 通过本机 HTTP 调用。

预览确认先在 server 保存提交凭据，再发给引擎。若响应丢失或 server 重启，重复发送同一凭据，引擎从任务记录返回原任务。重试已失败的任务会生成新凭据，但沿用分镜和产物目录；完整素材写入完成后才以最终文件名出现。

### 托管工作台与扩容依据

`STUDIO_MANAGED=1` 时，Web、会话、分镜、任务和文件走同一个 Server 地址。Server 用运行记录里的账号归属授权，按允许的路径向本机引擎读取项目；素材按流转发，支持视频分段读取。原本没有归属的项目仍留在本机控制台。本机控制台是运维入口，不对用户公开。

本机样本（2026-11-30）：17 条有开始时间的任务中，2 条等待超过 1 秒，同时等待的任务最多 2 条；最长等待约 27 分钟。整个引擎输出目录约 184 MiB，包含旧项目和工具产物。这是单机历史样本，不代表多人环境，也不能单凭等待时长区分模型执行与调度问题。目前保留本机单执行队列和文件存储。

- **独立队列**：观察任务提交到开跑的时长、峰值队列深度和执行耗时。当可部署多个独立执行节点，或单机恢复已无法满足实际可用性目标时再拆；只换队列不会让单个模型跑得更快。
- **对象存储**：观察产物增长、下载带宽、备份恢复时间。当多个执行节点需要共享素材，或本机磁盘、备份、下载带宽已无法满足需求时迁移；之前保留通过 Server 检查权限的流式下载。

## 从现状到目标的过渡

| 阶段 | 变化 |
|---|---|
| 第 1 周 | server 加 engine adapter 和 mock 引擎；server 端实现分镜输出的逐行解析、修复和校验（原来在 Flutter 端），并和 engine 的分镜表格式对齐 |
| 第 2~4 周 | server 加持久化 run、队列和 Agent 循环，由它调用 engine |
| 第 5 周 | web 改为只连 server；server 加登录；engine 不再托管前端，`/files` 改由 server 通过 MinIO 签名 URL 提供 |
| 第 8 周 | 删除废弃的 `engine/studio/jingtouben.py` |

## 职责约定

- **三端仅通过 HTTP 通信，严禁跨目录 import 代码。** `web/`、`server/`、`engine/` 各自管理依赖、各自启动与测试；`web` 不直接连外部大模型或越权访问托管引擎，所有业务与远端媒体凭据统一经 `server` 收口。
- **分镜与业务状态归 `server` 私有数据目录管理。** Agent 拆分镜、批量任务组（`batch`）、成本账本与预算熔断（`cost`）、频道与矩阵（`vlog`）、动作复刻（`dance`）以及发布中心 L1/L2 状态（`publish` 含账号矩阵、排期与提醒）均持久化在 `server` 私有数据目录；`engine/studio/plan.py` 只给命令行 `studio plan` 使用，不再扩展。
- **engine 不感知用户、账号和 run。** 它只接收「给这个分镜表/素材跑这一步」的无状态任务（包括 `/api/media/*` 封面衍生与规格转码），只监听本机 `127.0.0.1`，不存储用户业务状态或平台凭据。
- **密钥只放在 server，web 不存任何密钥。** 模型管理提交的远端 API Key 由 `server` 用 AES-256-GCM 加密保存在私有数据目录；发布中心 L2 账号矩阵不存储任何平台 Token/密钥；`web` 前端不打包、不缓存任何密钥；`engine` 使用的本地模型不需要密钥，远端媒体代理通过 `server` 下发短期授权 Grant 调用 `/internal/model-media/*`。

## 面试讲法速记

- **为什么一个仓库三个子项目**：改接口时一次提交前后端同步，面试官一次就能看全；子项目之间只走 HTTP，以后拆成多个仓库也不用改代码。
- **为什么 TS 写 Agent 后端、Python 写引擎**：Agent 后端以 IO 为主（等模型、等引擎、推 SSE），Node 擅长，而且和前端共享类型；模型推理的生态在 Python。这也是业内常见的分层：BFF / Agent 服务加 AI 推理服务。
- **为什么 POST 加自己解析 SSE**：故事可能上千字，放不进 GET 查询串；浏览器的 EventSource 只支持 GET。只需要服务端单向推送，SSE 基于普通 HTTP，比 WebSocket 简单，代理和抓包也好调试。
- **为什么前端用 Vite 单页应用而不是 Next.js**：工作台在登录之后使用，不需要 SEO 和服务端渲染，以客户端状态和 SSE 为主。
