# 核心功能本机验证

记录时间：2026-12-04 02:15 左右（Asia/Shanghai）。本机没有可用的 acdev runtime 窗口（`libpipewire-0.3.so.0` 缺失），因此没有在 Dopame 应用窗口里点选界面。验证是通过同源适配层 `http://127.0.0.1:13000` 做的 API 和 HTTP 检查。

| 条目 | 本机结果 | 说明 |
| --- | --- | --- |
| 1. 首次建工作区和账号 | 部分通过（API） | `signUp` / `login` 成功，并用 `createWorkspace` 建了工作区 `Dopame Test`（url `dopametest`）。工作区后来变成 `active`。但初始化脚本在连 Redpanda 时失败（`ECONNREFUSED 127.0.0.1:9092`），`processingMessage` 仍记录了这次失败，进度停在 40%。未在应用窗口里走完注册向导。 |
| 2. 建项目和议题，看板拖动 | 未验证 | 没有图形界面；工作区初始化未完成，未创建议题。 |
| 3. 两个窗口协同编辑文档 | 未验证 | 需要 Dopame 多窗口；本机 runtime 起不来。collaborator 服务已在 `127.0.0.1` 监听。 |
| 4. 频道里聊天实时同步 | 未验证 | 同上。transactor WebSocket 入口已反代到 `/_transactor`，创建工作区时返回的 endpoint 是 `ws://127.0.0.1:13000/_transactor`。 |
| 5. 全文搜索找到议题 | 未验证 | 依赖现场安装的 Redpanda 与 Elasticsearch。本机当时两者都未启动，设置页和状态接口正确报了未连接，fulltext 未拉起。 |

环境：

- 适配层：`PORT=13000 ./scripts/run-standalone.sh`（数据在 `.dev-data/`）
- 随包服务已起来：PostgreSQL、MinIO、hulykvs、account、transactor、collaborator、workspace、front、stats、rekoni，均绑 `127.0.0.1`
- `/__huly/setup` 在外部服务缺失时展示中文说明；`/?huly_enter=1` 能取到 front 的 HTML，并注入顶部提示条
- `GET /_accounts` 返回 405（只接受 POST），与官方健康检查一致
- 未占用 18000、18081；未改动 `/workspace/onlyoffice-dopame-migration` 与 `/workspace/node-red-dopame-migration`
- 未执行 `git push`
