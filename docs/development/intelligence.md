# 本机模型与情报中心

## 文字模型

在 [模型管理](http://127.0.0.1:8780/#/models) 点 Continue with ChatGPT，在浏览器授权后点「更新账号状态」，选择账号的套餐模型，再将「文字 → 当前模型」切换到该账号。登录不会自动选中。测试连接会发送一条简短推理请求，可能消耗套餐或 API 额度。退出清除本机令牌并尝试撤销远端授权，保留注册标识用于重新登录。仅本机单实例使用，浏览器和服务需在同一台电脑。多实例不能共享同一套凭据目录。

- [OpenAI 官方授权流程](https://developers.openai.com/siwc/token-sharing-open-source/sign-in)使用本机短时回调、PKCE 和签名校验。授权页面五分钟内有效。刷新失败时退出再登录。模型目录取自账号，[推理](https://developers.openai.com/siwc/token-sharing-open-source/models-and-inference)使用 Responses 流，超限不会转付费 Key。当前不在 API 费用表估算订阅用量，请在 ChatGPT 查看。
- [Google AI 试点](https://ai.google.dev/gemini-api/docs/google-ai-plan-in-other-apps)仅开放给指定编程代理。本站使用[独立 Gemini API](https://ai.google.dev/gemini-api/docs/openai)，在「添加远端模型 → 文字」选 Google Gemini，核实模型和计费后填写对应 Key。[云抵扣与 API 计费说明](https://ai.google.dev/gemini-api/docs/google-ai-plans)。

## 从研究到复盘

1. 打开[情报中心](http://127.0.0.1:8780/#/intelligence)，输入公开主题。默认 Google 新闻和 Hacker News。按需切换时间与深度。账号参数会发往所有选中来源，按单一平台跟踪时建议仅勾选该平台。
2. YouTube 使用 UC 开头的频道 ID，按近期公开视频标题过滤。Bluesky 与 Hacker News 使用用户名。Google 新闻及其站点限定检索仅覆盖已收录内容，媒体名和关键词不能证明账号身份。新闻 RSS 不是稳定的全站检索服务。失败与空结果分开显示。
3. 查看原文后收藏。跨平台共现词仅表示标题或正文中同时出现，需人工核实事件。报告按网址和同平台标题去重。历史保留最近 30 次。同条件再次检索时，只有前后都成功的来源参与变化比较。新发现不代表首次发布。
4. 保存监控后手动运行，可暂停、恢复或移除。没有后台自动调度。需要定时执行时，另行明确频率并在 OpenBot 创建例程。通过同账号 GET /api/intelligence 查看 tasks，仅向 POST /api/intelligence 提交 JSON `{"action":"run","id":"监控ID"}` 即可执行一次。勿将内部凭证提供给第三方。
5. 在选题库转入 Vlog 或批量生产，仅填草稿。「热点起号」页面已下线，旧链接跳转到情报中心，外部 Agent 接口保留。请核对公开内容和使用权限，再决定是否提交。
6. 在作品复盘录入或粘贴表格。六列依次为主题、平台、发布日期（YYYY-MM-DD）、作品网址、播放量、点赞数，用制表符分隔，不带表头。同网址覆盖更新。选题库按完全相同主题的总点赞数除以总播放量排序，零播放和没有反馈的主题排后。不同平台统计口径可能不同，结果仅供选题参考。
