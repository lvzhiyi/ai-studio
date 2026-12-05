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

## 角色 Vlog

在「项目 → 新建角色 Vlog」选择已有角色。新建一期时，文本模型结合角色资料、记忆和资产库场景，以主角第一人称生成三个故事。可以补充灵感，也可以输入 `@` 指定场景。从三个故事中选一个，再让模型生成节拍；镜头类型、顺序和配比由模型根据故事决定。你可以编辑每段的画面、动作、台词和环境音。当前视频模型支持每段 4–5 秒。保存节拍后可逐段生成或重做，再合成、预览并下载竖屏 MP4。露脸片段使用旁白，暂不做口型同步。合成成功后，后台自动记录该期的新事件，关页也能记录。「角色记忆」可展开查看和纠错。

在左侧「模型管理」里，可分别为文字、图片和视频选择模型。默认使用本地 LM Studio、ComfyUI 和 LTX；添加远端模型时选服务商、填自己的 API Key、保存并切换。当前提供 OpenAI / DeepSeek / 通义千问（文字）、GPT Image（出图和参考图编辑）、fal 的 Kling 2.6 Pro / MiniMax H3 Max / MiniMax H3 Max Turbo（图生视频）。远端费用由服务商结算，配音仍使用本地流程。

`LOCAL_LLM_BASE_URL` 和 `LOCAL_LLM_MODEL` 可更改默认 LM Studio 端点和模型；Docker 内访问 Mac 时用 `http://host.docker.internal:1234/v1`。模型管理需要新版 Server 和引擎同时运行：引擎默认通过 `http://127.0.0.1:3000` 回调 Server，跨容器或自定义端口时在引擎进程设置 `STUDIO_MODEL_SERVER_URL`。反向代理只需对外暴露 Web/API，不暴露 `/internal/model-media/`。持久化 Server 的 `data/models`（含 `.key`），否则已保存的 API Key 无法解密。

网页新任务统一按「模型管理」选定模型。拆分镜和看图质检都跟随「文字」模型；看图质检要求该模型支持图片输入。选本地时不会自动请求云端；直接运行引擎命令行时仍可显式指定 `--llm-mode`。

项目与 `character_diary.json` 默认保存在 `RUN_DATA_DIR` 下的 `vlog/`，也可指定 `VLOG_DATA_DIR`。Docker 重建时应保留对应的数据卷。详见[首版方案](docs/superpowers/specs/2026-11-30-character-vlog-design.md)。

## 本地运行

### 资产库

侧栏「资产库」可保存角色、场景和音色。场景存放可复用的地点、布景与光线描述；音色预设包含基础音色与语气，可以输入台词试听。在 Agent 审阅页或项目「编辑分镜」为单个镜头选择资产，保存后用于生成。已有镜头仍使用上次保存的资产资料，点击「同步资产资料」可应用资产库的最新修改。删除项目不会删除资产库资料。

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
cp .env.example .env      # 默认使用本地 LM Studio；要演示可设置 LLM_DEMO_MODE=1
pnpm install
pnpm run start:dev        # http://localhost:3000/health
```

### 跑一遍短剧 Agent

启动 engine 和 server，打开 `http://127.0.0.1:8780/#/agent`。输入故事，点击「生成分镜」，在审阅页保存必要修改后点「确认分镜并生成预览」。网页会显示排队、生成和结果；分镜先保存，不会自动提交视频任务。给至少一个镜头保留台词，预览才有配音。默认生成需要本机 ComfyUI、配音模型和 FFmpeg。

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

托管工作台支持短剧 Agent、项目分镜、角色管理、任务详情与取消，以及预览、图片、配音、片段和字幕下载。预览排队或生成时锁定分镜；结束后可修改分镜并重新生成，旧素材留在该项目的历史目录。旧项目不会自动归给新账号；快速出图、校准、手动改模型模式等继续使用本机控制台。

在「角色管理」保存角色后，可生成定妆照和试听旁白。在「编辑分镜」里可为每个镜头分别选择出镜角色和配音角色。分镜保存时取用角色当时的资料和定妆照；以后编辑角色库不会改变已保存的分镜，再次保存分镜即可更新。角色库随引擎的 `output/` 一起备份，托管账号之间各自独立。

「删除项目」需要确认，会清理项目专属的分镜、素材（含历史版本）、关联任务及 Agent 运行记录；旧项目的同名剧本也会删除。排队中的项目需先取消任务，共用素材目录的旧项目需先分开文件。角色库不会随项目删除。

## 验证

```bash
cd engine && uv run python -m unittest discover -s tests
cd web && npm run typecheck && npm run build
cd server && npm run typecheck && npm test
```
