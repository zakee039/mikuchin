# Mikuchin v0.5.5

主程序、Windows 启动器、Android 客户端统一为 0.5.5，Android versionCode 505。官方引擎升级至 PolyStrata `v0.2.20-poly.6`（`ce7010d6cd1e15e6defed027360fd49de9afb246`），保持官方子模块零修改。

## 引擎更新

- 同步上游长 Prompt 检查点锁页内存优化、Gemma 4 合并 Prefill 修复及输出控制标记解析修复；包含 CUDA 内核、专家计算与 Inkling 2 等上游更新。
- 保留 131072 context、14 CPU threads、INT8 KV 及 4 RAM cache slots；独立生图、会话和工具调用架构不变。
- 已完成独立 GPU A/B、SSE、CPU 视觉、自动 Tool Calling、KV 保存／卸载／加载／恢复验证；单轮速度数据受后台负载和缓存影响，不作确定性能承诺。
- 正式切换后模型成功加载、服务健康；五份 SQLite 备份校验通过，旧运行环境保留。

详见 [引擎验收记录](NATIVE_POLYSTRATA_V0220_POLY6_2026-11-30.md)。本版本先提交 GitHub 源码与 Tag，不创建 GitHub Release 或上传资产。

## 本机构建与校验

- Windows EXE 与 NSIS 安装包均已重建，内部 ProductVersion 为 0.5.5。
- Android assembleRelease / testReleaseUnitTest 成功；签名证书 SHA-256 与 0.5.4 一致，包名 com.mikuchin.client、versionName 0.5.5、versionCode 505。
- 本地构建产物位于 dist/release；未上传 GitHub Release。
