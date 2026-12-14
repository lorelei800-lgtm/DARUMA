/*
 * 要約の機械的な手直し（v0.27.0〜）。Gemini は呼ばない。
 *
 * 要約のモデル（flash-lite など）は、内容は合っていても形を少し外すことがある。保存済みの要約 4000 本あまりを
 * 調べて多かったものを、書き終わった後（保存する前）と、表示するときに直す。保存してある要約そのものは書き換えない
 * （表示するときに直すので、前に作った要約も直って見える）。
 *
 *   - 最初のコロンが抜けた時刻        [127:43] → [1:27:43]（いちばん多い。押せる時刻にならなかった）
 *   - 60 分以上を分だけで書いた時刻  [62:05] → [1:02:05]
 *   - 先頭の 0                        [09:01] → [9:01]、[00:05:17] → [5:17]
 *   - 行頭の丸かっこの時刻            - （0:22）本文 → - [0:22] 本文（押せる時刻にする。文の途中の（16:10）は比率なので触らない）
 *   - ありえない時刻を外す            [16:60]・動画の長さを超えるもの（時刻だけ外し、文は残す）
 *   - 「なし」とだけ書いた節を省く    ## 注目データ / - なし
 *   - 3 行以上の空行を 1 行に
 *
 * 2 本の要約が混ざったような崩れ方（lib/reliability.js の isGarbled）は直せないので、ここでは触らない
 * （作り直す。background/sw.js）。
 *
 * このファイルは PWA（web/tidy.js）にも同じものを置いている。直したら両方に写すこと
 * （tests/tidy.test.mjs が中身の一致を確かめる）。chrome.* も DOM も使わない。
 */

const T = '\\d{1,3}[:：]\\d{2}(?:[:：]\\d{2})?';
const SEP = '(?:[,、，;；/／]|[-–—~〜～])';
// 角かっこの中が時刻だけ（並んでいてもよい）のもの。前の空白も一緒に拾う（外すときに一緒に消す）
const BRACKET = new RegExp(`([ \\t\\u3000]?)\\[(${T}(?:\\s*${SEP}\\s*${T})*)\\]`, 'g');
// 丸かっこの時刻（1 つだけ）。箇条書き・見出しの頭にあるものだけ。文の途中の「（16:10）」は画面の比率・
// 「（50:50）」は割合などで、時刻ではないことが多い
const PAREN = new RegExp(`^(\\s*(?:[-*・]\\s+|#{2,6}\\s+))[（(]\\s*(${T})\\s*[)）]`, 'gm');
const ONE = /(\d{1,3})[:：](\d{2})(?:[:：](\d{2}))?/;
const NONE_LINE = /^\s*(?:[-*・]\s*)?[（(]?\s*(?:なし|特になし|該当なし|ありません|特にありません|none|n\/a|nothing notable)\s*[。.]?\s*[)）]?\s*$/i;

/** 秒 → [m:ss] / [h:mm:ss] の中身 */
function fmt(sec) {
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
}

/** 1 つの時刻を正しい形にする。ありえない時刻なら null。 */
function fixOne(token, limit) {
  const m = token.match(ONE);
  if (!m) return null;
  const [a, b] = [+m[1], +m[2]];
  const c = m[3] != null ? +m[3] : null;
  if (b >= 60 || (c != null && c >= 60)) return null;
  // 3 桁の「分」は、たいてい [1:27:43] の最初のコロンが抜けたもの（[127:43]）。同じ要約に [1:17:01] と
  // [117:01] が並んでいた。まずそう読み、動画に収まらなければ「分」として読む
  if (c == null && m[1].length === 3 && +m[1].slice(1) < 60) {
    const joined = +m[1][0] * 3600 + +m[1].slice(1) * 60 + b;
    if (joined <= limit) return fmt(joined);
  }
  const sec = c != null ? a * 3600 + b * 60 + c : a * 60 + b;
  if (sec > limit) return null;
  return fmt(sec);
}

function fixTimes(text, limit) {
  return text.replace(BRACKET, (whole, space, inner) => {
    // 時刻と区切りに分ける（区切りは前の時刻との間のもの）
    const parts = inner.split(new RegExp(`\\s*(${SEP})\\s*`));
    const kept = [];
    for (let i = 0; i < parts.length; i += 2) {
      const t = fixOne(parts[i], limit);
      if (t) kept.push({ t, sep: i ? parts[i - 1] : null });
    }
    if (!kept.length) return ''; // 全部ありえない時刻なら、前の空白ごと外す
    const sepOut = (s) => (/[-–—~〜～]/.test(s) ? '–' : ', ');
    const body = kept.map((k, i) => (i ? sepOut(k.sep) : '') + k.t).join('');
    return `${space}[${body}]`;
  });
}

/** 「なし」とだけ書いた ## の節を省く */
function dropEmptySections(text) {
  const lines = text.split('\n');
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    if (/^##\s/.test(lines[i]) && !/^###/.test(lines[i])) {
      let j = i + 1;
      while (j < lines.length && !/^##\s/.test(lines[j])) j++;
      const body = lines.slice(i + 1, j).filter((l) => l.trim());
      if (body.length && body.every((l) => NONE_LINE.test(l))) {
        i = j - 1; // 見出しと中身を飛ばす
        continue;
      }
    }
    out.push(lines[i]);
  }
  return out.join('\n');
}

/**
 * 要約を手直しする。
 * @param {string} text 要約の本文（Markdown）
 * @param {{durationSec?: number}} opts 動画の長さ（あれば、それを超える時刻を外す）
 */
export function tidySummary(text, { durationSec } = {}) {
  let s = String(text || '');
  if (!s.trim()) return s;
  // 動画の長さを少し超える時刻は、終わり際の言い回しの誤差として残す（lib/reliability.js と同じ幅）
  const limit = durationSec > 0 ? durationSec + Math.max(30, durationSec * 0.02) : Infinity;
  s = s.replace(PAREN, (_, head, t) => `${head}[${t}] `).replace(/\] {2,}/g, '] ');
  s = fixTimes(s, limit);
  s = dropEmptySections(s);
  s = s.replace(/[ \t]+$/gm, '').replace(/\n{3,}/g, '\n\n').trim();
  return s;
}
