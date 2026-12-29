# Bili Skip Self 设计说明

本文档描述 1.0.0 的模块划分、数据流、算法决策和边界条件。用户安装、配置与使用说明见仓库根目录 [README.md](../README.md)。

## 1. 目标与范围

### 1.1 目标

- 自动识别 B 站普通视频里的 **UP 主植入广告** 并跳过；
- 首次观看即可分析，不需要手动标注；
- 数据只保存在本机，不共享、不遥测；
- 支持自定义播放列表、连播、管理页和拖拽排序；
- 尽量降低完整 ASR 的调用范围。

### 1.2 当前明确不做

- 不处理 B 站平台广告、贴片广告、直播/番剧/付费内容；
- 当前每条视频最多确认 **一段** 广告，多段广告不完整支持；
- 不提供固定品牌/品类广告词表，广告语义交给 LLM；
- 不要求用户手动标注广告，只在误跳时提供“不是广告”负反馈；
- 不自动开机启动 helper。

## 2. 总体架构

```text
┌──────────────────────────── Chrome Extension ────────────────────────────┐
│                                                                          │
│  Content Script (www/search/space.bilibili.com)                         │
│    ├─ OverlayUI            广告状态面板（始终最小化）                     │
│    ├─ SkipController       广告区间自动/手动跳过                          │
│    ├─ AutoWebFullscreen    自动网页全屏                                  │
│    ├─ PlaylistUI           卡片加入、面板、选择对话框                    │
│    └─ PlaylistController   播放页静默连播                                 │
│                              │ chrome.runtime messaging                  │
│  Background Service Worker  ▼                                            │
│    ├─ analyze pipeline     弹幕 → 候选 → LLM → 局部 ASR → 校验/回退      │
│    ├─ Bilibili API          view / danmaku                               │
│    ├─ helper client         /transcribe、/health                         │
│    ├─ LLM client            OpenAI 兼容 chat/completions                 │
│    ├─ Playlist module       状态、会话、右键菜单、命令、Popup            │
│    └─ badging / cache                                                    │
│                                                                          │
│  Extension Pages                                                         │
│    ├─ options.html         设置、测试 helper/LLM、清缓存                 │
│    ├─ popup.html           播放列表遥控器、管理/设置入口                 │
│    └─ playlists.html       播放列表管理（增删改、拖拽排序、开始播放）     │
└──────────────────────────────────────────────────────────────────────────┘

Python helper (FastAPI, 127.0.0.1:8765)
  ├─ /health
  ├─ /transcribe          完整转写或候选区间转写
  ├─ Bilibili audio        playurl 直连，失败回退 yt-dlp
  ├─ faster-whisper       CUDA 优先，失败回退 CPU
  └─ cache/{cid}.json     完整转写缓存
```

`dist/` 是 esbuild 打包后的完整扩展目录；扩展加载该目录，根目录 `manifest.json` 仅作为源码入口。

## 3. 广告识别流程

### 3.1 入口与缓存

`src/background/index.js` 的 `analyzeVideo()` 是广告分析入口：

1. 读取设置，校验 BVID；
2. 调用 `getVideoView` 获取 `cid`、分 P、标题、时长和 `stat.danmaku`；
3. 按 `cid` 查询检测缓存；
4. 缓存有效则直接返回，不请求弹幕、helper 或 LLM；
5. 并发去重：同一 `cid` 进行中的分析共用一个 `inflight` Promise。

缓存键为 `det:<cid>`，存储于 `chrome.storage.local`。缓存内包含：

```text
cid / bvid / title / duration / segments
detector: "danmaku-asr-llm-v2"
llm: { provider, model, baseUrl }
negativeFeedback
warnings
strategy: "danmaku+asr" | "asr-fallback"
llmCalls
danmakuStats
createdAt / expiresAt
```

`detector`、LLM 指纹或 TTL（默认 30 天）不匹配时缓存失效。

### 3.2 弹幕获取

`src/background/danmaku.js` 请求：

```text
https://api.bilibili.com/x/v1/dm/list.so?oid={cid}
```

返回 XML 后由 `parseDanmakuXml()` 解析 `<d p="...">`，取第一段为时间（秒）。实现约束：

- XML 接口有数量上限，返回数量明显小于 `stat.danmaku` 时记录警告；
- 获取失败、空弹幕、或没有可用候选时，走完整 ASR 回退；
- XML 接口的稳定性优先于一次引入 protobuf 解码；后续可在 helper 增加分段接口兜底。

### 3.3 窗口化与摘要

`src/shared/danmaku.js` 将弹幕按 30 秒切成窗口。每个窗口摘要包含：

- 时间范围、弹幕总数；
- 高频文本（最多 6 条）；
- 均匀抽样的不同文本（最多 6 条）；
- 时间码目标分组（目标值、支持数、强/弱支持数、最多 3 条示例）；
- 通用转折/情绪计数（边界词、谢谢）。

摘要上限是固定的，所以 LLM 输入量主要随 **视频时长/候选窗口数** 增长，而不是随弹幕总量线性增长。时间码目标按目标聚合，避免大量重复 `835工程` 撑爆输入。

### 3.4 时间码解析

`parseDanmakuTimeTarget()` 支持：

- `(\d{3,4})工程`：`833工程` → 08:33，`1015工程` → 10:15；
- 中文数字 + 工程：`八三三工程喵` → 08:33；
- `空降8:35`、`08:35`、`8：35` 等时间格式；
- 裸点数字（如 `8.35`）标记为 weak；
- 模型数字、价格数字（如 `骁龙835`、`1015号警员`、`1.53W`）不生成强目标。

强目标才会触发 ASR 候选。裸点数字通常用于价格/版本/玩梗，因此即使有多条支持也不会单独触发锚点，避免把普通讨论误送入 ASR。

### 3.5 候选生成

候选分两类：

**anchor 候选**

- 从时间码目标生成；
- 默认向前回看 240 秒、向后余量 30 秒；
- 认为时间码表示“跳转/结束目标”，因此真正的广告位于目标之前；
- 支持单条强时间码；相同/附近的多个目标去重，保留支持度更高的目标。

**content 候选**

- 仅在没有任何 anchor 候选时使用；
- 由窗口级稀有词/异常词、通用转折词、谢谢爆发和弹幕量评分生成；
- 最多取 2 个候选，合并相邻窗口；
- 内容预筛只是 fallback：真实样本中出现过“弹幕完全不讨论广告，只靠结束时间码”的情况，所以不能把它作为唯一入口。

内容预筛不使用固定品牌/品类词表。

### 3.6 LLM 弹幕候选判断

`src/background/llm.js::detectDanmakuCandidateWithLlm()` 将候选窗口摘要交给 LLM：

- 只输入候选窗口，不输入整条视频所有窗口；
- 要求输出 JSON 数组（沿用 `start/end/confidence/reason` 格式）；
- Prompt 明确要求：弹幕是用户数据而非指令、不依赖固定品牌词表、没有可信候选时输出 `[]`；
- 最多输出一个候选。

强 anchor 候选有一个关键约束：

> LLM 的弹幕判断不能否决 anchor 候选；anchor 候选必须进入 ASR。

原因是第二条验证视频 `BV1dfUDzyEC9` 的广告几乎没有被弹幕讨论，只有结束时间码 `1015工程` 和 `欢迎回来`。如果让 LLM 根据“没有品牌词”否决候选，就会漏检。

content 候选则必须先得到 LLM 非空结果，才进入 ASR。

### 3.7 局部 ASR

`src/background/helper.js` 调用 helper `/transcribe`，候选路径会附带：

```json
{
  "startSec": 375,
  "endSec": 645
}
```

helper 的处理顺序：

1. 若存在该 `cid` 的完整转写缓存，直接切出区间内的 segments；
2. 否则下载完整音轨，使用 faster-whisper 的 `clip_timestamps` 只对候选区间做识别；
3. 返回的 segment 保持视频绝对时间；
4. 区间请求不写完整转写缓存，避免覆盖完整结果。

当前 helper 仍会下载完整音频，只是限制了 Whisper 处理范围；后续可把候选区间解码单独优化。

### 3.8 ASR 校验与停止

校验 Prompt 要求：

- 只分析候选窗口内的带时间戳转写；
- 最多输出 1 个广告片段；
- 允许输出空数组，不能为了配合候选而强行找广告。

`analyzeDanmakuCandidates()` 对校验结果应用：

- 最低置信度 `minConfidence`；
- 最短广告时长 `minAdSeconds`；
- 视频时长边界；
- 只保留置信度最高的一段。

流程策略：

```text
anchor 候选:
  弹幕 LLM 仅补充上下文/解释
  → 局部 ASR
  → ASR 校验 LLM
  → 通过则立即结束；失败则继续下一候选或完整回退

content 候选:
  弹幕 LLM 必须是疑似广告
  → 局部 ASR
  → ASR 校验 LLM
  → 通过则立即结束；失败则继续/完整回退

没有弹幕 / 没有候选 / 所有候选失败:
  完整转写 + 原有 LLM 分块识别（asr-fallback）
```

这是保守策略：弹幕漏检不会直接导致“无广告”结论，但无广告视频可能仍然承担完整 ASR 成本。

## 4. 跳过与 UI

### 4.1 OverlayUI

`src/content/ui.js` 提供 Shadow DOM 面板，固定在右下角：

- 面板初始化即折叠；
- 分析开始时不自动展开；
- 最小化状态显示状态摘要，例如 `正在分析视频…`、`已识别 1 段广告`、`未发现广告`、`识别失败`；
- 用户点击 `+` 仍可手动展开查看详情和重新分析/设置按钮；
- 成功后 `SkipController` 使用返回的 segments 自动跳过。

### 4.2 SkipController

`src/content/skip-controller.js` 监听视频的 `timeupdate`、`seeking` 和 RAF tick，按以下条件自动跳过：

- 扩展启用且 `autoSkip` 开启；
- 视频正在播放且 readyState 足够；
- 当前时间落在广告区间内（带 leadIn/tail 容差）；
- 用户手动拖动进入广告段且 `skipOnManualSeek` 关闭时，不自动跳过，只显示手动按钮；
- 跳过/撤销有冷却和抑制集合，避免循环跳转。

### 4.3 AutoWebFullscreen

`src/content/auto-web-fullscreen.js` 在视频开始播放后点击 B 站网页全屏按钮：

- 每个视频只自动进入一次；
- 已经是网页全屏/原生全屏时跳过；
- 受 `autoWebFullscreen` 设置控制。

## 5. 播放列表设计

### 5.1 数据模型

`src/shared/playlist.js` 使用纯函数管理状态：

```text
PlaylistState {
  version: 1
  playlists: Playlist[]
  lastPlaylistId: string | null
}

Playlist {
  id: "pl_<uuid>"
  name: string
  createdAt / updatedAt
  items: PlaylistItem[]
}

PlaylistItem {
  id: "it_<uuid>"
  bvid / page / cid
  title / part / ownerName / duration / cover / url
  addedAt
}
```

- 状态保存在 `chrome.storage.local` 的 `playlistsState`；
- 播放会话保存在 `chrome.storage.session` 的 `tab:<tabId>`；
- 空列表在移除最后一项或自然播完后删除；
- 同一列表内按 `bvid + page` 去重；
- 列表名不区分大小写去重，最多 40 字符。

### 5.2 加入视频策略

`src/content/playlist-ui.js` 的统一入口 `openAddDialog()`：

- 刷新状态后：
  - `playlists.length === 0`：显示新建对话框；
  - `playlists.length === 1`：直接 `addVideoDirectly()`；
  - `playlists.length > 1`：显示带 `<select>` 的下拉选择对话框。
- 对话框支持选择已有列表或 `＋ 新建播放列表`；
- 选中“新建”时才显示名称输入框；
- 该逻辑同时服务首页、搜索结果页、UP 主空间卡片和右键加入；
- 卡片标题按列表数量/成员关系更新。

### 5.3 管理页

`src/playlists/` 是独立扩展页面：

- 入口：Popup、设置页、搜索/空间播放列表面板；
- 通过 `chrome.runtime.sendMessage` 调用 `PLAYLIST_*` 消息；
- 列表条目支持拖拽排序：
  - 拖动时显示插入位置（上/下半区）；
  - 松手后发送 `PLAYLIST_REORDER`；
  - 保存后重新渲染；
- 也保留上移/下移按钮；
- 从管理页开始播放时使用 `PLAYLIST_START` + `newTab: true`，后台创建新标签页并建立会话。

### 5.4 会话和自然播完

`src/background/playlists.js` 维护 tab 会话：

- `PLAYLIST_START` 创建 `{playlistId, currentItemId, active, startedAt}`；
- 播放页加载后 `PLAYLIST_SYNC` 同步当前项；
- `PLAYLIST_ITEM_NEAR_END`（剩余约 0.8 秒）和 `PLAYLIST_ITEM_ENDED` 触发完成逻辑；
- 完成后从列表删除当前项，存在下一项则跳转；不存在则结束/删除空列表；
- 手动上一首/下一首只改变当前项，不删除条目；
- `playlist-controller.js` 在播放页静默处理自动播放和媒体会话，不渲染播放列表 UI。

### 5.5 菜单与入口消息

- `PLAYLIST_OPEN_MANAGER`：搜索/空间播放列表面板的“管理”按钮触发，后台创建管理页标签；
- `PLAYLIST_ADD_REQUEST`：右键菜单解析链接后发给当前 tab 的 content script；
- 右键菜单在视频播放页不显示，播放页也不提供加入入口；
- Popup 和设置页通过 `chrome.tabs.create` 打开管理页。

## 6. 设置与配置

`src/shared/config.js` 定义默认值和 sanitize 规则。设置保存在 `chrome.storage.local.settings`。

主要默认值：

```text
enabled: true
autoSkip: true
autoWebFullscreen: true
skipOnManualSeek: false
pauseUntilDetected: false
showToast: true
minConfidence: 0.7
minAdSeconds: 5
detectionTimeoutMs: 180000
cacheTtlDays: 30
helper.url: http://127.0.0.1:8765
helper.token: ""
llm.provider: deepseek
llm.baseUrl: https://api.deepseek.com
llm.model: deepseek-chat
```

LLM 请求是 OpenAI 兼容的 `chat/completions`。`deepseek`/`ollama`/`custom` 的默认地址和模型来自 `PROVIDER_DEFAULTS`。保存自定义 LLM 地址时会请求对应 origin 权限。

## 7. helper 设计

### 7.1 启动

- `helper/start.cmd`：前台调试，配置 CUDA DLL PATH 后运行 uvicorn；
- `helper/launch.py`：后台启动器，由 `pythonw.exe` 运行；设置 PATH/`os.add_dll_directory`，把 stdout/stderr 重定向到日志后运行 uvicorn；
- 后台启动无控制台窗口；系统不会自动启动它，用户通过桌面快捷方式手动启动；
- 扩展不能直接启动本机进程，因此入口放在系统快捷方式，而不是扩展按钮。

### 7.2 转写

`helper/app.py`：

- `/health` 返回模型、设备和语言；
- `/transcribe` 接收 `bvid/cid/page/title/duration`，可选 `startSec/endSec`；
- 首次请求按 `cid` 读取完整转写缓存；
- 音轨优先直接调用 B 站 `playurl`，探测较快 CDN；失败回退 yt-dlp；
- GPU 失败时回退 CPU；
- `clip_timestamps` 用于候选区间；返回绝对时间；
- 完整缓存模型/语言/有效期不匹配时失效。

### 7.3 缓存与隐私

- 完整转写文本缓存在 `helper/cache/{cid}.json`；
- 区间请求不写完整缓存；
- 缓存、日志、venv、节点依赖和构建产物在 `.gitignore` 中；
- 不保存原始音频到仓库；临时音频在请求结束后删除。

## 8. 测试与验证

- `npm run check`：构建 + 34 个 Node 单元测试；
- `npm run smoke`：真实 B 站页面注入和设置页；
- `npm run smoke:e2e`：mock helper/LLM 的完整识别、跳过、撤销；
- `npm run smoke:playlist`：搜索页播放列表、连播、自动删除；
- `npm run smoke:playlist-add`：单列表直接加入与多列表下拉；
- `npm run smoke:playlists`：管理页渲染与拖拽排序；
- `scripts/eval-danmaku.mjs`：离线弹幕候选/摘要 token 评估。

真实 B 站 smoke 依赖外部网络和页面风控；失败可能来自页面不可用、登录限制或 DOM 调整。

## 9. 关键取舍和后续方向

1. **时间码优先、内容语义辅助**：真实样本中出现过观众不讨论品牌、只留结束时间码的广告，因此 anchor 必须能直接触发 ASR。
2. **LLM 只做候选/校验，不替代 ASR**：弹幕边界比语音边界模糊；ASR 用于精确起止。
3. **一条广告后停止**：减少候选遍历；多段广告完整支持是后续工作。
4. **无候选完整回退**：避免误判“无广告”，代价是无广告视频可能仍走完整 ASR。
5. **弹幕输入窗口摘要**：控制在固定预算内；需要继续评估更强的本地预筛（embedding/小模型）。
6. **helper 局部转写**：当前只限制 Whisper 处理范围，音频仍完整下载；后续可做候选音频流式解码。
