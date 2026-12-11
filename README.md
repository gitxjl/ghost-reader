# GhostReader

命令行直开的**悬浮阅读窗**（浅灰底 `#FAFAFA`）。传入一个章节网址，后台静默加载页面、抽出正文，
然后在独立窗口里以纯文字展示。
不带浏览器底座，启动即阅读。

---

## 运行

```bash
cd ghost-reader
npm install        # 国内若卡在 Electron 二进制，见下方「安装踩坑」
./read.sh -url https://www.example.com/read/123/456/789.html
```

`read.sh` 直接调 Electron，不经过 npm 参数解析，**不会**出现
`Unknown cli config "--url"` 警告。也可以用 npm（参数前必须加 `--`）：

```bash
npm start -- -url https://www.example.com/read/123/456/789.html
```

也支持这几种写法（等价）：

```bash
./read.sh --url https://www.example.com/read/123/456/789.html
./read.sh --url=https://www.example.com/read/123/456/789.html
./read.sh https://www.example.com/read/123/456/789.html   # 位置参数直接给网址
```

> 注意：用 `npm start` 时后面要加 `--`，参数才会透传给 Electron；
> 不加 `--` 会被 npm 当成自己的配置项解析，当前版本能凑合转发，但下个 npm 大版本会失效。

**不带网址启动**：阅读窗里会出现一个输入框和「阅读」按钮，粘贴章节链接后回车或点按钮，
即后台加载并进入阅读模式（缺 `http/https` 前缀会自动补 `https://`）。

首次运行 macOS 可能拦截（未签名）。Electron 从 npm 装的通常不拦；若被拦：

```bash
xattr -dr com.apple.quarantine <你的路径>/node_modules/electron/dist/Electron.app
```

### 安装踩坑

`npm install` 在国内常卡在下载 Electron 二进制（直连 GitHub Releases）。JS 依赖装好后，
单独用镜像补这一步：

```bash
cd node_modules/electron && ELECTRON_MIRROR="https://npmmirror.com/mirrors/electron/" node install.js
```

成功的标志：`node_modules/electron/dist/Electron.app` 存在，约 242MB。

---

## 用法

1. 命令行带上章节网址启动（见上）
2. 后台隐藏窗口加载页面、跑完站点 JS、抽出正文；阅读窗直接展示
3. 右键菜单选「下一章」会在后台跳转并自动重新抽取；抽完当前这一节后会**顺着「下一节」往后连续预取 4 节**（含章内分页），读到末尾直接命中缓存，不用等网络
4. 需要登录的站点，登录态保留在持久分区里，下次复用

### 快捷键

| 快捷键 | 作用 |
|---|---|
| `⌘/Ctrl + ⇧ + E` | 重新抽取当前页正文 |
| `Esc` | 隐藏阅读窗 |
| `⌘/Ctrl + ⇧ + H` | 显示 / 隐藏阅读窗 |
| `⌘/Ctrl + ⇧ + Q` | 退出应用 |
| `PageUp` / `PageDown` / `↑` / `↓` / `空格` | 按整页上 / 下翻页 |
| `Home` / `End` | 跳到开头 / 结尾 |

鼠标滚轮、触摸屏/触控板双指保持原生平滑滚动；键盘方向键按整页翻页。

整个窗口空白处都可以拖动，四边可以拉伸；位置和大小会自动记住。

### 右键菜单

在窗口内空白处**右键**呼出菜单：目录 / 重新抽取 / 下一章 / 跟随 ChatGPT 窗口 / 常驻显示（切走也不隐藏） / 窄一点 / 宽一点 / 按当前位置重新锚定 / 隐藏窗口 / 退出。正文区支持滚轮与键盘翻页。

### 目录

右键「目录」打开整本书的章节列表（面板盖满窗口，`Esc` 或点右上角 ✕ 关闭）：

- 站点有独立的章节目录分页（`/b/<书号>/cs/1`、`cs/2`…）就一路翻完再合并，本站 278 章全部收齐；没有这类分页的站点回退到书页里的章节列表
- 直接在主进程用 `net.fetch` 拿 HTML 解析，不动预取用的隐藏窗口，也不影响正在读的章节
- 列表按章号升序，当前章自动高亮并滚到中间；点任意一章立即跳转并关闭面板
- 不做持久缓存：小说会更新章节，每次打开都重新抓一遍（几页 HTML，很快）

### 跟随 ChatGPT 窗口

勾上「跟随 ChatGPT 窗口」后，阅读窗按相对比例贴着 ChatGPT 主窗口走：

- ChatGPT 移动、缩放 → 阅读窗同步移动、等比缩放
- ChatGPT 被别的应用顶下去、最小化、退出 → 阅读窗自动隐藏
- 切回 ChatGPT → 阅读窗原地回来
- 显隐都走淡入淡出（150ms / 130ms），并且要连续 3 拍（≈360ms）确认切走才淡出，快速 alt-tab 不会闪
- 勾上「常驻显示（切走也不隐藏）」就彻底不随前台变化，切到任何应用都一直贴在原处（默认关闭）
- 用户自己拖动 / 缩放阅读窗后，自动把新位置和新尺寸换算成相对比例作为新锚点（也可右键「按当前位置重新锚定」）
- 跟随期间窗口尺寸完全由跟随决定，内容变少也不会自己把窗口压扁；想改宽窄直接拖左右边框（四边都留了 6–7px 的加宽把手），拖完以你的尺寸为准
- 右键菜单还有「窄一点 / 宽一点」按 40px 步进调整，嫌拖动麻烦可以用这个

跟的是 ChatGPT 的**主窗口**：探针会把该应用所有窗口按「可见比例 × 面积」打分，
面积不到最大窗口 30% 的浮层（预览面板、登录/权限小窗、搜索浮窗）直接排除，不会跟错到小窗上；
同时主进程会记住上一次的窗口尺寸，尺寸突变超过一半时按阅读窗当前位置重建锚点，不会把窗口甩走。

实现上不用 AppleScript 反复起进程，而是常驻一个原生探针 `native/follow-watch`
（Swift，约 60KB）：内部 120ms 采一次窗口层叠列表，输出「是否找到窗口 / 是否被遮挡 / 是否前台 / 位置尺寸」。
实测功耗：探针 CPU ≈0.3%、内存 ≈10MB；按老方案每 250ms spawn 一次 `osascript` 要吃掉一个核 10% 以上。

> 改了 `native/follow-watch.swift` 后要重新编译：`cd native && swiftc -O -o follow-watch follow-watch.swift`

---

## 架构

```
主进程 main.js
├── 后台隐藏窗口 BrowserWindow(show:false)
│     真实 Chromium 容器，加载命令行传入的网页、跑站点 JS、保留登录态；用户不可见
└── 阅读窗 BrowserWindow
      reader.html  (transparent + frameless + alwaysOnTop)，只渲染抽出的纯文字
```

**为什么拆两个窗口**：整张网页无法真正透明——它自带背景色、图片、iframe，
强行设 `background: transparent` 会把绝大多数站点搞崩。所以做法是
**把正文抽出来，在独立的透明窗口里重新渲染成纯文字层**。后台窗口只负责取页面，不展示。

**正文抽取**用 `extract.js`：Mozilla **Readability.js**（Firefox 与夸克阅读模式同源引擎）
+ jsdom 解析。Readability 判定失败时走兜底路径（抓页面里最长的段落级文本）。
抽取结果结构化为「块 + 链接」，同时识别「下一章 / 上一章」链接，点一下后台跳过去并自动重新抽取。预取窗同一时刻只跑一个任务，连续预取和手动翻页都排在一条队列里，不会互相跳转抓串页。

后台窗口伪装成常规 Chrome UA（去掉 Electron 标识），避免站点反爬识别出内嵌壳。

### 安全设计

- 后台网页视图 `contextIsolation: true`、`nodeIntegration: false`、`sandbox: true`
- 桥接层只暴露白名单方法（`preload-reader.js`）
- 阅读窗 CSP 为 `default-src 'none'`，脚本仅允许 `'self'`
- 阅读窗内 `setWindowOpenHandler` 全部 deny，`will-navigate` 阻止
- **不含任何在线书源抓取逻辑**：内容全部来自命令行传入的那个页面
- 非 http(s) 协议交给系统处理，不在应用内加载

---

## 文件

| 文件 | 作用 |
|---|---|
| `main.js` | 主进程：后台隐藏窗口、阅读窗、IPC、全局快捷键、状态持久化、命令行参数解析 |
| `extract.js` | 正文抽取引擎（Readability + 兜底 + 章节链接识别） |
| `reader.html` / `reader.js` | 透明阅读窗界面与交互 |
| `preload-reader.js` | contextBridge 白名单桥接 |
| `native/follow-watch.swift` | 跟随探针源码（CGWindowList 读窗口层叠 + 遮挡采样） |
| `native/follow-watch` | 编译产物，缺失时自动退回 osascript 方案 |
| `smoke-transparent.js` | 透明窗口能力专项测试 |

阅读窗位置、字号、透明度、穿透状态、上次抽出的正文和滚动位置存在
`~/Library/Application Support/GhostReader/ghost-reader-state.json`。

### 跑测试

```bash
npm run check                     # 全部脚本语法校验
npx electron smoke-transparent.js # 透明窗口能力
```

---

## 已知限制（诚实说明）

1. **透明窗口的文字对比度依赖桌面背景**。已加文字描边阴影（`text-shadow`）缓解，
   但桌面若是大面积浅色/花哨壁纸，浅色文字仍可能看不清——调高不透明度或改文字颜色。
2. **抽取质量取决于站点结构**。Readability 对标准文章页很准；对重 JS 渲染、分页加载、
   图片型正文的站点可能抽不全，此时走兜底路径。
3. **登录墙与付费墙不会被绕过**：本工具只做"已渲染页面的正文重排"，不抓取、不破解、不含书源。
   付费内容请在平台正常订阅后再用本工具改善阅读体验。
4. **鼠标穿透开启后无法用鼠标选中阅读窗里的文字**，需先关掉穿透。
5. 站点本身打不开（超时 / 空响应 / 被反爬拦截）时，阅读窗标题栏会给出中文提示；
   这类情况是网络或服务端问题，不是抽取失败。
6. 未做打包（无 electron-builder 配置），当前是开发模式运行。

---

## 许可

MIT。抽取引擎依赖 Mozilla Readability（Apache-2.0）与 jsdom（MIT）。

### 站点证书抖动
站点换证窗口期会返回「证书主机名不匹配」的坏证书，Chromium 直接拒绝，表现是整章打不开、目录也抓不到。
现在只对小说站点（xszj.org）放行证书主机名/有效期类错误，其他站点照旧严格校验；目录抓取额外用 Node https 兜底。
抓取失败会显示具体原因（并在目录面板给出「点这里重试」），不再只说「加载失败」。
