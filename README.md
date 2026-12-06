<div align="center">

<img src="./assets/icon-180.png" width="88" height="88" alt="行内链接预览图标" />

# 行内链接预览 · Inline Link Preview

**在 DeepSeek Harness 里粘贴长网址，瞬间变成一眼能认出来的「平台图标 + 标题」芯片。**

**看标题识别资料，复制与发给 AI 的永远是干净原 URL——零网页正文塞入上下文，不浪费 1 个 Token。**

简体中文 | [English](./README.en.md)

当前版本：**`0.7.4`** · 兼容 DeepSeek Harness **`>=0.2.2-rc.5 <0.2.4-0`**（仅用于 **DeepSeek Harness** 桌面端 / Web 端，非官网网页扩展）

</div>

---

## 为什么需要它？3 秒看懂对比

给 AI 一次丢几篇飞书文档、GitHub PR、arXiv 论文或微信公众号链接时，满屏都是随机 ID，发送前还得一个个点开核对哪条是哪份资料。

| 使用痛点 | 安装前（原始长链接） | 安装后（行内链接预览） |
| --- | --- | --- |
| **输入辨识度** | `team.feishu.cn/docx/doxcn8fKpQ...` | 原地秒变 **「飞书图标 · Q4 核心架构评审纪要」** |
| **Token 开销** | 担心预览插件把几千字网页塞给 AI 烧 Token | **只改视觉展示**：发送和复制出的永远是干净原 URL，**0 网页正文注入** |
| **二次复用** | 同篇文档还想再提一次，切回浏览器重新找链接 | 输入框敲 **`@`** 秒出最近 50 条成功链接，**`0ms` 原位复插** |
| **已发消息** | 聊天记录里依然是一长串难看清的蓝字网址 | 已发气泡与待发队列同步变成标题芯片，**右键呼出原生复制 / 侧边栏打开** |

![粘贴即预览与原 URL 保留流程](./assets/inline-preview-flow.png)

---

## 10 秒快速安装

在 **DeepSeek Harness 插件市场**（发现页）搜索 **`行内链接预览`** 或 **`dsh-inline-link-preview`** 一键安装；或使用命令行按你的使用端安装：

- **桌面端（Desktop Profile）**：
  ```sh
  dsh plugin --profile desktop add dsh-inline-link-preview
  ```
- **Web 端（Web Profile）**：
  ```sh
  dsh plugin --profile web add dsh-inline-link-preview
  ```
- **从 GitHub Release 离线包安装**（前往 [GitHub Releases](https://github.com/mark-qtech/dsh-inline-link-preview/releases) 下载 `.tgz` 后运行）：
  ```sh
  dsh plugin --profile desktop add "$PWD/dsh-inline-link-preview-0.7.4.tgz"
  ```

> **提示**：安装或更新完成后，重启一次 DSH（或刷新窗口：`macOS ⌘R` / `Windows Ctrl+R`），在任意输入框贴入一条链接即可立刻体验；如曾试用早期本地包 `@local/dsh-feishu-link-preview`，请先停用旧包以免冲突。

---

## 核心功能亮点

1. **贴进来即刻流式变标题，多行批量不卡顿**
   支持单条链接、正文夹杂链接与多行链接清单（单次最多自动预览前 30 条去重有效链接）。底层通过单路 NDJSON 流式分块渐进上屏，响应快的站点先一步替换，并对同一编辑状态合批刷新与单次光标复位；**继续打字、移动光标或切换会话立即停手**，绝不覆盖正在撰写的草稿，也智能跳过代码块与 `[标题](网址)` Markdown 链接。
2. **已发送消息气泡 & 待发队列全链路统一体验**
   消息发出去之后与待发队列里保持与助手回复一致的蓝色图标标题与虚线下划线样式；悬停显示完整标题与网址提示，**左键按偏好在侧边栏内置浏览器或外部浏览器打开**，**右键呼出原生「在侧边栏打开 / 外部浏览器打开 / 复制链接地址」菜单**，同时保留原生划词复制。历史消息默认**仅读本地内存缓存（零额外请求）**，亦可按需在设置页开启视口滚动懒加载。
3. **敲 `@` `0ms` 秒选最近用过的链接**
   写下一条提问时想再引用刚才贴过的文档、PR 或论文？直接在输入框敲 `@`：裸敲默认置顶最近 3 条链接，继续输入关键词或 `@link` / `@http` 即刻模糊筛选，选中后 **`0ms` 原位复插**，不再占用内置 `@file` 优先级（`order: 50`，可在进阶设置关闭）。
4. **飞快且不依赖代理也能通的网络引擎 + 设置自检台**
   - **极速抓头**：支持 `gzip / deflate / br` 流式解压、`</head>` 检测到标题即早停截断、GBK 老站自动扩窗解码、`HTTP/2` ALPN 握手复用与 `RFC 8305` `250ms` Happy Eyeballs 双栈竞速。
   - **免踩网络坑**：默认自带防 `198.18.0.0/15` 假 IP 备用公共 DoH DNS；如使用 Clash / Surge 等工具，可在设置一键开启**本机回环 HTTP 代理**（自动探测 macOS / Windows 系统代理或自定义 `http://127.0.0.1:7890`）。
   - **一眼自检排障**：插件设置页内置 **`lark-cli` / `gh` CLI 登录状态检测**、**一键清空缓存**与**单条链接实测台**。

![已发消息原生右键菜单、@ 最近链接与设置测试台](./assets/conversation-and-at.png)

---

## 三大高频使用场景

- **飞书团队文档协作**：把项目方案、需求评审、会议妙记和故障排查表格一起丢给 AI，标题一眼分清「谁是什么文档」，不贴正文也不漏看。
- **研发多 PR / Issue 排查**：一次贴入多个 GitHub Issue / PR、npm / PyPI / crates.io 依赖包和 Stack Overflow 讨论，响应快的链接流式先出标题，继续输入 `@` 秒回溯刚才看过的问题单。
- **论文精读与技术调研**：直接粘贴 `arXiv /pdf/...`、`OpenReview` 论文或 `ModelScope` / `Hugging Face` 模型页，瞬间还原论文真名与模型标识，拒绝满屏编号盲猜。

---

## 支持哪些网站？（18+ 专属平台图标 + 任意公开网页）

| 分类 | 支持范围与方式 |
| --- | --- |
| **飞书 / Lark 全系资源** | 云文档（`docx` / `doc`）、知识库与空间主页（`wiki`）、妙记（`minutes`）、表格 / 多维表格（`sheets` / `base`）、幻灯片、思维笔记、文件 / 文件夹与任务清单；官方公开页直接提取，**企业私有文档需本机已登录且具备只读权限的 `lark-cli`**（绝不把企业链接送到公网抓包）。 |
| **代码、AI 模型与开发包** | **GitHub**（仓库 / Issue / PR / Gist，可在设置按需开启本机 `gh` CLI 读取私有项目标题）、**ModelScope 魔搭**、**Hugging Face**（模型 / Datasets / Spaces）、**npm**、**PyPI**（含精确版本）、**crates.io**、**RubyGems**、**Stack Overflow / Stack Exchange** 全站。 |
| **公众号、视频、论文与社区** | **微信公众号文章**、**哔哩哔哩**（`BV` / `av` 与 `b23.tv` 短链）、**YouTube**（Shorts / Live / Music / `youtu.be`）、**Vimeo**、**Spotify**、**arXiv**（直接贴 `/pdf/` 也会自动映射到摘要页还原论文标题，绝不下载数 MB PDF）、**OpenReview**、**Wikipedia**、**Reddit**。 |
| **国内外任意公开网页** | 掘金、少数派、IT之家、煎蛋、博客园、OSCHINA、Gitee、CSDN、MDN、Hacker News 等一切公开 HTTP/HTTPS 网页，智能清理冗余的「- 掘金」等站点后缀。 |

![支持平台与隐私边界总览](./assets/supported-sources.png)

---

## 隐私与安全的三条底线

- **本机直连，零第三方预览服务器**：所有标题请求均在你自己的主机完成，从不上传到任何第三方中转或云端无头浏览器。
- **不读浏览器 Cookie，严防内网探测**：抓包不携带任何浏览器登录态与 Cookie；自动拦截 `127.0.0.1`、局域网/内网域名、直接 IP、非标端口及含密码/Token 特征的链接，支持在进阶设置按域名黑名单屏蔽。
- **只改视觉展示，绝不塞入正文**：发给模型和复制得到的永远是你粘贴的原始网址（已安全剥离 `utm_*`、`spm_id_from` 等常见分享追踪尾巴）；遇登录墙、验证码或超时失败时自动保留可编辑原链，绝不阻断发送。

---

## 常见问题速查

<details>
<summary><strong>1. 会把网页全文塞给 DeepSeek、多耗费大量 Token 吗？</strong></summary>

不会。插件只在前端界面里用「图标 + 标题」展示这条链接；一旦发送或复制，提交给模型与剪贴板的依然是原本的 URL（附带清理 `utm_*` / `spm_id_from` 等追踪参数），不会额外注入网页正文。

</details>

<details>
<summary><strong>2. 为什么我的企业飞书 / 私有 GitHub 链接有时仍显示原网址？</strong></summary>

为了安全，企业租户飞书文档（如 `*.feishu.cn/docx/...`）只通过你本机已登录的 **`lark-cli`** 查询，私有 GitHub 需在插件设置开启 **「使用 `gh` CLI 查询私有 GitHub 链接」**。你可以在插件设置页一键点击检测 `lark-cli` 与 `gh` 的登录和权限状态，并用底部的「测试链接」直接查看返回详情。

</details>

<details>
<summary><strong>3. 海外网站（如 YouTube / arXiv / OpenReview）抓不到标题怎么办？</strong></summary>

若你本机启用了 Clash / Surge / v2ray 等代理，前往插件设置打开 **「启用本机回环 HTTP 代理」** 即可（留空会自动探测系统代理或 `HTTPS_PROXY` 环境变量，也可手动填写 `http://127.0.0.1:7890`）。

</details>

---

[完整使用与技术原理指南](./docs/GUIDE.md) · [发布与验证清单](./RELEASING.md) · [MIT 许可证](./LICENSE) · 非 DeepSeek、飞书、GitHub 或微信的官方插件
