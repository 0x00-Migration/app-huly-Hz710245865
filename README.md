# Huly for Dopame OS

将 [Huly](https://github.com/hcengineering/platform) 迁到 Dopame OS 上，做成可独立打包运行的应用，而不是远程网页壳。

## 原项目

- 地址：https://github.com/hcengineering/platform
- 版本：`v0.7.426`（提交 `ccefccd8d0361d3c8612d508071b777aa833826d`，上游固定发布版本；官方 [huly-selfhost](https://github.com/hcengineering/huly-selfhost) 的配置示例也使用这一版本）
- 许可证：Eclipse Public License 2.0（见 [LICENSE](./LICENSE)）

随包还带有：

- PostgreSQL 16.16（PostgreSQL Licence，二进制来自 [theseus-rs/postgresql-binaries](https://github.com/theseus-rs/postgresql-binaries)）
- MinIO `RELEASE.2025-09-07T16-13-09Z`（GNU AGPLv3；社区版已不再从 dl.min.io 提供当前构建，这里使用仍带 linux-amd64 资源的最后一版 GitHub Release）
- hulykvs 0.3.2（从 [hcengineering/hulykvs](https://github.com/hcengineering/hulykvs) 源码编成 Linux x86_64）

## 改了什么，为什么

上游源码放在 `upstream/`，固定在上述标签。`patches/` 里有看板空列默认显示的补丁说明；运行时预编译 `model.json` 由 `scripts/patch-vendor-model.py` 改写。其余运行所需调整放在适配层 `src/` 和入口 `server.ts`，不直接改写 `upstream/` 工作树。

适配层做了这些事：

- 用一个很薄的 Bun/Node 后端作为总入口。页面只走同源路径（`/_accounts`、`/_transactor`、`/_collaborator`、`/_rekoni`、`/_stats`、`/files`，以及 transactor 的 `/eyJ…` JWT 路径），不写死主机名和端口。在 Dopame 上这个后端的 `listen()` 由运行时改成应用私有的 AF_UNIX 套接字。
- 由这个后端作为子进程拉起随包的 PostgreSQL、MinIO、hulykvs，以及同一个应用里的 account、transactor、collaborator、workspace、front、stats、rekoni，并在 Elasticsearch 和 Redpanda 都连得上时再拉起 fulltext。
- 把官方部署里的 CockroachDB 换成随包 PostgreSQL。Huly 从 `v0.7.342` 起把 PostgreSQL 当作一等目标；按上游 `dev/docker-compose.pg.yaml`，在 PostgreSQL 上要关闭 `COMMUNICATION_API_ENABLED`。
- 数据（Postgres 数据目录、MinIO 对象、密钥和配置、服务日志）都写在应用数据目录（`ACDE_APP_DATA`），不写安装目录。
- PostgreSQL 监听 `127.0.0.1:<空闲端口>`（Huly 服务用 TCP 连接），同时在 `ACDE_APP_SOCKETS` 和数据目录的 `pgsock/` 下开 AF_UNIX 套接字；`pgsock/` 让其他窗口的沙箱也能判断这个数据库是否还在运行。MinIO、hulykvs 和各 Node 服务只支持 TCP，因此绑在 `127.0.0.1` 上，端口在启动时取空闲的。Node 服务通过 `src/listen-localhost.cjs` 预加载把 `listen()` 限制在本地环回。
- Redpanda 和 Elasticsearch 不打包。地址写在数据目录的 `config.json` 里，默认 `127.0.0.1:9092` 和 `http://127.0.0.1:9200`。连不上时应用不会崩溃，而是打开设置页，说明要先装好、启动哪个服务；保存地址后会重新检查，并在条件满足时再启动 fulltext。
- 登录页壁纸 `img.back-image` 是 `position:fixed`。在 Dopame 上它会盖住登录/注册表单并挡住点击。适配层在 front 的 HTML 里注入一小段 CSS，把壁纸放在表单后面，并关掉壁纸的 pointer-events。
- 随包的 Huly 服务使用与 `v0.7.426` 相同的官方 Linux 镜像中的 `bundle.js`（以及 front 的 `dist/`、transactor/fulltext 的 `model.json`、workspace 的 init 模板和必要的 native 模块），由 `scripts/prepare-vendor.sh` 取出。这样不必在本机完整构建 Rush 单仓，同时版本与 `upstream/` 对齐。

应用窗口没有地址栏，所以设置页和状态接口做在应用内部：`/__huly/setup`、`/__huly/api/status`。配置了 `"multiple": true`、`capabilities.open: ["huly"]` 和 `backend.lifetime: "app"`。注意：`lifetime: "app"` 只在 acdev 主机会话里让各窗口共用一个后端；在 Dopame OS（acdes）上**每个窗口有自己的后端进程，并且各在自己的网络命名空间和 PID 命名空间里**。因此适配层在数据目录里登记共享栈（`stack-state.json`）：第一个窗口拉起整套随包服务，后来的窗口经数据目录里的 AF_UNIX 套接字（`stack-sockets/`）附着，不再 init 另一份 `pgdata`。各窗口靠心跳时间戳判断彼此是否还在，不靠 pid（pid 在不同窗口里没有可比性）；只有命令行能对上的进程才会被结束。共享栈还记录服务所在的网络命名空间：只有这个命名空间里的窗口才会启动或重启 fulltext、transactor、workspace（它们要经 `127.0.0.1` 访问 account、stats 等服务）；其他窗口即使接管了 owner，也不会在自己的沙箱里再起一份。拉起服务的窗口关掉后，剩下的窗口会接管，并在自己的沙箱里重新拉起随包服务，页面会自动重连（CES 实测约 30–45 秒；恢复前原页面仍可见，已保存的数据保留）。页面右下角「New window」会调用 `open('huly', null, { newWindow: true })`（不带 `newWindow` 只会聚焦已有窗口）。单应用 `acdev dev` 时宿主只有一个系统窗口；要并排两个应用窗，用临时桌面会话：`acdev dev --desktop /tmp/dopame-desktop`（`acdev dev --desktop dopame` 会失败，因为 ACDE_PATH 里没有名为 dopame 的桌面包）。

Board（看板）默认会显示空状态列（Backlog / Todo / In Progress / Done / Canceled）。这是对上游 `shouldShowAll` 默认关闭的适配：见 `patches/0001-kanban-show-empty-groups-default.patch` 与 `scripts/patch-vendor-model.py`。

## 随包服务和现场安装服务

### 随包（由本应用后端拉起）

| 服务 | 通信 |
| --- | --- |
| PostgreSQL 16 | 进程同时打开 AF_UNIX（`ACDE_APP_SOCKETS/.s.PGSQL.<port>`）和 TCP `127.0.0.1:<空闲端口>`。Huly 使用的 postgres.js 不能很好地解析纯 Unix 套接字 URL，因此注入的 `DB_URL` 是 `postgresql://huly@127.0.0.1:<port>/huly`。本地工具仍可用套接字。 |
| MinIO | TCP `127.0.0.1:<空闲端口>`，S3 API；`STORAGE_CONFIG=minio\|127.0.0.1:port?accessKey=…&secretKey=…` |
| hulykvs | TCP `127.0.0.1:<空闲端口>`，HTTP；使用同一套 PostgreSQL |
| account、transactor、collaborator、front、workspace、stats、rekoni、fulltext | 各绑 `127.0.0.1:<空闲端口>`；浏览器只访问应用同源路径，由适配层反代 HTTP 和 WebSocket |

### 现场安装（不进应用包）

| 服务 | 所需版本与配置 | 通信 |
| --- | --- | --- |
| Redpanda | 官方自托管使用 `v24.3.6`，或兼容 Kafka 协议的相近版本。应用按 `config.json` 里的 `host:port` 连接，默认 `127.0.0.1:9092`。 | TCP，Kafka 协议（`QUEUE_CONFIG`） |
| Elasticsearch | 官方自托管使用 `7.14.2`（须为 7.11 及以后的 7.x）。单节点即可。建议安装 `ingest-attachment` 插件，以便附件可检索。默认 `http://127.0.0.1:9200`。 | HTTP（`FULLTEXT_DB_URL`） |

连不上时：首次打开会看到设置页；若选择先进入应用，页面顶部会有条提示，指出缺的是 Redpanda 还是 Elasticsearch。全文搜索在两者都就绪并且 fulltext 服务起来之前不可用。另外，创建工作区时的初始化脚本也会连 Redpanda，没有队列的话工作区可能只完成一部分初始化（本机 API 验证里就遇到了这种情况）。

**应用怎么连到它们**：Dopame OS 上应用后端运行在独立的网络命名空间里，看不到系统的 `127.0.0.1`。因此 `acde.config.jsonc` 的 `backend.localPorts` 声明了 `[9092, 9200]`：平台在沙箱里监听 `127.0.0.1:9092` 和 `127.0.0.1:9200`，把连接转到系统的同一端口（系统上 IPv4 没有监听时转到 `[::1]`）。应用代码照常连 `127.0.0.1`。这需要：

- 运行环境的 Dopame OS 支持 `localPorts`（主办方说明：CES 镜像 `20261208-2` 起支持，更早的镜像会忽略它，应用会显示“未连接”）；
- 打包用的 `acdev` 保留这个字段（主办方说明：`1.2.3-ces.8` 起保留，更早的版本构建时会丢掉它，不报错）。仓库的常规 CI 按主办方要求用 1.2.3 稳定版构建，会提示 `localPorts` 被丢掉；在 CES 镜像上自测用的包由 `1.2.3-ces.10`/`ces.11` 构建，保留 `[9092, 9200]`。验收由主办方用 CES 版 acdev 从源码重新打包。

平台只转发声明过的端口，并且只转到系统的回环地址。所以在 Dopame OS 上，Redpanda 必须在系统的 `127.0.0.1:9092`、Elasticsearch 必须在 `127.0.0.1:9200`；要换端口，得同时改 `localPorts` 并重新打包。

本机联调可以把 Redpanda 和 Elasticsearch 作为外部进程启动，不要把它们放进 `vendor/` 或 `backend.files`。

## 准备随包二进制

`vendor/` 不进 git，体积较大。本地干净构建与 CI 共用同一入口：在运行或 `acdev build` 之前先执行：

```sh
./scripts/prepare-vendor.sh
```

它会：

1. 下载 PostgreSQL 与 MinIO（Linux x86_64）
2. 提取 `hardcoreeng/*:v0.7.426` 的服务包（含 front `dist/`、model、native 模块）
3. 若 `vendor/hulykvs/hulykvs` 尚不可执行，则从 `vendor-src/hulykvs`（固定 commit `8ce8087…`，对应上游 v0.3.2；缺目录时按该 commit clone）执行 `cargo build --locked --release -p hulykvs_server --bin hulykvs`，以 0755 安装到 `vendor/hulykvs/hulykvs`
4. 应用看板模型补丁，并检查上述必需文件都在

已有可执行的 `vendor/hulykvs/hulykvs` 或服务包时会跳过对应步骤（缓存可复用）；空缓存也必须能走通。需要本机 Rust（edition 2024 / 约 1.85+）与 Docker（抽镜像）。Redpanda / Elasticsearch 仍现场部署，不进 `vendor/`。

## 核心功能怎么验

每条都要能用。下面是建议步骤（应用已安装或用 `acdev dev` / `acdev install` 打开；Redpanda 与 Elasticsearch 已按上面的地址启动）。

1. **首次建工作区和账号**  
   打开应用，注册一个账号并创建工作区，能进入工作区主界面。关掉窗口再打开，用同一账号能登录，工作区还在。

2. **建项目和议题，看板拖动**  
   在工作区里创建一个项目（Tracker / Project），再建至少两条议题。打开看板视图，把其中一条拖到另一列，刷新后位置保持。

3. **两个窗口协同编辑文档**  
   用应用的多窗口打开同一份文档，在一个窗口输入内容，另一个窗口应实时看到；双方光标或内容不互相覆盖丢失。

4. **频道里聊天实时同步**  
   两个窗口打开同一个频道，在一个窗口发送消息，另一个窗口应立刻出现这条消息。

5. **全文搜索找到议题**  
   给议题起一个不易撞车的标题或描述，等索引完成后（需要 Redpanda 和 Elasticsearch），用全局搜索找到它。

`notes/core-features.md` 记的是早期在开发机（acdev 主机会话）上的结果；之后五条核心功能又在 CES 镜像 `dopameos-20261208-2` 上按验收条件（Redpanda、Elasticsearch 在系统 `127.0.0.1`，经 `localPorts` 访问）重新跑过，包括单窗口、双窗口、owner 窗口失联后接管、关掉拉起服务的窗口后重建这几种情况下新建议题都能被全局搜索找到。还没验过的条目会如实写，不会标成已通过。

## 已知问题

- **现场安装的服务要在系统的回环地址上**：Redpanda `127.0.0.1:9092`，Elasticsearch `127.0.0.1:9200`（见上文 `localPorts`）。设置页用 Kafka 协议（ApiVersions）检查 Redpanda、用 `/_cluster/health` 检查 Elasticsearch，只是端口能连上不算“已连接”。
- **任务数上限**：Dopame 限制每个应用最多 256 个任务（进程加线程）。Huly 随包服务较多，适配层已把每个 Node 服务的 V8 和 libuv 线程、MinIO（Go）、hulykvs（tokio）的工作线程限制为 2 个。平台说明在 CES `20261208-2` 镜像上，应用的任务数接近上限时，`localPorts` 转发可能中断，表现为 Redpanda 或 Elasticsearch 突然变成“未连接”，新版 acdes 已修复。`/__huly/api/status` 的 `tasks` 字段读本沙箱 cgroup 的 `pids.current`/`pids.max`；在 CES `20261208-2` 镜像上它返回 `null`（读不到），可在系统里看应用 scope 的 cgroup。实测双窗口时单个沙箱峰值约 229–248/256。测试中也遇到过 Redpanda、Elasticsearch 短暂变成“未连接”后自行恢复，在沙箱外同样能复现，不确定是否与此有关。
- **Redpanda 晚于 Huly 启动**：transactor 和 workspace 只在启动时建 Kafka 客户端。适配层每 10 秒检查一次，Redpanda 能用后会自动重启这两个服务（约 10–30 秒）。在这之前建工作区可能失败，稍后重试即可。如果接管 owner 的窗口不是拉起这两个服务的窗口，而 Redpanda 又在接管之后才连通，接管窗口无法重启它们，设置页的 Redpanda 一栏会提示“请关闭所有 Huly 窗口后重新打开”，照做即可。
- **全文搜索的范围**：议题能按标题搜到（CES 实测）。描述单独搜索、协同文档正文、聊天消息本轮没有单独验证；早期测试中文档正文和聊天文字没有在 Elasticsearch 里查到。核心功能清单只要求搜议题。
- **早期版本丢失的索引**：之前的版本在多窗口接管时可能在另一个窗口的沙箱里多起一个 fulltext，它连不上 account，会把新议题的索引事件确认后丢掉。现已修复；升级后第一次启动 fulltext 时，适配层会经 fulltext 自己的接口对每个工作区请求一次完整重建索引（数据目录里留下 `fulltext-reindex-v1.done`），把以前丢的议题找回来。重建期间搜索结果可能短暂不全。
- **关掉拉起服务的那个窗口**：Dopame 会结束该窗口的整个沙箱，随包服务（含共享的 PostgreSQL）也随之退出。其余窗口会在自己的沙箱里重新拉起随包服务，CES 实测约 30–45 秒后页面自动重连；恢复前原页面仍可见，恢复后可以继续操作，已保存的数据保留。
- **首次启动较慢**：transactor、collaborator 的服务包较大，慢机器上首次启动可能要 1–3 分钟，期间显示“随包服务尚未就绪”。完全退出再打开时，CES 实测分别约 6 秒和 63 秒就绪（慢的那次在等上一个 owner 的心跳过期）。
- 随包服务崩溃后由适配层按退避间隔（1 秒到 60 秒）自动重启。CES 实测 transactor 被强制结束后约 1 秒重启、约 2 秒页面重连，期间页面可能短暂空白，系统可能弹出“没有响应”提示，随后自行恢复。
- 设置页里输入的地址会先校验格式，格式不对时不会保存。

## 新功能

没有给 Huly 加产品功能。多出来的只是 Dopame 适配：设置页、外部服务健康检查、以及把多个进程收进同一个应用。

## 总管

没有声明给总管直接调用的功能（`actions`），本版本不申请“总管能调用”加分。

## 用了哪些 AI 工具

- Grok Bot（编写和修改本仓库中的适配层、脚本、配置与 README）
- Claude（代码审查，以及多窗口共享栈、崩溃恢复、外部服务检查相关的修复）

## 仓库结构

```
upstream/          原项目，git 仓库，固定在 v0.7.426
patches/           对原项目的补丁（看板空列默认显示，见其中 README）
src/               适配层
server.ts          薄 JS 后端入口
acde.config.jsonc  应用配置
vendor/            随包程序（prepare 脚本生成，不进 git）
LICENSE            上游 EPL-2.0
```

## 开发说明

按主办方要求，构建统一用 `acdev` 1.2.3 稳定版。`backend.localPorts` 只有 `1.2.3-ces.8` 起的版本才会保留进安装包；CI 构建后会报告这个字段是否还在（不在时给出警告，不让构建失败）。不要占用 18000、18081（其他项目在用）。不要 `git push`，除非选手明确要求把已测过的结果推上去。

独立跑后端（不经过 acdev runtime）可以用：

```sh
PORT=13000 ./scripts/run-standalone.sh
```

然后访问 `http://127.0.0.1:13000/__huly/api/status` 和设置页。页面来源在 Dopame 上是 `http://acde.local`；独立模式下由 `HULY_PUBLIC_ORIGIN` 指定。
