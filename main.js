'use strict';

/**
 * GhostReader 主进程（命令行直开阅读模式）
 *
 * 架构：
 *  - 后台隐藏窗口 BrowserWindow(show:false)：真正的 Chromium 容器，负责加载命令行传入的
 *    网页、跑站点 JS、保留登录态；用户看不到它。
 *  - 阅读窗 BrowserWindow：transparent + frameless + alwaysOnTop，只展示抽取出的纯文字。
 *
 * 用法：
 *   npm start -- -url https://example.com/ chapter.html
 *   npm start -- --url=https://example.com/ chapter.html
 *   npm start -- https://example.com/ chapter.html   （位置参数直接给网址）
 *
 * 正文抽取用 Mozilla Readability（Firefox / 夸克阅读模式同源引擎）+ 兜底解析。
 */

const { app, BrowserWindow, ipcMain, globalShortcut, shell, Menu, screen, net } = require('electron');
const https = require('https');
const http = require('http');
const path = require('path');
const fs = require('fs');
const { execFile, spawn } = require('child_process');
const { extractArticle, extractToc, bookUrlOf } = require('./extract');
const profileLib = require('./profile');

// 站点偶尔返回「证书主机名不匹配 / 证书过期」的坏证书（换证窗口期见过），
// 会让整章直接打不开、目录也抓不到。只对小说站点白名单放行这类证书错误，其余照旧拒绝。
const CERT_TOLERANT_HOSTS = [/(^|\.)xszj\.org$/i];
const CERT_TOLERANT_ERRORS = new Set([
  'net::ERR_CERT_COMMON_NAME_INVALID',
  'net::ERR_CERT_AUTHORITY_INVALID',
  'net::ERR_CERT_DATE_INVALID',
  'net::ERR_CERT_INVALID'
]);

app.on('certificate-error', (event, _wc, url, error, _cert, callback) => {
  let host = '';
  try { host = new URL(url).hostname; } catch (e) { /* ignore */ }
  const allowed = CERT_TOLERANT_HOSTS.some((re) => re.test(host));
  if (allowed && CERT_TOLERANT_ERRORS.has(error)) {
    console.warn('[cert] 放行', host, error);
    event.preventDefault();
    callback(true);
    return;
  }
  callback(false);
});

const EXTRACT_TIMEOUT_MS = 20000;
const SETTLE_MS = 1500;          // 页面加载后等待 JS 懒渲染的时间
// 去掉 Electron 标识，否则起点/QQ阅读/笔趣阁这类站点的反爬会识别出内嵌壳、拦截访问
const BROWSER_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';
// 有些小说站只放行手机端（桌面 UA 直接 403「PC端访问受限，请使用移动设备访问」），
// 遇到这类站点自动切这个 UA 重试一次，并记住这个域名，后续章节不再白试一遍桌面 UA
const MOBILE_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1';
const PC_ONLY_BLOCK = /PC端访问受限|请使用移动设备|请在手机(端|上)?访问|仅支持移动端/;
let mobileHosts = new Set();   // 需要移动端 UA 的域名（持久化到状态文件）
// 每本书最近两章的正文（按书 key 归档），用来判断新章节的用词是否和本书对得上
let bookProfiles = {};

// Chromium 网络错误码 → 中文提示
const FAIL_TIPS = {
  '-2': '连接失败',
  '-101': '连接被站点重置（多半是请求太密被限速），正在重试',
  '-100': '连接被关闭，正在重试',
  '-104': '连接失败，正在重试',
  '-324': '服务器返回空响应，正在重试',
  '-7': '连接超时，站点可能挂了或当前网络不通',
  '-32': '服务器返回空响应（可能被反爬拦截或站点异常）',
  '-105': '域名无法解析',
  '-109': '地址不可达',
  '-118': '连接超时',
  '-130': '连接被拒绝',
  '-137': '域名解析失败',
  '-20': '响应被站点拦截',
  '-21': '网络已切换，正在重试',
  '-106': '网络已断开，恢复后自动重试',
  '-200': '站点证书域名不匹配（换证中），稍后重试',
  '-201': '站点证书已过期，稍后重试',
  '-202': '站点证书校验失败，稍后重试'
};

// 网络抖动类错误：Wi-Fi/VPN 切换、短暂断连、DNS 临时解析失败，通常几秒内自愈，值得多试几次
// 网络抖动 / 站点限速类错误：都会在几秒内自愈，退避时间给长一点
// -101 连接被重置在小书站很常见（同一 IP 短时间内请求太多会被 RST）
const TRANSIENT_NET_CODES = new Set(['-2', '-7', '-21', '-100', '-101', '-104', '-106', '-109', '-118', '-137', '-324']);

const DEFAULT_STYLE = {
  opacity: 1,        // 阅读窗整体不透明度
  fontSize: 15,
  lineHeight: 1.9,
  color: '#3E3F42',
  textShadow: false,  // 透明底上必须有描边阴影，否则浅色背景下看不清
  ignoreMouse: false
};

const DEFAULT_BOUNDS = { x: null, y: null, width: 460, height: 320 };

let bgWin = null;      // 后台隐藏窗口，承载当前网页
let prefetchWin = null; // 后台隐藏窗口，预加载下一章
let readerWin = null;  // 透明阅读窗
const PREFETCH_AHEAD = 4;   // 往后预取几节（含分页）
const PREFETCH_MAX = 8;     // 最多驻留几节
const prefetched = new Map(); // href -> 章节数据（按插入顺序淘汰）
let prefetchChain = Promise.resolve();
let lastLoadError = null;   // 最近一次隐藏窗加载失败（给「下一章」提示用）


let style = Object.assign({}, DEFAULT_STYLE);
let savedBounds = Object.assign({}, DEFAULT_BOUNDS);
let lastArticle = null;
let readPos = null;   // 阅读位置 { block, offset, scrollTop }
let shuttingDown = false;

// 跟随主窗口（默认跟随 ChatGPT）：窗口位置/大小按相对比例跟随，主窗口不在前台时自动隐藏
const DEFAULT_FOLLOW = { enabled: true, app: 'ChatGPT', rel: null, relSrc: 1, always: false };
let follow = Object.assign({}, DEFAULT_FOLLOW);
let lastChat = null;        // 最近一次探测到的主窗口 { x, y, w, h }
let followTimer = null;
let followBusy = false;
let userHidden = false;     // 用户主动隐藏（Esc / 菜单），此时不自动弹出
let selfFocused = false;    // 本应用是否在前台（点阅读窗、拖边框都算）
let lastFollowApply = 0;    // 跟随置窗时间戳，避免把自己的改动当成用户拖动
let lastAppliedBounds = null; // 上次跟随写入的窗口框，用于区分程序摆位和用户拖动

/* ---------------- 命令行参数 ---------------- */

function parseArgv() {
  const argv = process.argv.slice(1);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--url' || a === '-url') {
      if (argv[i + 1]) return argv[i + 1];
    } else if (a.startsWith('--url=')) {
      return a.slice('--url='.length);
    } else if (a.startsWith('-url=')) {
      return a.slice('-url='.length);
    } else if (/^https?:/i.test(a)) {
      return a;
    }
  }
  return null;
}

/* ---------------- 持久化 ---------------- */

function stateFile() {
  return path.join(app.getPath('userData'), 'ghost-reader-state.json');
}

function loadState() {
  try {
    const raw = fs.readFileSync(stateFile(), 'utf8');
    const obj = JSON.parse(raw);
    if (obj && obj.style) style = Object.assign({}, DEFAULT_STYLE, obj.style);
    if (obj && obj.bounds) savedBounds = Object.assign({}, DEFAULT_BOUNDS, obj.bounds);
    if (obj && obj.lastArticle) lastArticle = obj.lastArticle;
    if (obj && obj.readPos) readPos = obj.readPos;
    else if (typeof obj.scrollTop === 'number') readPos = { scrollTop: obj.scrollTop };
    if (obj && Array.isArray(obj.mobileHosts)) mobileHosts = new Set(obj.mobileHosts.filter(Boolean));
    if (obj && obj.bookProfiles && typeof obj.bookProfiles === 'object') bookProfiles = obj.bookProfiles;
    if (obj && obj.follow) {
      follow = Object.assign({}, DEFAULT_FOLLOW, obj.follow);
      // 旧版本的锚点可能是按「跟错的小窗口」算出来的，一次性作废，启动后按当前窗口位置重建
      if (!obj.follow.relSrc) follow.rel = null;
      follow.relSrc = 1;
    }
    else if (obj && typeof obj.followEnabled === 'boolean') follow.enabled = obj.followEnabled;
  } catch (e) {
    /* 首次运行没有状态文件，用默认值 */
  }
}

let saveTimer = null;
// 跟随过程中窗口框会连续变，落盘节流，避免一直写文件
function scheduleSave() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => { saveTimer = null; saveState(); }, 1200);
}

function saveState() {
  try {
    fs.mkdirSync(path.dirname(stateFile()), { recursive: true });
    fs.writeFileSync(stateFile(), JSON.stringify({
      style, bounds: savedBounds, lastArticle, readPos, follow,
      mobileHosts: [...mobileHosts],
      bookProfiles
    }, null, 2), 'utf8');
  } catch (e) {
    /* 写失败不影响使用 */
  }
}

/* ---------------- 帧存活判断 ---------------- */

// 导航/刷新过程中旧的渲染帧会被销毁，此时再 executeJavaScript 会抛
// "Render frame was disposed before WebFrameMain could be accessed"。
function frameAlive(wc) {
  try {
    if (!wc || wc.isDestroyed()) return false;
    const f = wc.mainFrame;
    return !!f && !f.isDestroyed();
  } catch (e) { return false; }
}

async function safeEval(wc, code) {
  if (!frameAlive(wc)) return null;
  try {
    return await wc.executeJavaScript(code, true);
  } catch (e) {
    return null;
  }
}

function withTimeout(promise, ms, label) {
  let timer = null;
  const guard = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(label + ' 超时')), ms);
  });
  return Promise.race([promise, guard]).finally(() => { if (timer) clearTimeout(timer); });
}

/* ---------------- 状态提示（发给阅读窗） ---------------- */

// 帧可能已被销毁（渲染进程崩溃/重载），发包前双重判断并兜底捕获，避免访问已销毁的 WebFrameMain
function safeSend(channel, payload) {
  try {
    if (!readerWin || readerWin.isDestroyed()) return;
    const wc = readerWin.webContents;
    if (!wc || wc.isDestroyed()) return;
    wc.send(channel, payload);
  } catch (_) { /* 帧已销毁，忽略 */ }
}

function sendStatus(text) {
  safeSend('gr:status', text);
}

/* ---------------- 后台隐藏窗口 ---------------- */

function ensureBg() {
  if (bgWin && !bgWin.isDestroyed()) return bgWin;

  bgWin = new BrowserWindow({
    show: false,
    width: 1100,
    height: 800,
    webPreferences: {
      partition: 'persist:ghost-reader-web',  // 持久分区，登录态保留
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false
    }
  });

  const wc = bgWin.webContents;
  wc.session.setUserAgent(BROWSER_UA);
  wc.setUserAgent(BROWSER_UA);
  wc.setMaxListeners(25);

  // 站点里 target=_blank / window.open 的链接，直接在后台视图内继续打开
  wc.setWindowOpenHandler(({ url }) => {
    let target = String(url || '').trim();
    if (target.startsWith('//')) target = 'https:' + target;
    if (/^https?:/i.test(target)) {
      setImmediate(() => {
        wc.loadURL(target).catch((err) => sendStatus('打开失败：' + err.message));
      });
    } else if (target) {
      shell.openExternal(target).catch(() => {});
    }
    return { action: 'deny' };
  });

  wc.on('render-process-gone', (_e, details) => {
    sendStatus('渲染进程已重启：' + ((details && details.reason) || 'unknown'));
  });
  wc.on('did-fail-load', (_e, code, desc) => {
    if (code === -3) return; // ERR_ABORTED，正常跳转/刷新，忽略
    lastLoadError = { code: String(code), desc, url: wc.getURL() };
    const tip = FAIL_TIPS[String(code)] || desc || ('错误码 ' + code);
    sendStatus('页面打不开：' + tip);
  });

  return bgWin;
}

/* ---------------- 桌面/移动端 UA 自适应 ---------------- */

function hostOf(url) {
  try { return new URL(url).hostname.toLowerCase(); } catch (e) { return ''; }
}

function uaFor(url) {
  const host = hostOf(url);
  return host && mobileHosts.has(host) ? MOBILE_UA : BROWSER_UA;
}

// 页面是不是在拒绝桌面端（403 页面的正文里会直接写这句话）
async function pcOnlyBlocked(wc) {
  const text = await safeEval(wc,
    '((document.body && document.body.innerText) || "")' +
    '.slice(0, 400).replace(/\\s+/g, " ")');
  return !!text && PC_ONLY_BLOCK.test(text);
}

// 统一的导航入口：先按域名选 UA；若站点只认手机端，就记住这个域名并用移动 UA 再加载一次
async function navigate(wc, url, timeoutMs = 30000) {
  const host = hostOf(url);
  wc.setUserAgent(uaFor(url));
  await withTimeout(wc.loadURL(url), timeoutMs, '页面加载');
  await waitSettled(wc, SETTLE_MS);

  if (await pcOnlyBlocked(wc)) {
    if (host) { mobileHosts.add(host); saveState(); }
    console.log('[ua] 站点只认手机端，切换移动 UA 重试：', host);
    wc.setUserAgent(MOBILE_UA);
    await withTimeout(wc.loadURL(url), timeoutMs, '页面加载');
    await waitSettled(wc, SETTLE_MS);
    return true;
  }
  return mobileHosts.has(host);
}

// 等页面真正加载完，再留一段时间给 JS 懒渲染；站点内部重载会反复触发 stop-loading，
// 用防抖：每次停止加载都重新计时，直到安静下来再抽取，避免拿到骨架页。
function waitSettled(wc, settleMs) {
  return new Promise((resolve) => {
    let timer = null;
    let done = false;
    const arm = () => {
      if (done) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => { done = true; cleanup(); resolve(); }, settleMs);
    };
    const cleanup = () => {
      try { wc.removeListener('did-stop-loading', arm); } catch (e) {}
    };
    wc.on('did-stop-loading', arm);
    arm();
    setTimeout(() => { if (!done) { done = true; cleanup(); resolve(); } }, EXTRACT_TIMEOUT_MS);
  });
}

/* ---------------- 正文抽取 ---------------- */

// 从指定 webContents 抽取正文，成功返回 data，失败返回 null；不做界面提示
async function extractWindow(wc, url) {
  if (!frameAlive(wc)) return null;
  let html = '';
  try {
    html = await withTimeout(
      Promise.resolve(safeEval(wc, 'document.documentElement.outerHTML')),
      EXTRACT_TIMEOUT_MS,
      '读取页面'
    );
  } catch (e) {
    return null;
  }
  if (!html) return null;
  let data = null;
  try {
    data = extractArticle(html, url);
  } catch (e) {
    return null;
  }
  if (!data || !data.ok) return null;
  return data;
}

function articleText(data) {
  return (data && data.blocks ? data.blocks : []).map((b) => b.text || '').join('\n');
}

// 这一章的用词和本书最近两章差得太远 → 大概率抓到了别的小说的拼接内容（假源）
function sameUrl(a, b) {
  const x = normalizeUrl(a);
  const y = normalizeUrl(b);
  return !!x && !!y && x === y;
}

function profileEntries(key) {
  return (bookProfiles[key] || [])
    .map((e) => (typeof e === 'string' ? { url: '', text: e } : e))
    .filter((e) => e && e.text);
}

function checkConsistency(data) {
  try {
    if (!data || data.mojibake || data.fromPastedText) return data;
    const key = profileLib.bookKeyOf(data.url);
    const list = profileEntries(key);
    // 只在「基准里确实有本章的上一章」时才比对：跳章、换页但缺上一章时不判断，避免误报
    const prev = data.prevChapter && data.prevChapter.href;
    const idx = prev ? list.findIndex((e) => sameUrl(e.url, prev)) : -1;
    if (idx < 0) {
      data.consistency = { checked: false, mismatch: false, ratio: 0 };
      delete data.mismatch;
      return data;
    }
    const base = list.slice(Math.max(0, idx - 1), idx + 1).map((e) => e.text);
    const res = profileLib.checkText(articleText(data), base);
    data.consistency = res;
    if (res.checked && res.mismatch) data.mismatch = true;
    else delete data.mismatch;
    return data;
  } catch (e) {
    return data;
  }
}

// 只有「正常展示过的章节」才进入基准，坏章/假章不能污染后续判断
function rememberChapter(data) {
  try {
    if (!data || data.mojibake || data.mismatch || data.fromPastedText) return;
    if ((data.charCount || 0) < 300) return;
    const key = profileLib.bookKeyOf(data.url);
    const list = profileEntries(key).slice(-2);
    list.push({ url: data.url, text: articleText(data).slice(0, 2500) });
    bookProfiles[key] = list.slice(-3);
    const keys = Object.keys(bookProfiles);
    if (keys.length > 30) delete bookProfiles[keys[0]];   // 只留最近 30 本书
  } catch (e) {
    /* 记不住就下次再记 */
  }
}

function showArticle(data) {
  checkConsistency(data);
  rememberChapter(data);
  lastArticle = data;
  readPos = null;
  saveState();
  ensureReader();
  safeSend('gr:article', data);
  if (readerWin && !readerWin.isDestroyed() && !readerWin.isVisible()) showReaderSmooth();
  // 章节一打开就后台预取下一章，读到末尾时直接命中缓存
  prefetchAhead(data.nextChapter);
  // 有正文后才开始跟随（没内容时没必要轮询）
  if (follow.enabled && !followTimer) startFollow();
}

async function extractFromBg() {
  const bg = ensureBg();
  const wc = bg.webContents;
  if (!frameAlive(wc)) { sendStatus('渲染帧已失效，重试一次'); return; }

  const url = wc.getURL();
  if (!url || !/^https?:/i.test(url)) {
    sendStatus('后台还没有已加载的网页');
    return;
  }

  sendStatus('正在抽取正文…');
  const data = await extractWindow(wc, url);
  if (!data) {
    sendStatus('这个页面没抽到正文');
    return;
  }

  showArticle(data);
  sendStatus('已抽取 ' + data.charCount + ' 字 · ' +
    (data.engine === 'readability' ? 'Readability' : '兜底解析') +
    (data.nextChapter ? ' · 已识别下一章' : '') +
    (data.mojibake ? ' · 站点原文乱码' : '') +
    (data.mismatch ? ' · 正文与本书不符' : ''));
}

/* ---------------- 下一章预取 ---------------- */

function ensurePrefetch() {
  if (prefetchWin && !prefetchWin.isDestroyed()) return prefetchWin;
  prefetchWin = new BrowserWindow({
    show: false,
    width: 1100,
    height: 800,
    webPreferences: {
      partition: 'persist:ghost-reader-web',
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false
    }
  });
  const wc = prefetchWin.webContents;
  wc.session.setUserAgent(BROWSER_UA);
  wc.setUserAgent(BROWSER_UA);
  wc.setMaxListeners(25);
  wc.setWindowOpenHandler(() => ({ action: 'deny' }));
  wc.on('did-fail-load', (_e, code, desc, url, isMainFrame) => {
    if (!isMainFrame || code === -3) return;
    lastLoadError = { code, desc, url };
  });
  return prefetchWin;
}

function prefetchTrim() {
  while (prefetched.size > PREFETCH_MAX) {
    const oldest = prefetched.keys().next().value;
    prefetched.delete(oldest);
  }
}

function prefetchTake(href) {
  if (!href || !prefetched.has(href)) return null;
  const data = prefetched.get(href);
  prefetched.delete(href);
  return data;
}

// 在隐藏窗里加载并抽取一节；不动阅读窗
async function loadForPrefetch(href) {
  const pw = ensurePrefetch();
  const wc = pw.webContents;
  let nodeSide = null;            // 浏览器失败后才开的直连兜底，避免每次翻页都双倍请求
  const nodeRacer = () => (nodeSide ? nodeSide.then((d) => (d ? { node: d } : new Promise(() => {}))) : new Promise(() => {}));
  // 网络/证书抖动退避重试，避免一次失败就让「下一章」直接不可用
  for (let attempt = 1; attempt <= 3; attempt++) {
    lastLoadError = null;
    try {
      await navigate(wc, href, 15000);
    } catch (e) {
      const code = String((e && e.errorCode) || (lastLoadError && lastLoadError.code) || '');
      // 超时但页面已经就绪，当成功
      if (!code && frameAlive(wc) && sameUrl(wc.getURL(), href)) break;
      if (!nodeSide) nodeSide = fetchByNode(href, 20000).catch(() => null);
      if (attempt < 3) {
        const delay = Math.min((TRANSIENT_NET_CODES.has(code) ? 1200 : 500) * attempt, 3000);
        const raced = await Promise.race([
          new Promise((r) => setTimeout(() => r({ timeout: true }), delay)),
          nodeRacer()
        ]);
        if (raced && raced.node) return raced.node;
        continue;
      }
      break;
    }
    await waitSettled(wc, SETTLE_MS);
    const data = await extractWindow(wc, href);
    if (data) return data;
    if (attempt < 3) await new Promise((r) => setTimeout(r, 500));
  }
  // 浏览器这条路彻底不通时，用 Node 直连兜底（下一章不至于卡死）
  if (nodeSide) {
    const d = await nodeSide;
    if (d) return d;
    return null;
  }
  return await fetchByNode(href);
}

// 把加载失败翻译成一句人话，给阅读窗直接显示
function lastErrorTip() {
  if (!lastLoadError) return '网络连接失败，稍后再试';
  const tip = FAIL_TIPS[String(lastLoadError.code)];
  return tip || lastLoadError.desc || ('错误码 ' + lastLoadError.code);
}

// 预取窗同一时间只能加载一个页面：所有用它的任务排队执行，避免互相跳转导致抓到别人
// 每两次抓取之间至少隔这么久：小书站对短时间内的连续请求会直接 RST
const PREFETCH_GAP_MS = 1100;
let prefetchLastAt = 0;

function queuePrefetch(task) {
  const run = prefetchChain.then(async () => {
    const gap = Date.now() - prefetchLastAt;
    if (gap < PREFETCH_GAP_MS) await new Promise((r) => setTimeout(r, PREFETCH_GAP_MS - gap));
    try {
      return await task();
    } finally {
      prefetchLastAt = Date.now();
    }
  }, async () => {
    const gap = Date.now() - prefetchLastAt;
    if (gap < PREFETCH_GAP_MS) await new Promise((r) => setTimeout(r, PREFETCH_GAP_MS - gap));
    try {
      return await task();
    } finally {
      prefetchLastAt = Date.now();
    }
  });
  prefetchChain = run.then(() => {}, () => {});
  return run;
}

// 顺着「下一节」往后连续预取多节，读到头时不用等网络
function prefetchAhead(next, depth = PREFETCH_AHEAD) {
  if (!next || !next.href) return prefetchChain;
  const startHref = normalizeUrl(next.href);
  if (!startHref) return prefetchChain;
  return queuePrefetch(() => runPrefetchChain({ href: startHref }, depth));
}

async function runPrefetchChain(first, depth) {
  let cur = first;
  let left = depth;
  while (cur && cur.href && left > 0) {
    const href = normalizeUrl(cur.href);
    if (!href) return;
    if (prefetched.has(href)) {
      cur = prefetched.get(href).nextChapter;   // 已经预取过，顺着链往下走
      left--;
      continue;
    }
    const data = await loadForPrefetch(href);
    if (!data) return;
    prefetched.set(href, data);
    prefetchTrim();
    cur = data.nextChapter;
    left--;
  }
}

// 抽取指定链接的章节正文：命中预取缓存直接用，否则在预加载窗里加载后抽取；不替换阅读窗
async function fetchChapter(href) {
  const target = normalizeUrl(href);
  if (!target) return null;
  const hit = prefetchTake(target);
  if (hit) return hit;
  // 走同一条队列：等前面正在预取的几节跑完，避免把预取窗的跳转打断
  return queuePrefetch(async () => {
    const again = prefetchTake(target);
    if (again) return again;
    return await loadForPrefetch(target);
  });
}

// 切到指定章节：命中预取缓存就立刻展示，否则走正常加载流程
async function goToChapter(href) {
  const target = normalizeUrl(href);
  if (!target) return;

  const hit = prefetchTake(target);
  if (hit) {
    showArticle(hit);
    // 后台把当前窗同步到该章（下一章预取已由 showArticle 触发）
    const bg = ensureBg();
    bg.webContents.setUserAgent(uaFor(target));
    bg.webContents.loadURL(target).catch(() => {});
    return;
  }
  await openUrl(target);
}

// 取目录：直接抓 HTML（不起隐藏窗口，避免打断预取），站点有 /cs/1、/cs/2… 分页就翻完
const TOC_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

function hostTolerant(url) {
  let host = '';
  try { host = new URL(url).hostname; } catch (e) { return false; }
  return CERT_TOLERANT_HOSTS.some((re) => re.test(host));
}

// net.fetch 走 Chromium 的证书校验，遇到白名单站点的坏证书会直接失败；
// 这里用 Node 的 https 再抓一次（仅白名单站点、仅证书问题兜底），保证目录能出来
function fetchHtmlNode(url, timeoutMs = 20000, ua = TOC_UA, insecure = true) {
  const mod = String(url).startsWith('http:') ? http : https;
  return new Promise((resolve) => {
    let done = false;
    const req = mod.request(url, {
      headers: { 'user-agent': ua, 'accept-language': 'zh-CN,zh;q=0.9' },
      rejectUnauthorized: !insecure,
      timeout: timeoutMs,
    }, (res) => {
      if (res.statusCode >= 400) { res.resume(); done = true; resolve(''); return; }
      let buf = '';
      res.setEncoding('utf8');
      res.on('data', (d) => { buf += d; });
      res.on('end', () => { done = true; resolve(buf); });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', () => { if (!done) { done = true; resolve(null); } });
    req.end();
  });
}

// 返回 HTML 字符串；网络层失败返回 null（和「抓到了但没内容」区分开），并重试一次
async function fetchHtml(url, timeoutMs = 20000) {
  for (let attempt = 1; attempt <= 2; attempt++) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeoutMs);
    try {
      const res = await net.fetch(url, {
        headers: { 'user-agent': TOC_UA, 'accept-language': 'zh-CN,zh;q=0.9' },
        signal: ctl.signal,
      });
      if (!res.ok) return '';
      return await res.text();
    } catch (e) {
      console.error('[toc] 抓取失败', attempt, url, e.message);
      if (attempt === 2) {
        // Chromium 网络层失败（超时/崩溃/代理卡死）时，Node 直连再抓一次；
        // 证书白名单站点本来就只认这条路，其他站点多一条兜底总比直接报错强
        const html = await fetchHtmlNode(url, 20000, uaFor(url));
        if (html) {
          if (!hostTolerant(url)) console.warn('[toc] Chromium 抓取失败，改用 Node 直连成功', url);
          return html;
        }
        return null;
      }
      await new Promise((r) => setTimeout(r, 600));
    } finally {
      clearTimeout(timer);
    }
  }
  return null;
}


// Chromium 网络栈整体失灵时（ERR_CONNECTION_TIMED_OUT / 网络服务崩溃 / 系统代理把请求卡死），
// 用 Node 直连再抓一次：小说站正文都是静态 HTML，不需要浏览器渲染，这条路绕开 Chromium 的网络层。
async function fetchByNode(url, timeoutMs = 20000) {
  const ua = uaFor(url);
  // 只对证书白名单站点放宽证书校验；其他站点保持正常校验，不能因为兜底就跳过安全检查
  const html = await fetchHtmlNode(url, timeoutMs, ua, hostTolerant(url));
  if (!html) return null;
  try {
    const data = extractArticle(html, url);
    if (data && data.ok && data.blocks && data.blocks.length) return data;
  } catch (e) { /* 解析失败就当没抓到 */ }
  return null;
}

async function loadToc() {
  const cur = lastArticle && lastArticle.url;
  if (!cur) return { ok: false, reason: '还没有打开的章节' };
  const book = bookUrlOf(cur);


  const base = (book || '').replace(/\/$/, '');
  const items = [];
  const seen = new Set();

  const push = (list) => {
    let added = 0;
    for (const it of list || []) {
      if (seen.has(it.href)) continue;
      seen.add(it.href);
      items.push(it);
      added++;
    }
    return added;
  };

  let netFail = false;
  if (base) {
    // 目录分页最多翻 40 页，够放几千章
    for (let page = 1; page <= 40; page++) {
      const html = await fetchHtml(base + '/cs/' + page);
      if (html === null) { netFail = true; }
      if (!html) break;
      const toc = extractToc(html, base + '/');
      if (!toc.ok) break;
      const added = push(toc.items);
      const pages = [...html.matchAll(/\/cs\/(\d+)/g)].map((m) => Number(m[1]));
      const maxPage = pages.length ? Math.max(...pages) : 0;
      if (!added || maxPage <= page) break;
    }
  }

  if (!items.length && base) {
    const html = await fetchHtml(base + '/');
    if (html === null) netFail = true;
    if (html) {
      const toc = extractToc(html, base + '/');
      if (toc.ok) push(toc.items);
    }
  }

  if (!items.length) {
    return {
      ok: false,
      reason: netFail ? '目录抓取失败（网络或站点证书异常），请再点一次' : '这个站点没找到目录',
    };
  }

  return { ok: true, items, book };
}

function normalizeUrl(u) {
  let target = String(u || '').trim();
  if (!target) return '';
  if (target.startsWith('//')) return 'https:' + target;
  if (!/^https?:/i.test(target)) return 'https://' + target;
  return target;
}

let openUrlRetryTimer = null;

async function openUrl(url, round = 0) {
  url = normalizeUrl(url);
  if (!url) return;
  sendStatus('正在打开页面…');

  // 并行两条路：
  //  A. Chromium 正常加载（能跑 JS、带登录态、走系统代理）——首选
  //  B. Node 直连抓 HTML —— 兜底。Chromium 网络层整体卡死时（CONNECTION_TIMED_OUT、
  //     "Network service crashed"、系统代理把请求挂住），A 会一路超时，B 往往秒通。
  // 谁先成功用谁，A 失败时不用干等三次 30 秒重试。
  const nodeSide = fetchByNode(url, 25000).catch(() => null);
  const nodeRacer = nodeSide.then((d) => (d ? { node: d } : new Promise(() => {})));

  const navSide = (async () => {
    let lastErr = null;
    let code = '';
    for (let attempt = 1; attempt <= 3; attempt++) {
      const bg = ensureBg();
      const wc = bg.webContents;
      if (attempt > 1) sendStatus('正在重试打开…');
      try {
        await navigate(wc, url, 12000);
        return { ok: true };
      } catch (e) {
        lastErr = e;
        code = String((e && e.errorCode) || (lastLoadError && lastLoadError.code) || '');
        // 纯超时（页面慢但已经加载出来了）不算网络故障：直接当成功，走正常抽取
        if (!code && frameAlive(wc) && sameUrl(wc.getURL(), url)) {
          console.log('[openUrl] 加载慢但页面已就绪，按成功处理');
          return { ok: true };
        }
        console.log('[openUrl] 第', attempt, '次失败', code, (e && e.message) || '', 'getURL=', wc.getURL());
        if (attempt < 3) {
          const delay = Math.min((TRANSIENT_NET_CODES.has(code) ? 1200 : 500) * attempt, 3000);
          // 退避期间如果直连那条路已经通了，就别再等浏览器了
          const raced = await Promise.race([
            new Promise((r) => setTimeout(() => r({ timeout: true }), delay)),
            nodeRacer
          ]);
          if (raced && raced.node) return { node: raced.node };
        }
      }
    }
    return { ok: false, code, lastErr };
  })();

  const res = await navSide;

  if (res.node) {
    showArticle(res.node);
    sendStatus('已抽取 ' + res.node.charCount + ' 字 · 直连兜底（浏览器网络层卡住了）' +
      (res.node.nextChapter ? ' · 已识别下一章' : '') +
      (res.node.mojibake ? ' · 站点原文乱码' : '') +
      (res.node.mismatch ? ' · 正文与本书不符' : ''));
    return;
  }

  if (res.ok) {
    await extractFromBg();
    return;
  }

  // 浏览器全败，最后等一等直连那条路（它可能比浏览器稍慢）
  const nd = await nodeSide;
  if (nd) {
    showArticle(nd);
    sendStatus('已抽取 ' + nd.charCount + ' 字 · 直连兜底（浏览器网络层卡住了）' +
      (nd.nextChapter ? ' · 已识别下一章' : '') +
      (nd.mojibake ? ' · 站点原文乱码' : ''));
    return;
  }

  const code = res.code || '';
  const tip = FAIL_TIPS[code] || (res.lastErr && res.lastErr.message) || '未知错误';
  sendStatus('页面打不开：' + tip);
  // 断连 / 网络切换通常几秒内自愈，6 秒后再自动补一次（最多补两轮）
  if (TRANSIENT_NET_CODES.has(code) && round < 2) {
    if (openUrlRetryTimer) clearTimeout(openUrlRetryTimer);
    openUrlRetryTimer = setTimeout(() => { openUrlRetryTimer = null; openUrl(url, round + 1); }, 6000);
  }
}

/* ---------------- 跟随主窗口（ChatGPT） ---------------- */

// 常驻原生探针：一次进程持续输出窗口框，避免反复启动 osascript 的固定开销
// 输出格式：found=0|1|vis=0|1|active=0|1|x|y|w|h
const FOLLOW_HELPER = path.join(__dirname, 'native', 'follow-watch');
const FOLLOW_INTERVAL_MS = 120;   // 探针内部轮询间隔，功耗可忽略
let followProc = null;

function helperExists() {
  try { return fs.existsSync(FOLLOW_HELPER); } catch (e) { return false; }
}

function startHelper() {
  stopHelper();
  if (!helperExists()) return false;
  try {
    followProc = spawn(FOLLOW_HELPER, [String(FOLLOW_INTERVAL_MS), follow.app || 'ChatGPT', String(process.pid)], {
      stdio: ['ignore', 'pipe', 'ignore']
    });
  } catch (e) {
    followProc = null;
    return false;
  }

  let buf = '';
  followProc.stdout.setEncoding('utf8');
  followProc.stdout.on('data', (chunk) => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const m = line.match(/^found=(\d)\|vis=(\d)\|active=(\d)\|(-?\d+)\|(-?\d+)\|(\d+)\|(\d+)$/);
      if (!m) continue;
      applyFollow({
        state: m[1] === '1' && m[2] === '1' ? 'ok' : 'gone',
        front: m[3] === '1',
        visible: m[2] === '1',
        minimized: false,
        x: Number(m[4]), y: Number(m[5]), w: Number(m[6]), h: Number(m[7])
      });
    }
  });

  followProc.on('exit', () => { followProc = null; });
  followProc.on('error', () => { followProc = null; });
  return true;
}

function stopHelper() {
  if (!followProc) return;
  try { followProc.kill(); } catch (e) {}
  followProc = null;
}

// 兜底方案：没有原生探针时退回 System Events（CPU 略高，仅作兼容）
const FOLLOW_SCRIPT = `tell application "System Events"
if not (exists process "{{APP}}") then return "notrunning"
tell process "{{APP}}"
set fr to frontmost
set vs to visible
set wc to count of windows
if wc is 0 then return "nowin|" & fr & "|" & vs
set p to position of window 1
set s to size of window 1
set mini to "false"
try
set mini to (value of attribute "AXMinimized" of window 1) as text
end try
return "ok|" & fr & "|" & vs & "|" & mini & "|" & (item 1 of p) & "|" & (item 2 of p) & "|" & (item 1 of s) & "|" & (item 2 of s)
end tell
end tell`;

function probeChat(cb) {
  if (followBusy) return;
  followBusy = true;
  const script = FOLLOW_SCRIPT.replace(/\{\{APP\}\}/g, String(follow.app || 'ChatGPT').replace(/"/g, ''));
  execFile('/usr/bin/osascript', ['-e', script], { timeout: 2500 }, (err, stdout) => {
    followBusy = false;
    if (err) return cb(null);
    const p = String(stdout || '').trim().split('|');
    if (p[0] !== 'ok') return cb({ state: p[0] || 'unknown' });
    cb({
      state: 'ok',
      front: p[1] === 'true',
      visible: p[2] === 'true',
      minimized: p[3] === 'true',
      x: Number(p[4]), y: Number(p[5]), w: Number(p[6]), h: Number(p[7])
    });
  });
}

function readerAlive() {
  return !!(readerWin && !readerWin.isDestroyed());
}

// 根据主窗口推导阅读窗目标区域：沿用初次建立时的相对比例，主窗口缩放阅读窗等比缩放
function followTargetBounds(info) {
  const rel = follow.rel;
  if (!rel) return readerWin.getBounds();
  const width = Math.max(160, Math.min(Math.round(rel.w * info.w), Math.round(info.w)));
  const height = Math.max(100, Math.min(Math.round(rel.h * info.h), Math.round(info.h)));
  // 夹在主窗口范围内：比例被历史数据带歪时不至于飘到屏幕外面去
  const maxX = Math.max(info.x, info.x + info.w - width);
  const maxY = Math.max(info.y, info.y + info.h - height);
  return {
    x: Math.round(Math.min(Math.max(info.x + rel.x * info.w, info.x), maxX)),
    y: Math.round(Math.min(Math.max(info.y + rel.y * info.h, info.y), maxY)),
    width,
    height
  };
}

// 右键菜单里按固定步长改宽窄
function nudgeSize(dw, dh) {
  if (!readerWin || readerWin.isDestroyed()) return;
  const b = readerWin.getBounds();
  const nb = {
    x: b.x, y: b.y,
    width: Math.max(160, b.width + dw),
    height: Math.max(100, b.height + dh)
  };
  lastAppliedBounds = nb;
  readerWin.setBounds(nb, false);
  if (follow.enabled) syncFollowRel();
}

// 以阅读窗当前实际位置为新锚点（右键「按当前位置重新锚定」也走这里）
function syncFollowRel() {
  if (!follow.enabled || !lastChat || !readerAlive()) return;
  if (!readerWin.isVisible()) return;                // 不可见时的改动不是用户在拖
  const b = readerWin.getBounds();
  const c = lastChat;
  if (!c.w || !c.h) return;
  follow.rel = {
    x: (b.x - c.x) / c.w,
    y: (b.y - c.y) / c.h,
    w: b.width / c.w,
    h: b.height / c.h
  };
  lastAppliedBounds = { x: b.x, y: b.y, width: b.width, height: b.height };
  lastFollowApply = Date.now();
  saveState();
}

// —— 显示/隐藏做淡入淡出 + 迟滞，避免切窗口时闪一下 ——
let fadeTimer = null;
let fadeTarget = 1;   // 当前淡变目标，避免每拍重启动画导致永远淡不完
let hideTicks = 0;
const FADE_IN_MS = 150;
const FADE_OUT_MS = 130;
const HIDE_AFTER_TICKS = 3;   // 连续 3 个采样（≈360ms）确认不可用才淡出

function baseOpacity() {
  const v = style && typeof style.opacity === 'number' ? style.opacity : 1;
  return Math.min(1, Math.max(0.15, v));
}

function fadeTo(target, ms, done) {
  if (!readerAlive()) return;
  if (fadeTimer) { clearInterval(fadeTimer); fadeTimer = null; }
  fadeTarget = target;
  const from = readerWin.getOpacity();
  const steps = Math.max(1, Math.round(ms / 16));
  const delta = target - from;
  let i = 0;
  if (Math.abs(delta) < 0.01) {
    readerWin.setOpacity(target);
    if (done) done();
    return;
  }
  fadeTimer = setInterval(() => {
    i++;
    if (!readerAlive()) { clearInterval(fadeTimer); fadeTimer = null; return; }
    readerWin.setOpacity(Math.max(0, Math.min(1, from + (delta * i) / steps)));
    if (i >= steps) {
      clearInterval(fadeTimer);
      fadeTimer = null;
      if (done) done();
    }
  }, 16);
}

function showReaderSmooth() {
  if (!readerAlive()) return;
  const target = baseOpacity();
  if (!readerWin.isVisible()) {
    readerWin.setOpacity(0);
    readerWin.showInactive();
    fadeTo(target, FADE_IN_MS);
  } else if (readerWin.getOpacity() < target - 0.01) {
    fadeTo(target, FADE_IN_MS);
  }
}

function hideReaderSmooth() {
  if (!readerAlive() || !readerWin.isVisible()) return;
  if (fadeTimer && fadeTarget === 0) return;   // 正在淡出，别每拍重启
  fadeTo(0, FADE_OUT_MS, () => {
    if (!readerAlive()) return;
    readerWin.hide();
    readerWin.setOpacity(baseOpacity());
  });
}

function applyFollow(info) {
  if (!readerAlive()) return;
  const usable = info && info.state === 'ok' && info.visible && !info.minimized &&
    info.w > 80 && info.h > 60;

  if (!usable) {
    // 主窗口被关闭 / 隐藏 / 最小化 / 退出：跟着淡出（常驻模式下原地不动）
    hideTicks = HIDE_AFTER_TICKS;
    if (follow.always) return;
    if (readerWin.isVisible()) hideReaderSmooth();
    return;
  }

  const prevChat = lastChat;
  lastChat = { x: info.x, y: info.y, w: info.w, h: info.h };
  // 第一次跟随：以阅读窗当前位置为锚点换算相对比例，不会跳到别处
  if (!follow.rel) {
    initFollowRel();
  } else if (prevChat && prevChat.w > 0 && prevChat.h > 0) {
    // 跟随目标明显换了（比如之前跟到 ChatGPT 的弹出小面板，现在回到主窗口）：
    // 按阅读窗当前所在位置重建锚点，别让窗口被甩到别处
    const dw = Math.abs(info.w - prevChat.w) / prevChat.w;
    const dh = Math.abs(info.h - prevChat.h) / prevChat.h;
    if (dw > 0.5 || dh > 0.5) {
      const b0 = readerWin.getBounds();
      follow.rel = {
        x: (b0.x - info.x) / info.w,
        y: (b0.y - info.y) / info.h,
        w: b0.width / info.w,
        h: b0.height / info.h
      };
      lastAppliedBounds = { x: b0.x, y: b0.y, width: b0.width, height: b0.height };
      lastFollowApply = Date.now();
      saveState();
    }
  }

  // 先摆好位置再显示，避免出现"先弹在旧位置再跳"的闪动
  const nb = followTargetBounds(info);
  const cur = readerWin.getBounds();

  // 判定窗口现在的尺寸/位置是不是还停在"我上次摆的地方"：
  // 是 → 跟随说了算，摆到目标位置；
  // 不是 → 用户刚手动拖过或缩放过，以用户为准，把当前值收成新锚点，这一轮不抢。
  const lb = lastAppliedBounds;
  const untouched = !lb ||
    (Math.abs(cur.x - lb.x) < 3 && Math.abs(cur.y - lb.y) < 3 &&
     Math.abs(cur.width - lb.width) < 3 && Math.abs(cur.height - lb.height) < 3);

  if (untouched) {
    if (Math.abs(nb.x - cur.x) > 1 || Math.abs(nb.y - cur.y) > 1 ||
        Math.abs(nb.width - cur.width) > 1 || Math.abs(nb.height - cur.height) > 1) {
      lastFollowApply = Date.now();
      lastAppliedBounds = nb;
      readerWin.setBounds(nb, false);
      // 记住跟随算出来的实际窗口框，下次冷启动直接从这里开，不会先闪一下旧位置
      savedBounds.x = nb.x;
      savedBounds.y = nb.y;
      savedBounds.width = nb.width;
      savedBounds.height = nb.height;
      scheduleSave();
    }
  } else {
    // 用户改过窗口：更新相对比例，后续继续按新比例跟随
    lastAppliedBounds = { x: cur.x, y: cur.y, width: cur.width, height: cur.height };
    if (info.w > 0 && info.h > 0) {
      follow.rel = {
        x: (cur.x - info.x) / info.w,
        y: (cur.y - info.y) / info.h,
        w: cur.width / info.w,
        h: cur.height / info.h
      };
      savedBounds.x = cur.x;
      savedBounds.y = cur.y;
      savedBounds.width = cur.width;
      savedBounds.height = cur.height;
      saveState();
    }
  }

  // 主窗口在前台、或本应用在前台（用户正点着阅读窗、正在拖边框），都算可用；其它情况跟随隐藏
  const selfActive = readerWin.isFocused() || selfFocused;
  const shouldShow = !!follow.always || info.front || selfActive;

  if (userHidden) {
    hideTicks = HIDE_AFTER_TICKS;
    if (readerWin.isVisible()) readerWin.hide();
    return;
  }
  if (shouldShow) {
    hideTicks = 0;
    showReaderSmooth();
  } else {
    // 迟滞：刚切走的那一两拍不算，连续几拍确认了才淡出，切换时不会闪
    hideTicks++;
    if (hideTicks >= HIDE_AFTER_TICKS) hideReaderSmooth();
  }
}

function followTick() {
  if (!follow.enabled || !lastArticle) { followTimer = null; return; }
  probeChat((info) => {
    try { applyFollow(info); } catch (e) { /* 忽略瞬时异常 */ }
    // 用完兜底方案时降频，原生探针在常驻进程内部自带节奏
    const busy = readerAlive() && readerWin.isVisible();
    followTimer = setTimeout(followTick, busy ? 800 : 1600);
  });
}

function startFollow() {
  if (!follow.enabled) {
    if (followTimer) { clearTimeout(followTimer); followTimer = null; }
    stopHelper();
    return;
  }
  if (followProc) return;   // 已在跑，不重复启动
  if (followTimer) { clearTimeout(followTimer); followTimer = null; }
  // 优先用常驻原生探针：不用反复启动进程，CPU 基本为 0
  if (startHelper()) return;
  followTick();
}

function initFollowRel() {
  // 首次跟随：用阅读窗当前实际位置和主窗口位置算出相对比例，之后等比跟随
  if (follow.rel || !lastChat || !readerAlive()) return;
  const b = readerWin.getBounds();
  const c = lastChat;
  if (!c.w || !c.h) return;
  follow.rel = {
    x: (b.x - c.x) / c.w,
    y: (b.y - c.y) / c.h,
    w: b.width / c.w,
    h: b.height / c.h
  };
  saveState();
}

/* ---------------- 阅读窗 ---------------- */

function ensureReader() {
  if (readerWin && !readerWin.isDestroyed()) return readerWin;

  const opts = {
    width: savedBounds.width || 460,
    height: savedBounds.height || 320,
    backgroundColor: '#FAFAFA',
    frame: false,
    hasShadow: false,
    alwaysOnTop: true,
    resizable: true,
    movable: true,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload-reader.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  };
  if (typeof savedBounds.x === 'number' && typeof savedBounds.y === 'number') {
    opts.x = savedBounds.x;
    opts.y = savedBounds.y;
  }

  readerWin = new BrowserWindow(opts);
  readerWin.setMenuBarVisibility(false);
  if (typeof readerWin.setWindowButtonVisibility === 'function') {
    readerWin.setWindowButtonVisibility(false); // 隐藏 macOS 红绿灯
  }
  readerWin.setAlwaysOnTop(true, 'floating');
  readerWin.loadFile(path.join(__dirname, 'reader.html'));

  readerWin.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  readerWin.webContents.on('will-navigate', (e) => e.preventDefault());

  readerWin.once('ready-to-show', () => {
    safeSend('gr:style', style);
    // 正文由 get-init 一次性带回，这里不再重复推送，避免冲掉恢复的阅读位置
    applyIgnoreMouse();
    initFollowRel();
  });

  readerWin.on('moved', () => {
    if (!readerWin || readerWin.isDestroyed()) return;
    const [x, y] = readerWin.getPosition();
    const lb = lastAppliedBounds;
    // 跟随自己摆的位置不写进 savedBounds，否则下次启动会从这个临时位置起步
    if (lb && Math.abs(x - lb.x) < 3 && Math.abs(y - lb.y) < 3) return;
    savedBounds.x = x;
    savedBounds.y = y;
    saveState();
  });

  readerWin.on('resized', () => {
    if (!readerWin || readerWin.isDestroyed()) return;
    const [width, height] = readerWin.getSize();
    const lb = lastAppliedBounds;
    if (lb && Math.abs(width - lb.width) < 3 && Math.abs(height - lb.height) < 3) return;
    savedBounds.width = width;
    savedBounds.height = height;
    saveState();
  });

  readerWin.on('closed', () => { readerWin = null; });

  return readerWin;
}

function applyIgnoreMouse() {
  if (!readerWin || readerWin.isDestroyed()) return;
  if (style.ignoreMouse) {
    readerWin.setIgnoreMouseEvents(true, { forward: true });
  } else {
    readerWin.setIgnoreMouseEvents(false);
  }
}

function toggleReader() {
  ensureReader();
  if (readerWin.isDestroyed()) return;
  if (readerWin.isVisible()) {
    userHidden = true;
    readerWin.hide();
  } else {
    userHidden = false;
    readerWin.show();
    readerWin.focus();
  }
}

/* ---------------- IPC ---------------- */

function registerIpc() {
  ipcMain.on('gr:extract', () => {
    extractFromBg().catch((e) => sendStatus('抽取异常：' + e.message));
  });
  ipcMain.on('gr:toggle-reader', () => toggleReader());

  ipcMain.on('gr:set-style', (_e, patch) => {
    if (!patch || typeof patch !== 'object') return;
    style = Object.assign({}, style, patch);
    if (typeof style.opacity === 'number') {
      style.opacity = Math.min(1, Math.max(0.15, style.opacity));
      if (readerWin && !readerWin.isDestroyed() && readerWin.isVisible()) readerWin.setOpacity(style.opacity);
    }
    if (typeof style.fontSize === 'number') style.fontSize = Math.min(34, Math.max(11, style.fontSize));
    if (typeof style.lineHeight === 'number') style.lineHeight = Math.min(3, Math.max(1.1, style.lineHeight));
    applyIgnoreMouse();
    safeSend('gr:style', style);
    saveState();
  });

  ipcMain.on('gr:ignore-mouse', (_e, value) => {
    style.ignoreMouse = !!value;
    applyIgnoreMouse();
    safeSend('gr:style', style);
    saveState();
  });

// 阅读窗点章节链接：命中预取缓存直接展示，否则后台跳转后重新抽取
ipcMain.on('gr:navigate', (_e, href) => {
  if (!href) return;
  goToChapter(href).catch((e) => sendStatus('跳转失败：' + e.message));
});

// 连续阅读：把下一章正文追加到当前正文后面（不替换阅读窗），成功后继续预取再下一章
ipcMain.handle('gr:append-next', async () => {
  const href = lastArticle && lastArticle.nextChapter && lastArticle.nextChapter.href;
  if (!href) return { ok: false, reason: 'end' };
  const target = normalizeUrl(href);
  let data = await fetchChapter(target);
  if (!data) {
    // 站点限速断连很常见，等两秒半自动补一次，用户不必再点
    await new Promise((r) => setTimeout(r, 2500));
    data = await fetchChapter(target);
  }
  if (!data) return { ok: false, reason: 'fail', tip: lastErrorTip() };
  checkConsistency(data);
  rememberChapter(data);
  lastArticle = data;
  saveState();
  const bg = ensureBg();
  bg.webContents.setUserAgent(uaFor(target));
  bg.webContents.loadURL(target).catch(() => {});
  prefetchAhead(data.nextChapter);
  return { ok: true, data };
});

  // 换源：粘贴正文（正版渠道复制下来的一章），直接按当前样式渲染，不参与内容一致性判断
  ipcMain.on('gr:use-text', (_e, payload) => {
    const raw = String((payload && payload.text) || '');
    const paras = raw.split(/\n+/).map((t) => t.replace(/\s+$/, '').trim()).filter((t) => t.length > 0);
    if (!paras.length) { sendStatus('粘贴内容是空的'); return; }
    const lines = paras.filter((t) => t.length > 2);
    if (!lines.length) { sendStatus('粘贴内容太短，没识别到正文'); return; }
    const base = lastArticle || {};
    const data = {
      ok: true,
      url: base.url || '',
      title: (payload && payload.title) || base.title || '粘贴的正文',
      byline: '',
      siteName: base.siteName || '',
      engine: 'manual',
      blocks: lines.map((t) => ({ type: 'p', text: '\u3000\u3000' + t.replace(/^\u3000+/, ''), links: [] })),
      links: [],
      charCount: lines.reduce((n, t) => n + t.length, 0),
      nextChapter: base.nextChapter || null,
      prevChapter: base.prevChapter || null,
      fromPastedText: true
    };
    showArticle(data);
    sendStatus('已用粘贴的正文渲染 · ' + data.charCount + ' 字');
  });

  ipcMain.on('gr:hide-reader', () => {
    userHidden = true;
    if (readerWin && !readerWin.isDestroyed()) readerWin.hide();
  });

  // 自定义拖拽：按增量位移移动阅读窗
  ipcMain.on('gr:move', (_e, delta) => {
    if (!readerWin || readerWin.isDestroyed()) return;
    const dx = Number(delta && delta.dx) || 0;
    const dy = Number(delta && delta.dy) || 0;
    if (!dx && !dy) return;
    const [x, y] = readerWin.getPosition();
    readerWin.setPosition(x + dx, y + dy);
    syncFollowRel();
  });

  // 自定义缩放：按增量改宽高（边框太细不好抓，界面上还给了一圈加宽的把手）
  ipcMain.on('gr:resize-by', (_e, delta) => {
    if (!readerWin || readerWin.isDestroyed()) return;
    const dw = Number(delta && delta.dw) || 0;
    const dh = Number(delta && delta.dh) || 0;
    if (!dw && !dh) return;
    const b = readerWin.getBounds();
    const display = screen.getDisplayNearestPoint({ x: b.x, y: b.y });
    const maxW = display.workAreaSize.width;
    const maxH = display.workAreaSize.height;
    const nb = {
      x: b.x, y: b.y,
      width: Math.min(Math.max(160, b.width + dw), maxW),
      height: Math.min(Math.max(100, b.height + dh), maxH)
    };
    // 拖左边 / 上边时，窗口原点跟着挪，视觉上才是那条边在动
    if (delta && delta.anchorX) nb.x = b.x - (nb.width - b.width);
    if (delta && delta.anchorY) nb.y = b.y - (nb.height - b.height);
    lastAppliedBounds = nb;
    readerWin.setBounds(nb, false);
    // 同步把新尺寸收成锚点，否则下一轮跟随会按旧比例把窗口拉回去
    if (follow.enabled && lastChat && lastChat.w && lastChat.h) {
      follow.rel = {
        x: (nb.x - lastChat.x) / lastChat.w,
        y: (nb.y - lastChat.y) / lastChat.h,
        w: nb.width / lastChat.w,
        h: nb.height / lastChat.h
      };
    }
  });

  // 拖完边框松手：以当前尺寸为新锚点，之后继续等比跟随
  ipcMain.on('gr:reanchor', () => { syncFollowRel(); });

  // 窗口高度不足时自动加高（不超过屏幕可用高度）
  ipcMain.on('gr:resize-height', (_e, h) => {
    if (!readerWin || readerWin.isDestroyed()) return;
    // 跟随模式下尺寸统一由跟随决定，内容少也不许自己压窗口，否则会把相对比例算乱
    if (follow.enabled) return;
    const [w] = readerWin.getSize();
    const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
    const maxH = display.workAreaSize.height - 40;
    const nh = Math.min(Math.max(Number(h) || 180, 120), maxH);
    readerWin.setSize(w, nh);
    const b = readerWin.getBounds();
    lastAppliedBounds = { x: b.x, y: b.y, width: b.width, height: b.height };
  });

  // 右键菜单：重新抽取 / 下一章 / 跟随主窗口 / 隐藏 / 退出
  ipcMain.on('gr:context-menu', (_e, pos) => {
    if (!readerWin || readerWin.isDestroyed()) return;
    const next = lastArticle && lastArticle.nextChapter;
    const template = [
      {
        label: '目录',
        enabled: !!(lastArticle && lastArticle.url),
        click: () => { safeSend('gr:toc-open'); }
      },
      { type: 'separator' },
      { label: '重新抽取', click: () => extractFromBg().catch(() => {}) },
      { label: '换源 / 粘贴正文', click: () => { safeSend('gr:fix-open'); } },
      {
        label: '下一章',
        enabled: !!next,
        click: () => { if (next) goToChapter(next.href).catch((e) => sendStatus('跳转失败：' + e.message)); }
      },
      { type: 'separator' },
      {
        label: '跟随 ' + follow.app + ' 窗口',
        type: 'checkbox',
        checked: !!follow.enabled,
        click: () => {
          follow.enabled = !follow.enabled;
          saveState();
          if (follow.enabled) startFollow();
          else {
            if (followTimer) { clearTimeout(followTimer); followTimer = null; }
            stopHelper();
          }
        }
      },
      {
        label: '常驻显示（切走也不隐藏）',
        type: 'checkbox',
        checked: !!follow.always,
        click: () => {
          follow.always = !follow.always;
          if (follow.always) userHidden = false;
          saveState();
        }
      },
      {
        label: '窄一点（-40）',
        click: () => nudgeSize(-40, 0)
      },
      {
        label: '宽一点（+40）',
        click: () => nudgeSize(40, 0)
      },
      {
        label: '按当前位置重新锚定',
        enabled: !!follow.enabled,
        click: () => {
          follow.rel = null;
          syncFollowRel();
        }
      },
      { type: 'separator' },
      { label: '隐藏窗口', click: () => { userHidden = true; if (readerWin && !readerWin.isDestroyed()) readerWin.hide(); } },
      { label: '退出 GhostReader', click: () => { shuttingDown = true; app.quit(); } }
    ];
    const menu = Menu.buildFromTemplate(template);
    const x = typeof pos === 'object' && typeof pos.x === 'number' ? pos.x : undefined;
    const y = typeof pos === 'object' && typeof pos.y === 'number' ? pos.y : undefined;
    menu.popup({ window: readerWin, x, y });
  });

  ipcMain.handle('gr:toc', () => loadToc());

  ipcMain.handle('gr:get-init', () => ({
    style,
    article: lastArticle,
    readPos
  }));

  ipcMain.on('gr:set-scroll', (_e, pos) => {
    if (pos && typeof pos === 'object') { readPos = pos; saveState(); }
  });

  ipcMain.on('gr:quit', () => { shuttingDown = true; app.quit(); });
}

/* ---------------- 全局快捷键 ---------------- */

function registerShortcuts() {
  const defs = [
    ['CommandOrControl+Shift+E', () => extractFromBg().catch(() => {})],
    ['CommandOrControl+Shift+H', () => toggleReader()],
    ['CommandOrControl+Shift+Q', () => { shuttingDown = true; app.quit(); }]
  ];
  for (const [acc, fn] of defs) {
    try { globalShortcut.register(acc, fn); } catch (e) { /* 被占用就跳过 */ }
  }
}

/* ---------------- 生命周期 ---------------- */

app.whenReady().then(() => {
  loadState();
  registerIpc();
  ensureReader();
  registerShortcuts();
  // 记录本应用是否在前台：点阅读窗、拖边框都算，此时不该被跟随逻辑藏起来
  app.on('browser-window-focus', () => { selfFocused = true; });
  app.on('browser-window-blur', () => {
    setTimeout(() => { selfFocused = !!BrowserWindow.getFocusedWindow(); }, 200);
  });
  startFollow();

  const targetUrl = parseArgv();
  if (targetUrl) {
    openUrl(targetUrl).catch((e) => sendStatus('启动失败：' + e.message));
  } else if (lastArticle) {
    // 没传网址，但上次抽出的正文还在，直接恢复展示
    if (readerWin && !readerWin.isDestroyed()) readerWin.show();
    prefetchAhead(lastArticle.nextChapter);
  }

  app.on('activate', () => {
    // 点 Dock 图标：窗口被隐藏时直接唤出；被销毁才重建
    ensureReader();
    if (readerWin && !readerWin.isDestroyed() && !readerWin.isVisible()) {
      userHidden = false;
      readerWin.show();
      readerWin.focus();
    }
  });
});

app.on('will-quit', () => {
  saveState();
  if (followTimer) { clearTimeout(followTimer); followTimer = null; }
  stopHelper();
  try { globalShortcut.unregisterAll(); } catch (e) {}
  try { if (prefetchWin && !prefetchWin.isDestroyed()) prefetchWin.destroy(); } catch (e) {}
  try { if (bgWin && !bgWin.isDestroyed()) bgWin.destroy(); } catch (e) {}
});

app.on('window-all-closed', () => {
  if (!shuttingDown && process.platform !== 'darwin') app.quit();
});
