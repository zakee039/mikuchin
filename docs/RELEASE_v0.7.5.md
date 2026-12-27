# Mikuchin v0.7.5

2026-12-27 · [GitHub Release 和下载](https://github.com/zakee039/mikuchin/releases/tag/v0.7.5)

主程序、Windows 启动器和 Android 客户端统一为 **0.7.5**，Android versionCode 为 **705**。此次正式版包含 0.7.3 源码标签和 0.7.4 本地构建中的改进。

## 自上个正式版 0.7.2 以来的变化

- 官方引擎升级到 [PolyStrata v0.2.20-poly.18](NATIVE_POLYSTRATA_V0220_POLY18_2026-12-27.md)，保留原模型配置。已用 Gemma 26B、Qwen4 35B 和 Swift Qwen 验证本地推理。
- [批量生图](NATIVE_RANDOM_SUBSET_DUAL_PORTRAIT_2026-12-10.md)支持姿势、两个人像和两套服装。每个位置可固定、按筛选条件随机或留空。使用该模式时，服务商需支持五张参考图，并接受空位使用的 10×10 白色 PNG。
- [素材库筛选和生图重试](RELEASE_v0.7.3.md)支持服装标签交集、分级分类和按计费设置处理失败任务。已知异步任务 ID 可继续查询。
- Windows 启动器增加[两级本机数据清除](NATIVE_USER_DATA_RESET_2026-12-14.md)。普通清除保留配置，完整清除还会移除配置和凭据。两种模式都会删除本机对话、角色卡和画廊，请事先备份。

## 下载与升级

- 主程序请选 `Mikuchin-Main-v0.7.5-source.zip`，其中包含固定版本的官方 PolyStrata 运行源码。GitHub 自动生成的源码压缩包不含子模块内容。
- 因[此前的本机安全告警](RELEASE_v0.5.3.md)，主程序 ZIP 排除了上游可选的 `terminal/integrations/harness/tool_flow_e2e.py` 集成测试。该测试不参与服务运行。官方子模块的提交指针保持不变，压缩包内的 `OFFICIAL_POLYSTRATA_PIN.txt` 和发布清单均列出此例外。
- Windows x64 提供独立启动器和 NSIS 安装包。两者都需要已配置的 Mikuchin 后端、Python、CUDA、引擎和模型环境。升级前请等待任务完成，再从托盘安全退出。
- Android arm64-v8a 保留应用 ID `com.mikuchin.client`。APK 签名证书与 0.7.2、0.7.4 一致。
- `Mikuchin-v0.7.5-release-manifest.json` 记录源码提交、组件版本、文件大小与 SHA-256。

## 构建验证

- 14 处版本来源均与 `versions.json` 一致。Gateway 298 项、Web 160 项、启动器前端 22 项、Rust 13 项、仓库 10 项、Android 2 项测试通过。
- 本机启动器和从 NSIS 安装包中解出的启动器均通过隔离自检。测试使用模拟引擎，检查服务启动、首页、鉴权和正常退出。
- Windows 正式入口已完成安全切换，确认 0.7.5 首页正常、Gemma 已加载、Worker 心跳正常，健康接口拒绝未授权请求。
- 已核对 `Mikuchin-Android-v0.7.5.apk` 的版本、包名、架构和签名，未做 Android 真机覆盖安装。批量生图验证使用模拟服务商，未发起收费请求。
