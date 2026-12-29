# Bili Skip Self

自用的 Chrome 扩展：识别 B 站视频里 **UP 主植入的广告片段**，播放到广告时自动跳过；同时提供自定义播放列表、连续播放和独立的播放列表管理页。

- 广告识别：**弹幕预筛 + 候选窗口局部转写 + LLM 校验**
- 播放列表：首页 / 搜索结果页 / UP 主空间卡片加入、右键加入、Popup 遥控、独立管理页
- 所有数据只保存在本机；不需要手动标注，不共享数据
- 扩展不会自动启动本地 helper；helper 由用户手动启动，推荐无控制台后台运行

> 仅用于个人学习与本地自用。请遵守 B 站用户协议，不要用于付费内容或规避平台权益。

## 功能概览

- 识别并跳过 UP 主口播、植入、品牌合作等广告片段
- 弹幕命中失败或低置信度时回退完整音频转写
- 视频页右下角结果面板默认始终最小化，在最小化状态下显示进度和结果
- 视频开始播放后自动进入 B 站网页全屏
- 支持自定义播放列表、连播、播完自动删除条目、空列表自动删除
- 单一列表时加入视频直接进唯一列表；多列表时提供下拉菜单选择
- 独立的播放列表管理页，支持增删改、条目上移/下移、**拖拽排序**
- 检测结果按视频缓存，支持撤销跳过和“不是广告”负反馈

## 工作方式

```text
视频页
  ├─ 解析 BV / 分P → cid、标题、时长
  ├─ 查询识别缓存
  ├─ 扩展后台获取弹幕 → 30 秒窗口 / 压缩摘要 / 时间码目标
  ├─ 本地生成候选区间（时间码锚点为强候选）
  ├─ 候选摘要交给 LLM 判断
  ├─ helper 只转写候选窗口（完整缓存命中时直接切片）
  ├─ LLM 校验 ASR 文本
  ├─ 确认一段广告后停止；否则回退完整转写 + LLM
  ├─ 结果按 cid 缓存
  └─ 播放到广告起点时，content script 跳到广告结束点
```

详细设计和算法说明见 [docs/DESIGN.md](docs/DESIGN.md)。

## 环境要求

- Windows 10/11（仓库自带 helper 的 Windows 启动脚本）
- Chrome 120+
- Node.js 20+（构建和单元测试；smoke 测试需要 Node 22+）
- Python 3.10+（本机 helper）
- 能访问 B 站、Hugging Face（首次下载 Whisper 模型）和所配置的 LLM 服务

Linux/macOS 也可以运行 helper，但需要手动执行 Python/uvicorn 命令；`start.cmd` 和 `pythonw.exe` 的快捷方式仅适用于 Windows。

## 安装

### 1. 安装依赖并构建扩展

在仓库根目录执行：

```powershell
npm install
npm run build
```

构建会生成完整的 `dist/` 目录，包含：

- `manifest.json`
- `content.js`
- `bili-background.js`
- `options.html/js/css`
- `popup.html/js/css`
- `playlists.html/js/css`
- `icons/`

如果 PowerShell 拦截 `npm.ps1`，改用 `npm.cmd install` / `npm.cmd run build`。

> 仓库不提交 `dist/`，克隆后需要先构建。扩展实际加载的是 `dist/`，不是项目根目录。

### 2. 安装本地 helper

helper 负责下载 B 站音轨和 Whisper 转写。进入 `helper/`：

```powershell
cd helper
python -m venv .venv
.\.venv\Scripts\Activate.ps1

# 基础依赖
pip install -r requirements.txt

# 可选：NVIDIA GPU 加速依赖（约 1.3 GB）
pip install -r requirements-gpu.txt
```

首次转写会下载 Whisper 模型（默认 `small`）。

#### 后台启动（推荐）

后台启动不会打开控制台窗口，也不依赖控制台保持运行。使用 `pythonw.exe` 运行 `launch.py`。

在仓库根目录用 PowerShell 创建桌面快捷方式：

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

创建后双击桌面上的 **启动 Bili 转写服务**。日志会写入：

```text
helper\helper.out.log
helper\helper.err.log
```

本扩展**不会自动开机启动 helper**。系统重启后需要手动双击该快捷方式。不要把它放进 `shell:startup` 或创建开机任务，除非你确实需要自动启动。

#### 前台启动（调试用）

```powershell
cd helper
.\start.cmd
```

`start.cmd` 会打开控制台并占用当前终端；关闭控制台会停止服务。排查问题时使用。

#### 健康检查

```powershell
curl http://127.0.0.1:8765/health
```

应返回类似：

```json
{"ok":true,"model":"small","device":"auto","language":"zh"}
```

#### 环境变量（可选）

在启动 helper 前设置：

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `HELPER_TOKEN` | 空 | 设置后请求必须带 `X-Helper-Token`，扩展设置里填写相同值 |
| `WHISPER_MODEL` | `small` | `tiny` / `base` / `small` / `medium` / `large-v3` |
| `WHISPER_DEVICE` | `auto` | `auto` / `cpu` / `cuda` |
| `WHISPER_COMPUTE_TYPE` | `auto` | `auto` / `int8` / `float16` 等 |
| `WHISPER_LANGUAGE` | `zh` | 留空则自动检测语言 |
| `BILI_COOKIE_FILE` | 空 | Netscape 格式 cookies.txt；匿名访问受限时使用 |
| `HELPER_PORT` | `8765` | 服务端口 |
| `HELPER_CACHE_DIR` | `helper/cache` | 转写缓存目录 |
| `CACHE_TTL_DAYS` | `30` | 转写缓存有效期 |

使用后台快捷方式时，环境变量需要是 Windows 用户/系统级环境变量，或写进启动入口；只在一个终端里临时设置的变量不会传给快捷方式。

### 3. 加载扩展

1. 打开 `chrome://extensions/`；
2. 打开右上角“开发者模式”；
3. 点击“加载已解压的扩展程序”；
4. 选择仓库的 `dist/` 目录。

### 4. 打开 helper 后台入口

如果使用后台快捷方式，先在系统重启后双击“启动 Bili 转写服务”。关闭任何控制台窗口都不会影响后台服务。

## 配置

点击扩展工具栏图标打开 **Popup 播放列表遥控器**，底部可以：

- **管理播放列表**：打开独立管理页
- **打开设置**：进入扩展设置页

也可以从设置页右上角进入“播放列表管理”。

### helper 配置

| 设置 | 默认值 | 说明 |
| --- | --- | --- |
| 服务地址 | `http://127.0.0.1:8765` | 本地 helper 地址 |
| 访问令牌 | 空 | 与 `HELPER_TOKEN` 一致；不设置可留空 |
| 转写超时 | 180 秒 | 下载音轨 + 转写总超时；CPU 跑长视频可调大 |

设置页有“测试本地服务”按钮。

### LLM 配置

支持的提供商：

- **DeepSeek API**
  - Base URL：`https://api.deepseek.com`
  - 模型：默认 `deepseek-chat`
  - 需要填写 API Key
- **本地 Ollama**
  - Base URL：`http://127.0.0.1:11434`
  - 模型例如 `qwen2.5:7b`
- **OpenAI 兼容接口**
  - 填写任意兼容 `/chat/completions` 的 Base URL、模型和可选 API Key

API Key 只保存在本机 `chrome.storage.local`，不参与 Chrome 同步。保存自定义地址时扩展会请求对应域名权限。

### 检测设置

| 设置 | 作用 |
| --- | --- |
| 启用扩展 | 总开关 |
| 自动跳过 | 关闭后不自动 seek，位于广告段时显示手动“跳过当前段”按钮 |
| 播放视频时自动进入网页全屏 | 视频开始播放后自动点击 B 站“网页全屏”；每个视频只自动进入一次，默认开启 |
| 用户手动拖进广告段时也自动跳过 | 默认关闭；关闭时手动拖进广告只显示手动跳过按钮 |
| 检测完成前暂停视频 | 分析期间暂停，结果回来后再播放；适合开头广告 |
| 跳过后显示提示条 | 关闭后不显示撤销/不是广告入口 |
| 最低置信度 | 低于该值的片段不自动跳过，默认 0.7 |
| 最短广告时长 | 过滤过短的误识别，默认 5 秒 |

识别结果默认缓存 30 天（内部设置），更改 LLM 的提供商、模型或地址后旧缓存会自动失效；设置页可以手动清空识别缓存。

## 使用

### 视频广告跳过

1. 保持 helper 运行；
2. 打开 B 站普通视频页，例如 `https://www.bilibili.com/video/BV...`，支持 `?p=2` 多 P；
3. 右下角面板在分析期间和完成后都保持最小化，并显示状态：
   - `正在分析视频…`
   - `已识别 N 段广告`
   - `未发现广告`
   - `识别失败`
4. 需要查看详情或重新分析时，点击面板上的 `+` 展开；点击 `−` 收起；
5. 播放到广告区间时自动跳过；
6. 误跳可以点提示条上的“撤销”，或“不是广告”。

广告在视频很靠前的位置时，分析可能来不及在广告结束前完成；可以在设置里打开“检测完成前暂停视频”，或接受这部分无法跳过。

### 加入播放列表

所有加入入口使用同一套规则：

- **只有 1 个播放列表**：直接加入该唯一列表；
- **有多个播放列表**：弹出选择对话框，使用下拉菜单选择目标列表；
- **没有播放列表**：弹出新建播放列表对话框。

支持：

- 首页、搜索结果页、UP 主空间卡片上的“＋ 列表”按钮；
- 非播放页视频链接的右键菜单：`将链接视频加入播放列表…`；
- 播放列表管理页的添加表单。

卡片按钮显示 `✓ 已加入` 表示视频已在某个列表中；有多个列表时，标题会提示点击可选择其他播放列表。播放页本身不显示播放列表入口。

### 播放列表管理页

入口：

- Popup 底部 **管理播放列表**；
- 搜索结果页 / UP 主空间播放列表面板右上角 **管理**；
- 设置页右上角 **播放列表管理**。

管理页支持：

- 查看所有播放列表、条目数、总时长；
- 输入 B 站视频链接或 BV 号，加入已有列表或直接创建新列表；
- 改名、删除列表；
- 条目上移/下移、移除；
- **拖拽条目排序**：拖动条目到另一条目的上半部分或下半部分即可插入；
- 从列表第一条或某个条目开始播放（在新标签页建立连播会话）。

### 播放列表面板（搜索页 / UP 主空间）

- 右下角显示当前列表的条目数、总时长；
- 下拉框切换当前展示/操作的列表；
- 支持改名、删除、条目上移/下移/移除；
- “从头播放”可以勾选“新标签页”；
- 从条目开始播放会建立连播会话。

### Popup 播放控制

点击扩展工具栏图标：

- 当前视频命中正在连播的列表：显示列表名、进度、当前标题、下一首标题、剩余数量/总时长，以及上一首、播放/暂停、下一首、停止连播；
- 当前视频属于某些列表：显示所属列表，可“从这里开始播放”；
- 当前视频不在任何列表：显示提示。

### 播放页连播

- 播放页不注入播放列表面板、抽屉或按钮，保持页面干净；
- 后台静默处理连播：页面加载后同步会话、尝试自动播放、接近结尾时跳转下一项；
- 视频自然播放完成后，当前条目会从播放列表删除；如果列表为空，整个播放列表删除；
- 手动“下一首/上一首”不会删除条目；
- 不提供循环播放；
- 从中间条目开始播放时，播到列表末尾结束，前面的条目保留。

### 快捷键

在 `chrome://extensions/shortcuts` 中自行绑定：

- 下一首
- 上一首
- 停止连播
- 播放/暂停

默认不占用系统或浏览器快捷键。连播时会设置 Media Session 元数据，尝试支持键盘媒体键。

## 数据、缓存与隐私

- 播放列表状态保存在 `chrome.storage.local` 的 `playlistsState`；
- 连播会话保存在 `chrome.storage.session`，按 tab 隔离；
- 广告识别结果按 `cid` 缓存在 `chrome.storage.local`，默认 30 天；
- 负反馈（“不是广告”）保存在同一检测缓存；
- helper 的完整转写缓存保存在 `helper/cache/{cid}.json`；
- 候选窗口转写优先从完整缓存切片，不覆盖完整缓存；
- 弹幕、音轨不写入仓库；日志和缓存目录已加入 `.gitignore`；
- 扩展不包含遥测、不上传数据；调用 LLM 时，相关文本会发送给你配置的 LLM 服务。

## 开发与测试

```powershell
npm run build       # 构建 dist + 图标
npm test            # Node 单元测试
npm run check       # build + test

# 可选：无头浏览器集成测试（需要 Node 22+）
# CHROME_PATH 可指向 Edge / Chromium / Chrome for Testing
$env:CHROME_PATH = "C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"

npm run smoke               # 真实 B 站页面：内容脚本注入 + 设置页加载
npm run smoke:e2e           # 真实页面 + mock helper/LLM：识别 → 自动跳过 → 撤销
npm run smoke:playlist      # 搜索页播放列表：创建 → 加入 → 连播 → 自动删除
npm run smoke:playlist-add  # 加入行为：单列表直接加入 / 多列表下拉选择
npm run smoke:playlists     # 管理页：渲染 + 拖拽排序
```

部分 smoke 测试依赖 B 站实时页面和网络；页面风控、登录或 DOM 改版可能导致等待超时，这是外部环境问题，不一定会影响实际使用。

当前单元测试覆盖：

- 时间格式解析；
- 弹幕时间码、窗口、摘要上限、候选生成、XML 解析；
- LLM JSON 容错解析、片段归一化/合并/过滤/负反馈；
- 跳过判定、手动拖入保护、冷却、边界；
- 设置合并；
- B 站 view 分 P 解析；
- 播放列表 URL 解析、增删改排序、空列表清理、自动删除、不循环。

## 目录结构

```text
.
├─ manifest.json              Chrome MV3 清单
├─ src/
│  ├─ content/                内容脚本：广告跳过、UI、播放列表卡片/面板、连播
│  ├─ background/             后台：B站 API/弹幕、helper/LLM、播放列表、会话
│  ├─ options/                设置页
│  ├─ popup/                  Popup 播放列表遥控器
│  ├─ playlists/              独立播放列表管理页
│  └─ shared/                 纯逻辑：时间、弹幕、检测解析、跳过、播放列表
├─ helper/                    本地 Python 转写服务
│  ├─ app.py                  FastAPI 接口
│  ├─ launch.py               无控制台后台启动入口
│  ├─ start.cmd               前台调试启动
│  ├─ requirements*.txt
│  └─ README.md
├─ scripts/                   构建、图标、smoke 测试、离线评估
├─ tests/                     Node 单元测试
├─ docs/
│  └─ DESIGN.md               架构与设计说明
├─ dist/                      构建产物（不提交；由 build 生成）
├─ icons/
├─ package.json
└─ README.md
```

## 故障排查

### helper 连接失败

1. 检查 `curl http://127.0.0.1:8765/health`；
2. 后台启动时查看 `helper/helper.err.log` / `helper/helper.out.log`；
3. 确认端口没有被其他进程占用；
4. 如果设置了 `HELPER_TOKEN`，确认扩展设置里令牌一致。

### CUDA 报错

如果出现 `cublas64_12.dll` / `cudnn` 缺失：

- 确认安装过 `requirements-gpu.txt`；
- 前台使用 `start.cmd`（会配置 CUDA DLL 路径）；
- 后台启动使用 `launch.py`（代码中也会加入 NVIDIA DLL 目录）；
- 或在启动前设置 `WHISPER_DEVICE=cpu`。

### 没有自动跳过

- 确认扩展已启用、自动跳过已开启；
- 确认 helper 和 LLM 配置有效；
- 查看右下角面板结果，点 `+` 展开查看详情；
- 如果是手动拖进广告段，检查“用户手动拖进广告段时也自动跳过”设置；
- 需要重新分析可以点“重新分析”或清空识别缓存。

### 弹幕没有命中

弹幕预筛依赖弹幕里的时间码（如 `835工程`、`1015工程`、`空降8:35`）或内容候选。没有弹幕、弹幕过少、没有时间码且观众不讨论广告时，会回退完整转写；这属于预期行为。

### 播放列表管理页空白

确认扩展已从最新 `dist/` 重新加载。管理页地址由扩展自行打开，不需要手动输入。

## 已知限制

- 只识别**有语音的广告**（口播/恰饭）；纯画面文字广告、无语音贴片识别不到；
- 当前按“一条视频最多确认一段广告”设计：命中并校验成功后即停止，多段广告暂不完整处理；
- 广告在开头几秒时，分析可能来不及；
- 弹幕预筛主要依赖时间码/高可疑窗口；没有时间码且观众不讨论广告的视频，可能回退完整转写；
- B 站 XML 弹幕接口存在数量上限；返回不完整时会记录警告，但仍可能遗漏部分弹幕；
- helper 虽然只对候选区间做 Whisper 转写，但仍会下载完整音频；后续可以进一步优化为只下载/解码候选片段；
- 播放列表仅支持 BV 号普通视频；B 站卡片 DOM 变化可能影响“＋ 列表”按钮注入；
- 播放列表条目播完自动删除，空列表自动删除；不提供循环播放；
- 最后一项播完时 B 站自身的自动连播可能接管；
- 仅支持电脑端 `www.bilibili.com/video/BV...`，不支持直播、番剧、嵌入播放器、付费/充电内容；
- 自用、本地运行、不共享；请遵守 B 站用户协议，不要用于付费内容。

## 设计文档

更详细的模块划分、数据流、弹幕预筛算法、ASR/LLM 校验、播放列表状态机、缓存策略和实现约束见 [docs/DESIGN.md](docs/DESIGN.md)。

## 许可证

本项目使用 Apache License 2.0，详见 [LICENSE](LICENSE)。
