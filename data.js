/*
 * Drive・クラウド・この端末の要約を、1つの一覧にまとめる。要約を消す。
 */

import { ymd } from './format.js';
import { summarizedAt, renderPeriod, renderList, warmSearch } from './list.js';
import { renderUnread } from './unread.js';
import { renderCloudStatus } from './settings.js';
import { setStatus, $ } from './dom.js';
import { canChange, saveLocal } from './local.js';
import { renderDetailPlaceholder } from './detail.js';
import { sendChanges } from './send.js';
import { running } from './run.js';
import { S } from './state.js';

const DELETE_KEEP_MS = 30 * 24 * 60 * 60 * 1000;

// 消した要約か（消した後に作り直したものは消えていない扱い）
function isDeleted(r) {
  const at = Math.max(S.pcDeleted[r.videoId] || 0, S.mobileDeletes.find((d) => d.videoId === r.videoId)?.at || 0);
  return at > 0 && (r.updatedAt || r.createdAt || 0) <= at;
}

/**
 * Drive 由来と端末由来をひとつの一覧にまとめ直す。
 * 同じ動画が両方にある場合は新しい方を採る。
 */
export function recomputeItems() {
  const map = new Map();
  for (const r of S.driveItems) if (!isDeleted(r)) map.set(r.videoId, r);
  // クラウドの要約は、PC・スマホの要約が無い動画にだけ出す（PC が字幕で作ったほうが正確）
  for (const r of S.cloudItems) if (r?.videoId && r.quick && !map.has(r.videoId) && !isDeleted(r)) map.set(r.videoId, r);
  for (const r of S.mobileItems) {
    if (isDeleted(r)) continue;
    const cur = map.get(r.videoId);
    if (cur && r.status === 'error' && (cur.quick || cur.deep)) continue; // 途中で止まったものより、読める要約
    if (!cur || (r.updatedAt || 0) >= (cur.updatedAt || 0)) map.set(r.videoId, r);
  }
  // 要約した日の新しい順（質問しただけの古い動画が先頭に来ないように）
  S.items = [...map.values()].sort((a, b) => summarizedAt(b) - summarizedAt(a));
  renderUnread();
  renderPeriod();
  renderList();
  warmSearch();
}

export function applyCloud(data) {
  S.cloudItems = (data?.items || []).filter((r) => r && r.videoId && r.quick);
  S.cloudStatus = data?.status || null;
  recomputeItems();
  renderCloudStatus();
}

export function applyData(data) {
  S.driveItems = (data?.items || []).slice();
  S.generatedAt = data?.generatedAt || 0;
  S.pcRequestStatus = data?.requests || {};
  S.pcDeleted = data?.deleted || {};
  settleLocal();
  recomputeItems();
  setStatus(
    $('dataStatus'),
    S.driveItems.length
      ? `${S.driveItems.length} 件 / 取り込み日時 ${ymd(S.generatedAt)}`
      : 'まだ取り込んでいません'
  );
}

/* ------------------------------------------------- 要約を消す */

/*
 * この端末から消し、daruma-mobile.json の deletes で PC に伝える。PC が消して同期すると、
 * daruma-index.json の deleted に載り、Drive の要約ファイルからも消える。
 * PC が当てたもの（deleted に載ったもの）と、古くなったものは、こちらの控えから外す（settleLocal）。
 */
export async function deleteSummary(r) {
  if (!canChange()) return;
  if (!window.confirm(`「${r.title || r.videoId}」の要約を削除します。\n\nこのスマホから消え、PC・Drive からも消えます（PC の Chrome が開いているとき）。元に戻せません。\n\n削除しますか？`)) return;
  const at = Date.now();
  S.mobileDeletes = [{ videoId: r.videoId, at }, ...S.mobileDeletes.filter((d) => d.videoId !== r.videoId)];
  S.mobileItems = S.mobileItems.filter((x) => x.videoId !== r.videoId);
  const saved = await saveLocal({ deletes: S.mobileDeletes, mobile: S.mobileItems });
  S.selectedId = null;
  recomputeItems();
  if (S.detailOpen) history.back();
  else renderDetailPlaceholder();
  if (saved) setStatus($('status'), '削除しました');
  const sent = await sendChanges();
  if (saved && !sent.sent && sent.why) setStatus($('status'), `削除しました。PCへは、${sent.later ? sent.why : `まだ伝えられていません: ${sent.why}`}`, !sent.later);
}

/** PC の目次を読んだら、この端末で持たなくてよくなったものを片付ける（持ち続けると、送るたびに全部を送る）。 */
function settleLocal() {
  const now = Date.now();
  const before = S.mobileDeletes.length + S.mobileItems.length;
  // PC が当てた削除と、古い控え。PC の記録のほうが古ければ、それは前に消したときのもので、今回の分はまだ伝わっていない
  S.mobileDeletes = S.mobileDeletes.filter((d) => !((S.pcDeleted[d.videoId] || 0) >= d.at) && now - (d.at || 0) < DELETE_KEEP_MS);
  // 端末で作った要約のうち、消したものと、同じか新しいものを PC が持っているもの。要約の途中の動画には触らない
  const onPc = new Map(S.driveItems.filter((r) => r.quick || r.deep).map((r) => [r.videoId, r.updatedAt || 0]));
  S.mobileItems = S.mobileItems.filter((r) => r.videoId === running?.videoId || (!isDeleted(r) && !(onPc.get(r.videoId) >= (r.updatedAt || 0))));
  // 控えが減っただけなので、急いで送らなくてよい。次に送るときに一緒に伝わる（PC は同じ削除を二度当てても同じ）
  if (S.mobileDeletes.length + S.mobileItems.length !== before) saveLocal({ deletes: S.mobileDeletes, mobile: S.mobileItems }, { tell: false });
}
