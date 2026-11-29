# 行内链接预览 · Beta 发布清单

发布对象：`dsh-inline-link-preview@0.5.0-beta.2`，npm 标签 **`beta`**。本目录是公开发行源；本地试装和 `--dry-run` 都不会发布到 npm，也不会让插件自动出现在市场里。

## 1. 由维护者补齐的信息

- 公开仓库为 [mark-qtech/dsh-inline-link-preview](https://github.com/mark-qtech/dsh-inline-link-preview)，[包清单](./package.json)已填入 `repository`、`homepage` 和 `bugs.url`。社区目录用已发布包的 `repository` 与仓库匹配，不从投稿条目读取 npm 包名。
- 确认有权以 [MIT](./LICENSE) 分发全部代码。当前版权和作者署名为 `dsh-inline-link-preview contributors`，不含个人姓名或邮箱；如权利人另有其人，同步更正许可证与包清单。
- 发布前在 npm 官方 registry 复查包名、版本和发布权限。名字尚未被占用不等于被预留。若需改名，同步更新清单、[Cordis 注册名](./cordis.patch.yml)、文档与投稿示例，再重新构建和打包。
- 只推送此发行目录；包含预构建的客户端，不要带入本机配置、认证文件、私有链接、旧项目截图或其他工作区文件。

## 2. 检查最终字节，再发给试用者

从发行源目录运行。**补了仓库地址或改了署名后，要重新打包**，不要发布先前的候选包。

```sh
npm run build
npm test
mkdir -p dist
npm pack --ignore-scripts --pack-destination ./dist
npm publish ./dist/dsh-inline-link-preview-0.5.0-beta.2.tgz --dry-run --ignore-scripts --access public --tag beta --registry=https://registry.npmjs.org/
```

核对输出中的名称、预发布版本、文件清单、标签和完整性摘要；包应带预构建客户端、中英文元数据、图标、补丁、说明和许可证。先用一个**没有启用旧包**的 profile 安装该本地压缩包，按[试用步骤](./README.md#安装和试用-beta)验证：标题位于输入行内、前后文字保留、复制得到网址、网络不通时仍可编辑。截图如需公开，只用公开示例地址，勿带私人会话或账号信息。

## 3. 发布 Beta（对外操作，确认后才执行）

有该包发布权限的维护者在自己的终端完成 npm 所需认证，不要将令牌或验证码写进仓库或发给他人。下面第一条**是真实发布**，不要作为测试命令运行：

```sh
npm publish ./dist/dsh-inline-link-preview-0.5.0-beta.2.tgz --ignore-scripts --access public --tag beta --registry=https://registry.npmjs.org/
npm view dsh-inline-link-preview dist-tags --json --registry=https://registry.npmjs.org/
npm view dsh-inline-link-preview@0.5.0-beta.2 version dist.tarball dist.integrity --registry=https://registry.npmjs.org/
```

确认 **`beta` 指向 `0.5.0-beta.2`**、远端压缩包可下载且完整性与本地相符，再在干净 profile 按精确版本试装。不要为了市场显示而把预发布版推成 `latest`。如果不走 npm，也可把已验证的压缩包挂到公开 GitHub **Pre-release**（例如标签 `v0.5.0-beta.2`），让试用者安装固定版本附件。

## 4. 核对社区市场收录

插件已由 [Awesome DSH Plugin PR #18905](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin/pull/18905) 收录，发布新包不需要重复新增条目。如需修改目录介绍，按当时的[收录规则](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin/blob/HEAD/contributing.md)单独提交已有条目的更新。

npm 版本发布后，还需等待各索引更新，并在订阅该索引的 DSH profile「发现」中核对条目、安装来源和版本。npm 已发布、目录已合并和应用中可发现是不同的状态。参见 [DSH 插件市场说明](https://deepseek-harness.github.io/deepseek-harness/en/guide/plugin-market)。
