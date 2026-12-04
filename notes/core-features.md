# 核心功能本机验证（Huly v0.7.426）

验证时间：2026-12-04，Asia/Shanghai（UTC+8）。
环境：DISPLAY=:12 上的真实 Dopame 应用窗口（不是 headless）。先用 `libexec/acdev app huly` 打开已安装包，再用 `acdev dev`（带 `LD_LIBRARY_PATH=/home/box/.local/lib`）做 inspect/act/shot。
现场安装的外部服务（不进应用包，只在 testdeps 里启动）：
- Redpanda v24.3.6，Kafka `127.0.0.1:9092`（从 `redpandadata/redpanda:v24.3.6` 取出二进制，用 user namespace bind-mount 到 `/opt/redpanda` 后启动）
- Elasticsearch 7.14.2（官方 linux-x86_64 包，自带 JDK 16，已装 `ingest-attachment`），`http://127.0.0.1:9200`

窗口上出现过红色 “Build failed” 条，那是为了打断 `acdev dev` 对 1.1GB `backend.files` 的反复重建，临时弄坏过 `acde.config.jsonc`；验证结束后已恢复，不要把它当成产品缺陷。

登录页的壁纸 `img.back-image` 是 `position:fixed`，在 Dopame 上会盖住右侧表单并挡住点击。用适配层注入的 CSS 把壁纸放到表单后面之后，登录和注册才看得见、点得了。证据：`notes/screenshots/02-login.png`（修复前只有壁纸）和 `06-after-zindex-fix.png`（修复后出现 Log In 表单）。

## 1. 首次建工作区和账号 — 通过

在应用窗口里点 Sign Up，填写 First name Tele、Last name Hunter、Email `tele-huly-ui@example.com`、密码 `TestUser123!`，成功进入 “Create workspace”。创建工作区 “Huly Dopame”（未勾选 demo 内容）。进度条出现后进入工作区主界面，标题为 “Huly Dopame - Platform”，可见 Tracker、Default 项目、New issue。workspace 日志：`upgrade-done` value=100，且 `Init script skipped: withDemoContent: false`（因为本机勾掉了示例内容，不是队列失败）。
截图：`08-signup-filled.png`、`09-after-signup-click.png`、`12-workspace-ready.png`。

## 2. 建项目和议题，看板拖动 — 部分通过

已在界面里：
- 新建项目 “Kanban Test”（标识 KBN）。All projects 列表 Total: 2（Default 和 Kanban Test）。截图 `16-all-projects.png`。
- 在该项目下新建两条议题：KBN-1 “Dopame Kanban Alpha”、KBN-2 “Dopame Kanban Beta”。截图 `19-two-issues.png`。
- 切换到 Board 视图，两条议题都在 Backlog 列。截图 `20-after-view-toggle.png`。

未完成：看板里只有 Backlog 一列（DOM 里 `kanban-container` 的 scrollWidth 等于可视宽度，没有 Todo / In Progress / Done）。因此没有把卡片拖到另一列，也没有验证刷新后位置保持。不是拖动手势本身失败，是本工作区的看板没有出现第二列。

## 3. 两个窗口协同编辑文档 — 部分通过 / 未完成两窗口

Documents 里创建了 teamspace “Docs Space” 和文档 “Collab Doc Test”。编辑器是页面内的 TipTap/ProseMirror（`contenteditable`，没有 iframe）。在这一个窗口里写入了 “Hello from Dopame window”。截图 `25-document-open.png`、`26-document-typed.png`。

`acdev dev` 对 app 项目是「一个应用铺满 host 窗口」，本机又没有安装 Dopame 桌面包，所以没能打开第二个应用窗口做实时对照。不能把两窗口协同标成已通过。

## 4. 频道里聊天实时同步 — 部分通过 / 未完成两窗口

打开 Chat（chunter），进入 `#general`（系统在 12:16 创建频道并加入了 Tele Hunter）。在输入框发送 “Hello from Dopame chat”，同一窗口里立刻出现这条消息，署名 Tele Hunter，时间 12:21 PM（Asia/Shanghai）。截图 `29-chat-sent.png`。

同样没有第二个窗口，所以「另一个窗口立刻出现」没有验到。

## 5. 全文搜索找到议题 — 通过

fulltext 已随 Redpanda 和 Elasticsearch 一起拉起，日志里有对 `tracker:class:Issue` 的 `broadcast indexing update`（约 12:17–12:18）。在 Chat 侧栏搜索框输入 “Dopame Kanban Alpha”，Issues 分组下出现 “KBN-1 Dopame Kanban Alpha”，点进去打开了该议题。截图 `31-search-result-click.png`。

## 其它本机观察

- 随包服务（PostgreSQL、MinIO、hulykvs、account、transactor、collaborator、workspace、front、stats、rekoni、fulltext）在 acdev 下用真实的 `127.0.0.1:<空闲端口>` 起来。此前 `net.Server.listen(0)` 会被 acdev 改成 AF_UNIX 并得到 port 0，已改为用未挂钩的 Python 探测端口（`src/ports.ts`）。
- `acdev dev` 会反复重建约 1.1GB 的 vendor 后端（约每 10–12 秒一次），干扰窗口操作。本机联调时用过一次故意写坏配置来停住重建；产品配置已恢复。用 `acdev install` + `libexec/acdev app huly` 可以避开监视循环，但那时没有 inspect/act。
- 没有 `git push`，没有改 ONLYOFFICE / Node-RED 目录，没有占用 18000/18081，没有升级全局 acdev。
