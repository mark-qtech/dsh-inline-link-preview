# 行内链接预览：详细使用指南

> 当前正式版本为 `0.7.4`（支持 NDJSON 流式批量预览与编辑帧合批、已发送消息与队列原生芯片与右键菜单、`@` 近期链接 `0ms` 复用、ModelScope / OpenReview / `b23.tv` / 可选 `gh` CLI 私有 GitHub、`250ms` Happy Eyeballs 双栈竞速、可选本机回环代理与设置页诊断测试台）。

在 **DeepSeek Harness** 聊天输入框中粘贴单条或多条链接（支持多行列表或含文字段落中的链接），或输入 `@` 复用近期预览链接后，插件会在本机快速获取标题，并在输入框、已发送消息气泡与发送队列中原位显示为「平台图标 + 干净标题」；复制或发送时保留原网址，而不是标题或网页正文。飞书/微信临时登录参数及常见分享追踪参数会被安全移除（保留普通参数与段落锚点）。

> **说明**：本插件（npm 包：`dsh-inline-link-preview`）仅用于 **DeepSeek Harness**，不是 DeepSeek 官网网页聊天页面的插件。声明兼容的 DeepSeek Harness 版本范围为 `>=0.2.2-rc.5 <0.2.4-0`，不承诺兼容其他版本。

![行内链接预览功能效果示意](../assets/inline-preview-flow.png)

## 效果示例

无需先发送消息，在聊天输入框中直接粘贴一条链接、一段含链接的文字，或一次粘贴多行多条链接列表即可（粘贴逻辑会自动跳过围栏代码块 ```` ``` ```` / `~~~`、行内代码 `` `...` `` 与 Markdown 命名链接 `[标签](网址)`，仅识别裸网址与 `<https://...>` 自动链接）：

- **粘贴**：`https://example.com/`
- **输入框显示**：`📄 Example Domain`
- **复制或发送**：仍为 `https://example.com/`（不会替换成纯标题，也不会自动附带网页或文档正文）

嵌入句子中时，例如先输入 `请看  再写摘要`，把光标放到两个空格之间再单独粘贴 `https://example.com/`：

- **输入框显示**：`请看 📄 Example Domain 再写摘要`
- **复制或发送**：`请看 https://example.com/ 再写摘要`

已发送的用户消息与发送队列中也会渲染为「平台 SVG 图标 + 标题」行内链接，保持与助手回复一致的链接蓝色、悬停虚线下划线与原生 `title` 提示（点击按设置打开侧边栏内置浏览器或外部浏览器，右键可呼出原生「在侧边栏打开 / 外部浏览器打开 / 复制链接地址」菜单；同时完整遵循原生文本选区与右上角整条复制）。默认情况下历史消息仅复用客户端内存缓存，零额外网络请求；若需让未缓存的历史链接滚动进入视口时自动补全，可在设置页开启「历史消息与队列按需懒加载标题」（低并发 ≤ 3）。

在输入框输入 `@` 还可唤出「最近链接」复用分组（`order: 50`，排在内置 `@file` / `@session` 之后）：裸敲 `@` 常驻推荐最近成功预览过的 3 条链接，输入关键词或 `@link`/`@http` 可模糊筛选并 `0ms` 原位复插（进阶设置可关闭）。

点击行内标题可按链接打开偏好访问保留的网址；如果标题读取失败、超时或遇到登录验证，网址会保留在输入框里，照常作为普通链接发送。批量粘贴时输入框右上/上方会显示轻量实时进度条，若部分失败提供一键「重试失败链接」按钮。

![已发消息原生右键菜单、@ 最近链接与设置测试台](../assets/conversation-and-at.png)

## 支持哪些链接？

| 链接类型 | 支持范围、接口策略与前置条件 |
| --- | --- |
| **飞书 / Lark 全系资源与官网文档** | 支持 `feishu.cn`、`larksuite.com`、`larkoffice.com` 及其子域的 HTTPS 云文档与云盘（`/docx/…`、`/doc/…`、`/docs/…`、`/sheets/…`、`/base/…`、`/bitable/…`、`/app/…`、`/slides/…`、`/mindnotes/…`、`/file/…`、`/drive/file/…`、`/drive/folder/…`）、知识库节点与空间主页（`/wiki/…`、`/wiki/space/…`）、飞书妙记（`/minutes/…`）及任务/清单应用链接（`/client/todo/task?guid=…`、`/client/todo/tasklist?guid=…`），需本机 `lark-cli` 已登录且具备只读权限；`www.feishu.cn`、`open.feishu.cn`、`www.larksuite.com` 等官方公开页面走公网标题提取，企业私有租户子域非上述受支持路径不走公网抓包。 |
| **微信公众号文章** | 支持 `mp.weixin.qq.com/s/…` 或 `/s?__biz=…&mid=…` 等文章分享链接。遇到微信验证或文章失效时保留网址；已识别的部分临时登录参数会被移除。 |
| **哔哩哔哩视频** | 支持 `bilibili.com`、`www.bilibili.com`、`m.bilibili.com` 下的 `/video/BV…` 与 `/video/av…` 视频链接，以及 `b23.tv` 短链受限单跳解析至 B 站视频页，走官方公开元数据接口核验视频标识；不读取登录态。 |
| **YouTube / Vimeo 视频** | 支持 `youtube.com`（`watch`、`shorts`、`live`）、`m.youtube.com`、`music.youtube.com`、`youtu.be` 以及 `vimeo.com` 公开单视频，优先查询官方 `oEmbed` 接口并核验身份。 |
| **GitHub 与代码/AI 社区** | 支持 **GitHub**（仓库、Issue、PR、Gist 等公开页；开启设置后对公开抓包失败的仓库/Issue/PR 可可选回落本机 `gh CLI` 只读 API 查私有标题）、**ModelScope**（`/models/<owner>/<name>` 走官方匿名 JSON）、**OpenReview**（`/forum?id=…`、`/pdf?id=…` 走 `api2.openreview.net` 公开 JSON）与 **Hugging Face**（`<owner>/<repo>` 模型、`datasets/…`、`spaces/…` 走官方轻量 Hub API）。 |
| **开发者包管理与问答** | 支持 **npm**（`/package/…` 走官方 registry）、**crates.io**（`/crates/…` 走精简官方 JSON API）、**RubyGems**（`/gems/…` 走官方 JSON API）、**PyPI**（`/project/<name>/<version>` 走版本 JSON API，包主页走压缩 HTML）、**Stack Overflow / Server Fault / Super User / Ask Ubuntu 及 `*.stackexchange.com` 全站**（`/questions/<id>` 走 Stack Exchange 公开 API，支持含百分号编码中文 slug）。 |
| **学术、百科与海外社区** | 支持 **arXiv**（`/abs/…` 直接解析静态摘要页；`/pdf/…` 与 `/html/…` 自动映射至对应 `/abs/…` 获取论文标题，绝不下载数 MB 二进制 PDF）、**Wikipedia**（各语言站点 `/wiki/…` 优先走官方 REST Summary API）、**Spotify**（单曲/专辑/歌单/播客走官方 `oEmbed`）、**Reddit**（`/r/<sub>/comments/<id>` 帖子走官方 `oEmbed`，支持编码路径）。 |
| **国内外普通公开网页** | 任意使用域名的公开 HTTP(S) 页面均可尝试提取静态标题（`<title>`、`og:title`、`twitter:title` 等），支持 GBK/GB18030 老旧中文站自动扩窗解码并安全剥离冗余站点后缀，例如 **煎蛋**、**IT之家**、**少数派**、**掘金**、**博客园**、**OSCHINA**、**Gitee**、**CSDN**、**MDN**、**Hacker News** 等。 |

![支持的链接与请求边界示意](../assets/supported-sources.png)

## 贴入网址自动预览的技术原理与性能设计

很多人会好奇「把任意网址贴进来就自动预览」是如何做到的。插件采用**零无头浏览器、零第三方云端中转**的多层本机极速架构：

1. **客户端 `0ms` 瞬时命中、`@` 近期复用与帧合批刷新**：同一工作区会话内保留本机内存缓存（公开链接 10 分钟 / 飞书文档 60 秒，最多 200 条）与最近 50 条成功链接 LRU；批量粘贴通过单一 `POST /feishu-link-preview/batch` NDJSON 流逐条实时上屏（绕过浏览器 HTTP/1.1 同源 6 连接队头阻塞），并以 `requestAnimationFrame` 同帧合批替换与单次光标复位消除输入框抽动。
2. **第一层（通用静态元数据极速提取 + `</head>` 即时截断）**：现代绝大多数新闻、博客、论坛、技术文档和社交分享链接，都会在 HTML 最前面的 `<head>` 中提供 `<title>` 或 Open Graph（`og:title`）/ Twitter 卡片元数据。插件启用 `gzip, deflate, br` 流式解压，`<meta charset>` 嗅探支持 1024B 优先、未命中自动扩至 4096B（兼容 GBK 页面），检测到标题标签与 `</head>` 闭合后立即截断并关闭底层流（若 `<head>` 内尚无标题证据则读满 32 KiB 再截断，非闭合场景上限 128 KiB；微信公众号文章保留完整 128 KiB 前缀以兼容正文 `<h2 id="activity-name">`），避免下载整页资源或启动 Chromium。
3. **第二层（主流平台官方轻量只读适配器）**：针对网页 HTML 体积巨大、前端动态渲染、存在复杂正文标记，或需要从 PDF 链接还原论文标题的平台（如 npm、PyPI、crates.io、RubyGems、Hugging Face、ModelScope、OpenReview、arXiv、Wikipedia、Stack Exchange、YouTube、B站 / `b23.tv`、Vimeo、Spotify、Reddit），优先请求公开官方只读 JSON/摘要端点，并用纯函数核验返回体中的真实身份字段，同源分享变体直接共享缓存。
4. **目标站 HTTP/2 连接池、Happy Eyeballs 双栈竞速与可选本机代理**：
   - 多 IP 回退按 RFC 8305 Happy Eyeballs 以 `[v4[0], v6[0]]` 交错顺序在 `250ms` 后自动拉起第二路竞速，单 IP 最长等待 `2.0s` 超时，避免个别黑洞 IP 拖垮总耗时；同一 `{IP, 域名}` 目标对并发请求合并共享同一次 **TLS ALPN（`h2` / `http/1.1`）握手**并维护有界 LRU 连接池（最多 32 个空闲 `unref` 会话、空闲 45 秒清理），同时保留 10 秒短效初始跳系统 DNS 缓存。
   - 在返回 `198.18.0.0/15` 保留假 IP 的网络环境中，默认开启的**智能备用 DNS**会对 **HTTPS** 链接并发竞速查询**阿里 DNS（`223.5.5.5`）**与 **Cloudflare（`1.1.1.1`）**，对纯 **HTTP** 仅查 Cloudflare，并复用 HTTP/2 DoH 连接池与短效初始跳缓存。
   - 如本机启用了 Clash、Surge、v2ray 等本地代理且直连受限，可在设置页显式开启「启用本机回环 HTTP 代理」：优先读取下方自定义本机代理地址（如 `http://127.0.0.1:7890`），留空时自动读取环境变量 `HTTPS_PROXY` / `HTTP_PROXY` 或探测 macOS（`scutil --proxy`）/ Windows 系统代理中的回环端口。仅允许 `127.0.0.1` / `localhost` / `[::1]` 且无内嵌账密，同时强制公网域名校验与严格 TLS 证书验证（支持 `NO_PROXY`）。

**哪些网页仍无法自动预览（设计边界）？**
凡是需要**账号登录态**（未启用 `gh` CLI 时的 GitHub 私有仓库除外）、触发**反爬验证码 / Cloudflare JS Challenge**、**纯客户端 JS 才注入标题且无静态 `<title>`/`og:title`** 的页面，以及**内网/本机/带凭证特征**或用户配置的忽略域名 URL，插件都会本着「不偷用浏览器 Cookie、不绕过验证码、不降级安全校验」的原则安全跳过并保留可编辑网址。

## 安装与使用

包名 `dsh-inline-link-preview`，声明兼容范围为 **DSH `>=0.2.2-rc.5 <0.2.4-0`**，开发和打包使用 Node.js 22/24。当前正式版本为 `0.7.4`。若正使用本地旧包 `@local/dsh-feishu-link-preview`，请先备份未发的草稿，再停用旧包，**不要同时启用两个版本**。

- **从 npm 安装正式版本**（以桌面版 profile 为例）：

  ```sh
  dsh plugin --profile desktop add dsh-inline-link-preview
  ```

- **从离线压缩包试装**：可先在独立 DSH profile 试装。在压缩包所在目录运行：

  ```sh
  dsh plugin --profile link-preview-test add "$PWD/dsh-inline-link-preview-0.7.4.tgz"
  ```

打开对应 profile，确认插件「行内链接预览」已启用，刷新窗口（macOS：`⌘R`）。试试 `https://example.com/` 或任意支持的公开网页，等标题出现前先不要移动光标；也可以打开插件设置页查看 `lark-cli` / `gh` CLI / 本机代理诊断状态，并用测试台验证单条链接解析结果。

## 为什么有时还是显示原网址？（主要限制）

- **单次批量上限 30 条**：支持一次粘贴多行、多条或夹杂在段落中的链接（同次最多自动预览前 30 条去重后的有效链接，超出部分、代码块/Markdown 语法内的链接及不安全/忽略域名链接原样保留网址）。
- **不覆盖后续编辑**：标题返回前如果继续打字、移动光标、改变选区、发送或切换会话，插件不会用迟到的结果覆盖草稿。批量部分失败时可使用浮出的「重试失败链接」按钮或重新粘贴。
- **受目标页面与权限限制**：遇登录页、验证码、网络超时、非 HTML 或仅靠 JavaScript 才渲染标题的页面，可能无法获取标题，此时网址照常可发。飞书文档可在插件设置页点击「检测运行状态」核对 `lark-cli` 登录态，稍后再试（失败结果短缓存 15 秒）。

## 粘贴时会访问哪里？（网络与隐私说明）

- **访问发生在粘贴时，不是发送时**：公开网页由运行 DeepSeek Harness 的主机直接请求目标站点，**不使用**浏览器 Cookie 或 Referer，**不经过**第三方预览服务，也不执行目标页面脚本。历史消息默认**零网络请求**，仅读取本地已有缓存；只有显式开启历史消息按需懒加载后，视口内的未缓存链接才会按并发 `≤3` 拉取。官方适配器接口仅传核验后的最小标识（如包名、视频 ID、题号、论文 ID），不转发原链接中的无关查询参数和片段。
- **智能备用公共 DNS（默认开启）与可选本机回环代理（默认关闭）**：备用 DNS 仅在系统返回 `198.18.0.0/15` 且无 IPv6 时发送域名给 `223.5.5.5` / `1.1.1.1`。本机代理默认关闭，开启后仅接受 `http://127.0.0.1` / `localhost` / `[::1]`（支持自定义本机地址、环境变量或 macOS / Windows 系统代理回环端口自动探测），拒绝非本机或带凭据的代理配置，所有公网域名约束与 TLS 证书校验仍然生效。
- **不会自动访问的地址**：本机 / 内网地址、直接写 IP 的地址、非标准端口、用户进阶设置中的忽略域名，以及含已知凭证或操作特征的链接，不会自动请求。HTTPS 页面不会降级跳转到 HTTP。
- **飞书、GitHub CLI 与微信查询**：飞书受支持私有资源按路径精确路由到 `lark-cli` 对应只读命令获取标题（自动探测或读取自定义路径，并发上限 2，`wiki spaces get` 按界面语言动态传递 `--lang`）；企业租户未支持路径绝不回退公网抓包。可选开启「使用 `gh` CLI 查询私有 GitHub 链接」后，仅对静态抓取无结果的仓库/Issue/PR 调用本机 `gh api ... --method GET`（并发上限 2）。微信查询只传文章标识。部分临时登录参数与已知分享追踪参数会在可复制/发送的引用中移除，但**不保证清除所有自定义敏感参数**。
- **只返回标题，不附带正文**：标题查询只返回标题，不附带网页或文档正文；内存缓存成功 10 分钟、失败 15 秒，设置页可随时一键清空服务端与客户端缓存。

## 开发与许可

```sh
npm run build
npm test
```

先运行 `npm install` 安装声明的依赖。构建会从[粘贴逻辑](../composer.js)、[已发送消息芯片](../user-text.js)、[近期链接存储](../recent-links.js)、[链接识别规则](../link-policy.js)和[设置组件](../config-ui.js)生成客户端入口；测试会检查入口与源码一致，并离线验证 SSRF 边界、本机回环代理隧道、DoH、流式解压与编码探测、各平台适配器、粘贴/用户消息行为、请求取消、诊断鉴权和分层设置状态机。

[MIT 许可证](../LICENSE) · 非 DeepSeek、飞书、GitHub 或微信的官方插件。
