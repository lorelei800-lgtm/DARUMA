/*
 * 自動で届いた要約（先回り要約・PC に頼んだもの）を、Kindle の新着のように並べる。
 * 「新着」= この機能を使い始めた後に要約され、まだ開いていないもの。
 * 使い始める前の数千件を全部「未読」にしないよう、最初に開いた時刻を境目にする。
 * 既読はこの端末だけで覚える（PC には送らない）。
 */

import { localOk, idb } from './local.js';
import { summarizedAt, renderList } from './list.js';
import { $ } from './dom.js';
import { S } from './state.js';

let readState = { since: 0, read: {} };
export let unreadOnly = false;
const READ_KEEP = 5000;

const saveReadState = () => localOk && idb.set('readState', readState).catch(() => {});

export function loadReadState(v) {
  if (v && v.since) readState = { since: v.since, read: v.read || {} };
  else {
    readState = { since: Date.now(), read: {} };
    saveReadState();
  }
}

export function isUnread(r) {
  if (!r || r.status === 'starting' || r.status === 'streaming' || r.status === 'error') return false;
  if (!(r.quick || r.deep)) return false;
  return summarizedAt(r) > readState.since && !readState.read[r.videoId];
}

export const unreadCount = () => S.items.reduce((n, r) => n + (isUnread(r) ? 1 : 0), 0);

export function markRead(videoId) {
  if (readState.read[videoId]) return;
  readState.read[videoId] = Date.now();
  trimRead();
  saveReadState();
  // 行の印を外し、数を出し直す（一覧は作り直さない。スクロール位置を保つ）
  document.querySelector(`#list .row[data-video-id="${CSS.escape(videoId)}"]`)?.classList.remove('unread');
  renderUnread();
}

/**
 * 読んだ記録が増えすぎたら、要約した日の古いものから捨てる。捨てた分は「この時刻より前は読んだ」という境目（since）を
 * 進めて表す（捨てるだけだと、読んだ要約が新着に戻る）。いま一覧に無いものは、いつの要約か分からないので残す。
 */
function trimRead() {
  const over = Object.keys(readState.read).length - READ_KEEP;
  if (over <= 0) return;
  const known = S.items.filter((r) => readState.read[r.videoId]).sort((a, b) => summarizedAt(a) - summarizedAt(b));
  for (const r of known.slice(0, over)) {
    readState.since = Math.max(readState.since, summarizedAt(r));
    delete readState.read[r.videoId];
  }
}

export function renderUnread() {
  const n = unreadCount();
  const btn = $('unreadBtn');
  btn.textContent = `新着 ${n}`;
  btn.hidden = !n && !unreadOnly;
  btn.setAttribute('aria-pressed', String(unreadOnly));
  $('unreadBar').hidden = !unreadOnly;
  $('unreadText').textContent = n ? `まだ開いていない要約 ${n} 件` : '新着はすべて読みました';
  $('markAllRead').hidden = !n;
  // ホーム画面のアイコンに数を出す（対応している端末だけ）
  if (navigator.setAppBadge) (n ? navigator.setAppBadge(n) : navigator.clearAppBadge?.())?.catch?.(() => {});
}

$('unreadBtn').addEventListener('click', () => {
  unreadOnly = !unreadOnly;
  $('list').scrollTop = 0;
  renderUnread();
  renderList();
});
$('markAllRead').addEventListener('click', () => {
  const now = Date.now();
  for (const r of S.items) if (isUnread(r)) readState.read[r.videoId] = now;
  trimRead();
  saveReadState();
  unreadOnly = false;
  renderUnread();
  renderList();
});
