# patches/

对 `upstream/`（hcengineering/platform，固定在 `v0.7.426`）的改动，一个补丁一件事。构建时再打上去，不直接改写 `upstream/`。

当前没有需要改上游源码的补丁。

子进程里的 Node 服务默认会监听 `0.0.0.0`。我们没有为此改上游，而是在适配层用 `src/listen-localhost.cjs` 作为 `node --require` 预加载，把 `listen()` 改成只绑 `127.0.0.1`。随包的服务二进制来自同一版本的官方 Linux 镜像（`hardcoreeng/*:v0.7.426`），由 `scripts/prepare-vendor.sh` 取出，避免在本机构建整个 Rush 单仓。
