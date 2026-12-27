# PolyStrata poly.18 本机验收记录

2026-12-27 在 Windows 和 RTX 3070 Ti 8 GiB 上完成隔离验收并切换正式服务。**当前官方引擎为 v0.2.20-poly.18。** Gemma 26B、Qwen4 35B 和 Swift Qwen 均完成隔离推理。正式启动器仍选用 Gemma 26B。Mikuchin、Launcher 和 Android 版本保持 0.7.4，Android versionCode 保持 704。

## 版本与环境

- [上游正式版本 v0.2.20-poly.18](https://github.com/simplexai-labs/PolyStrata/releases/tag/v0.2.20-poly.18) 对应提交 `1d358f5cc985e559ff9ec0517c23836cb659e4a5`。已核对带注释标签实际指向的提交和包内 BUILD.json。官方源码无本地修改。
- Windows 包 `strata-poly-windows-x64-932700327a247a50.zip` 共 141,403,554 字节。SHA-256 为 `963bcf47bf0670d9e422ac0569669d0fc5ae93736b1619c52b5009f5e760e701`，与官方发布值一致。包支持 CUDA 13 和 SM86，两份 cuBLAS DLL 与私有运行环境一致。
- 独立源码、二进制、测试结果和候选启动器在 Git 忽略的 `runtime/polystrata-v0.2.20-poly.18/`。下文测试文件均相对此目录。旧版基线为 `v0.2.20-poly.12`，提交 `461eeedf3863208539302fe731624cfc2dbfd16e`。
- 沿用本机 Python 3.12 环境。两版上游的运行依赖文件相同。本机 Pillow 为 12.3.0，上游对 Python 3.12 指定 13.0.0。本次没有改动共享 Python 环境。

## 真实模型

Gemma 4 MeroMero 26B Q4_K_M 保持 131072 上下文、14 线程、INT8 KV、4 个会话缓存槽和 1024 MiB 显存预留。隔离进程使用独立日志、独立 KV 目录和专家配置副本。每轮先检查生产任务和 GPU 占用，独占本机 GPU 锁，测试完毕通过私有 STOP 退出。

| 检查 | 实测结果 |
| --- | --- |
| 文本与流式回答 | 算术正确，SSE 有正文及结束帧 |
| CPU 视觉 | 红色色块识别为 Red，日志确认使用 CPU |
| 自动工具调用 | 返回 generate_image 调用及可解析的 JSON 参数，仅验证模型输出，未执行工具 |
| KV 交接 | 保存 25 个 token，卸载、重载后恢复 25 个，文件 334,505,796 字节。保存 273.5 ms，恢复 565.4 ms，均不含重新加载模型的时间 |
| 长文本检索 | 16,839 和 130,939 个输入 token 均找回开头的 MARIGOLD，预填充各耗时 7.10 秒和 104.25 秒。最长一次输出 4 个 token，无提示缓存命中 |
| Qwen4 35B Q4_K_M | 8192 上下文，文本、SSE 和 CPU 视觉通过 |
| Swift Qwen3.8 Flash Next Q2_0 | 8192 上下文，两分片模型文本及 SSE 通过。该配置未启用视觉 |
| 完整服务栈 | 使用独立 Supervisor、Worker 和 Gateway 通过真实 Gemma 非流式与 SSE 请求。健康检查返回 poly.18、131072、Worker 就绪，未鉴权健康请求返回 401。无子进程重启，停机后测试端口均释放 |

长文用重复的合成材料测试一次关键词检索，不能据此推断任意长文的准确率或持续运行稳定性。KV 验收只覆盖同版本内的单槽保存恢复。结果见 `real-test/result.json`、`gemma-131k/result.json`、`qwen4/result.json`、`swift/result.json` 和 `real-stack/result.json`。

## Gemma 同机对比

每版独立启动两轮，主对比采用 poly.12 → poly.18 → poly.18 → poly.12 的顺序。每次加载后先预热，使用相同提示词、温度 0 并关闭思考。另测两轮仅在隔离配置里设置 `STRATA_POLY_WIN_DIRECT=0` 的 poly.18。表中为每组两轮的算术平均。

| 指标 | poly.12 | poly.18 默认 | poly.18 关闭直接读取 |
| --- | ---: | ---: | ---: |
| 进程启动到模型就绪，秒 | 7.76 | 16.82 | 6.80 |
| 3,937 token 预填充，token/s | 1,418.2 | 2,058.6 | 1,482.8 |
| 短回答生成 96 token，token/s | 59.4 | 55.2 | 56.5 |
| 长回答生成 384 token，token/s | 41.1 | 40.1 | 39.9 |

默认设置下长文预填充平均提高约 45%，长回答生成约慢 2%。新版在这两轮启动时把约 12.7 GiB 的专家权重读入锁页内存，读取过程约 10 秒。关闭直接读取缩短了加载时间，也减小了预填充优势。候选配置保留上游默认行为。模型冷启动、文件缓存和桌面负载未严格控制，短样本差异仅供本机参考。原始数据见 `ab-poly12-poly18/results.json` 和 `ab-win-direct-off/results.json`。

## 回归与切换

切换后用正式工作区源码复跑 Gateway 298 项、Web 160 项、启动器 JavaScript 22 项及隔离端口上的官方 Mock 传输，全部通过。候选启动器的 Rust 13 项测试、Tauri Debug 内嵌资源构建和独立 Mock 自测通过，正式 EXE 与候选文件哈希相同。上游 Gemma、Inkling、slots 和工具解析测试共 130 项，126 项通过，3 项缺少 Inkling tokenizer，1 项因 Windows 符号链接权限跳过。测试未提交付费请求。

原工作区仓库检查有两项仍依赖固定的 Android 六按钮布局，另一项要求当前发布说明包含准确的引擎版本。按实际动态导航更新了测试，补全了版本说明，未改 Android 功能。Launcher 测试改为核对 Gateway 的完整引擎版本。正式工作区 14 项版本来源一致，仓库 10 项检查全部通过，官方子模块工作区干净，标签、提交和 Git 索引一致。

## 正式服务验收

1. 管理端确认空闲，聊天、图片和视频均无待处理任务。用户通过托盘安全退出后，Supervisor 报告 stopped，Worker 心跳已停止，两个服务端口均释放。持有 Supervisor、Worker 和 GPU 锁完成离线切换。
2. 首次切换时，旧版 PowerShell 子进程找不到 `Get-FileHash`，离线脚本自动恢复了 poly.12。已核对原始文件、启动器和配置摘要，确认 SQLite 备份仍与原库数据一致。改用可用的 `pwsh.exe` 执行相同的 CUDA 校验脚本，两份 DLL 的 SHA-256 均符合预期。随后用 `scripts/native-polystrata.ps1 pin` 完成正式切换。
3. 18:37 通过 `runtime/tauri-target/debug/mikuchin.exe --background` 启动正式服务。引擎日志确认从 poly.18 的 `prebuilt/strata-poly.exe` 加载 Gemma，权重加载用时 13.1 秒，131072 上下文就绪。18:52 达到 900 秒空闲时限，模型正常卸载，退出码 0。23:07 复查时 Supervisor 仍为 running，健康故障和子进程重启均为零。当前模型按需重载，未为验收向正式会话插入消息。
4. 正式 Gateway 保持原 LAN 设置并监听 15239，官方服务仅监听 127.0.0.1:15240。首页缓存键及版本脚本均显示 poly.18，未鉴权的健康请求返回 401，本机管理端空闲检查通过。启动器进程、子进程归属、映像摘要和 Worker 心跳均已核实。
5. 三个注册模型和活动配置仅调整了引擎、视觉、专家配置副本及日志所在的版本目录。原 tokenizer、模型权重、推理参数和启动器偏好均保留。六份数据库的 quick_check 全部正常，重启后逐表核对所有持久化记录与备份一致。唯一增加的是 Worker 正常上线时写入的单行 `worker_status`，已核对 PID 及心跳时效。

## 备份与回退

切换前的启动器、配置、启动器偏好及六份 SQLite 在线备份位于 `runtime/polystrata-v0.2.20-poly.18/pre-deploy-backup/`。本机记录包括演练日志 `rehearsal.log`、离线切换日志 `deployment-retry.log`、上线检查结果 `deployment-check.json` 及源文件副本 `original-sources/`。配置和数据库备份纳入启动器现有的分级数据清除范围。

如需回退，先确认空闲并通过托盘安全退出，保留切换后产生的新配置及数据。用 `scripts/native-polystrata.ps1 pin -Tag v0.2.20-poly.12 -ExpectedCommit 461eeedf3863208539302fe731624cfc2dbfd16e` 恢复旧指针，恢复对应的引擎路径、启动器和版本标识，再验证端口和服务状态。数据库备份仅供故障恢复，不能覆盖后续任务或重放收费请求。未提交、推送、打标签或发布安装包。
