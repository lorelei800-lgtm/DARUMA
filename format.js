/*
 * 画面に出す・探すための、小さな道具。chrome.* も DOM も使わない。
 *
 * スマホ（web/format.js）にも同じものを置く。直すのは拡張機能のほうで、node tools/sync-shared.mjs で写す。
 * 書き出す 1 枚（lib/exporter.js）にも、関数の中身をそのまま書き写す。
 */

export function two(n) {
  return String(n).padStart(2, '0');
}

/** 秒 → 1:15、1:01:05。分からなければ '' */
export function mmss(sec) {
  if (sec == null) return '';
  const s = Math.max(0, Math.floor(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return h ? `${h}:${two(m)}:${two(s % 60)}` : `${m}:${two(s % 60)}`;
}

/** 1:15、1:01:05 → 秒 */
export function toSeconds(time) {
  return time.split(':').reduce((sum, x) => sum * 60 + Number(x), 0);
}

/** 2026-12（期間で絞り込むとき） */
export function yearMonth(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}`;
}

/** 2026-12-27。時刻が無ければ '' */
export function ymd(ms) {
  return ms ? `${yearMonth(ms)}-${two(new Date(ms).getDate())}` : '';
}

/** 09:05 */
export function hhmm(ms) {
  const d = new Date(ms);
  return `${two(d.getHours())}:${two(d.getMinutes())}`;
}

/** 12/27 09:05。時刻が無ければ '' */
export function dayTime(ms) {
  if (!ms) return '';
  const d = new Date(ms);
  return `${d.getMonth() + 1}/${d.getDate()} ${hhmm(ms)}`;
}

/**
 * 探すときの形。日本語だと「ドンキ」で「ドン・キホーテ」を探せないと使いにくいので、
 * 中黒・空白・句読点を落とし、全角半角と大小文字を揃えてから比べる。
 */
export function searchKey(s) {
  return String(s || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s・･、。,.\-‐−–—_]/g, '');
}
