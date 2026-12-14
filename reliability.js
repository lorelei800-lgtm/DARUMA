/*
 * 要約の信頼度（v0.22.0〜）。
 *
 * 要約 1 本ごとに、手元で分かる手がかりから 0〜100 の点と A・B・C を付け、理由を添える。
 * Gemini は呼ばない（費用ゼロ）。要約・深掘りの層ごとに、表示するときに計算する。
 *
 * 手がかり:
 *   - 何を元にしたか: 人が付けた字幕 ＞ 自動字幕 ＞ 動画を直接読んだもの
 *   - 要約の数字が字幕にあるか（lib/factcheck.js の checkFacts の結果）
 *   - Gemini による突き合わせで指摘があったか（行った場合だけ）
 *   - 動画の後半まで拾えているか（要約の [m:ss] の最後の時刻と、動画の長さ）
 *   - 途中で切れていないか（生成の終了理由）、見出しの形があるか、短すぎないか
 *   - 形が崩れていないか（v0.26.1〜。同じ見出しが 2 回・文の途中の見出し・ありえない時刻。下の structureIssues）
 *
 * このファイルは PWA（web/reliability.js）にも同じものを置いている。直したら両方に写すこと
 * （tests/reliability.test.mjs が中身の一致を確かめる）。chrome.* も DOM も使わない。
 */

export const GRADE_A = 85;
export const GRADE_B = 65;

const TS = /\[(\d{1,2}):(\d{2})(?::(\d{2}))?\]/g;
// 1 つのかっこに並んだ時刻（[0:22, 5:17]）の 2 つ目以降も数える（lib/summary.js の splitTimestampGroups と同じ分け方）
const TS_GROUP = /\[(\d{1,2}:\d{2}(?::\d{2})?(?:\s*(?:[,、，;；/／]|[-–—~〜～])\s*\d{1,2}:\d{2}(?::\d{2})?)+)\]/g;
const splitGroups = (s) => s.replace(TS_GROUP, (_, inner) => inner.replace(/\d{1,2}:\d{2}(?::\d{2})?/g, (t) => `[${t}] `));

/*
 * 形の崩れ（v0.26.1〜）。2 つの生成が混ざった・書いている途中で最初から書き直した、といったときに出る、
 * 人が書くはずのない形を拾う。要約の書き方（プロンプト）を変えていても、ふつうは出ない形だけを見る。
 *   dupHeading  同じ「## 見出し」が 2 回ある（「## 3行サマリ」が 2 つ、など）
 *   midHeading  文の途中に「## 」がある（「… London ## 3行サマリ」）
 *   badTimes    ありえない時刻（[1:75]・[47:32:46] など、または動画の長さを超える）の数
 */
const H2 = /^##[ \t]+(.+?)[ \t]*$/gm;
const MID_HEADING = /[^\s#][ \t]+#{2,}[ \t]+\S/;
const TS_ANY_DIGITS = /\[(\d+):(\d{2})(?::(\d{2}))?\]/g;

export function structureIssues(text, durationSec) {
  const body = splitGroups(String(text || ''));
  const seen = new Set();
  let dupHeading = false;
  for (const m of body.matchAll(H2)) {
    const k = m[1].replace(/\s+/g, '');
    if (seen.has(k)) dupHeading = true;
    seen.add(k);
  }
  const midHeading = body.split('\n').some((line) => !/^\s*#/.test(line) && MID_HEADING.test(line));
  let badTimes = 0;
  // 動画の長さを少し超える時刻は、終わり際の言い回しの誤差として許す
  const limit = durationSec > 0 ? durationSec + Math.max(30, durationSec * 0.02) : Infinity;
  for (const m of body.matchAll(TS_ANY_DIGITS)) {
    const [a, b, c] = [+m[1], +m[2], m[3] != null ? +m[3] : null];
    const sec = c != null ? a * 3600 + b * 60 + c : a * 60 + b;
    if (b >= 60 || (c != null && c >= 60) || sec > limit) badTimes++;
  }
  return { dupHeading, midHeading, badTimes };
}

/** 作り直すべき崩れ方か（同じ見出しが 2 回・文の途中の見出し）。 */
export function isGarbled(text) {
  const s = structureIssues(text);
  return s.dupHeading || s.midHeading;
}

/** 要約の中のいちばん後ろの時刻（秒）。無ければ null。 */
export function lastTimestamp(text) {
  let max = null;
  for (const m of splitGroups(String(text || '')).matchAll(TS)) {
    const sec = m[3] != null ? +m[1] * 3600 + +m[2] * 60 + +m[3] : +m[1] * 60 + +m[2];
    if (max == null || sec > max) max = sec;
  }
  return max;
}

/**
 * 信頼度を計る。
 * @param {object} p
 *   text        要約の本文
 *   source      'transcript' | 'video-native' | ''（古い要約）
 *   track       'manual' | 'auto' | undefined（字幕の種類。v0.22.0 より前の要約には無い）
 *   durationSec 動画の長さ
 *   check       checkFacts の結果 { numbers, missing, more }
 *   verify      突き合わせの結果 { issues, fixedAt }
 *   gen         生成の記録 { finish, cut, tries }
 * @returns {{ score: number, grade: 'A'|'B'|'C', reasons: Array<{code: string, good?: boolean}> }}
 */
export function assessSummary({ text, source, track, durationSec, check, verify, gen } = {}) {
  const reasons = [];
  let score = 100;
  const minus = (n, r) => {
    score -= n;
    reasons.push({ ...r, pts: n });
  };
  const body = String(text || '');

  // 元にしたもの
  if (source === 'video-native') minus(15, { code: 'video_native' });
  else if (track === 'auto') minus(5, { code: 'auto_captions' });
  else if (track === 'manual') reasons.push({ code: 'manual_captions', good: true });

  // 途中で切れた
  if (gen && (gen.cut || (gen.finish && gen.finish !== 'STOP'))) minus(40, { code: 'cut_off', finish: gen.finish || null });

  // 数字の照らし合わせ（字幕があるときだけ）
  if (check && check.numbers > 0) {
    const missing = (check.missing || []).length + (check.more || 0);
    if (missing > 0) minus(Math.round(Math.min(30, (missing / check.numbers) * 50)), { code: 'numbers_missing', n: missing, of: check.numbers });
    else reasons.push({ code: 'numbers_ok', n: check.numbers, good: true });
  }

  // Gemini による突き合わせ（行ったときだけ）
  if (verify && Array.isArray(verify.issues)) {
    if (verify.fixedAt) reasons.push({ code: 'fixed', good: true });
    else if (verify.issues.length) minus(Math.min(30, verify.issues.length * 8), { code: 'verify_issues', n: verify.issues.length });
    else reasons.push({ code: 'verified', good: true });
  }

  // 動画の後半まで拾えているか（3 分未満の動画は見ない）
  if (durationSec >= 180 && body) {
    const last = lastTimestamp(body);
    if (last == null) minus(10, { code: 'no_timestamps' });
    else {
      const pct = Math.round((Math.min(last, durationSec) / durationSec) * 100);
      if (pct < 50) minus(20, { code: 'coverage_low', pct });
      else if (pct < 75) minus(8, { code: 'coverage_low', pct });
    }
  }

  // 形が崩れている（2 つの生成が混ざったなど）。中身を信じてよい手がかりにならないので大きく下げる
  if (body) {
    const st = structureIssues(body, durationSec);
    if (st.dupHeading || st.midHeading) minus(45, { code: 'garbled' });
    if (st.badTimes > 0) minus(Math.min(30, st.badTimes * 10), { code: 'bad_times', n: st.badTimes });
  }

  // 形（見出しが 2 つ以上）と分量
  if (body && (body.match(/^##\s/gm) || []).length < 2) minus(10, { code: 'format' });
  if (durationSec >= 600 && body.replace(/\s/g, '').length < 150) minus(20, { code: 'too_short' });

  score = Math.max(0, Math.min(100, score));
  const grade = score >= GRADE_A ? 'A' : score >= GRADE_B ? 'B' : 'C';
  return { score, grade, reasons };
}

/**
 * 生成をやり直す価値があるか（1 回だけ作り直す）。
 * 空・途中で切れた・形が崩れた（isGarbled。同じ見出しが 2 回・文の途中の見出し）とき。
 * 「見出しが無い」だけでは作り直さない（要約の書き方を変えている人では毎回やり直しになり、
 * 費用が倍になるため。それは信頼度で知らせる）。
 */
export function shouldRetry(text, gen) {
  if (!String(text || '').trim()) return true;
  if (gen && (gen.cut || (gen.finish && gen.finish !== 'STOP'))) return true;
  return isGarbled(text);
}

/* ------------------------------------------------------------ 表示用の文 */

const TEXT = {
  ja: {
    label: '信頼度 {g}',
    video_native: '字幕が無く、動画を直接読んで要約',
    auto_captions: '自動字幕から要約（固有名詞の誤りに注意）',
    manual_captions: '人が付けた字幕から要約',
    cut_off: '生成が途中で切れた可能性',
    numbers_missing: '数字 {of} 件中 {n} 件が字幕に見当たらない',
    numbers_ok: '数字 {n} 件はすべて字幕で確認',
    verify_issues: '突き合わせで {n} 件の指摘',
    verified: '突き合わせで指摘なし',
    fixed: '指摘を反映して直した',
    no_timestamps: '時刻が無い',
    coverage_low: '動画の {pct}% までしか拾えていない',
    format: '見出しの形が崩れている',
    garbled: '要約の形が崩れている（同じ見出しが 2 回・文の途中に見出しなど）。作り直しをおすすめします',
    bad_times: 'ありえない時刻が {n} 件（動画の長さを超えるなど）',
    too_short: '動画の長さに比べて短すぎる',
  },
  en: {
    label: 'Reliability {g}',
    video_native: 'No subtitles; summarized from the video itself',
    auto_captions: 'From auto-generated captions (names may be off)',
    manual_captions: 'From human-made subtitles',
    cut_off: 'Generation may have been cut off',
    numbers_missing: '{n} of {of} numbers not found in the transcript',
    numbers_ok: 'All {n} numbers found in the transcript',
    verify_issues: '{n} issues found by the cross-check',
    verified: 'Cross-check found no issues',
    fixed: 'Revised after the cross-check',
    no_timestamps: 'No timestamps',
    coverage_low: 'Covers only {pct}% of the video',
    format: 'Headings are missing',
    garbled: 'The summary is garbled (repeated or misplaced headings). Re-summarizing is recommended',
    bad_times: '{n} impossible timestamps (beyond the video length, etc.)',
    too_short: 'Too short for the video length',
  },
};

const fill = (s, v) => String(s).replace(/\{(\w+)\}/g, (_, k) => (v[k] ?? ''));

/** 印の文（「信頼度 A」）。 */
export const gradeLabel = (rel, lang = 'ja') => fill((TEXT[lang] || TEXT.ja).label, { g: rel.grade });

/** 理由の文の一覧。悪い理由を先に（大きく下げたものから）、良い理由は後ろに。 */
export function reasonTexts(rel, lang = 'ja') {
  const t = TEXT[lang] || TEXT.ja;
  return [...rel.reasons]
    .sort((a, b) => Number(!!a.good) - Number(!!b.good) || (b.pts || 0) - (a.pts || 0))
    .map((r) => (t[r.code] ? fill(t[r.code], r) : r.code));
}
