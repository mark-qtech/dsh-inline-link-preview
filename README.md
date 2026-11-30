# 行内链接预览

在 DeepSeek Harness 输入框中粘贴单条或多条链接，本机极速批量提取并在原位显示图标和标题（保留前后文字与换行）；复制或发送时仍是原网址。部分已识别的临时登录参数会被移除。

- **主流平台直连加速**：支持飞书 / Lark（云文档、知识库/空间、妙记、表格/多维表格、幻灯片、思维笔记、文件/文件夹、任务/清单及官方公开文档，企业私有资源需 `lark-cli` 登录及权限）、微信公众号、哔哩哔哩（`BV` / `av`、桌面与移动端）、GitHub、Hugging Face（模型 / 数据集 / Space）、npm、PyPI（精确版本页）、crates.io、RubyGems、arXiv（含 PDF 直链与 HTML 阅读页）、Wikipedia（多语言摘要接口）、Stack Overflow 及 Stack Exchange 全站问答、YouTube（含 Shorts / Live / Music）、Vimeo、Spotify、Reddit 帖子，以及常见可匿名访问的公开网页（如煎蛋、IT之家、少数派、掘金、博客园、Gitee、MDN 等）。
- **多行批量与极速轻量架构**：一次粘贴多行、多条或夹杂在段落中的链接（单次最多预览 30 条，同链接自动去重并并发渐进替换，命中客户端 `0ms` 缓存的条目同步上屏）；结合目标站 HTTP/2 连接池、`</head>` 早停截断、流式解压、HTTP/2 DoH 复用与轻量官方元数据接口，本机直连目标站点，不使用浏览器 Cookie，不经过第三方预览中转，也不附带正文。粘贴公开网页时目标站可能看到网络出口、路径和查询参数；遇登录墙、验证码或纯前端渲染时将保留可编辑网址。
- **智能备用公共 DNS（默认开启）**：仅当系统 DNS 返回 `198.18.0.0/15` 保留假 IP 且无 IPv6 时启用——HTTPS 并发择优查询阿里 DNS（`223.5.5.5`）与 Cloudflare（`1.1.1.1`），普通 HTTP 仅查询 Cloudflare，只发送域名（不含路径和参数）。可在下方设置随时一键关闭。

> 当前正式版本为 `0.5.0`，安装命令：`dsh plugin --profile desktop add dsh-inline-link-preview`（Web 端：`dsh plugin --profile web add dsh-inline-link-preview`）。

[完整使用与技术指南](https://github.com/mark-qtech/dsh-inline-link-preview/blob/main/docs/GUIDE.md) · [MIT 许可证](https://github.com/mark-qtech/dsh-inline-link-preview/blob/main/LICENSE)
