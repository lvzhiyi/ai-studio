# 外部 Agent 接入指南

外部 Agent 可负责**热点采集、赛道研判、数据复盘与内容决策**，通过以下 HTTP 接口将结果提交给 `ai-studio` 完成角色建档、定妆照、视频生成与成片输出。

可通过 `GET /api/channels/schema` 获取机器可读的契约描述。

---

## 1. 鉴权（Bearer Token）

当 `STUDIO_MANAGED=1`（或配置了 API Token）时，外部 Agent 携带 `Authorization` 请求头即可调用，无需浏览器 Cookie：

```http
Authorization: Bearer <token>
```

在 `server/.env` 或容器环境变量中配置：

- 单令牌：`STUDIO_API_TOKEN=<secret>`（默认绑定账号 `api`，可用 `STUDIO_API_USER` 改名）
- 多账号令牌：`STUDIO_API_TOKENS=alice:secret-a,bob:secret-b`

> 若传入无效的 Bearer Token，无论托管或本地模式都会返回 `401 Unauthorized`。

---

## 2. 幂等键（Idempotency-Key）

`POST /api/channels/bootstrap` 和 `POST /api/vlogs/:projectId/episodes` 支持幂等键（请求头 `Idempotency-Key` 或请求体字段 `idempotencyKey`，1–128 位字母/数字/`. _ : -`）：

- 相同作用域、相同请求体重试会直接返回首次结果，不重复建角或消耗模型额度。
- 相同幂等键用于不同请求体返回 `409 Conflict`。

---

## 3. 一键起号并后台自动出片（Autopilot）

外部 Agent 分析完热点提案后，调用 `POST /api/channels/bootstrap` 并设置 `autoProduce: true`：

```json
{
  "idempotencyKey": "run-20261204-orange-cat-01",
  "autoProduce": true,
  "webhookUrl": "https://agent.example.com/webhooks/ai-studio",
  "proposal": {
    "channelTitle": "橘座监工日记",
    "niche": "萌宠第一视角治愈日常",
    "trendSummary": "近期宠物低视角吐槽完播率高",
    "hookFormula": "前2秒大头特写+死鱼眼吐槽",
    "platforms": ["douyin", "tiktok", "instagram"],
    "language": "zh",
    "cadenceDays": 2,
    "subjectType": "animal",
    "character": {
      "name": "橘座",
      "look": "Chubby ginger tabby cat with white chest bib, forest-green collar",
      "background": "3岁半的胖橘猫，每天监督人类早起开饭。",
      "voice": "Dylan",
      "emotion": "慵懒带点嫌弃",
      "initialSettings": ["住在带阳光阳台的公寓里", "脖子上戴着绿色项圈"]
    },
    "scene": {
      "name": "清晨阳光阳台",
      "description": "Warm sunlit apartment living room and balcony window"
    },
    "firstEpisode": {
      "title": "今天早饭晚了三分钟",
      "story": "清晨醒来发现猫碗空了，在厨房端坐沉默盯了两脚兽三分钟才吃到早饭，吃完去阳台看小鸟。",
      "caption": "迟到三分钟也是严重失职。",
      "hashtags": ["萌宠日常", "橘猫日记"]
    }
  }
}
```

服务端会在后台自动执行：
`waiting_portrait`（等待主定妆照完成并自动同步到首期） → `rendering_shots`（逐段生成视频） → `exporting`（合成竖屏 MP4 并写入角色记忆） → `succeeded` / `failed`。

---

## 4. 已有频道周期自动更新一期

已有频道到期更新时，外部 Agent 结合表现数据写出新一期故事，直接调用：

```http
POST /api/vlogs/:projectId/episodes
Authorization: Bearer <token>
Idempotency-Key: ep-20261206-01
```

```json
{
  "topic": "阳台监工发现一只鸽子",
  "story": "今天上午一只白鸽停在阳台栏杆上，我趴在玻璃后面一动不动盯了十分钟……",
  "sceneId": "<可选32位场景ID>",
  "publishMeta": {
    "caption": "今天遇到硬茬了，隔着玻璃对峙十分钟。",
    "hashtags": ["橘猫日常", "萌宠Vlog"]
  },
  "autoProduce": true,
  "webhookUrl": "https://agent.example.com/webhooks/ai-studio"
}
```

对于已有草稿，也可随时调用 `POST /api/vlogs/:projectId/episodes/:episodeId/autopilot` 启动后台一条龙出片。

---

## 5. 查询进度、Webhook 与下载成片

- **轮询进度**：`GET /api/channels/autopilot/:taskId`
  - 返回 `phase`（`waiting_portrait` / `rendering_shots` / `exporting` / `succeeded` / `failed`）、`progress`、`downloadPath`、`publishMeta`、`error`。
- **Webhook 回调**（若配置了 `STUDIO_WEBHOOK_ALLOWLIST`，目标域名/前缀须在白名单中）：
  - 成功或失败时向 `webhookUrl` 发送 JSON：
    ```json
    {
      "event": "autopilot.succeeded",
      "taskId": "...",
      "projectId": "...",
      "episodeId": "...",
      "phase": "succeeded",
      "progress": { "doneShots": 6, "totalShots": 6 },
      "downloadPath": "/api/vlogs/.../episodes/.../video/download",
      "coverDownloadPath": "/api/vlogs/.../episodes/.../cover/download",
      "publishMeta": { "caption": "...", "hashtags": ["..."] },
      "timestamp": "..."
    }
    ```
- **下载竖屏 MP4**：`GET <downloadPath>`（携带相同 `Authorization: Bearer <token>`）。
- **下载竖屏封面 PNG**：`GET <coverDownloadPath>`（`1080×1920` 带标题和角标的竖屏封面）。

---

## 6. 成片后期包装与一鱼多吃（多语言派生）

- **修改单期包装配置**（支持安全区硬字幕 `universal` / `douyin` / `tiktok` / `instagram`、字幕样式 `pill` / `clean` / `bold_outline`、BGM `warm_lofi` / `light_acoustic` / `upbeat_pop` / `ambient_piano` / `none`、人声闪避与封面文字）：
  `PUT /api/vlogs/:projectId/episodes/:episodeId/packaging`
- **一鱼多吃派生其他语言版本**（复用已生成的视频片段，仅重配目标语种配音、硬字幕、安全区与封面）：
  `POST /api/vlogs/:projectId/episodes/:episodeId/variants`（传入 `{"language":"en"}` 或自带精翻 `topic`、`lines`、`publishMeta`、`packaging`）。
  - 通过 `GET /api/vlogs/:projectId/episodes/:episodeId/render` 的 `variants` 字段轮询状态；
  - 完成后下载：`GET /api/vlogs/:projectId/episodes/:episodeId/variants/:lang/video/download` 与 `GET /api/vlogs/:projectId/episodes/:episodeId/variants/:lang/cover/download`。
