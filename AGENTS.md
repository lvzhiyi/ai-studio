# ai-studio · AGENTS.md

给 AI 编程助手和自己看的开发约定。本项目是一个编排**多步骤、多模态、长耗时**任务的 AI 内容制作 Agent 工作台（覆盖短剧、角色 Vlog、动作复刻、口播工坊 / 数字分身、情报中心、批量生产与发布中心）。

- **本项目不使用 SpecLock。**
- 文档入口：
  - 产品与运行方式：[README.md](README.md)
  - 架构与分层演进：[docs/architecture.md](docs/architecture.md)
  - 产品与需求导航：[docs/product/项目首页.md](docs/product/项目首页.md)
  - 工程规范：[代码规范](docs/development/coding.md)、[验证规范](docs/development/testing.md)、[UI 规范](docs/development/ui.md)、[联调约定](docs/development/api-integration.md)

## 仓库结构与三端边界

```text
web (Vite + React + TS) ──REST + SSE──▶ server (NestJS) ──HTTP──▶ engine (Python, 127.0.0.1:8780)
```

- `web/`：Vite 8 + React 19 + TypeScript 6 + Ant Design 6 工作台前端（`web/src/pages/`、`web/src/*-api.ts`、`web/src/components/`、`web/tests/`）。构建产物暂提交在 `engine/studio/web/static/`（供引擎托管，控制台用户无需装 Node）。
- `server/`：NestJS 11 Agent 与业务后端（Node >= 22，`pnpm` 管理），对外唯一入口。核心模块：`agent`、`auth`（托管多账号与 API Token）、`storyboard`（流式分镜 SSE）、`llm`（OpenAI 兼容网关与加密模型管理）、`vlog`（角色 Vlog、频道孵化、矩阵）、`dance`（动作复刻与选材池）、`explainer`（口播工坊、数字分身、火山 TTS、Colab LatentSync）、`intelligence`（情报研究与热点雷达）、`batch`（批量任务组）、`cost`（成本计量与三级预算熔断）、`publish`（发布中心 L1/L2）、`common`（限流、重试）。
- `engine/`：Python（3.11–3.12，`uv` 管理）本地执行引擎 `studio-engine`，只监听 `127.0.0.1`。负责 ComfyUI 出图、SFace/VLM 质检、MLX 配音与音色克隆、本地口型同步（MuseTalk MLX / LatentSync 1.6 MLX）、图生视频、动作复刻、口播与 MG 合成、封面衍生与媒体规格适配（`/api/media/*`）、双轨任务队列（本地 GPU 串行 + 云 API 有界并发）、MCP Server 及 CLI。所有 `uv run studio ...` 命令均在 `engine/` 目录下执行。
- **硬边界**：三个子项目各自管理依赖、各自启动与测试，只通过 HTTP（REST / SSE）通信，**严禁跨目录 import 代码**。

## 核心架构与安全约束

- **职责划分**：用户 / 账号、run、分镜、批量任务、成本账本、发布排期等业务状态统一归 `server` 私有数据目录（`server/data/`）；`engine` 不感知用户、账号和 run，只执行无状态重活。
- **密钥与凭据**：服务级密钥放在 `server/.env`（已 gitignore）；用户通过模型管理提交的 API Key 由 `server` 加密存于私有数据目录（`data/models` 含 `.key`）；发布中心 L2 账号矩阵不存任何平台 Token / 密钥；**前端不保存、不打包任何密钥**，模型远端调用统一经 `server`（引擎通过短期授权回调 `/internal/model-media/*`）。
- **网络与暴露面**：`engine` 只监听本机，不直接对外提供服务；反向代理只暴露 Server 入口，严禁暴露 `/internal/model-media/*` 与无鉴权引擎控制台。
- **日志脱敏**：日志里不打印故事内容、请求体、响应体及敏感凭据。
- **依赖锁文件**：第三方 API 严格以各自锁文件（`web/package-lock.json`、`server/pnpm-lock.yaml`、`engine/uv.lock`）锁定版本为准，不凭记忆写。
- **静态产物同步**：改了 `web/src` 必须运行 `cd web && npm run build`，同步更新 `engine/studio/web/static/`（切勿手改构建产物）。
- **废弃与冻结模块**：
  - `engine/studio/jingtouben.py`（镜头本导入）已废弃，只为兼容旧导出文件保留，不再扩展。
  - `engine/studio/plan.py` 只给命令行 `studio plan` 使用，不再扩展；Agent 分镜由 `server` 负责。
- **UI 规范**：修改前端界面时遵循 [docs/development/ui.md](docs/development/ui.md) 与 `web/src/styles.css` 的 `:root` CSS 变量、`<Field size="...">` 控件宽度档位及 Ant Design 深色主题适配规则，不在页面写死颜色；仓库 `.agents/skills/` 内置 `antd`、`ant-design`、`impeccable` 技能可按需参考。
- **模型权重与外部算力**：本地大模型权重（如 `engine/models/`）不入库；Colab LatentSync（`server/` 下 `npm run colab:start` / `colab:stop`）仅限单用户本机模式，托管多账号模式禁用。

## 验证

按改动范围跑对应子项目验证（跨端改动跑齐三端）；**只报告实际跑过的验证**，未跑的写明原因：

- `engine`：`cd engine && uv run python -m unittest discover -s tests`（依赖 Apple Silicon MLX，CI 不跑，需本机验证）
- `web`：`cd web && npm run typecheck && npm run build`；单测：`cd web && node --test tests/*.test.mjs`
- `server`：`cd server && npm run typecheck && npm test`；覆盖率：`cd server && npm run test:cov`（Jest 门槛：行 >= 90%、分支 >= 75%，CI 强制校验）

## 协作与 Git 约定

- 新制横屏长篇出镜口播按 [长篇出镜讲解制作标准](README.md#长篇出镜讲解制作标准) 写稿、排镜和验收。

- 英文口播片交付前按 [本机口播成片自动同步](README.md#本机口播成片自动同步) 回填独立项目和中英字幕，回读确认项目可编辑。保留原始素材与用户已有修改。
- 全程使用中文沟通；改完代码主动跑「验证」里的命令。
- 同一事实只维护一处文档，不重复造轮子；完成任务提交后的日志同步见 [CLAUDE.md](CLAUDE.md) 与 `docs/learning-log.md`。
- **不自动 `git push` 或发布**；远程仓库是公开的，提交前确认不含密钥、个人资料、临时产物或本地模型权重。
