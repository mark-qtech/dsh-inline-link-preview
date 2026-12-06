<div align="center">

<img src="./assets/icon-180.png" width="88" height="88" alt="Inline Link Preview icon" />

# Inline Link Preview (`dsh-inline-link-preview`)

**Turn messy URLs pasted into DeepSeek Harness into clean inline "platform icon + page title" chips.**

**Know every link at a glance while copying and sending always preserve the clean original URL—zero page text injected, zero extra tokens spent.**

[简体中文](./README.md) | English

Version: **`0.7.4`** · Compatible with DeepSeek Harness **`>=0.2.2-rc.5 <0.2.4-0`** (for **DeepSeek Harness** Desktop & Web only, not the chat website browser extension)

</div>

---

## Why Use It? (Before vs. After)

When dropping multiple Feishu/Lark docs, GitHub PRs, arXiv papers, or articles into a prompt, raw URLs turn the composer into an unreadable wall of opaque IDs.

| Workflow Pain | Without Plugin (Raw URLs) | With Inline Link Preview |
| --- | --- | --- |
| **Prompt Readability** | `team.feishu.cn/docx/doxcn8fKpQ...` | Instantly becomes **"`[Icon]` Q4 Core Architecture Review"** |
| **Token Cost** | Worried previews might dump full web pages into context | **Visual-only rendering**: sends & copies the clean raw URL with **zero page text injected** |
| **Reusing Recent Links** | Switching back to browser tabs to find a link again | Type **`@`** in composer to re-insert any of your last 50 links in **`0ms`** |
| **Sent Chat & Queue** | Sent bubbles still show ugly raw links | Consistent inline chips with **native right-click menu & hover tooltips** |

![Inline link preview flow and raw-URL preservation](./assets/inline-preview-flow.png)

---

## Quick Install (10 Seconds)

Search **`dsh-inline-link-preview`** or **`Inline Link Preview`** in the DeepSeek Harness Plugin Market (**Discover** tab), or install from your terminal:

- **Desktop Profile**:
  ```sh
  dsh plugin --profile desktop add dsh-inline-link-preview
  ```
- **Web Profile**:
  ```sh
  dsh plugin --profile web add dsh-inline-link-preview
  ```
- **Offline `.tgz` Package** (download from [GitHub Releases](https://github.com/mark-qtech/dsh-inline-link-preview/releases)):
  ```sh
  dsh plugin --profile desktop add "$PWD/dsh-inline-link-preview-0.7.4.tgz"
  ```

> **Note**: After installing or updating, restart DSH once (or reload the window: `⌘R` on macOS / `Ctrl+R` on Windows) and paste any URL into the composer. If you tested the legacy `@local/dsh-feishu-link-preview` package, disable it first so only one copy runs.

---

## Core Highlights

1. **Instant Streaming Titles & Smooth Batch Pasting**
   Works seamlessly for single URLs, links embedded mid-sentence, or multi-line lists (up to 30 unique links per paste). Uses a single streaming `POST /feishu-link-preview/batch` NDJSON endpoint so fast hosts render immediately while batching editor DOM/caret updates per frame; automatically skips code blocks and `[label](url)` Markdown links, and **stops on the spot if you keep typing, move the caret, switch sessions, or hit send**.
2. **Unified Composer, Sent Messages & Send Queue**
   Sent user messages and queued items render the same compact `icon + title` chips with dotted blue underline hover styling matching assistant replies. **Left-click opens in the DSH sidebar or external browser** per preference, **right-click opens the native context menu** (*Open in Sidebar / Open externally / Copy link address*), and native text selection stays intact. Sent messages default to local memory cache only (**zero extra network requests**), with optional viewport lazy-loading in settings.
3. **Type `@` to Reuse Recent Links in `0ms`**
   Need to reference a doc, paper, or GitHub PR from earlier? Type `@` in the composer to surface up to 50 recently previewed links (top 3 shown on bare `@`, fuzzy-searchable by title or `@link`, ordered cleanly after built-in `@file` mentions at `order: 50`).
4. **Fast Local Fetch Engine + Built-in Diagnostics Lab**
   - **Low-latency pipeline**: streaming `gzip / deflate / br` decompression, immediate cutoff right after `</head>` + title metadata, automatic GBK/GB18030 charset expansion, HTTP/2 ALPN connection & handshake pooling, and `RFC 8305` `250ms` Happy Eyeballs dual-stack racing.
   - **Proxy & DNS ready**: automatic public DoH fallback only when synthetic `198.18.0.0/15` IPs appear, plus opt-in **loopback HTTP proxy** auto-detection for macOS / Windows (`Clash`, `Surge`, `HTTPS_PROXY`, or manual `http://127.0.0.1:7890`).
   - **Self-check panel**: inspect `lark-cli` & `gh` CLI login state, clear caches in one click, and benchmark any single URL right inside plugin settings.

![Sent message context menu, @ recent links, and diagnostics panel](./assets/conversation-and-at.png)

---

## Common Workflows

- **Feishu / Lark Team Collaboration**: Drop design specs, review docs, meeting minutes, and spreadsheets into one prompt—every link shows its real title without bloating your token budget.
- **Engineering Triage Across PRs & Packages**: Paste multiple GitHub Issues/PRs, npm / PyPI / crates.io pages, and Stack Overflow threads at once; fast hosts stream in immediately, and typing `@` brings back earlier links in `0ms`.
- **Paper Reading & Model Research**: Paste `arXiv /pdf/...`, `OpenReview`, `ModelScope`, or `Hugging Face` URLs directly and get exact paper/model titles without guessing numeric IDs or downloading huge PDFs.

---

## Supported Platforms (18+ Dedicated Icons + Any Public Web Page)

| Category | Supported Platforms & Method |
| --- | --- |
| **Feishu / Lark Suite** | Docs (`docx` / `doc`), Wiki nodes & space homes (`wiki`), Minutes (`minutes`), Sheets / Bitable (`sheets` / `base`), Slides, Mindnotes, Drive files/folders, and Tasks. Public pages fetch directly; **private workspace links run read-only via your local signed-in `lark-cli`** and never leave for the public internet. |
| **Code, AI Models & Packages** | **GitHub** (repos, issues, PRs, gists — plus opt-in local `gh` CLI fallback for private links), **ModelScope**, **Hugging Face** (models, datasets, spaces), **npm**, **PyPI** (including pinned versions), **crates.io**, **RubyGems**, **Stack Overflow / Stack Exchange**. |
| **Articles, Video & Research** | **WeChat Official Accounts**, **Bilibili** (`BV` / `av` & `b23.tv` short links), **YouTube** (watch / Shorts / Live / Music / `youtu.be`), **Vimeo**, **Spotify**, **arXiv** (even `/pdf/` URLs resolve clean paper titles via `/abs/` without downloading multi-MB PDFs), **OpenReview**, **Wikipedia**, **Reddit**. |
| **Any Public Web Page** | Technical blogs, docs, MDN, Hacker News, Gitee, CSDN, etc. — extracts clean `<title>` / Open Graph metadata and safely strips redundant site suffixes. |

![Supported platforms and security boundaries](./assets/supported-sources.png)

---

## Three Privacy & Safety Guarantees

- **Zero third-party preview servers**: every lookup happens directly from your own DSH host; links are never forwarded to external preview APIs or headless browsers.
- **No browser cookies & SSRF isolation**: fetches run unauthenticated without your browser cookies/Referer; blocks `127.0.0.1`, LAN/private hostnames, raw IPs, non-standard ports, and URLs carrying credentials, plus configurable domain ignore lists.
- **Visual-only replacement, zero context bloat**: sending or copying always outputs clean raw URLs (with common tracking parameters like `utm_*` and `spm_id_from` safely removed). Login walls, captchas, or timeouts leave your editable URL intact.

---

## FAQ

<details>
<summary><strong>1. Does this inject full page contents into my DeepSeek prompts and burn tokens?</strong></summary>

Never. Only the visual chip displays the title; what gets copied or sent to the model is always your original clean URL.

</details>

<details>
<summary><strong>2. Why do private Feishu/Lark or private GitHub links still show raw URLs?</strong></summary>

Private enterprise Feishu/Lark documents require a signed-in local **`lark-cli`** with read access, and private GitHub links require enabling **"Use `gh` CLI for private GitHub links"** in settings. Open the plugin settings page to verify CLI login status and test individual URLs interactively.

</details>

<details>
<summary><strong>3. What if overseas links timeout behind a corporate firewall or local proxy?</strong></summary>

Enable **"Use local loopback HTTP proxy"** in the plugin settings. Leave the custom field empty to auto-detect macOS / Windows loopback system proxies (`HTTPS_PROXY` / Clash / Surge) or specify `http://127.0.0.1:7890` manually.

</details>

---

[Full Usage & Architecture Guide (zh)](./docs/GUIDE.md) · [Release Checklist](./RELEASING.md) · [MIT License](./LICENSE) · Independent community plugin
