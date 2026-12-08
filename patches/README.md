# patches/

对 `upstream/`（hcengineering/platform，固定在 `v0.7.426`）的改动，一个补丁一件事。构建时再打上去，不直接改写 `upstream/`。

| 补丁 | 作用 |
| --- | --- |
| `0001-kanban-show-empty-groups-default.patch` | Board（IssueKanban）默认打开「显示空分组」，使 Backlog / Todo / In Progress / Done / Canceled 列都出现，便于拖动验收。 |

运行时用的是官方镜像里预编译的 `vendor/**/model.json`，不直接编译 `upstream/`。因此同内容也由 `scripts/patch-vendor-model.py` 写进 `vendor/services/{transactor,fulltext}/model.json`（`prepare-vendor.sh` 末尾会调用）。

子进程里的 Node 服务默认会监听 `0.0.0.0`。我们没有为此改上游，而是在适配层用 `src/listen-localhost.cjs` 作为 `node --require` 预加载，把 `listen()` 改成只绑 `127.0.0.1`。随包的服务二进制来自同一版本的官方 Linux 镜像（`hardcoreeng/*:v0.7.426`），由 `scripts/prepare-vendor.sh` 取出，避免在本机构建整个 Rush 单仓。
