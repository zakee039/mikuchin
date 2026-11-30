# Mikuchin v0.5.4

主程序、Windows 启动器和 Android 客户端同步升级到 0.5.4，Android versionCode 为 504。官方引擎固定为 PolyStrata `v0.2.20-poly.5`。

## 生图任务

- 生图页现在显示连接、上传、等待生成结果、收到响应头、接收图片、保存和画廊登记。上传完成时显示参考图数量及字节数。服务商暂未返回响应头时，页面按秒显示已经等待的时间。
- 点击每条任务「删除记录」左侧的「日志」可以查看带时间的完整阶段记录和失败详情。运行中的任务也可以打开日志。刷新网页或切换设备后仍能按任务读取。旧任务可恢复的阶段取决于当时保存的时间戳和 Worker 日志。
- 参考图仍在浏览器内解码时会暂时禁用提交，避免快速点击造成参考图遗漏。

## Windows 用户数据迁移

已有 v0.5.3 部署在更新源码后，先从托盘「安全退出」旧启动器，再用项目虚拟环境从根目录执行：

```powershell
.\runtime\.venv\Scripts\python.exe scripts/migrate-user-data.py
.\scripts\stage-native-cuda-libraries.ps1
```

首条命令适用于旧数据仍在原位、目标 `user/` 为空的部署。它校验文件 SHA-256、SQLite 完整性及各表行数，更新模型配置中的本机路径，并输出原目录的备份位置。第二条命令面向项目固定的 Windows SM86 引擎，会核验引擎同目录的两项 cuBLAS 依赖。

| 内容 | 新位置 |
| --- | --- |
| 聊天记录、Turn 数据库、聊天 API 配置 | `user/` |
| 角色卡、世界书与角色参考图 | `user/character/` |
| 生成图、画廊、任务日志、上传参考图及生图服务配置 | `user/images/` |
| 模型配置与启动器设置 | `user/config/`、`user/launcher/` |
| 服务日志与 KV 交接 | `user/logs/`、`user/kv-handoffs/` |

## 发布资产

提供 Windows 启动器 EXE、NSIS 安装包、签名 APK 和 SHA-256 清单。Windows 安装包需要另行准备后端、运行时和模型。APK 已核对版本号与上一版签名证书。沿用 v0.5.3 对本机安全软件隔离的上游测试文件的处理，本次暂缓提供含完整官方子模块的源码 ZIP。
