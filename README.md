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

### 口播工坊使用本机 MuseTalk

可上传人像照，也可录制或上传单人正脸动态底片。底片文件最大 128 MB，上传时保留前 60 秒并转成每秒 25 帧。每段从底片开头顺序播放，成片时长由该段配音决定。只有配音长于底片时，画面才会往返循环。旧版已截短的底片需要重新上传原文件。

选择「本地 MuseTalk」后，建议先用一个有说话和停顿的短段落试听、看口型，再批量生成。

生成数字分身前，工作台逐段检查本次选中段落的声音模型、音色和合成语速。选择重配时，只替换列出的音频并重做对应的出镜视频，其他已有视频保持不变。选中范围内还没有视频的段落会正常首次生成。选择沿用原配音时，按原选中范围生成视频。火山配音可能消耗额度。手录和外部上传的音频跳过检查。旧项目缺少具体模型或音色记录时，只比较已记录的来源和语速。

- **增强口型**默认开启。使用自然闭口的正脸底片，停顿时逐渐恢复原本的嘴形。若检测到原嘴张开，优先保留模型口型。增强模式按每秒 25 帧输出单段，关闭后使用经典融合及每秒 30 帧封装。
- **缩短停顿**默认开启。仅剪短较长气口的中间部分，字音本身保持原速。处理过停顿的出镜视频在合片和导出时跳过二次静音裁剪。
- **配音后期变速**默认 1×，可在 0.9× 到 1.25× 间调节。它会在已有配音的基础上保调变速。火山合成语速只影响新合成的声音。每次生成本机分身都从原始 WAV 开始，临时处理后的同一音轨同时用于口型驱动和视频封装，重复生成不会叠加变速。

「恢复经典口型与原声」关闭两项增强并将后期速度调回 1×。设置变更在下次生成后生效。已有视频需单段重生成，或批量生成时勾选覆盖。

### 口播工坊使用本机 LatentSync 1.6 MLX

在 Apple Silicon Mac 上可选装 [lipsync-rs v0.1.3](https://github.com/tyrchen/lipsync-rs/releases/tag/v0.1.3)。本地程序和权重均放在引擎的 `engine/models/latentsync-mlx/` 目录，不随仓库分发。保留原有 MuseTalk 安装和默认选择。

1. 按本机芯片选用对应的发布包，核对发布包 SHA-256 和开发者签名。将 `lipsync` 可执行文件和配套的 `mlx.metallib` 放在同一目录。M5 NAX 版本可运行 `./lipsync doctor --require-nax` 检查 Metal。遵循 macOS 的应用安全提示。
2. 将 [LatentSync MLX 权重](https://huggingface.co/mlpupil/latentsync-1.6-mlx/tree/56f2aa6f00cccc0e4b016666a152c8f768b2342c) 中的 `latentsync_unet_mlx.safetensors` 和 [MuseTalk FP16](https://huggingface.co/mlx-community/MuseTalk-1.5-fp16/tree/ad54104a0129121fe2ea67471250c0656c985284) 中的 `vae.safetensors`、`whisper_encoder.safetensors` 放入该目录。后两项可复用本机已有文件。工作台生成时使用本地文件，缺失时提示未就绪，不自动切换云服务。
3. 进入「口播工坊 → 数字分身出镜栏 → 口型同步引擎」，选择「本地 LatentSync 1.6 MLX」。需要单人正脸动态底片，每段原始配音最长 60 秒。先用短段落试生成。缩短停顿和后期变速与 MuseTalk 共用，增强口型仅适用于 MuseTalk。

首次使用 `lipsync prepare` 按 8 帧一批预处理最长 60 秒的底片，并在项目内保存可复用的 `.latentsync-mlx.avatar`。换底片或删除底片时清理。30 秒底片的缓存约占 240 MiB，另加源视频大小。

渲染使用引擎自带的 Python MLX 低内存实现，使用上述原始 FP16 权重。在独立进程内按整段配音提取音频特征，按 12 帧窗口处理 512 像素人脸，正负条件分开求值，10 步 DPM-Solver++ 采样结束后释放 U-Net 再解码。使用同一份处理后的 WAV 直接合成 25 fps 全幅 H.264 视频。推理耗时较长，优先用于需要精看口型的段落。重新生成会替换对应段落的视频，请先另存需要对比的旧视频。

### 口播工坊使用 Colab 上的 LatentSync 1.6

默认使用本机 MuseTalk。在本机单用户模式下，也可以选择把动态底片和每段配音交给自己的 Colab GPU 对口型。无需 fal 密钥。Server 调用 [Google 官方 Colab CLI](https://github.com/googlecolab/google-colab-cli)，不开放公网端口，不挂载 Google Drive。托管多账号模式禁用此入口。

首次使用，请在运行 Server 的同一个系统用户下安装并授权 CLI。已安装且能查询余额时可跳过这一步。

```bash
uv tool install google-colab-cli==0.8.1
colab usage
```

在浏览器选择有计算单元的 Google 账号，按官方提示把授权码粘贴回本机终端。确保启动 Server 的环境也能找到 `colab`。每次需要新 GPU 时，在仓库根目录运行

```bash
cd server
npm run colab:start
```

命令检查余额，申请或复用专用会话 `ai-studio-latentsync`，在临时磁盘安装 Python 环境，下载并校验权重，完成 512 分辨率模型自检。默认申请 A100（自动启用 35 步无跳步采样与 30 秒单次长窗口，并在分块边界做平滑过渡）。若分配返回 503，请先用 `colab sessions` 确认未分配，再稍后重试，或在同一目录用 `npm run colab:start:l4`（即 `COLAB_GPU=L4 npm run colab:start`）改用 L4。两种 GPU 的消耗速率不同，可用 `colab usage` 查询。[LatentSync 1.6](https://github.com/bytedance/LatentSync#inference) 要求至少 18 GB 显存。

1. 打开「口播工坊 → 数字分身出镜栏 → 口型同步引擎」，选择「LatentSync 1.6（Google Colab）」。页面会自动检查安装依赖、下载权重和模型自检的进度。看到「Colab 已连接，LatentSync 1.6 可以生成」后即可使用。若终端已提示就绪，页面仍在等待，可点「刷新连接状态」，无需重复启动。
2. 准备正脸清晰的单人动态底片（推荐使用 1080p、嘴唇自然闭合微动的真人或图生视频底片，避免开口讲话原片与新配音口型打架）和分段配音。每段最多 60 秒，建议先试一小段。只有确认生成才会上传底片和选中段的 WAV。请仅使用有权处理的素材，[Colab 禁止制作深度伪造内容](https://research.google.com/colaboratory/faq.html)。配套 [InsightFace 预训练模型](https://pypi.org/project/insightface/0.7.3/) 限非商业研究用途，商用前请另行取得相应许可。
3. Server 下载无声视频，由本机引擎合入原配音并保留 WAV。批量默认跳过已有出镜视频，需要替换时勾选「重新生成已有出镜视频的段落」。切回 MuseTalk 后可用同一段配音重新生成。
4. **用完在 `server/` 执行 `npm run colab:stop`**，再用 `colab usage` 核对用量。切换模型或关闭网页不会释放 GPU。运行时被回收后临时文件和权重也会消失，下次可用同一启动命令重建。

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
