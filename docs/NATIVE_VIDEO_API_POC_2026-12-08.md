# 视频 API 第一版（未发布）

- 使用独立的 VideoJobs SQLite 队列及 Gateway 内后台线程，不修改 PolyStrata，不使用本地 GPU；单服务、单个远端生成任务，其他任务本地排队。
- 采用用户提供的异步 Videos 协议：POST /v1/videos 文生视频 JSON，图生视频 multipart first_frame，首尾帧 multipart first_frame + last_frame；GET /v1/videos/{id} 与 GET /v1/videos/{id}/content。默认 5 秒、864x480，时长 1–15 秒，宽高为 32 的倍数，本地限制每边 32–4096、总像素 900 万。
- 配置在 user/video/service.json，任务在 user/video/video-jobs.sqlite3。服务端保存密钥，鉴权 GET 不返回密钥，仅本机允许配置；既有相同 Base URL 生图服务密钥可本机复用。
- 单张首尾帧 4 MiB、两张合计 5 MiB，后端验证并转换为 JPEG（最长边 2048、保持比例）。音频描述作为 Audio: 提示词追加，不作为独立 API 参数。
- 提交前持久化 request_id；远端 ID 落库后轮询。提交结果不确定或提交时重启标记 unknown，不重发收费 POST。远端失败、过期及查询/下载失败区分，手工恢复只继续原 ID。
- 下载优先、自动保存 MP4，128 MiB 上限、流式写入、长度及 MP4 顶层容器结构检查、fsync、持久化下载完成标志及原子重命名。断电/断网导致供应商已删除视频而本地未完整接收时不能保证恢复；不会重新生成。不得把容器检查当作实际解码测试。
- 视频页任务列表可播放、下载本地成片，预览使用 Bearer 鉴权的本地 Blob（按需整文件读取，尚未实现 Range/流式播放器）。关闭预览回收 Object URL。
- 不包括多供应商、统一画廊、聊天调用、本地视频模型、服务商取消接口、Android/Windows 打包或 GitHub 发布。真实 API 生成需用户主动触发计费任务。
