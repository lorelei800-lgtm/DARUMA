/*
 * 一覧。期間で絞る・探す・見える分から順に描く。
 */

import { stripTimestamps } from './summary.js';
import { mmss, ymd, yearMonth, searchKey } from './format.js';
import { tidySummary } from './tidy.js';
import { assessSummary, gradeLabel } from './reliability.js';
import { $, el } from './dom.js';
import { unreadOnly, isUnread } from './unread.js';
import { CANCELLED } from './run.js';
import { openDetail } from './detail.js';
import { S } from './state.js';

let term = ''; // 探す言葉

/*
 * 期間で遡る（PC のアーカイブ画面と同じ考え方）。
 * 千件を超えると、1本のリストをスクロールして遡るのは現実的でない。
 * 日付は「要約した日」（createdAt）。updatedAt は質問するたびに進むので使わない。
 */
export const summarizedAt = (r) => r.createdAt || r.updatedAt || 0;
const monthLabel = (k) => `${k.slice(0, 4)}年${Number(k.slice(5))}月`;
let period = '';

function inPeriod(r) {
  if (!period) return true;
  const at = summarizedAt(r);
  if (period === '7d') return at >= Date.now() - 7 * 864e5;
  if (period === '30d') return at >= Date.now() - 30 * 864e5;
  return yearMonth(at) === period;
}

export function renderPeriod() {
  const sel = $('period');
  const counts = new Map();
  for (const r of S.items) {
    const k = yearMonth(summarizedAt(r));
    counts.set(k, (counts.get(k) || 0) + 1);
  }
  const opt = (v, label) => {
    const o = document.createElement('option');
    o.value = v;
    o.textContent = label;
    return o;
  };
  // 選んでいた月が消えた（データを消した等）ときは「すべて」に戻す
  if (period && period.length === 7 && !counts.has(period)) period = '';
  sel.replaceChildren(
    opt('', 'すべての期間'),
    opt('7d', '直近7日'),
    opt('30d', '直近30日'),
    ...[...counts.keys()].sort().reverse().map((k) => opt(k, `${monthLabel(k)}（${counts.get(k)}）`))
  );
  sel.value = period;
}

$('period').addEventListener('change', (e) => {
  period = e.target.value;
  $('list').scrollTop = 0;
  renderList();
});

// 検索用に整えた文字列は、要約ごとに一度だけ作って覚えておく。
// 1文字打つたびに全要約（計 11MB）を整え直すと、スマホでは入力が引っかかる。
// 質問と回答も対象にする（「あの質問をした動画」を探せるように）。
export const hayCache = new WeakMap();
function haystack(r) {
  let h = hayCache.get(r);
  if (h === undefined) {
    const chat = (r.chat || []).map((c) => `${c.q} ${c.a}`).join(' ');
    h = searchKey(`${r.title} ${r.channel} ${r.quick || ''} ${r.deep || ''} ${chat}`);
    hayCache.set(r, h);
  }
  return h;
}

// 最初の1文字で全部を整えると、数千件では入力が引っかかる。一覧が変わったら、手の空いたときに少しずつ作っておく
const whenIdle =
  globalThis.requestIdleCallback?.bind(globalThis) ||
  // Safari には無いので、50 ミリ秒おきに 10 ミリ秒ずつ働く
  ((f) =>
    setTimeout(() => {
      const end = performance.now() + 10;
      f({ timeRemaining: () => end - performance.now() });
    }, 50));
let warmTurn = 0;
export function warmSearch() {
  const turn = ++warmTurn;
  let i = 0;
  whenIdle(function step(d) {
    if (turn !== warmTurn) return; // 一覧がまた変わった。新しい方に任せる
    while (i < S.items.length && d.timeRemaining() > 2) haystack(S.items[i++]);
    if (i < S.items.length) whenIdle(step);
  });
}

function filtered() {
  const t = searchKey(term);
  return S.items.filter((r) => {
    if (unreadOnly && !isUnread(r)) return false;
    if (!inPeriod(r)) return false;
    if (!t) return true;
    return haystack(r).includes(t);
  });
}

// スマホで千件を一度に描くと開くたびに重い。見える分から順に足していく。
const CHUNK = 80;

export function renderList() {
  const box = $('list');
  box.replaceChildren();
  box.onscroll = null;
  const rows = filtered();

  if (!S.items.length) {
    box.appendChild(
      el(
        'div',
        'empty',
        'まだ要約がありません。上の 🔗 から YouTube の URL を貼るか、YouTube アプリの共有から DARUMA を選んでください。PC で作った要約を読むには、設定から Google と連携します。'
      )
    );
    return;
  }
  if (!rows.length) {
    box.appendChild(el('div', 'empty', '該当なし'));
    return;
  }

  const selIdx = S.selectedId ? rows.findIndex((r) => r.videoId === S.selectedId) : -1;
  let shown = 0;
  let lastMonth = null;
  const appendUpTo = (n) => {
    const end = Math.min(rows.length, n);
    const frag = document.createDocumentFragment();
    for (; shown < end; shown++) {
      const r = rows[shown];
      const m = yearMonth(summarizedAt(r));
      if (m !== lastMonth) {
        lastMonth = m;
        frag.appendChild(el('div', 'month', monthLabel(m)));
      }
      frag.appendChild(buildRow(r));
    }
    box.appendChild(frag);
    if (shown >= rows.length) box.onscroll = null;
  };
  appendUpTo(Math.max(CHUNK, selIdx + 20));
  if (shown < rows.length) {
    box.onscroll = () => {
      if (box.scrollTop + box.clientHeight > box.scrollHeight - 1200) appendUpTo(shown + CHUNK);
    };
  }
}

function buildRow(r) {
    const row = el('div', 'row');
    const img = document.createElement('img');
    img.src = `https://i.ytimg.com/vi/${r.videoId}/mqdefault.jpg`;
    img.alt = '';
    img.loading = 'lazy';

    const body = el('div');
    body.appendChild(el('div', 't', r.title || r.videoId));
    const meta = el('div', 'm');
    const working = r.status === 'streaming' || r.status === 'starting';
    for (const bit of [
      r.channel,
      mmss(r.durationSec || null),
      working ? '要約中…' : ymd(summarizedAt(r)),
      r.error ? (r.quick ? '途中まで' : r.error === CANCELLED ? '中止' : '失敗') : null,
      r.deep ? '深掘り済' : null,
    ].filter(Boolean)) {
      meta.appendChild(el('span', null, bit));
    }
    // 信頼度が低いものだけ一覧にも出す（A は普通なので出さない）。途中で止まったものは、そもそも計れない
    if (!working && !r.error && (r.quick || r.deep)) {
      const rel = relOf(r);
      if (rel.grade !== 'A') meta.appendChild(el('span', `rel-${rel.grade}`, gradeLabel(rel)));
    }
    body.appendChild(meta);
    if (isUnread(r)) row.classList.add('unread');
    if (r.headline) body.appendChild(el('div', 'h', stripTimestamps(r.headline)));

    row.dataset.videoId = r.videoId;
    row.setAttribute('aria-selected', String(S.selectedId === r.videoId));
    row.append(img, body);
    row.addEventListener('click', () => openDetail(r));
    return row;
} // 「電波が戻ったら送ります」に変える
$('q').addEventListener('input', (e) => {
  term = e.target.value;
  renderList();
});

// 信頼度（reliability.js）。表示する層（深掘りがあれば深掘り）で計る
export function relOf(r, t = r.deep ? 'deep' : 'quick') {
  return assessSummary({
    text: tidySummary(r[t] || r.quick || r.deep, { durationSec: r.durationSec }),
    source: r.source,
    track: r.track,
    durationSec: r.durationSec,
    check: r.checks?.[t],
    verify: r.verify?.[t],
    gen: r.gen?.[t],
  });
}
