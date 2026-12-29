# Bili Skip Self Helper

本地转写服务：接收 `bvid` / `cid` / `page`，下载该视频的音轨，用 faster-whisper 转写成带时间戳的分段文本，返回给 Chrome 扩展。

- 仅在 `127.0.0.1` 绑定，不对外暴露；
- 优先 GPU，失败自动回退 CPU；
- 支持完整转写或只处理候选时间区间；
- 缓存只保存文本分段，不保存音频；
- 不会自动开机启动。

## 环境要求

- Python 3.10+
- 能访问 B 站和 Hugging Face（首次下载 Whisper 模型）
- 有 NVIDIA 显卡时建议安装 GPU 版依赖；没有也能用 CPU，但转写会慢很多

## 安装

```powershell
cd helper
python -m venv .venv
.\.venv\Scripts\Activate.ps1

# CPU / 基础依赖
pip install -r requirements.txt

# 可选：NVIDIA GPU 加速（约 1.3 GB 的 CUDA 运行库）
pip install -r requirements-gpu.txt
```

> 注意：`av` 被固定为 `16.0.0`，因为 `faster-whisper 1.2.1` 仍向 PyAV 传 `metadata_errors`，而 PyAV 19 已移除该参数。

## 启动

### 后台启动（推荐）

使用 `pythonw.exe` 运行 `launch.py`，不会打开控制台窗口，也不依赖控制台保持运行。日志在：

```text
helper.out.log
helper.err.log
```

在仓库根目录创建桌面快捷方式（Windows PowerShell）：

```powershell
$helper = (Resolve-Path .\helper).Path
$pythonw = Join-Path $helper '.venv\Scripts\pythonw.exe'
$launch = Join-Path $helper 'launch.py'
$desktop = [Environment]::GetFolderPath('Desktop')
$shell = New-Object -ComObject WScript.Shell
$shortcut = $shell.CreateShortcut((Join-Path $desktop '启动 Bili 转写服务.lnk'))
$shortcut.TargetPath = $pythonw
$shortcut.Arguments = "`"$launch`""
$shortcut.WorkingDirectory = $helper
$shortcut.Save()
```

之后双击“启动 Bili 转写服务”即可。系统重启后需要手动启动，本项目不会把它加入开机启动项。

### 前台调试

`start.cmd` 会打开控制台并配置 CUDA DLL 路径；关闭控制台会停止服务，只建议调试时使用：

```powershell
$env:HELPER_TOKEN = "my-secret"     # 可选；设置后扩展里要填一样的令牌
.\start.cmd
```

也可以直接运行 uvicorn：

```powershell
.\.venv\Scripts\Activate.ps1
$env:HELPER_TOKEN = "my-secret"
$env:WHISPER_DEVICE = "cpu"          # 如果没装 GPU 版依赖，建议显式指定 CPU
python -m uvicorn app:app --host 127.0.0.1 --port 8765
```

`WHISPER_DEVICE=auto` 时会优先尝试 CUDA；如果 CUDA 运行库缺失，会自动回退到 CPU（会先失败一次再切换）。

验证：

```powershell
curl http://127.0.0.1:8765/health
```

应返回类似：

```json
{"ok":true,"model":"small","device":"auto","language":"zh"}
```

## 环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `HELPER_TOKEN` | 空 | 设置后请求必须带 `X-Helper-Token`，扩展设置里填相同值 |
| `WHISPER_MODEL` | `small` | `tiny` / `base` / `small` / `medium` / `large-v3`；越大越准越慢 |
| `WHISPER_DEVICE` | `auto` | `auto` / `cpu` / `cuda` |
| `WHISPER_COMPUTE_TYPE` | `auto` | `auto` / `int8` / `float16` 等 |
| `WHISPER_LANGUAGE` | `zh` | 留空则自动检测语言 |
| `BILI_COOKIE_FILE` | 空 | Netscape 格式的 cookies.txt，路径；遇到登录/地区/清晰度限制时使用 |
| `HELPER_PORT` | `8765` | 服务端口；`start.cmd` / `launch.py` / uvicorn 均使用 |
| `HELPER_CACHE_DIR` | `helper/cache` | 转写缓存目录 |
| `CACHE_TTL_DAYS` | `30` | 转写缓存有效期（按天） |

后台快捷方式不会继承临时终端变量。如果使用 `HELPER_TOKEN` / `BILI_COOKIE_FILE` / `WHISPER_DEVICE`，请把它们设置为 Windows 用户/系统环境变量，或写进自己的启动脚本。

## 关于 B 站音轨下载

优先直接调用 B 站 `playurl` 接口取 DASH 音轨，并在多个 CDN 备份地址中探测最快的一个下载；失败时再回退到 `yt-dlp`。若遇到登录/地区/清晰度限制，可用浏览器扩展导出 B 站 cookies 为 Netscape 格式，设置 `BILI_COOKIE_FILE` 指向它。

下载的音频只用于转写，位于临时目录，请求结束即删除。

## 接口

### `GET /health`

返回服务状态和模型信息。

### `POST /transcribe`

请求：

```json
{"bvid":"BV1xx411c7mD","cid":123456,"page":1,"title":"...","duration":600}
```

可选区间参数：

```json
{
  "bvid":"BV1xx411c7mD",
  "cid":123456,
  "page":1,
  "duration":600,
  "startSec":547.13,
  "endSec":614.13
}
```

响应：

```json
{
  "ok": true,
  "cached": false,
  "language": "zh",
  "segments": [
    {"start": 0.0, "end": 4.5, "text": "..."}
  ]
}
```

`startSec` 和 `endSec` 必须同时提供，返回的时间戳仍是视频绝对时间。候选窗口转写不会覆盖按 `cid` 的完整转写缓存；如果已有完整缓存，会直接切出区间内的分段。转写结果按 `cid` 缓存在 `helper/cache/{cid}.json`，模型或语言配置变化后自动失效。

### 局部转写实现说明

- 有完整缓存：直接按 `[startSec, endSec]` 切分 segments；
- 无完整缓存：下载完整音频，使用 faster-whisper 的 `clip_timestamps` 只对候选区间做识别；
- 当前仍会下载完整音频，后续可优化为只下载/解码候选片段；
- 区间请求不写完整转写缓存。

## 启动器说明

- `start.cmd`：前台调试，配置 NVIDIA DLL PATH 后运行 uvicorn；
- `launch.py`：后台启动器，由 `pythonw.exe` 运行；设置 PATH / `os.add_dll_directory`，重定向日志后运行 uvicorn；
- 扩展本身不能启动本机进程，因此启动入口是桌面快捷方式。

## 目录说明

```text
helper/
├─ app.py               FastAPI 服务
├─ launch.py            后台启动器（无控制台）
├─ start.cmd            前台调试
├─ requirements.txt     CPU/基础依赖
├─ requirements-gpu.txt GPU 加速依赖
├─ cache/               完整转写缓存（gitignore）
├─ helper.out.log       后台 stdout（gitignore）
└─ helper.err.log       后台 stderr（gitignore）
```
