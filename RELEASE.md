# ToolOne 发布手册

当前候选版本为 **v3.3.0-rc.11**。建议先发预发布版，收集新机器安装反馈。macOS 和无界面 Linux 仍标为预览。包里是 Node.js 源码，用户需自行安装 Node.js ≥22.12.0 和 npm，首次启动要能下载依赖。项目保留了 npm 的 private 标记，走 ZIP 分发流程。

请在隔离的测试目录验证存储统计、同名保护、单项恢复、清空取消、预览过期和自动保留策略。默认应永久保留，容量超限只提醒。不要在真实数据上做清理验收。

发布前用两个不同的测试连接核对权限。只给其中一个授权离线时钟，确认另一端不能发现或调用该工具。按需模式下只通过 plugins 搜索和调用，始终展示时可直接调用别名。切回按需后旧别名应失效。禁用后 plugins 也不能调用。另用临时文件核对逐次审批的允许和拒绝。不要用正式配置做测试。Cocos 构建和 Unix 终端需要在相应环境单独验收。

远程目录验收时核对三个官方端点，检查添加不会发起请求、同名不会覆盖、移除后可以再次添加。GitHub 用专用只读测试令牌验证检测和换密钥清空授权。不要将令牌写入日志和截图。

插件登录验收需要用测试账号走一次真实浏览器回调。检查登录后未自动授权、单工具测试、退出与取消、切换账号和 Windows 重启后的凭据读取。HTTP 登录仅经本机管理面板发起。发布包不得包含登录数据。用独立测试账户验证 macOS 钥匙串首次写入与重启解锁。Linux 分别使用全新数据目录验收主密码模式、文件模式和可选桌面密钥环。验证手动锁定跨重启保留、错误密钥不覆盖数据、助手只能看到单独授权的工具。

## 1. 在独立目录准备源码

首次建仓时直接使用本次生成的 `-source.zip`，完整解压，确认有隐藏文件 .github、.gitignore 和 .gitattributes。不要把正在使用的安装目录直接提交或上传。仓库第一次公开前确认代码和素材的分发权、选择合适的许可证，检查提交历史和 git 暂存清单。源码包没有带入参考项目的许可证。

在 GitHub 建立空仓库，建议先设为私有。在解压的源码根目录中执行以下命令。把最后的地址换成实际仓库，先检查第一组命令列出的文件。

```sh
git init -b main
git add .github .gitattributes .gitignore README.md RELEASE.md 启动.cmd start.command start.sh scripts hub
git diff --cached --name-only
git diff --cached --check
```

```sh
git commit -m "Prepare ToolOne 3.3 release candidate"
git remote add origin https://github.com/OWNER/REPO.git
git push -u origin main
```

已有仓库时使用自己的分支和评审流程，不重复初始化。后续发版在 hub 目录中用 `npm version 3.3.0 --no-git-tag-version` 同步更新版本号和锁文件（示例为正式版），更新本文和说明，提交后再打标签。

## 2. 从干净环境验证

在源码根目录执行。Windows 若 PowerShell 限制 npm 脚本，可把 npm 写成 npm.cmd。

```sh
cd hub
npm ci --include=optional --ignore-scripts
node -e "console.log(require('sharp').versions.sharp)"
npm audit --omit=dev
npm test
node main.mjs --doctor
npm run release
```

- 产物在项目根目录的 dist。每次打包只读取固定清单。用户包中的 hello.txt 由脚本生成，不读取真实 workspace。源码包额外包含测试、打包脚本和 CI。两种 ZIP 各自有一个同名 .sha256。
- 增加模块后同步更新 scripts/release.mjs 的清单，并再次解压验证。不要把 data、node_modules、真实 workspace、日志、截图、备份、浏览器资料、带密钥的链接或复制出的 stdio 配置发出去。路径和密钥扫描只能识别部分格式。
- GitHub Actions 在 Windows、macOS 和 Ubuntu 上校验安装、测试、打包和首次体检，只读仓库，不会发布。macOS 和 Ubuntu 运行通用测试，Windows 还运行专用测试。Windows 图像、OCR 和浏览器测试依赖系统组件。如果失败，检查具体原因后再决定能否发布。
- Windows 桌面测试会操作鼠标键盘，另行在空闲测试机的 hub 目录运行 `node --test test/desktop.test.mjs`。模拟隧道与本地 OAuth 测试不能代替真实网页客户端验收。

## 3. 发布前验收

rc.8 首次解锁时自动加密旧插件设置，保留原授权。请检查凭据中心的待迁移和异常均为 0。更换凭据后重新授权。务必保留升级前的程序和数据备份。回退时恢复对应的旧数据，不要让旧程序读取新授权。按 README 的本机示例测试逐次确认，再用两个独立的临时连接验证一方可调用、另一方无权。复核工具变更、暂停和停用后的访问拒绝。检查应用包包含 plugin-center.js、plugin-center.css、plugin-sources.mjs、plugins.mjs 和 text-plugin.mjs。不要将第三方配置文件或凭据打包。

需要在各目标系统分别安装 sharp 的原生依赖。不要跨平台复制 node_modules。Windows 可在测试前设置环境变量 `TOOLONE_REQUIRE_PROCESS_EVIDENCE=1`，要求残留子进程测试取得直接证据。在 macOS 实机检查 sh、zsh、常驻终端、图片方向与透明度，并核对浏览器截图坐标。CI 通过后仍应补做真机连接和退出验收。

单独抽查映射变更后排队写入停止、只读预演、批量引用、两个任务的分流续读，以及升级后重复提交 RC5 回执。回退时先退出所有新进程，单独保留新数据，恢复原版程序与升级前的数据备份，再检查共享范围、授权和原有调用。另行保存升级后用户项目中的改动。

1. 换一个普通用户，在包含中文和空格的可写路径解压 portable 包。使用启动脚本的 --doctor 参数检查安装，再正常启动。确认只读、没有已配对助手、公网关闭、只共享本机示例目录。
2. 用本地客户端测试 stdio，添加临时目录，确认只读能读不能写。切到谨慎模式，确认写入、撤销、拒绝命令、停止和恢复正常。更换端口、移动解压目录后再测。
3. 在 Mac 上验证打开面板、文件夹选择、Bash 常驻会话、图片转换、网页审批和休眠控制，确认界面没有桌面与开机启动开关。确认 Apple Silicon 和 Intel 上的实际验证范围，再写兼容性说明。保留“预览”直至完成。
4. 如对外宣称可接网页助手，在独立测试环境使用一次性授权，逐一验收目标客户端、隧道、配对、刷新、未授权拒绝、暂停和吊销。结束后关闭隧道并吊销测试授权。只转发 MCP 服务端口。
5. 对照校验文件验证下载的 ZIP。Windows 使用 `Get-FileHash .\ToolOne-3.3.0-rc.11-portable.zip -Algorithm SHA256`。macOS 在下载目录运行 `shasum -a 256 -c ToolOne-3.3.0-rc.11-portable.zip.sha256`。

### MCP 验收

- 在 stdio 和 HTTP 各试一次工具发现、读取 workspace 模板和批量调用。对比只读文件夹与允许命令的连接，核对说明与权限。只读权限始终由服务端执行检查。
- 给 list_dir 传错误字段 dirPath，应报错且不显示默认目录内容。让 batch 第一步失败，检查 isError、失败数、跳过数和后续文件。再打开 continue_on_error 验证后续步骤和最终失败状态。
- 检查带进度令牌的客户端能接收递增通知，未带令牌时还能读原有文本。验证后台任务能继续查询和明确停止。代理若缓存事件流，需实际确认进度能及时送达。

### 重启与并发验收

- 在测试目录用同一 idempotencyKey 追加两次，中间重启，确认内容只追加一次、改动编号相同、第二次返回 replayed。再试同键不同内容和撤销后重试。
- 读取 sha256 后用外部编辑器改变文件，带原 expectedSha256 尝试写入，检查版本冲突和多文件编辑的完整性。用两个独立 stdio 进程验证同目录并发冲突。
- 让命令产生多页中文、表情和空白，按 page.nextOffset 逐页拼接。检查超出缓冲区时的 skipped、普通任务默认不留输出、允许保存的输出在重启后可查，以及不同授权看不到对方历史。
- 发布前再次检查包内不含 jobs、receipts、writers、changes 或测试数据。升级时保留用户的数据目录。

### 面板语言验收

- 依次切换八种界面语言，检查手机及桌面布局、权限警告、插件、凭据、存储和记录。刷新后应保留上次选择，管理码登录页也能切换。确认 AI 消息仍只支持简体中文和英语，切换界面不会修改它。
- 确认两个 ZIP 都带有 hub/panel-languages 下的七份 JSON 文件。简体中文直接使用面板模板。升级时请完整更新 hub，不要只替换 HTML。

### 连接与退出验收

- 本机生成直连链接，用支持无额外认证的 MCP 客户端读取示例目录。确认不弹配对页，初始不能写入或调用终端。吊销后再次连接应失败。测试只使用临时数据，切勿发布带密钥的网址。
- 确认启动脚本在默认浏览器中打开本机面板，脚本结束后标签页仍可用。在「功能 → AI 消息语言」切换中英文并重新连接，核对工具说明和报错，确认文件与命令输出保持原文。分别在 HTTP 面板与本机 stdio 专用审批页完成同意、拒绝、回答问题。专用页不能修改权限。验证网页选目录、重复启动、刷新、同时打开两个标签页、关闭最后一个标签页、重启和退出。退出后确认 28810 和 28811 两个端口都释放。
- Linux 以普通用户在没有 DISPLAY 的机器上解压，用 `sha256sum -c ToolOne-3.3.0-rc.11-portable.zip.sha256` 核验压缩包，按 README 验证 SSH 转发、浏览器登录、插件审批、停用、断开转发、重连和停止。核实两个端口仅监听 127.0.0.1，管理码文件权限为 600，重启后旧码失效，非交互日志不含管理码。用反向代理时确认管理页无法通过 MCP 域名访问。

## 4. 创建预发布

在通过 CI 的提交上创建并推送标签，版本必须和 hub/package.json 一致。

```sh
git tag -a v3.3.0-rc.11 -m "ToolOne 3.3.0 RC11"
git push origin v3.3.0-rc.11
```

进入 GitHub 仓库的 Releases，选择 Draft a new release，选择上面的标签。标题可用 **ToolOne 3.3.0 RC11 · 八种语言的浏览器控制面板**。上传 **portable.zip 和对应的 .sha256**，如计划提供开发源码再加 source.zip 和对应校验文件。勾选 **This is a pre-release**，先保存草稿。确认仓库可见性、发布文件和说明后再发布。不要把同一版本号的附件静默换成不同内容。

### 发布说明示例

> 首次使用请完整解压 portable 包，安装 Node.js 22.12.0 或更新版本和 npm。Windows 双击启动.cmd，Mac 在终端进入解压目录运行 bash start.command。无界面 Linux 用户运行 bash start.sh 并参照 README 设置 SSH 转发。管理、审批和配对统一在浏览器中完成。首次启动联网安装依赖。新安装默认只读、公网关闭。旧用户升级后需要在插件页重新审核原有插件授权。macOS 为预览，暂不含桌面控制、OCR、PDF 页面预览和开机启动。命令使用当前账号权限，建议先用只读或谨慎模式。

如发现严重问题，先在发布页标注停止使用，保留修复记录。使用者停止服务并关闭公网入口，恢复私下备份的旧版本和对应数据。若授权可能泄漏，先吊销并轮换相关凭证，避免恢复已泄漏的旧授权。

参考 [GitHub 发布管理](https://docs.github.com/en/repositories/releasing-projects-on-github/managing-releases-in-a-repository)、[npm ci](https://docs.npmjs.com/cli/v11/commands/npm-ci/)、[MCP 传输规范](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports) 和 [Apple 终端脚本权限](https://support.apple.com/guide/terminal/make-a-file-executable-apdd100908f-06b3-4e63-8a87-32e71241bab4/mac)。
