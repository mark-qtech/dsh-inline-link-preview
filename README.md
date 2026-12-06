# 行内链接预览（Inline Link Preview）

**贴进聊天框的长串网址，自动变成一眼能认出来的「平台图标 + 标题」**——粘贴瞬间完成，**复制出来、发给 AI 的仍然是原网址**，绝不乱抓网页全文塞进上下文消耗 Token。

> 当前版本：**`0.7.3`** · 兼容 DeepSeek Harness `>=0.2.2-rc.5 <0.2.4-0`（仅用于 **DeepSeek Harness** 桌面端/Web 端，不是官网浏览器插件）

![粘贴即预览效果示意](./assets/inline-preview-flow.png)

## 一看就懂的 4 个核心体验

1. **贴进来就变标题，支持多行一次批量处理**
   无论单条链接、文字夹杂链接还是多行列表（单次最多 30 条去重链接），粘贴瞬间自动原地换成「平台 SVG 图标 + 干净标题」。打字、移走光标或切换会话会立刻停手，绝不覆盖正在编辑的草稿；代码块和 `[标题](链接)` 语法也会智能跳过。
2. **发出去的消息气泡 & 队列一样清晰**
   已发送消息和发送队列里的链接同样渲染为「平台图标 + 干净标题」，保持与模型回复一致的原生虚线下划线样式；鼠标悬停可看完整标题与原网址提示，**点击按系统设置（侧边栏 / 外部浏览器）打开**，**右键可呼出原生「在侧边栏打开 / 外部浏览器打开 / 复制链接地址」菜单**，同时保留原生划词复制。默认仅用本地缓存（零额外请求），需要时可在设置里开启滚动视口懒加载。
3. **敲 `@` 秒选最近用过的链接（0ms 复用）**
   想再提一次刚才贴过的飞书文档或 GitHub 仓库？直接在输入框敲 `@`：裸敲 `@` 默认常驻显示最近 3 条链接，继续输入关键词（或 `@link`）即可模糊筛选，选中后 `0ms` 原位插入。
4. **开箱即用，自带网络加速与诊断测试台**
   - 默认开启**智能备用公共 DNS**（仅当遇到 `198.18.0.0/15` 假 IP 时自动兜底），国内与海外访问都能快速出标题。
   - 如使用 Clash / Surge 等代理，可在设置页打开**本机回环 HTTP 代理**：自动探测 macOS / Windows 系统代理回环端口与 `HTTPS_PROXY` 环境变量，也支持手动填入如 `http://127.0.0.1:7890`（仅限本机回环地址，安全隔离内网）。
   - 设置页内置 **`lark-cli` / `gh` CLI 状态检测**、**一键清缓存**与**单条测试框**，有问题一眼排查。

![已发消息原生右键菜单、@ 最近链接与设置测试台](./assets/conversation-and-at.png)

## 支持哪些网站？

| 分类 | 支持平台与前置条件 |
| --- | --- |
| **飞书 / Lark 全系文档** | 云文档（`docx` / `doc`）、知识库与空间主页（`wiki`）、妙记（`minutes`）、表格 / 多维表格（`sheets` / `base`）、幻灯片、思维笔记、文件/文件夹及任务清单；官方公开页直接读取，企业私有资源需本机已登录且有权限的 `lark-cli`。 |
| **代码、AI 模型与开发包** | **GitHub**（仓库 / Issue / PR / Gist，可在设置开启本机 `gh` CLI 查询私有项目）、**ModelScope 魔搭**、**Hugging Face**、**npm**、**PyPI**（含精确版本）、**crates.io**、**RubyGems**、**Stack Overflow / Stack Exchange** 全站。 |
| **公众号、视频、论文与社区** | **微信公众号文章**、**哔哩哔哩**（`BV` / `av` 及 `b23.tv` 短链）、**YouTube**（Shorts / Live / Music）、**Vimeo**、**Spotify**、**arXiv**（直接贴 `/pdf/` 也会还原论文标题，绝不下载几 MB PDF）、**OpenReview**、**Wikipedia**、**Reddit**。 |
| **国内外普通公开网页** | 掘金、少数派、IT之家、煎蛋、博客园、OSCHINA、Gitee、CSDN、MDN、Hacker News 等一切公开网页；自动兼容 GBK 老站编码，并智能去掉冗余的「- 掘金」等站点后缀。 |

![支持平台与安全边界总览](./assets/supported-sources.png)

## 一键安装

- **桌面端 Profile**：
  ```sh
  dsh plugin --profile desktop add dsh-inline-link-preview
  ```
- **Web 端 Profile**：
  ```sh
  dsh plugin --profile web add dsh-inline-link-preview
  ```
- **离线压缩包试装**（可从 [GitHub Releases](https://github.com/mark-qtech/dsh-inline-link-preview/releases) 下载 `.tgz`）：
  ```sh
  dsh plugin --profile link-preview-test add "$PWD/dsh-inline-link-preview-0.7.3.tgz"
  ```

安装完成后刷新 DeepSeek Harness 窗口，在输入框随意粘贴一条链接即可看到效果。

## 安心使用的 3 条底线

- **零第三方服务器**：所有链接都在你自己的主机直连获取标题，从不经过任何第三方中转或无头浏览器。
- **不读浏览器 Cookie，严防内网探测**：不带任何浏览器登录态抓网页；自动屏蔽 `127.0.0.1`、局域网地址及带密码/Token 的 URL，进阶设置支持按域名屏蔽预览并清理追踪尾巴（`utm_*`、`spm_id_from` 等）。
- **只改视觉展示，绝不塞入正文**：发给模型和复制得到的永远只有你粘贴的原网址；遇到登录墙、验证码或超时时自动保留原网址，完全不打断正常发送。

[完整使用与技术指南](https://github.com/mark-qtech/dsh-inline-link-preview/blob/main/docs/GUIDE.md) · [版本更新与发布说明](https://github.com/mark-qtech/dsh-inline-link-preview/blob/main/RELEASING.md) · [MIT 许可证](https://github.com/mark-qtech/dsh-inline-link-preview/blob/main/LICENSE)
