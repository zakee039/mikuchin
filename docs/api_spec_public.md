# 图像与音视频生成开放 API 规范

本规范定义了一套兼容 OpenAI 风格的图像与音视频生成 HTTP API，统一支持 **同步/异步多图参考生成（Qwen-Image 2.1）** 与 **异步音视频生成（MiniMax H3）**。

---

## 1. 基础信息与鉴权

| 项目 | 说明 |
| :--- | :--- |
| **Base URL** | `https://api.openai.com/v1`（实际接入时替换为你的服务地址） |
| **API Key** | `sk-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx` |
| **鉴权请求头** | `Authorization: Bearer <API_KEY>`（或 `X-API-Key: <API_KEY>`） |
| **支持请求格式** | `application/json`、`multipart/form-data`（支持 CORS 跨域） |
| **健康检查** | `GET /health`（免鉴权，返回 `{"status": "ok"}`） |

> [!NOTE]
> **文件生命周期策略**
> - 生成结果在服务端内存中保留 **30 分钟**，支持下载中断后重复拉取；到期后自动过期释放，也可通过 `DELETE` 接口手动提前销毁。
> - 大文件上传上限与同步超时受反向代理/网关配置约束，视频生成与高并发批量出图建议优先使用异步接口。

---

## 2. 模型列表

### `GET /v1/models`
查询当前可用模型列表。

| Model ID | 类型 | 说明 | 默认步数 | 适用场景 |
| :--- | :--- | :--- | :---: | :--- |
| `qwen-image-2.1` | 图像 | Qwen-Image 2.1 + 姿态迁移 LoRA | `25` | 默认；带 3D 素体/姿势参考图的多图合成 |
| `qwen-image-2.1-base` | 图像 | Qwen-Image 2.1 原生底模（无 LoRA） | `25` | 常规文生图、背景替换、普通图像编辑 |
| `qwen-image-2.1-fp8` | 图像 | Qwen-Image 2.1 FP8 全能版 | `20` | 通用文生图与图像编辑 |
| `minimax-h3` | 音视频 | MiniMax H3 + 8 步 Turbo 加速（含 32kHz 立体声） | `8` | 默认；快速生成音画同步视频 |
| `minimax-h3-base` | 音视频 | MiniMax H3 标准原版（无 Turbo） | `20` | 高画质音视频生成（推荐 `1280x736` / `1344x768`） |

---

## 3. 图像生成 / 编辑接口

支持 **0–8 张参考图** 自动适配：0 张走文生图，1–8 张走多图参考编辑/合成。

### 3.1 同步接口（OpenAI Images API 兼容）
- `POST /v1/images/edits`
- `POST /v1/images/generations`

#### 请求参数（JSON 或 Multipart 均可）

| 参数 | 类型 | 必填 | 默认值 | 说明 |
| :--- | :--- | :---: | :--- | :--- |
| `prompt` | string | 是 | - | 正向提示词 |
| `model` | string | 否 | `qwen-image-2.1` | 见第 2 节图像模型列表 |
| `image` / `images` / `image[]` / `image1`~`image3` | File / string / array | 否 | 无 | 0–8 张参考图。Multipart 可重复传 image 字段；JSON 支持 `data:image/...;base64,...`、纯 Base64 或 `http(s)://` 图片 URL |
| `negative_prompt` | string | 否 | `""` | 负向提示词 |
| `size` | string | 否 | `1024x1024` | 输出尺寸（如 `1024x1024`、`768x1152`），自动对齐 32 倍数（范围 `256`–`2048`） |
| `steps` | integer | 否 | 按模型默认 | 采样步数 |
| `cfg` | number | 否 | `1.0` | CFG 引导系数 |
| `seed` | integer | 否 | 随机 | 随机种子 |
| `response_format` | string | 否 | `b64_json` | `b64_json` 返回 Base64；`url` 返回临时下载链接 |
| `async` | boolean | 否 | `false` | 设为 `true`（或 URL 加 `?async=true`）将转异步模式返回 `202` |

#### 成功响应（`200 OK`）
```json
{
  "created": 1796713646,
  "model": "qwen-image-2.1",
  "seed": 1133758558,
  "file_id": "img_db3f1887cc96655498e4",
  "file_url": "https://api.openai.com/v1/files/img_db3f1887cc96655498e4",
  "data": [
    { "b64_json": "<base64 PNG>" }
  ]
}
```
*(若 `response_format="url"`，则 `data` 内为 `[{ "url": "https://api.openai.com/v1/files/img_..." }]`。)*

---

### 3.2 异步出图接口（推荐用于高并发 / 批量任务）

1. **提交任务**：`POST /v1/images/jobs`（参数同 3.1，固定异步）
   - 响应 `202 Accepted`：
   ```json
   {
     "id": "imgjob_c47d6677506262feeb1c",
     "object": "image.job",
     "status": "in_progress",
     "model": "qwen-image-2.1",
     "created_at": 1796713646
   }
   ```
2. **轮询状态**：`GET /v1/images/jobs/{id}`
   - `status` 枚举：`queued` → `in_progress` → `completed` / `failed`
   - 完成后返回 `seed`、`file_id`、`file_url`；失败时返回 `error.message`。
3. **下载成图**：`GET /v1/images/jobs/{id}/content`（或 `GET /v1/files/{file_id}`）
   - 返回原始 `image/png` 二进制流，30 分钟内可重试下载。
4. **手动销毁**：`DELETE /v1/images/jobs/{id}`（或 `DELETE /v1/files/{file_id}`）
   - 返回 `{"id": "...", "deleted": true}`。

---

## 4. 音视频生成接口（全异步）

对齐 OpenAI Videos API 风格，支持 **文生视频（T2V）**、**单首帧/单尾帧图生视频（I2V）**、**首尾帧过渡（FL2V）** 及 **原生立体声音轨**。

### 4.1 提交视频任务
- `POST /v1/videos`

#### 请求参数（JSON 或 Multipart 均可）

| 参数 | 类型 | 必填 | 默认值 | 说明 |
| :--- | :--- | :---: | :--- | :--- |
| `prompt` | string | 是 | - | 画面/分镜/运镜描述；可在末尾加 `Audio: ...` 控制人声、音效、配乐或静音 |
| `model` | string | 否 | `minimax-h3` | `minimax-h3`（8 步 Turbo）或 `minimax-h3-base`（20 步原版） |
| `first_frame` / `input_reference` / `image` / `image1` | File / string | 否 | 无 | 可选首帧参考图（Multipart 文件或 Base64 / Data URL / HTTP URL） |
| `last_frame` / `image2` | File / string | 否 | 无 | 可选尾帧参考图（首帧与尾帧均可单独省略） |
| `seconds` | number | 否 | `5` | 目标时长（`1`–`15` 秒），按 24fps 自动对齐至 `17k+5` 帧网格（如 2s→56帧，5s→124帧） |
| `size` | string | 否 | `864x480` | 分辨率（自动对齐 32 倍数）；高画质推荐 `1280x736` 或原生 `1344x768` |
| `audio` | boolean | 否 | `true` | 是否生成并封装原生音轨；设为 `false` 导出纯画面无声 MP4 |
| `steps` | integer | 否 | 按模型默认 | 采样步数（Turbo 推荐 `8`，原版推荐 `20`） |
| `seed` | integer | 否 | 随机 | 随机种子 |

#### 成功响应（`202 Accepted`）
```json
{
  "id": "vid_0f9c3f7d8ba82ff09ae3",
  "object": "video",
  "status": "queued",
  "model": "minimax-h3",
  "created_at": 1796706057,
  "seconds": 5.2,
  "frames": 124,
  "size": "864x480"
}
```

### 4.2 轮询状态
- `GET /v1/videos/{id}`
- 返回：
```json
{
  "id": "vid_0f9c3f7d8ba82ff09ae3",
  "object": "video",
  "status": "completed",
  "model": "minimax-h3",
  "created_at": 1796706057,
  "seconds": 5.2,
  "frames": 124,
  "size": "864x480",
  "seed": 981874776
}
```
*(状态枚举：`queued` / `in_progress` / `completed` / `failed`)*

### 4.3 下载成片 MP4
- `GET /v1/videos/{id}/content`
- 返回 `video/mp4` 二进制流，完成后保留 **30 分钟** 可随时重试下载。

### 4.4 手动销毁
- `DELETE /v1/videos/{id}`
- 立即释放缓存，返回 `{"id": "vid_...", "deleted": true}`。

---

## 5. 状态码与错误格式

所有错误统一返回 JSON：
```json
{
  "error": {
    "message": "错误详情",
    "type": "invalid_request_error | authentication_error | server_error"
  }
}
```

| HTTP 状态码 | 含义 |
| :---: | :--- |
| `200` | 同步生成成功、状态查询成功、文件下载成功或删除成功 |
| `202` | 异步任务已接收并排队 |
| `400` | 请求参数缺失（如 `prompt` 为空） |
| `401` | 缺少或无效的 API Key |
| `404` | 路径不存在，或任务/文件已过期/已删除 |
| `409` | 任务尚未 `completed`，暂不可下载 `/content` |
| `500` | 推理执行失败或服务端内部错误 |

---

## 6. 调用示例

### cURL（同步多图参考生成）
```bash
curl -X POST https://api.openai.com/v1/images/edits \
  -H "Authorization: Bearer $OPENAI_API_KEY" \
  -F "model=qwen-image-2.1" \
  -F "prompt=保持图1人物五官，穿图2服装，采用图3姿势，写实摄影" \
  -F "image=@portrait.png" \
  -F "image=@costume.png" \
  -F "image=@pose.png"
```

### Python（异步出图 + 异步图生视频）
```python
import os
import time
import requests

BASE_URL = os.getenv("OPENAI_BASE_URL", "https://api.openai.com/v1")
API_KEY = os.getenv("OPENAI_API_KEY", "sk-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx")
HEADERS = {"Authorization": f"Bearer {API_KEY}"}

# 1. 异步三图合成
with open("portrait.png", "rb") as f1, open("costume.png", "rb") as f2, open("pose.png", "rb") as f3:
    job = requests.post(
        f"{BASE_URL}/images/jobs",
        headers=HEADERS,
        data={"model": "qwen-image-2.1", "prompt": "保持图1人物五官，穿图2服装，采用图3姿势，写实摄影"},
        files=[("image", f1), ("image", f2), ("image", f3)],
    ).json()

while True:
    st = requests.get(f"{BASE_URL}/images/jobs/{job['id']}", headers=HEADERS).json()
    if st["status"] == "completed":
        img = requests.get(f"{BASE_URL}/images/jobs/{job['id']}/content", headers=HEADERS)
        open("out.png", "wb").write(img.content)
        requests.delete(f"{BASE_URL}/images/jobs/{job['id']}", headers=HEADERS)
        break
    if st["status"] == "failed":
        raise RuntimeError(st["error"])
    time.sleep(2)

# 2. 异步首帧图生视频
with open("out.png", "rb") as f1:
    vjob = requests.post(
        f"{BASE_URL}/videos",
        headers=HEADERS,
        data={
            "model": "minimax-h3",
            "prompt": "镜头缓慢推近，人物自然微笑转头。Audio: subtle natural room tone, no background music.",
            "seconds": 5,
            "size": "1280x736",
            "audio": "true",  # 设为 "false" 导出无音轨 MP4
        },
        files={"first_frame": f1},
    ).json()

while True:
    vst = requests.get(f"{BASE_URL}/videos/{vjob['id']}", headers=HEADERS).json()
    if vst["status"] == "completed":
        vid = requests.get(f"{BASE_URL}/videos/{vjob['id']}/content", headers=HEADERS)
        open("out.mp4", "wb").write(vid.content)
        requests.delete(f"{BASE_URL}/videos/{vjob['id']}", headers=HEADERS)
        break
    if vst["status"] == "failed":
        raise RuntimeError(vst["error"])
    time.sleep(5)
```
