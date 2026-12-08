# 官方 Dopame OS（Live ISO）验收进度

记录时间：2026-12-08，Asia/Shanghai（UTC+8）。

环境：官方 ISO `dopameos-20261205T020004Z-x86_64.iso`（sha256 85586ed0…0c88），QEMU 虚拟机，TCG 软件模拟（无 KVM），acdes 沙箱。

已确认：
- 随包服务（PostgreSQL、MinIO、hulykvs、transactor、account、collaborator、front、stats、rekoni）在 acdes 沙箱内可全部启动。
- 设置页能正确显示服务就绪；Redpanda / Elasticsearch 未安装时只给出现场安装提示。

本轮修复（针对 acdes 沙箱）：
- 代理回传 gzip 时去掉错误的 Content-Encoding；服务间地址统一用 127.0.0.1，不再依赖 acde.local。
- 多窗口通过 AF_UNIX 套接字共用同一套服务。
- 前端 index.html 去掉 libacde 不执行的 defer 脚本。
- 进入应用改为普通链接 `/__huly/enter`，进程内出页，不再被系统代理拦截，轮询也不再替换按钮。

待确认：
- 最新包（a0ca0882…）尚未在官方 Live 上安装；进入 Huly 并出现登录页尚未确认。
- 五项核心功能尚未在官方 Live 上逐项验收。实时聊天同步、全文搜索依赖现场安装的 Redpanda、Elasticsearch。
- 早先在开发机 acdev 上的 GUI 验收不等于干净 Dopame OS 上的验收。
