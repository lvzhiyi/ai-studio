# ai-studio · AI 短剧 Agent 工作台

一个编排**多步骤、多模态、长耗时**任务的 Agent 工作台，用 AI 短剧制作做验证场景：输入故事，由 Agent 走完 拆分镜 → 检查 → 出图 → 质检 → 重画不合格镜头 → 配音 → 合成预览视频，关键步骤由人确认。

> 2026-11-11：原 ai-tools（本地流水线）和镜头本（Flutter App + NestJS 服务）合并为本仓库。镜头本客户端已归档，后端并入 `server/`；整体规划和 8 周里程碑见仓库外的个人笔记。

## 仓库结构

三个子项目各自管理依赖、各自启动、各自测试，彼此只通过 HTTP 通信。

```
web/      Web 工作台：Vite + React + TypeScript
server/   Agent 后端：NestJS（流式分镜、可恢复的后台任务、studio-engine 适配器；暂未接入登录）
engine/   执行引擎 studio-engine：Python（出图、人脸质检、配音、图生视频、预览视频、MCP Server），只监听本机
docs/     学习日志、路线图、模型知识图谱、工具速查
```

```
web ──REST + SSE──▶ server ──HTTP──▶ engine ──▶ ComfyUI / LM Studio / MLX
```

Web 的「短剧 Agent」把故事交给 server 拆分镜，用户审阅并保存修改后才由 server 提交预览。旧控制台和素材读取仍走 engine 的本机接口（`127.0.0.1:8780`）。各阶段怎么过渡见 [架构说明](docs/architecture.md)。

## 本地运行

### engine

```bash
cd engine
uv sync
uv run studio check                 # 检查 ComfyUI、LM Studio 等本地环境
uv run studio web --no-browser      # 控制台接口 http://127.0.0.1:8780（同时托管已构建的前端）
```

引擎的详细说明（流水线、实测数据、角色一致性、MCP Server）见 [engine/README.md](engine/README.md)。

### web

```bash
cd web
npm install
npm run dev        # http://localhost:5173/static/ ，/api 和 /files 代理到 VITE_PROXY_TARGET（默认 127.0.0.1:8780）
npm run build      # 类型检查 + 构建，产物暂时输出到 engine/studio/web/static，由引擎托管
```

前后端分开部署时，用 `VITE_API_BASE` 指定接口地址。

### server

```bash
cd server
cp .env.example .env      # 不填 LLM_API_KEY 时使用模拟数据
pnpm install
pnpm run start:dev        # http://localhost:3000/health
```

### 跑一遍短剧 Agent

启动 engine 和 server，打开 `http://127.0.0.1:8780/#/agent`。输入故事，点击「生成分镜」，在审阅页保存必要修改后点「确认分镜并生成预览」。网页会显示排队、生成和结果；分镜先保存，不会自动提交视频任务。给至少一个镜头保留台词，预览才有配音。生成需要本机 ComfyUI、配音模型和 FFmpeg；未配置 `LLM_API_KEY` 时，拆分镜返回固定的演示分镜。

刷新页面、关闭标签页不会取消任务。用运行地址 `#/agent/<id>` 或「回到最近一次运行」重新打开。重复确认会返回同一个任务；预览失败或取消后可点「重试预览」，重试复用已写完的素材，请勿在重试中途通过旧控制台修改分镜。

server 默认把运行记录写到 `server/data/runs/`（从 `server/` 启动；可用 `RUN_DATA_DIR` 指定，Docker 需要挂载持久卷）。它只支持单实例写入。引擎同时保留 `engine/storyboards/` 和 `engine/output/`。重启 server 会恢复未完成的拆分镜与预览对账；重启引擎会继续排队任务，原本正在执行的任务需要手动重试。失败的拆分镜会保留原文供重试，成功后运行记录移除原文；请将数据目录作为本地私有数据保管。

Vite 开发环境用 `VITE_AGENT_PROXY_TARGET` 指定 server；引擎托管的构建默认访问 `http://127.0.0.1:3000`，可构建时用 `VITE_AGENT_API_BASE` 覆盖。限制 `CORS_ORIGINS` 时请允许所用的工作台地址。

如果引擎默认端口 `8780` 已被占用，用 `uv run studio web --port 18780 --no-browser`，并让 server 的 `ENGINE_BASE_URL` 指向 `http://127.0.0.1:18780`。

### 托管工作台（多账号）

先构建 `web`，并让引擎只监听本机。然后在 `server/` 运行：

```bash
npm run build
node dist/auth/provision.js studio-user
STUDIO_MANAGED=1 npm start
```

首次建号会在终端显示生成的密码，重复创建不会覆盖。打开 `http://127.0.0.1:3000/` 登录。若自定义 `ACCOUNT_DATA_DIR`，建号和启动时需使用同一个目录。账号与运行目录要保留；重启会退出登录，但不会丢项目。若通过 HTTPS 反向代理供多人使用，设置 `STUDIO_ORIGIN` 和 `STUDIO_SECURE_COOKIE=1`，只公开 Server 入口；不要把没有登录的本机引擎控制台或旧测试代理暴露出去。Docker 重建时为账号和运行目录挂载持久卷，并让 `STUDIO_WEB_DIR` 指向构建好的前端。

托管工作台支持短剧 Agent、项目分镜、任务详情与取消，以及预览、图片、配音、片段和字幕下载。确认后锁定该轮分镜，因为重试会复用已生成素材。旧项目不会自动归给新账号；快速出图、校准、手动改模型模式等继续使用本机控制台。

## 验证

```bash
cd engine && uv run python -m unittest discover -s tests
cd web && npm run typecheck && npm run build
cd server && npm run typecheck && npm test
```
