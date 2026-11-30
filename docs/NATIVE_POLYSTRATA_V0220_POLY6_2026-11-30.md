# PolyStrata v0.2.20-poly.6 候选验收（2026-11-30）

状态：候选验收及正式切换均完成（2026-11-30）。以下第一段为切换前基线。Mikuchin 仍为 v0.5.4，正式 submodule v0.2.20-poly.5 / d62dfacbe185dfbb447e79c5fb1091ae189afc64。官方候选 v0.2.20-poly.6 / ce7010d6cd1e15e6defed027360fd49de9afb246，独立 worktree 与运行环境位于 ignored `runtime/polystrata-v0.2.20-poly.6/`。未修改官方源码，未发布或提升产品版本。

## 校验

- 官方 Windows ZIP SHA256 `937f0d9ac763498bc331d39fa8332b10ea153fc8b864f06e5e4d63b962a875ab`，CUDA 13.0 支持 SM86，cuBLAS DLL 与私有 runtime 一致。复用 tokenizer 和模型，保留 131072 context / 14 threads / INT8 KV / 4 cache slots。
- Gateway 191/191，仓库测试 10/10，Web tests exit 0，官方 Gemma/Inkling/slots/native tool parser 128 项（124 通过、4 跳过）。隔离 15340/15349 mock transport PASS。
- RTX 3070 Ti 同一配置、单轮 A/B（后台游戏/系统负载和缓存冷热未控制）：29 prompt tokens / 96 output decode 22.1→31.2 t/s；3929 prompt tokens prefill 614.8→820.4 t/s、96 output decode 19.2→45.4 t/s。不可视为引擎本身的确定性能提升；未做 131K 满上下文测试。
- 双版本真实 SSE、CPU vision（红色图识别 Red）、auto generate_image Tool Calling（仅解析，不执行）、25-token KV save / unload / load / restore 全通过。KV 文件 334505796 bytes；.5 保存 370.8 ms / 恢复 4583.8 ms，.6 保存 384.1 ms / 恢复 4765.2 ms。独立引擎正常 STOP。实测数据 `real-ab-5/result.json`、`real-ab-6/result.json`。
- 预切换五份 SQLite Online Backup 的 quick_check=ok；旧 Launcher、配置和候选生产 JSON 已保存。候选生产配置仍未覆盖正式 `user/config/`。切换前需重新检查安全门并刷新数据库备份。

## 阻塞及安全切换步骤

桌面有全屏程序覆盖托盘；未完成 Launcher 安全退出，不强杀、不操作游戏。正式 15239/15240 不变。`backend/polystrata` 有既存 `terminal/integrations/harness/tool_flow_e2e.py` 删除，官方 .6 对此文件无改动，完整删除补丁保存在候选 runtime `local-deletion.patch`；尚未恢复/覆盖。另有既存未追踪的 timeout 文档，不碰。

1. 检查 `runtime/.venv/Scripts/python.exe scripts/native-admin.py eligibility`，通过正式托盘安全退出，确认 Launcher 和 15239/15240 停止，重新备份五份 SQLite、配置及 Launcher。核实原删除补丁仍匹配并保留，恢复该官方测试文件以满足 clean upstream；不动其他本地修改。
2. `powershell -NoProfile -ExecutionPolicy Bypass -File scripts/native-polystrata.ps1 pin -Tag v0.2.20-poly.6 -ExpectedCommit ce7010d6cd1e15e6defed027360fd49de9afb246`。更新 README 三语、Gateway health、Launcher engine label、Web versions.js/index.html 缓存键和 CUDA staging script 的 .5 pin；原产品版本保持 0.5.4，除非用户另行授权升版。
3. 将候选配置同步为正式配置（仅引擎目录、tokenizer、profile、日志变更，保留当前用户配置的其他值；以最新正式文件为基线）。重建 Tauri Debug EXE（`npx tauri build --debug --no-bundle`，CARGO_TARGET_DIR 指向 runtime/tauri-target），运行 versioning check、submodule verify、回归及校验。失败应恢复旧 pin、配置及旧 Launcher，不删除用户数据；旧 .5 runtime 保留。
4. 正常启动 Launcher，验证健康、进程二进制路径、模型实际加载、SQLite 完整性和 admin eligibility，记录生产验收。未获授权不 push/tag/release。

## 正式切换结果（2026-11-30）

- 生产 Launcher 和服务退出后重新备份五份 SQLite，quick_check 全部 ok，切换前与备份表行数一致。恢复被隔离的官方测试文件，完整删除补丁保留；官方子模块 clean、已 pin `ce7010d6cd1e15e6defed027360fd49de9afb246`。
- 配置、README、Gateway、Web 缓存键、Launcher、CUDA staging 及固定 pin 测试同步至 .6；产品版本仍 0.5.4。仓库 10/10、Web 103/103、versioning 14 项、submodule verify 通过。Tauri Debug EXE 实际重新编译成功。
- 正式 Launcher PID 13868，strata-poly PID 12368，实际路径为 `runtime/polystrata-v0.2.20-poly.6/prebuilt/strata-poly.exe`。15239/15240 正常监听，Supervisor phase=running、health_failures=0、无 child restart，admin eligibility=true。真实模型 7.8s 加载完成，131072 context、14 threads、INT8 KV、4 RAM cache slots 保留。未触发付费请求。
- 旧运行环境与 pre-switch-backup 保留，可安全回滚。未 push/tag/release，原 v0.5.4 发行资产保持不变。
