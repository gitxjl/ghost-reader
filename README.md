# GhostReader · 幽灵读者

**一个透明悬浮的阅读窗：把任意网页的正文抽出来，干干净净地浮在屏幕上，边干活边看小说。**

<p>
  <img alt="macOS" src="https://img.shields.io/badge/platform-macOS-black" />
  <img alt="Electron" src="https://img.shields.io/badge/Electron-33-47848F" />
  <img alt="License" src="https://img.shields.io/badge/license-MIT-blue" />
  <img alt="Dependencies" src="https://img.shields.io/badge/dependencies-2-brightgreen" />
</p>

<img src="docs/reading.png" alt="GhostReader 阅读窗" width="720" />

不再为了看两页小说切窗口：广告、推荐位、评论区全被扔掉，只剩正文。
窗口全局置顶、可拖动、可缩放、四边都能拉，大小和位置自动记住，下次开机原样回来。

---

## 它解决什么问题

网页小说站点的正文，通常被两侧广告、猜你喜欢、APP 下载横幅包在中间；塞进浏览器侧边栏也还是一个缩小版网页。
GhostReader 换个思路：**不裁剪网页，而是抽取正文，再用一个透明窗口重新渲染成纯文字层。**

于是你能得到：

- 一个真正的悬浮窗，浮在任何应用之上，不抢焦点、不占屏幕
- 干净的文字排版，字号 / 行高 / 颜色 / 透明度都能调
- 键盘整页翻页、滚轮平滑滚动、右键跳下一章、目录跳章
- 和 ChatGPT 窗口绑定：它动你动，它缩你缩，它被盖住你自动隐身

> 它只做「已渲染页面的正文重排」：不内置书源、不抓取站点、不绕过登录和付费墙。
> 你在浏览器里能看的页面，它只是帮你读得更舒服。

---

## 功能

- **透明置顶阅读窗**：无边框、可拖动、四边可拉伸，位置与尺寸自动持久化
- **正文抽取**：Mozilla Readability（Firefox 阅读模式同源引擎）+ jsdom，判定失败走兜底解析
- **章节接力**：自动识别「下一章 / 上一章」，读到末尾继续往下就顺接下一章，章与章之间不断句
- **整本目录**：右键「目录」拉全书章节列表，当前章高亮居中，点哪跳哪
- **连续预取**：当前节读完后自动把后续 4 节排队预取（含章内分页），翻页基本不用等网络
- **跟随 ChatGPT 窗口**：按相对比例贴着走，只认主窗口，不会被小浮窗带跑
- **淡入淡出 + 迟滞**：切走不闪，快速 Alt-Tab 也不抖
- **干净卸载**：所有网页都在隔离的隐藏窗口里跑，`sandbox + contextIsolation`，桥接层只放白名单方法

---

## 快速开始

需要 macOS + Node 18+。

```bash
git clone git@github.com:gitxjl/ghost-reader.git
cd ghost-reader
npm install
./read.sh -url https://example.com/book/123/456.html
```

`read.sh` 直接调 Electron，不经过 npm 参数解析，不会有 `Unknown cli config "--url"` 警告。
用 npm 启动也可以（参数前必须加 `--`）：

```bash
npm start -- -url https://example.com/book/123/456.html
```

这几种写法等价：

```bash
./read.sh --url https://example.com/book/123/456.html
./read.sh --url=https://example.com/book/123/456.html
./read.sh https://example.com/book/123/456.html
```

**不带网址启动**时，窗口里会出现输入框：粘贴章节链接，回车即读（缺 `http(s)://` 会自动补）。

### 安装踩坑

`npm install` 在国内常卡在下载 Electron 二进制（走 GitHub Releases）。JS 依赖装完后单独补这一步：

```bash
cd node_modules/electron && ELECTRON_MIRROR="https://npmmirror.com/mirrors/electron/" node install.js
```

成功标志：`node_modules/electron/dist/Electron.app` 存在，约 242MB。

macOS 若拦截未签名应用：

```bash
xattr -dr com.apple.quarantine node_modules/electron/dist/Electron.app
```

---

## 用法

| 操作 | 效果 |
|---|---|
| `PageUp` / `PageDown` / `↑` / `↓` / `空格` | 整页上 / 下翻页 |
| `Home` / `End` | 跳到章首 / 章尾 |
| 滚轮 / 触控板 | 原生平滑滚动 |
| `⌘⇧E` | 重新抽取当前页正文 |
| `⌘⇧H` | 显示 / 隐藏阅读窗 |
| `⌘⇧Q` | 退出 |
| `Esc` | 关目录 / 隐藏窗口 |
| 拖动空白处 | 移动窗口 |
| 拖四边 | 缩放窗口（把手加宽到 6–7px，好抓） |

右键呼出菜单：**目录 / 重新抽取 / 下一章 / 跟随 ChatGPT 窗口 / 常驻显示（切走也不隐藏） / 窄一点（-40） / 宽一点（+40） / 按当前位置重新锚定 / 隐藏窗口 / 退出**。

需要登录的站点，登录态留在持久分区里，下次复用。

---

## 目录

<img src="docs/toc.png" alt="目录面板" width="720" />

右键「目录」打开整本章节列表，面板盖满窗口，`Esc` 或点右上角 ✕ 关闭。

- 站点有独立目录分页（`/b/<书号>/cs/1`、`cs/2`…）就一路翻完再合并；没有就回退书页里的章节列表
- 主进程直接 `net.fetch` 抓 HTML 解析，不占用正在读的窗口，也不打断预取
- 按章号升序，当前章高亮并滚到中间，点任意一章立即跳转
- **不做持久缓存**：小说每天都在更新，每次打开重新抓一遍（几页 HTML，实测 50ms 量级），看到的永远是最新章节

---

## 跟随 ChatGPT 窗口

勾上「跟随 ChatGPT 窗口」，阅读窗就按相对比例贴着 ChatGPT 主窗口走：

- **它动你动，它缩你缩**：位置和宽高按比例同步，改窗口大小也不会甩飞
- **它被盖住 / 最小化 / 退出 → 你自动隐身**，切回来原地复活
- **不闪**：显隐走 150ms / 130ms 淡入淡出，并且要连续 3 拍（≈360ms）确认切走才淡出，快速切窗口不会抖
- **只认主窗口**：把该应用所有窗口按「可见比例 × 面积」打分，面积不到最大窗口 30% 的浮层（预览面板、登录小窗、搜索浮窗）直接排除。之前就被这类小面板带跑过，现在不会了
- **手拖之后不回弹**：你拖动或缩放后，新位置立刻被换算成新锚点存下来；跟随逻辑只在你没动过窗口时才摆位
- **尺寸突变自愈**：跟随目标的窗口尺寸变化超过一半（比如主窗被拆开、切了另一个实例）时，按阅读窗当前位置重建锚点
- 想要彻底不动，勾「常驻显示（切走也不隐藏）」，切到任何应用都贴在原处

### 它是怎么盯住窗口的

不用 AppleScript 反复起进程，而是常驻一个原生探针 `native/follow-watch`（Swift，约 60KB）：

- 内部 120ms 采一次窗口层叠列表（`CGWindowList`），16×16 网格采样算可见比例，排除被遮挡 / 不可见的窗口
- 输出一行 `found|vis|active|x|y|w|h`，主进程正则解析，只做摆位
- 前台判定用「层叠顺序里第一个 layer-0 窗口的属主 pid」，不用 `isActive`（Electron 子进程里恒为 false）
- 实测：探针 CPU ≈ **0.3%**、内存 ≈ **10MB**；旧方案每 250ms spawn 一次 `osascript` 要吃一个核 10% 以上

改了源码要重新编译：

```bash
cd native && swiftc -O -o follow-watch follow-watch.swift
```

---

## 实现原理

```
主进程 main.js
├── 后台隐藏窗口 BrowserWindow(show:false)
│     真 Chromium 容器：加载网页、跑站点 JS、保留登录态；用户看不见
│     （还兼任预取窗：连续预取和手动翻页都排在一条队列里，不会互相跳转抓串页）
└── 阅读窗 BrowserWindow(transparent + frameless + alwaysOnTop)
      reader.html：只渲染抽取出来的纯文字
```

**为什么拆两个窗口**：整张网页没法真正透明——它自带背景色、图片、iframe，强行 `background: transparent` 会把绝大多数站点搞崩。
所以做法是**把正文抽出来，在独立透明窗口里重新渲染**；后台窗口只负责取页面，不展示。

**正文抽取**（`extract.js`）：Readability + jsdom 解析，结果结构化为「块 + 链接」，同时识别上一章 / 下一章。
后台窗口伪装成常规 Chrome UA（去掉 Electron 标识），避免被反爬识别成内嵌壳。

**翻页不丢字**：翻页时不是找「顶部超过屏幕底部的第一行」，而是找「**底部被切到的那一行**」，把它的顶部对齐到新一屏开头。
差一行就是半句甚至一句消失，尤其窗口矮、行高大时特别明显——这个问题修过一次，实测 60 行正文从「漏 8 行」变成全覆盖。

**目录**：分页目录一路翻完再合并，按书号过滤、去重、按章号升序；不落盘、不缓存，所以永远能反映出新增章节。

**直连兜底**：Electron 的 Chromium 网络层有时会整段失灵——典型是 `ERR_CONNECTION_TIMED_OUT`、
终端里刷出 `Network service crashed`，同时用 `curl` 抓同一个网址毫秒就通。小说站正文都是静态
HTML，不需要浏览器渲染，所以翻页失败时会用 Node 直接再抓一次（同样的 UA、同样的证书策略），
解析出正文直接显示，状态栏标注「直连兜底」，不让「下一章」变成死按钮。两条路并行跑，谁先通用谁。

**网络容错**：站点换证窗口期会返回主机名不匹配的坏证书，Chromium 直接拒绝。对小说站点放行这类证书错误（其他站点照旧严格校验），目录抓取额外用 Node https 兜底；失败会自动重试一次，并在界面上给出具体原因，目录面板里还有「点这里重试」。
小书站对短时间内连续请求会直接 `ERR_CONNECTION_RESET`（`-101`）：这种错误按瞬态处理（1.8s/3.6s 退避 + 6 秒后自动补试三轮），
预取队列每两次抓取之间至少隔 1.1 秒，翻下一章失败还会自动补抓一次，不用你再点。

### 只认手机端的站点
有一类小说站直接拒绝桌面访问（桌面 UA 返回 403「PC端访问受限，请使用移动设备访问」）。
现在加载时如果读到这句提示，会自动换成 iPhone UA 再请求一次，并把该域名记进状态文件（`mobileHosts`）；
之后同一站点的章节、预取、翻页都直接用移动 UA，不再白试一遍桌面 UA。其余站点不受影响。

### 站点把正文存成了乱码
少数章节抓下来是「銆銆涓庢ゅ悓镞躲」这种鬼画符：站点自己把 UTF-8 正文按 GBK 解码后又存回 UTF-8，
字节已经丢了，读出来是「銆」这类只会出现在乱码里的字。
阅读器会先按 GB18030 反向试还原一次（能还原就还原）；还原不了就判定为站点数据损坏，
在正文顶部显示一条提示「本章站点原文是乱码（站点数据损坏，没法还原）」，并给一个跳到下一章的入口。
正常章节不会命中，判定门槛是「乱码特征字出现 ≥3 次且占比 ≥3%」。

### 假源：章节名对、正文是别的书
盗版采集站对 VIP 章节往往拿不到真数据，就塞一段别的小说进去，章节名照抄——读起来人物全不认识。
阅读器用「三字组重合度」判断：同一本书相邻章节里人名、地名、装备名、口癖都会反复出现，
正常的相邻章重合度 0.09~0.10，换一本书只有 0.018 左右，阈值取 0.05。
基准只用**最近两章正常正文**（按「域名 + 书号」归档，存在状态文件里），所以跳到后面也能自动对齐当前上下文；
坏章、假章不会进基准，避免污染后续判断。

### 换源 / 贴文本
正文不对劲时，正文顶部提示条和右键菜单都给了「换源 / 贴文本」入口：
- 填另一站的同一章网址，直接按新地址打开；
- 或者把正版 App/网页里复制的正文粘进来，阅读器按当前字号样式排版渲染，不再走抽取。

### 安全设计

- 网页视图 `contextIsolation: true`、`nodeIntegration: false`、`sandbox: true`
- 桥接层 `preload-reader.js` 只暴露白名单方法
- 阅读窗 CSP `default-src 'none'`，脚本仅允许 `'self'`
- `setWindowOpenHandler` 全部 deny，`will-navigate` 拦截
- 不含任何在线书源抓取逻辑，内容全部来自你传入的那个页面

---

## 文件

| 文件 | 作用 |
|---|---|
| `main.js` | 主进程：隐藏窗 / 阅读窗、跟随、目录、预取、IPC、快捷键、状态持久化 |
| `extract.js` | 正文与目录抽取、章节链接识别、乱码章节识别与还原尝试 |
| `profile.js` | 内容一致性校验：用三字组重合度识别「章节名对、正文是别的小说」的假源 |
| `reader.html` / `reader.js` | 透明阅读窗的界面、翻页、目录面板 |
| `preload-reader.js` | contextBridge 白名单桥接 |
| `native/follow-watch.swift` | 跟随探针源码；编译产物 `native/follow-watch` 不入库（缺失时自动退回 osascript） |
| `smoke-transparent.js` | 透明窗口能力专项测试 |
| `docs/` | README 配图 |

状态存在 `~/Library/Application Support/GhostReader/ghost-reader-state.json`：位置、字号、行高、透明度、上次正文与阅读进度、跟随锚点。

```bash
npm run check                      # 语法校验
npx electron smoke-transparent.js  # 透明窗口能力自检
```

---

## 已知限制（诚实说明）

1. **只在 macOS 上验证过**。跟随探针依赖 `CGWindowList`；窗口本身跨平台，跟随那部分需要移植。
2. **文字对比度受桌面背景影响**。已加描边阴影缓解，但大面积浅色/花哨壁纸下浅色文字仍可能糊，调高不透明度或改文字颜色。
3. **抽取质量取决于站点结构**。Readability 对标准文章页很准；重 JS 渲染、图片型正文可能抽不全，此时走兜底路径。
4. **不绕过登录墙和付费墙**，只重排你已经能看到的页面内容。
5. 站点本身打不开（超时 / 空响应 / 反爬拦截 / 证书异常）时，窗口会给出中文原因；那是网络或站点问题，不是抽取失败。
6. 还没做打包（无 electron-builder 配置），当前以开发模式运行；开机自启、多显示器跟随也在待办里。

---

## Roadmap

- [ ] 打包成 `.app`（electron-builder + 签名说明）
- [ ] 字号 / 行高 / 颜色 / 透明度的设置面板（现在是菜单 + 状态文件）
- [ ] 跟随目标可选任意应用，不只 ChatGPT
- [ ] 阅读进度跨设备同步（可选，本地优先）
- [ ] Windows / Linux 的窗口跟随实现

---

## 许可

MIT。正文抽取依赖 [Mozilla Readability](https://github.com/mozilla/readability)（Apache-2.0）与 [jsdom](https://github.com/jsdom/jsdom)（MIT）。

---

<sub>**English** — GhostReader is a transparent, always-on-top reading window for macOS. Give it a chapter URL; it loads the page in a hidden sandboxed Chromium window, extracts the article body with Readability, and renders just the text in a frameless floating window. It can dock itself to your ChatGPT window — following the main window only, scaling proportionally, fading in and out instead of blinking — prefetches the next few chapters, and ships a full table of contents. No bundled book sources, no paywall bypassing: it only re-typesets pages you can already open. MIT licensed.</sub>