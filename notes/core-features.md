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


## 2026-12-06 修复记录（看板列 / 第二窗口）

### 根因

1. **看板只有 Backlog 一列**  
   不是状态缺失。`classicIssueTaskStatuses`（Backlog / Todo / In Progress / Done / Canceled）在 `model.json` 里齐全；现有工作区议题 KBN-1、KBN-2 的 `status` 也是 `tracker:status:Backlog`（存在 `task` 表）。  
   上游 IssueKanban 的视图选项 `shouldShowAll`（Show empty groups）**默认 false**，空状态列被隐藏，所以 All 过滤下仍只看见有卡片的 Backlog 列。

2. **第二窗口**  
   已有 `"multiple": true`，但缺少 `capabilities.open: ["huly"]`。按 Dopame 文档，应用自己调 `open('huly')` 开第二窗需要这项能力；否则 403。  
   另：`acdev dev` 单应用模式只有一个宿主窗口；要并排两个应用窗，应用桌面会话（如 `acdev dev --desktop dopame`）或在会话里 `acdev open huly`。

### 改动（未 push）

- `scripts/patch-vendor-model.py` + `prepare-vendor.sh` 调用：把 `tracker:viewlet:IssueKanban` 的 `shouldShowAll.defaultValue` 改为 `true`（已写入 `vendor/services/{transactor,fulltext}/model.json`，并同步到本机已安装包副本）。
- `patches/0001-kanban-show-empty-groups-default.patch`：对应上游 `models/tracker/src/viewlets.ts` 说明。
- `src/app.ts`：注入脚本强制/纠正 IssueKanban 的 localStorage `shouldShowAll`；注入「New window」按钮（`import('acde:open')`）。
- `acde.config.jsonc`：`capabilities.open: ["huly"]`。
- README / patches README 已同步说明。

### 本机已验证（无 GUI 点击）

- model.json 中五状态仍在；IssueKanban `shouldShowAll.defaultValue === true`。
- `acdev check` 配置（含 multiple + open）。
- `bun build src/app.ts` 通过。
- Redpanda `127.0.0.1:9092`、Elasticsearch `http://127.0.0.1:9200` 仍在听。
- 应用数据目录 `/home/box/.local/share/acde/apps/huly` 中仍有 KBN-1/KBN-2、CollabDoc Test（查库确认，未改库内容）。

### 尚未验证（需桌面点击）

看板拖列、两窗口协同/聊天实时同步都还要在真实 Dopame/acdev 窗口里点。建议步骤：

```sh
cd /workspace/huly-dopame-migration
export PATH="/home/box/.acdev/versions/1.2.3/bin:$PATH"
export LD_LIBRARY_PATH="/home/box/.local/lib${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
# 外部依赖已在 testdeps 跑着时可直接：
acdev dev
# 若要两个真正的应用窗（不要用 --desktop dopame，ACDE_PATH 里没有该桌面）：
# acdev dev --desktop /tmp/dopame-desktop
```

1. 登录 `tele-huly-ui@example.com` / `TestUser123!`，工作区 “Huly Dopame”，项目 Kanban Test。
2. Issues → Board：应看到 Todo / In Progress / Done / Canceled 等空列（不只 Backlog）。把 KBN-1 拖到 Todo，刷新后仍在 Todo。
3. 点右下角 **New window**，或另开终端 `acdev open huly`；第二窗打开同一文档 “CollabDoc Test” / 频道 `#general`，一侧输入，另一侧应实时出现。
4. Origin 在 Dopame 上是 `http://acde.local`。

未 push；未动赫泽；未改 ONLYOFFICE / Node-RED。

## 2026-12-06 修复记录（第二窗口共用一套后端）

验证/修复时间：2026-12-06 下午，Asia/Shanghai（UTC+8）。未做 GUI 点击验收。

### 根因

1. acdev 默认 `backend.lifetime` 是 `window`：每开一个窗口就再起一个后端进程（又一份 `server.js`）。两个进程都会对同一份 `/home/box/.local/share/acde/apps/huly/pgdata` 做 `initAndStartPostgres`。本机日志：`FATAL: lock file "postmaster.pid" already exists`，随后 `PostgreSQL did not become ready`。再建/重载后两个窗口都变成 `upstream front unavailable: ECONNREFUSED`（截图 `46-two-windows-side-by-side.png`、`47-two-windows-blank-after-backend-fail.png`）。
2. 注入的「New window」按钮调用了 `open('huly')`，没有传 `{ newWindow: true }`，所以只会聚焦已有窗口（实例 1）。
3. `acdev dev --desktop dopame` 会失败：仓库是 `type: app`，ACDE_PATH 和项目目录里都没有名为 `dopame` 的桌面包。上次桌面验证是用临时目录 `/tmp/dopame-desktop`（`acdev new --template desktop --id dopame`）跑起来的。

官方说明（acdev 1.2.3）：`lifetime: "app"` 让同一应用的窗口共用一个后端，页面重载保持运行，随最后一个窗口退出；**仅主机会话（acdev host）如此，acdes 会话仍是每窗一个后端**。

### 改动（未 push）

- `acde.config.jsonc`：`backend.lifetime: "app"`。`acde.config.schema.json` 补上该字段（与官方 manifest 一致）。
- `src/app.ts`：`open('huly', null, { newWindow: true })`。
- `src/stack-lock.ts` + `src/app.ts`：数据目录里的 `stack-state.json` / `stack.lock`。已有栈在跑则后来进程 `stackRole=member`，只反代同一组端口，不启动第二套 PostgreSQL / MinIO / 服务。最后一个适配进程退出时再停共享服务。`/__huly/api/status` 会返回 `stackRole`、`stackReady`、`postgres`。
- 看板相关改动未动；GUI 验收结果仍有效。

### 本机已验证（无 GUI 点击）

- 已安全结束先前卡住的 `acdev dev --desktop /tmp/dopame-desktop` 及其两套 Huly `server.js` / PostgreSQL。未结束 ONLYOFFICE 的 acdev/headless（pid 6577 等仍在）。未动端口 18000/18081。Redpanda `127.0.0.1:9092`、Elasticsearch `http://127.0.0.1:9200` 仍在听。
- `acdev check` 通过；`bun build` 通过。
- 用临时数据目录做了双进程对照（不碰真实工作区库 `/home/box/.local/share/acde/apps/huly`）：

```sh
# 脚本备份在 notes/prove-shared-stack.sh
ACDE_APP_DATA=/tmp/huly-stack-proof PORT=19101 bun server.ts   # owner
ACDE_APP_DATA=/tmp/huly-stack-proof PORT=19102 bun server.ts   # member
```

结果（2026-12-06 17:03 左右，Asia/Shanghai）：两个适配进程都起来后，PostgreSQL 仍是同一个 pid `535940`、同一个端口 `46859`，以及同一组 account/front 等端口。第二进程日志为 `attaching to existing stack`，没有 `started postgres`，也没有 `PostgreSQL did not become ready`。`/__huly/api/status`：第一个 `stackRole=owner`，第二个 `stackRole=member`。结束 member 后 Postgres 仍在；结束后清理了 `/tmp/huly-stack-proof` 下的残留进程。

这只证明「第二套适配进程不会再拉起一套 Postgres」，不是协同编辑 / 频道实时同步的 GUI 验收。

### 桌面验证应如何启动

仓库里不要默认提交桌面包（是否要把桌面放进迁移仓库：待确认）。继续用上次那个临时桌面即可，不必再猜 `dopame` 这个 id：

```sh
cd /workspace/huly-dopame-migration
export PATH="/home/box/.acdev/versions/1.2.3/bin:$PATH"
export LD_LIBRARY_PATH="/home/box/.local/lib${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"

# 若 /tmp/dopame-desktop 已不在，再创建一次（不要写进仓库）：
# acdev new /tmp/dopame-desktop --template desktop --id dopame --yes

acdev dev --desktop /tmp/dopame-desktop
```

不要用 `acdev dev --desktop dopame`（会报没有这个桌面）。不要升级全局 acdev（保持 1.2.3）。外部 Redpanda / Elasticsearch 若已在 testdeps 跑着，不必再启。

登录：`tele-huly-ui@example.com` / `TestUser123!`，工作区 **Huly Dopame**。

开第二窗：点右下角紫色 **New window**（现在会带 `{ newWindow: true }`）。不要用会再起一套后端的办法。`acdev open huly` 不一定带 `newWindow`，可能只聚焦第一窗，待确认。

点什么（协同 / 实时，此前未验收）：

1. 两个窗口都打开 Documents 里的 **Collab Doc Test**。一侧输入，另一侧应实时出现。
2. 两个窗口都打开 Chat 的 **#general**。一侧发消息，另一侧应立刻出现。

看板已在本机 GUI 通过（Board 可见 Backlog/Todo/In Progress 等列，KBN-1 已拖到 Todo 并保持）。不要为验第二窗去改看板数据，除非发现回归。

### 待确认 / 剩余问题

- 桌面包要不要放进迁移仓库：待确认。当前项目保持 `type: app`，验证用 `/tmp/dopame-desktop`。
- acdes（真实 Dopame OS）上官方仍是每窗一个后端；适配层的附着能避免两窗同时打开时抢 `pgdata`。若先关「启动栈」的那一窗，运行时若杀掉该后端进程组，另一窗可能掉线：待确认。
- `acdev dev` 仍可能周期性重建约 1.1GB 的 vendor 后端并 reload；这是原有现象。`lifetime: app` 后应只重载/重启**这一套**后端，不应再为第二窗拉起第二套 Postgres。桌面验证时若再建循环干扰操作，可另行处理，不要升级 acdev。
- 未做两窗口协同编辑、频道实时同步的 GUI 点击验收。

未 push；未动赫泽；未改 ONLYOFFICE / Node-RED。
