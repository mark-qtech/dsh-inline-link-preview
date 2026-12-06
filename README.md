# 行内链接预览

在 DeepSeek Harness 输入框中粘贴单条或多条链接，或输入 `@` 复用近期预览链接，本机极速批量提取并在原位、已发送消息与队列中显示平台图标和干净标题；复制或发送时仍是原网址。内置代码块 / Markdown 链接跳过、站点后缀清洗与追踪参数清理。

- **主流平台直连加速**：支持飞书 / Lark（云文档、知识库/空间、妙记、表格/多维表格、幻灯片、思维笔记、文件/文件夹、任务/清单及官方公开文档，企业私有资源需 `lark-cli` 登录及权限）、微信公众号、哔哩哔哩（`BV` / `av`、桌面与移动端，以及 `b23.tv` 受限单跳短链）、GitHub（公开直连 + 可选 `gh` CLI 私有页兜底）、ModelScope（模型页官方 JSON）、OpenReview（论文论坛与 PDF）、Hugging Face（模型 / 数据集 / Space）、npm、PyPI（精确版本页）、crates.io、RubyGems、arXiv（含 PDF 直链与 HTML 阅读页）、Wikipedia（多语言摘要接口）、Stack Overflow 及 Stack Exchange 全站问答、YouTube（含 Shorts / Live / Music）、Vimeo、Spotify、Reddit 帖子，以及常见可匿名访问的公开网页（如煎蛋、IT之家、少数派、掘金、博客园、Gitee、MDN 等）。
- **消息气泡 & 队列渲染 + `@` 0ms 复插**：已发送消息与队列采用 DSH 原生 `UserText` + `HoverCard` 渲染平台 SVG 图标芯片（默认仅消费客户端缓存，零额外请求；可开启视口懒加载 `≤3` 并发）；输入 `@` 常驻推荐最近 3 条链接（输入关键词或 `@link`/`@http` 模糊筛选），一键 0ms 原位复插。
- **极速容灾链路 + 分层配置与诊断**：结合单 IP 2.8s 快速切 IP 容灾、GBK/UTF-8 扩窗嗅探、HTTP/2 连接池与智能备用公共 DNS（默认开启）、可选本机回环 HTTP `CONNECT` 代理（`proxyMode: 'env'`，严格限制 `127.0.0.1` / `localhost` / `[::1]`）与设置页 CLI/代理状态诊断、一键清缓存和单条测试台；保持零无头浏览器、零第三方中转、严格 SSRF 防护与不自动附带正文。

> 当前正式版本为 `0.7.0`（兼容 DSH `>=0.2.2-rc.5 <0.2.4-0`），安装命令：`dsh plugin --profile desktop add dsh-inline-link-preview`（Web 端：`dsh plugin --profile web add dsh-inline-link-preview`）。

[完整使用与技术指南](https://github.com/mark-qtech/dsh-inline-link-preview/blob/main/docs/GUIDE.md) · [MIT 许可证](https://github.com/mark-qtech/dsh-inline-link-preview/blob/main/LICENSE)
