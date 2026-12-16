'use strict';

(function () {
  const contentEl = document.getElementById('content');
  const emptyEl = document.getElementById('empty');
  const statusEl = document.getElementById('status');
  // 提示条必须放在 #content 里跟随滚动，而 render() 会清空 #content，所以按需重建
  let badEncEl = null;
  const fixEl = document.getElementById('fix');
  const fixUrl = document.getElementById('fix-url');
  const fixText = document.getElementById('fix-text');
  const urlInput = document.getElementById('url-input');
  const btnRead = document.getElementById('btn-read');
  const popupEl = document.getElementById('end-popup');
  const endMsgEl = document.getElementById('end-msg');
  const tocEl = document.getElementById('toc');
  const tocListEl = document.getElementById('toc-list');
  const tocCountEl = document.getElementById('toc-count');
  const tocCloseEl = document.getElementById('toc-close');

  let article = null;
  let savedPos = null;
  let blockEls = [];
  let chapters = []; // 已连续拼接的章节数据
  let lastChapterStart = 0; // 最新一章在 blockEls 里的起始下标（用于算章内段序号）
  let appending = false; // 正在后台追加下一章，防重复触发
  let style = { fontSize: 15, lineHeight: 1.9, color: '#3E3F42', textShadow: false };
  let navLock = false; // 跳转上一章期间防抖，避免连滚连按重复翻章
  let popupTimer = null;
  let pendingTail = false; // 刚跳回上一章，落地后定位到章尾，保证首尾相接

  function normalizeUrl(u) {
    u = String(u || '').trim();
    if (!u) return '';
    if (/^https?:/i.test(u)) return u;
    if (u.startsWith('//')) return 'https:' + u;
    return 'https://' + u;
  }

  function submitUrl() {
    const target = normalizeUrl(urlInput.value);
    if (!target) { urlInput.focus(); return; }
    btnRead.disabled = true;
    window.gr.navigate(target);
  }

  function applyStyle() {
    document.body.style.fontSize = (style.fontSize || 15) + 'px';
    document.body.style.lineHeight = String(style.lineHeight || 1.9);
    document.body.style.color = style.color || '#47484B';
    document.body.classList.toggle('noshadow', style.textShadow === false);
  }

  // 记录“章内第几段 + 段内偏移”，比纯像素 scrollTop 更不怕窗口大小 / 字号变化
  function computePos() {
    const st = contentEl.scrollTop;
    let idx = 0;
    for (let i = 0; i < blockEls.length; i++) {
      if (blockEls[i].offsetTop <= st + 4) idx = i; else break;
    }
    const el = blockEls[idx];
    const within = Math.max(0, idx - lastChapterStart);
    return { block: within, offset: el ? Math.max(0, st - el.offsetTop) : 0, scrollTop: st };
  }

  let restoreTimers = [];
  let posRestoreDone = false;

  function restorePos() {
    if (!savedPos) return;
    const apply = () => {
      if (typeof savedPos.block === 'number' && blockEls[savedPos.block]) {
        contentEl.scrollTop = blockEls[savedPos.block].offsetTop + (savedPos.offset || 0);
      } else if (savedPos.scrollTop) {
        contentEl.scrollTop = savedPos.scrollTop;
      }
    };
    apply();
    requestAnimationFrame(apply);
    restoreTimers.forEach(clearTimeout);
    restoreTimers = [100, 250, 450, 700].map((ms) => setTimeout(apply, ms));
    setTimeout(() => { posRestoreDone = true; }, 800);
  }

  function appendBlocks(data) {
    for (const blk of data.blocks) {
      const div = document.createElement('div');
      div.className = 'blk' + (blk.type === 'h' ? ' h' : blk.type === 'li' ? ' li' : '');
      div.textContent = blk.text;
      contentEl.appendChild(div);
      blockEls.push(div);
    }
  }

  // 把一章正文追加到当前滚动内容末尾；标题与上一章重复时不重复插标题
  function appendChapter(data) {
    const prevTitle = chapters.length ? chapters[chapters.length - 1].title : '';
    if (data.title && data.title !== prevTitle) {
      const t = document.createElement('div');
      t.className = 'chap-title';
      t.textContent = data.title;
      contentEl.appendChild(t);
    }
    lastChapterStart = blockEls.length;
    appendBlocks(data);
    chapters.push(data);
    article = data; // 最新一章，供判断下一章链接
    showNotice(article);
  }

  // 正文有问题的两种情形：站点把正文存成乱码（字节已丢），或者这个源塞的是别的小说的拼接内容。
  // 都明确告给用户，并给「跳到下一章」和「换源/贴文本」两个出口
  function showNotice(data) {
    if (!data || (!data.mojibake && !data.mismatch)) {
      if (badEncEl && badEncEl.parentNode) badEncEl.parentNode.removeChild(badEncEl);
      badEncEl = null;
      return;
    }
    if (!badEncEl) {
      badEncEl = document.createElement('div');
      badEncEl.id = 'bad-enc';
      contentEl.insertBefore(badEncEl, contentEl.firstChild);
    }
    badEncEl.innerHTML = data.mojibake
      ? '⚠ 本章站点原文是乱码（站点数据损坏，没法还原）'
      : '⚠ 本章正文和本书前文几乎不重合，这个源多半塞了别的小说的拼接内容';
    const jump = document.createElement('b');
    jump.textContent = '　跳到下一章 →';
    jump.addEventListener('click', () => {
      if (article && article.nextChapter && article.nextChapter.href) {
        flushPos();
        window.gr.navigate(article.nextChapter.href);
      }
    });
    badEncEl.appendChild(jump);
    const fix = document.createElement('b');
    fix.textContent = '　换源 / 贴文本';
    fix.addEventListener('click', () => fixOpen());
    badEncEl.appendChild(fix);
  }

  function render() {
    contentEl.innerHTML = '';
    blockEls = [];
    chapters = [];
    restoreTimers.forEach(clearTimeout);
    restoreTimers = [];

    badEncEl = null;
    if (!article || !article.blocks || !article.blocks.length) {
      contentEl.appendChild(emptyEl);
      emptyEl.style.display = '';
      statusEl.textContent = 'GhostReader';
      btnRead.disabled = false;
      urlInput.focus();
      return;
    }
    emptyEl.style.display = 'none';

    const h = document.createElement('div');
    h.id = 'book-title';
    h.textContent = article.title || '';
    contentEl.appendChild(h);
    lastChapterStart = 0;
    appendBlocks(article);
    chapters.push(article);
    posRestoreDone = false;

    statusEl.textContent = (article.siteName || article.title || '') +
      (article.charCount ? ' · ' + article.charCount + '字' : '');
    showNotice(article);
    contentEl.scrollTop = 0;
  }

  btnRead.addEventListener('click', submitUrl);
  urlInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') submitUrl();
  });

  function scrollToTail() {
    const apply = () => {
      contentEl.scrollTop = Math.max(0, contentEl.scrollHeight - contentEl.clientHeight);
    };
    apply();
    requestAnimationFrame(apply);
    [100, 250, 500].forEach((ms) => setTimeout(apply, ms));
  }

  window.gr.onArticle((data) => {
    article = data; savedPos = null; navLock = false; hideEndPopup(); tocClose(); render(); showNotice(article);
    if (pendingTail) {
      pendingTail = false;
      scrollToTail();
    }
  });
  window.gr.onStyle((s) => {
    if (!s) return;
    style = Object.assign({}, style, s);
    applyStyle();
    // 样式到位后排版会重排，初始恢复阶段重新按段落锚定，避免错位一段
    if (!posRestoreDone && savedPos) restorePos();
  });
  window.gr.onStatus((text) => {
    if (text) statusEl.textContent = text;
    if (/打不开|失败|没抽到|异常|失效|超时/.test(text)) btnRead.disabled = false;
  });

  // 右键呼出菜单（重新抽取 / 下一章 / 隐藏 / 退出）
  window.addEventListener('contextmenu', (e) => {
    if (e.target.closest('input,button')) return;
    e.preventDefault();
    window.gr.contextMenu(e.clientX, e.clientY);
  });

  // 自定义拖拽：按住空白处拖动移窗；滚轮 / 触控板滚动不受影响
  let drag = null;
  contentEl.addEventListener('mousedown', (e) => {
    if (e.button !== 0) return;
    if (e.target.closest('input,button,a')) return;
    drag = { lastX: e.screenX, lastY: e.screenY, moved: false };
  });
  window.addEventListener('mousemove', (e) => {
    if (!drag) return;
    const dx = e.screenX - drag.lastX;
    const dy = e.screenY - drag.lastY;
    if (!drag.moved && Math.abs(dx) + Math.abs(dy) < 3) return;
    drag.moved = true;
    drag.lastX = e.screenX;
    drag.lastY = e.screenY;
    window.gr.moveWindow(dx, dy);
  });
  window.addEventListener('mouseup', () => { drag = null; });
  window.addEventListener('blur', () => { drag = null; });

  // 边框缩放：四条边各有一块加宽的把手，拖动改宽高，松手后以新尺寸重新锚定
  let rz = null;
  document.querySelectorAll('.rz').forEach((el) => {
    el.addEventListener('mousedown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      rz = {
        dir: el.classList.contains('rz-l') || el.classList.contains('rz-r')
          ? (el.classList.contains('rz-l') ? -1 : 1) : 0,
        vdir: el.classList.contains('rz-t') ? -1 : (el.classList.contains('rz-b') ? 1 : 0),
        anchorX: el.classList.contains('rz-l'),
        anchorY: el.classList.contains('rz-t'),
        lastX: e.screenX, lastY: e.screenY
      };
    });
  });
  window.addEventListener('mousemove', (e) => {
    if (!rz) return;
    const dx = (e.screenX - rz.lastX) * rz.dir;
    const dy = (e.screenY - rz.lastY) * rz.vdir;
    if (!dx && !dy) return;
    rz.lastX = e.screenX;
    rz.lastY = e.screenY;
    window.gr.resizeBy(dx, dy, rz.anchorX, rz.anchorY);
  });
  window.addEventListener('mouseup', () => {
    if (rz) { rz = null; window.gr.reanchor(); }
  });

  // 滚轮 / 触控板：末尾继续向下滚动则进入下一章，否则保持原生平滑滚动
  contentEl.addEventListener('wheel', (e) => {
    if (e.deltaY > 0 && isAtBottom()) {
      e.preventDefault();
      goNext();
    } else if (e.deltaY < 0 && isAtTop()) {
      e.preventDefault();
      goPrev();
    }
  }, { passive: false });

  // 阅读位置防抖落盘（段落锚点 + 段内偏移），下次打开回到原位
  let scrollTimer = null;
  function flushPos() {
    if (scrollTimer) { clearTimeout(scrollTimer); scrollTimer = null; }
    window.gr.setScroll(computePos());
  }
  contentEl.addEventListener('scroll', () => {
    if (scrollTimer) clearTimeout(scrollTimer);
    scrollTimer = setTimeout(flushPos, 300);
  });
  window.addEventListener('beforeunload', flushPos);
  window.addEventListener('blur', flushPos);
  // 定时兜底落盘，异常退出也能保留接近的位置
  setInterval(flushPos, 2000);

  // 键盘：上下键 / 空格 / PageUp·Down 按整页翻页，并对齐到整段顶部，避免半截行
  function lineHeightPx() {
    const cs = getComputedStyle(document.body);
    const fs = parseFloat(cs.fontSize) || 15;
    const lh = parseFloat(cs.lineHeight);
    return Number.isFinite(lh) ? lh : fs * 1.9;
  }

  function ensureWindowHeight() {
    // 只兜底一个最小高度（约 3 行），不随可见内容撑高，避免越翻越长
    const minH = Math.ceil(lineHeightPx() * 3 + 24);
    if (contentEl.clientHeight < minH) window.gr.resizeHeight(minH);
  }

  // 用 Range 实测每一行的真实位置，不再靠行高估算，避免跳行 / 重复行
  function collectLines() {
    const lines = [];
    const cTop = contentEl.getBoundingClientRect().top;
    for (const el of blockEls) {
      const r = document.createRange();
      r.selectNodeContents(el);
      const rects = r.getClientRects();
      for (const rc of rects) {
        if (rc.height < 2) continue;
        lines.push({
          top: rc.top - cTop + contentEl.scrollTop,
          bottom: rc.bottom - cTop + contentEl.scrollTop
        });
      }
    }
    return lines;
  }

  function pageTurn(dir) {
    if (!blockEls.length) {
      contentEl.scrollTop += dir * contentEl.clientHeight;
      return;
    }
    const ch = contentEl.clientHeight;
    const maxTop = Math.max(0, contentEl.scrollHeight - ch);
    const lines = collectLines();
    if (!lines.length) {
      contentEl.scrollTop = Math.min(Math.max(contentEl.scrollTop + dir * ch, 0), maxTop);
      return;
    }

    if (dir > 0) {
      // 下一页：跳到"底部被切掉的那一行"的顶部——
      // 之前按 top >= 屏底找下一行，会把跨在屏底的那半行整段跳过，长句就少一截
      const target = contentEl.scrollTop + ch;
      const next = lines.find((l) => l.bottom > target + 0.5);
      contentEl.scrollTop = next ? next.top : maxTop;
    } else {
      // 上一页：最后一条顶部还在上一屏目标位置之上的行，对齐到它的顶部（不重复当前首行）
      const target = contentEl.scrollTop - ch;
      let idx = -1;
      for (let i = 0; i < lines.length; i++) {
        if (lines[i].top < target) idx = i; else break;
      }
      contentEl.scrollTop = idx >= 0 ? lines[idx].top : 0;
    }
    ensureWindowHeight();
  }

  function isAtBottom() {
    return contentEl.scrollTop + contentEl.clientHeight >= contentEl.scrollHeight - 2;
  }

  function showEndPopup(text) {
    endMsgEl.textContent = text || '已经是最后一章了';
    popupEl.classList.add('show');
    if (popupTimer) clearTimeout(popupTimer);
    // 提示框自动消失，停留 1 秒
    popupTimer = setTimeout(hideEndPopup, 1000);
  }

  function hideEndPopup() {
    if (popupTimer) { clearTimeout(popupTimer); popupTimer = null; }
    popupEl.classList.remove('show');
  }

  // 已到末尾：继续向下就把下一章追加到正文后面；没有下一章则弹窗提示
  async function goNext() {
    if (navLock || appending) return;
    if (!(article && article.nextChapter && article.nextChapter.href)) {
      showEndPopup('已经是最后一章了');
      return;
    }
    appending = true;
    navLock = true;
    try {
      const res = await window.gr.appendNext();
      if (res && res.ok && res.data) {
        appendChapter(res.data);
      } else if (res && res.reason === 'end') {
        showEndPopup('已经是最后一章了');
      } else {
        showEndPopup((res && res.tip) || '下一章加载失败');
      }
    } catch (e) {
      showEndPopup('下一章加载失败');
    }
    appending = false;
    navLock = false;
  }

  function isAtTop() {
    // 顶部留一行内的余量：恢复位置 / 轻微滚动后仍视为章首，继续向上就回上一章
    return contentEl.scrollTop <= 24;
  }

  // 已到章首：继续向上就回到上一章的末尾，章节首尾相接
  function goPrev() {
    if (navLock) return;
    if (article && article.prevChapter && article.prevChapter.href) {
      navLock = true;
      pendingTail = true;
      window.gr.navigate(article.prevChapter.href);
      setTimeout(() => { navLock = false; }, 1500);
      setTimeout(() => { pendingTail = false; }, 8000);
    }
  }

  /* ---------------- 目录 ---------------- */

  let tocItems = [];

  function tocOpen() { return tocEl.classList.contains('open'); }

  function tocShow(loading) {
    tocEl.classList.add('open');
    tocListEl.scrollTop = 0;
    if (loading) {
      tocCountEl.textContent = '';
      tocListEl.innerHTML = '<div id="toc-tip">正在读取目录…</div>';
    }
  }

  function tocClose() { tocEl.classList.remove('open'); }

  // 当前章地址去掉分页参数，和目录项比较
  function bareUrl(u) {
    return String(u || '').split('#')[0].replace(/[?&]page=\d+/, '').replace(/\?$/, '');
  }

  function tocRender(data) {
    tocItems = (data && data.items) || [];
    const cur = bareUrl(article && article.url);
    tocCountEl.textContent = '共 ' + tocItems.length + ' 章';
    if (!tocItems.length) {
      const why = (data && data.reason) || '没找到目录';
      tocListEl.innerHTML = '';
      const tip = document.createElement('div');
      tip.id = 'toc-tip';
      tip.textContent = why;
      const retry = document.createElement('div');
      retry.id = 'toc-retry';
      retry.textContent = '点这里重试';
      retry.addEventListener('click', () => { tocLoad().catch(() => {}); });
      tocListEl.appendChild(tip);
      tocListEl.appendChild(retry);
      return;
    }
    const frag = document.createDocumentFragment();
    tocItems.forEach((it, i) => {
      const row = document.createElement('div');
      row.className = 'toc-item' + (bareUrl(it.href) === cur ? ' cur' : '');
      const no = document.createElement('span');
      no.className = 'no';
      no.textContent = String(i + 1);
      row.appendChild(no);
      row.appendChild(document.createTextNode(it.title));
      row.title = it.title;
      row.addEventListener('click', () => {
        tocClose();
        if (bareUrl(it.href) === cur) return;
        flushPos();
        window.gr.navigate(it.href);
      });
      frag.appendChild(row);
      if (bareUrl(it.href) === cur) row.dataset.cur = '1';
    });
    tocListEl.innerHTML = '';
    tocListEl.appendChild(frag);
    // 位置手动算，滚动容器很矮时 scrollIntoView 会算飞
    const curRow = tocListEl.querySelector('.toc-item.cur');
    if (curRow) {
      const go = () => {
        const mid = curRow.offsetTop - tocListEl.clientHeight / 2 + curRow.offsetHeight / 2;
        tocListEl.scrollTop = Math.max(0, mid);
      };
      setTimeout(go, 40);
      setTimeout(go, 160);
    }
  }

  async function tocLoad() {
    tocShow(true);
    const data = await window.gr.toc();
    tocRender(data);
  }

  tocCloseEl.addEventListener('click', tocClose);

  /* ---------------- 换源 / 贴文本 ---------------- */

  function fixOpen() {
    if (!fixEl) return;
    if (badEncEl) badEncEl.style.display = 'none';   // 收起正文顶部的提示条，别和面板打架
    fixEl.classList.add('open');
    if (fixUrl && article && article.url) fixUrl.value = '';
    setTimeout(() => { if (fixText) fixText.focus(); }, 30);
  }

  function fixClose() {
    if (!fixEl) return;
    fixEl.classList.remove('open');
    if (badEncEl) badEncEl.style.display = 'block';
    if (article) showNotice(article);
  }

  document.getElementById('fix-close').addEventListener('click', fixClose);

  document.getElementById('fix-url-go').addEventListener('click', () => {
    const v = (fixUrl.value || '').trim();
    if (!/^https?:\/\//i.test(v)) { statusEl.textContent = '请填一个完整网址（http/https 开头）'; return; }
    flushPos();
    fixEl.classList.remove('open');
    window.gr.navigate(v);
  });

  document.getElementById('fix-text-go').addEventListener('click', () => {
    const v = (fixText.value || '').trim();
    if (v.length < 20) { statusEl.textContent = '先粘贴这一章的正文'; return; }
    fixEl.classList.remove('open');
    window.gr.useText(v, article && article.title);
    fixText.value = '';
  });

  window.gr.onFixOpen(fixOpen);
  window.gr.onTocOpen(() => {
    if (!article) { window.gr.hide(); return; }
    tocLoad().catch(() => tocRender({ items: [] }));
  });

  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (fixEl && fixEl.classList.contains('open')) { fixClose(); return; }
      if (tocOpen()) { tocClose(); return; }
      if (e.target && e.target.tagName === 'INPUT') e.target.blur();
      else { flushPos(); window.gr.hide(); }
      return;
    }
    // 输入框内保留原生光标移动，不做翻页
    if (e.target && (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA')) return;
    const nextKeys = ['PageDown', 'ArrowDown', ' '];
    const prevKeys = ['PageUp', 'ArrowUp'];
    if (nextKeys.includes(e.key)) {
      e.preventDefault();
      if (isAtBottom()) goNext(); else pageTurn(1);
    } else if (prevKeys.includes(e.key)) {
      e.preventDefault();
      if (isAtTop()) goPrev(); else pageTurn(-1);
    } else if (e.key === 'Home') {
      e.preventDefault(); contentEl.scrollTop = 0;
    } else if (e.key === 'End') {
      e.preventDefault(); contentEl.scrollTop = contentEl.scrollHeight;
    }
  });

  window.gr.getInit().then((init) => {
    if (!init) return;
    if (init.style) { style = Object.assign({}, style, init.style); }
    applyStyle();
    savedPos = init.readPos || null;
    if (init.article) {
      article = init.article;
      render();
      restorePos();
    }
  }).catch(() => { applyStyle(); });

  applyStyle();
  render();
})();
