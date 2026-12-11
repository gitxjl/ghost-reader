'use strict';

/**
 * 正文抽取模块
 * 用 Mozilla Readability（Firefox / 夸克「阅读模式」同源引擎）从渲染后的 HTML 中
 * 抽出正文，并整理成「块 + 链接」结构，交给透明阅读窗渲染。
 *
 * 刻意不做任何在线书源抓取：内容全部来自浏览窗当前已加载的页面。
 */

const { JSDOM } = require('jsdom');
const { Readability } = require('@mozilla/readability');

// 「下一章 / 下一页」类链接的文本特征
const NEXT_PATTERN = /(下一章|下一頁|下一页|下章|下页|下一节|下一節|翻下页|next(\s*(chapter|page))?|»|›|>>)/i;
// 「上一章」类链接
const PREV_PATTERN = /(上一章|上一頁|上一页|上章|上页|前一章|prev(ious)?(\s*(chapter|page))?|«|‹|<<)/i;

const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'IFRAME', 'SVG', 'CANVAS']);

// 兜底模式下，整页文本至少要有这么多字才认为是正文
const FALLBACK_MIN_CHARS = 40;
const FALLBACK_URL = 'https://example.com/';

function cleanText(s) {
  return String(s || '')
    .replace(/\u00a0/g, ' ')
    .replace(/\u200b|\ufeff/g, '')
    .replace(/[ \t\r]+/g, ' ')
    .trim();
}

function absUrl(href, base) {
  if (!href) return null;
  try {
    const u = new URL(href, base);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return u.href;
  } catch (e) {
    return null;
  }
}

/**
 * 把一棵 DOM 子树拍平成阅读块
 * @returns {{blocks: Array, links: Array}}
 */
function collectBlocks(root, base) {
  const blocks = [];
  const links = [];

  function textOf(node) {
    let out = '';
    (function walk(n) {
      if (!n) return;
      if (n.nodeType === 3) { out += n.nodeValue; return; }
      if (n.nodeType !== 1) return;
      if (SKIP_TAGS.has(n.nodeName)) return;
      for (const c of n.childNodes) walk(c);
    })(node);
    return cleanText(out);
  }

  function linksOf(node) {
    const found = [];
    if (!node || !node.querySelectorAll) return found;
    for (const a of node.querySelectorAll('a[href]')) {
      const href = absUrl(a.getAttribute('href'), base);
      const text = cleanText(a.textContent);
      if (href && text && text.length <= 60) found.push({ text, href });
    }
    return found;
  }

  function push(type, node) {
    const text = textOf(node);
    if (!text) return;
    const own = linksOf(node);
    for (const l of own) if (!links.some((x) => x.href === l.href)) links.push(l);
    blocks.push({ type, text, links: own });
  }

  function walk(node) {
    if (!node) return;
    if (node.nodeType !== 1) return;
    const tag = node.nodeName;
    if (SKIP_TAGS.has(tag)) return;

    if (/^H[1-6]$/.test(tag)) return push('h', node);
    if (tag === 'P' || tag === 'BLOCKQUOTE' || tag === 'PRE') return push('p', node);
    if (tag === 'LI') return push('li', node);
    if (tag === 'DIV' || tag === 'SECTION' || tag === 'ARTICLE' || tag === 'TD' || tag === 'BODY' || tag === 'MAIN') {
      // 没有块级子元素时，整块当作一段（很多小说站正文直接裸在 div 里）
      let hasBlockChild = false;
      for (const c of node.children) {
        if (/^(P|DIV|SECTION|ARTICLE|UL|OL|TABLE|BLOCKQUOTE|PRE|H[1-6]|LI|MAIN|HEADER|FOOTER|FIGURE)$/.test(c.nodeName)) {
          hasBlockChild = true;
          break;
        }
      }
      if (!hasBlockChild) return push('p', node);
      for (const c of node.children) walk(c);
      return;
    }
    if (tag === 'UL' || tag === 'OL' || tag === 'TABLE' || tag === 'HEADER' || tag === 'FOOTER' || tag === 'FIGURE') {
      for (const c of node.children) walk(c);
      return;
    }
    for (const c of node.children) walk(c);
  }

  walk(root);

  // 去掉过短的噪音块（导航残留、"记住我"之类）
  const filtered = blocks.filter((b) => b.text.length >= 4 || b.type === 'h');
  return { blocks: filtered, links };
}

/**
 * 兜底抽取：Readability 判定失败时，直接抓页面里最长的若干 <p>/<div> 文本
 */
function fallbackExtract(doc, base) {
  const paras = [];
  for (const el of doc.querySelectorAll('p, div, section, article, td')) {
    if (el.querySelector('p, div, section, article, table, ul, ol')) continue;
    const t = cleanText(el.textContent);
    if (t.length >= 30) paras.push(t);
  }

  // 只有确实抓到了段落级文本才用整体兜底，避免把导航噪音当正文
  if (!paras.length) {
    const t = cleanText(doc.body ? doc.body.textContent : '');
    if (t.length >= FALLBACK_MIN_CHARS) paras.push(t);
  }

  const blocks = paras.slice(0, 400).map((text) => ({ type: 'p', text, links: [] }));
  return { blocks, links: [] };
}

/** 从整页链接里挑出「下一章 / 上一章」候选 */
function pickChapterLinks(doc, base, currentUrl) {
  const next = [];
  const prev = [];
  const seen = new Set();
  const anchors = doc.querySelectorAll ? doc.querySelectorAll('a[href]') : [];

  for (const a of anchors) {
    const text = cleanText(a.textContent) || cleanText(a.getAttribute('title') || '');
    const href = absUrl(a.getAttribute('href'), base);
    if (!href || href === currentUrl || seen.has(href)) continue;
    seen.add(href);
    if (NEXT_PATTERN.test(text) && text.length <= 24) next.push({ text, href });
    else if (PREV_PATTERN.test(text) && text.length <= 24) prev.push({ text, href });
  }
  return { next: next.slice(0, 6), prev: prev.slice(0, 6) };
}

/**
 * 主入口
 * @param {string} html 渲染后的 document.documentElement.outerHTML
 * @param {string} url  页面 URL
 */
function extractArticle(html, url) {
  if (!html || typeof html !== 'string') return { ok: false, reason: 'empty-html' };

  let dom = null;
  let effectiveUrl = url || FALLBACK_URL;
  try {
    dom = new JSDOM(html, { url: effectiveUrl, contentType: 'text/html' });
  } catch (e) {
    // URL 非法（如 about:blank、相对路径）时降级为默认基准，相对链接仍可解析
    try {
      effectiveUrl = FALLBACK_URL;
      dom = new JSDOM(html, { url: effectiveUrl, contentType: 'text/html' });
    } catch (e2) {
      return { ok: false, reason: 'parse-failed: ' + e2.message };
    }
  }

  const doc = dom.window.document;
  const base = effectiveUrl || doc.baseURI || FALLBACK_URL;
  const pageTitle = cleanText(doc.title);

  let result = null;
  let usedReadability = false;
  try {
    const reader = new Readability(doc.cloneNode(true), { charThreshold: 150 });
    const parsed = reader.parse();
    if (parsed && parsed.textContent && parsed.textContent.trim().length > 40) {
      result = parsed;
      usedReadability = true;
    }
  } catch (e) {
    result = null;
  }

  let blocks = [];
  let links = [];

  if (usedReadability) {
    let artDom = null;
    try {
      artDom = new JSDOM('<div id="gr-root">' + result.content + '</div>');
      const out = collectBlocks(artDom.window.document.getElementById('gr-root'), base);
      blocks = out.blocks;
      links = out.links;
    } catch (e) {
      blocks = [];
    } finally {
      if (artDom) { try { artDom.window.close(); } catch (e) {} }
    }
    if (!blocks.length) {
      const t = cleanText(result.textContent);
      if (t) blocks = t.split(/\n{2,}|\n/).map((s) => cleanText(s)).filter(Boolean).map((text) => ({ type: 'p', text, links: [] }));
    }
  }

  if (!blocks.length) {
    const out = fallbackExtract(doc, base);
    blocks = out.blocks;
    links = out.links;
  }

  const chapters = pickChapterLinks(doc, base, base);

  const charCount = blocks.reduce((n, b) => n + b.text.length, 0);
  const title = cleanText((usedReadability && result.title) || pageTitle) || '未命名页面';

  try { dom.window.close(); } catch (e) {}

  if (!charCount) return { ok: false, reason: 'no-text' };

  return {
    ok: true,
    url: /^https?:/i.test(url || '') ? url : base,
    title,
    byline: usedReadability ? cleanText(result.byline) : '',
    siteName: usedReadability ? cleanText(result.siteName) : '',
    engine: usedReadability ? 'readability' : 'fallback',
    blocks,
    links,
    charCount,
    nextChapter: chapters.next[0] || null,
    nextCandidates: chapters.next,
    prevChapter: chapters.prev[0] || null,
    prevCandidates: chapters.prev,
    extractedAt: Date.now()
  };
}

/**
 * 从书页/章节页里抽出目录（章节列表）
 * @param {string} html 页面 HTML
 * @param {string} pageUrl 页面地址
 * @returns {{ok: boolean, items: Array<{title: string, href: string}>}}
 */
function extractToc(html, pageUrl) {
  const base = /^https?:/i.test(pageUrl || '') ? pageUrl : FALLBACK_URL;
  let dom;
  try {
    dom = new JSDOM(String(html || ''), { url: base });
  } catch (e) {
    return { ok: false, items: [] };
  }
  const doc = dom.window.document;

  // 同一本书的章节链接长这样：/b/<书号>/c/<章号>；只收同书号的
  const bookMatch = base.match(/^(https?:\/\/[^/]+)(\/b\/\d+)/i);
  const chapterRe = bookMatch
    ? new RegExp('^' + bookMatch[1].replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + bookMatch[2] + '/c/\\d+', 'i')
    : /\/c\/\d+/i;

  let items = [];
  const seen = new Set();
  for (const a of doc.querySelectorAll('a[href]')) {
    const href = absUrl(a.getAttribute('href'), base);
    if (!href || !chapterRe.test(href)) continue;
    // 分页参数一律去掉，统一成章节首页
    let clean = href.split('#')[0];
    const q = clean.indexOf('?page=');
    if (q >= 0) clean = clean.slice(0, q);
    const title = cleanText(a.textContent) || cleanText(a.getAttribute('title'));
    if (!title || title.length > 80) continue;
    if (seen.has(clean)) {
      // 同一章被重复链到（比如「开始阅读」按钮）：优先保留带「第N章」的正规标题
      const prev = items.find((it) => it.href === clean);
      if (prev && !/第\s*\d+\s*章/.test(prev.title) && /第\s*\d+\s*章/.test(title)) prev.title = title;
      continue;
    }
    seen.add(clean);
    items.push({ title, href: clean });
  }

  try { dom.window.close(); } catch (e) {}

  const nums = items.map((it) => {
    const m = it.title.match(/第\s*(\d+)\s*章/);
    return m ? Number(m[1]) : NaN;
  });
  if (items.length > 1 && nums.every((n) => Number.isFinite(n))) {
    const order = items.map((it, i) => ({ it, n: nums[i], i }));
    order.sort((a, b) => (a.n - b.n) || (a.i - b.i));
    items = order.map((o) => o.it);
  }

  return { ok: items.length > 0, items };
}

// 由章节地址推出书页地址：https://site/b/123/c/456 → https://site/b/123/
function bookUrlOf(url) {
  const m = String(url || '').match(/^(https?:\/\/[^/]+)(\/b\/\d+)\/c\/\d+/i);
  return m ? m[1] + m[2] + '/' : null;
}

module.exports = { extractArticle, extractToc, bookUrlOf, NEXT_PATTERN, PREV_PATTERN };
