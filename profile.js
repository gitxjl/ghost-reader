'use strict';

// 内容一致性校验：判断「章节名对、但正文其实是别的小说拼进来的」这种假源。
//
// 思路：同一本书相邻章节的中文三字组（3-gram）重合度很高（人名、地名、装备、口癖都在重复），
// 换成别的小说的段落时几乎不重合。实测这本书：相邻真章 0.09~0.10，另一本书 0.018，
// 阈值取 0.05，两侧各留一倍左右余量。
// 只用「最近的正常章节」做基准，所以跳到很后面也会自动对齐当前上下文。

const N = 3;
const MIN_TEXT = 300;      // 少于 300 字不做判断，短章数据太少容易误判
const MIN_PROFILE = 300;   // 基准 3-gram 少于 300 个也不判断
const THRESHOLD = 0.05;

function ngrams(text) {
  const set = new Set();
  const clean = String(text || '').replace(/\s+/g, '');
  for (let i = 0; i + N <= clean.length; i += 1) {
    const g = clean.slice(i, i + N);
    if (/^[\u4e00-\u9fff]+$/.test(g)) set.add(g);
  }
  return set;
}

function buildProfile(texts) {
  const set = new Set();
  for (const t of texts || []) for (const g of ngrams(t)) set.add(g);
  return set;
}

function overlap(text, profileSet) {
  const g = ngrams(text);
  if (!g.size) return { ratio: 0, grams: 0 };
  let hit = 0;
  for (const x of g) if (profileSet.has(x)) hit += 1;
  return { ratio: hit / g.size, grams: g.size };
}

// 返回 { checked, mismatch, ratio }：checked=false 表示基准还不够，这轮不判断
function checkText(text, baseTexts) {
  const chars = String(text || '').replace(/\s+/g, '').length;
  const prof = buildProfile(baseTexts);
  if (chars < MIN_TEXT || prof.size < MIN_PROFILE) return { checked: false, mismatch: false, ratio: 0 };
  const { ratio } = overlap(text, prof);
  return { checked: true, mismatch: ratio < THRESHOLD, ratio };
}

// 章节所属「书」的 key：域名 + 书页路径（/b/485033），用于把同一本书的历史正文聚在一起
function bookKeyOf(url) {
  const u = String(url || '');
  const m = u.match(/^(https?:\/\/[^/]+)(\/b\/\d+)/i) || u.match(/^(https?:\/\/[^/]+)(\/[^/?#]+)/i);
  if (!m) return u.split('?')[0];
  return m[1].replace(/^https?:\/\//i, '').toLowerCase() + m[2];
}

module.exports = { ngrams, buildProfile, overlap, checkText, bookKeyOf, THRESHOLD, MIN_TEXT, MIN_PROFILE };
