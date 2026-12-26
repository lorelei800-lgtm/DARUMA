/*
 * DARUMA PWA — 要約を読み、スマホからも要約する。ここは入口で、端末に覚えている分を出してから取り込む。
 *
 * データの流れは2本ある:
 *   1. 読む: 拡張機能（PC） → Drive デスクトップ版の同期フォルダ → Drive クラウド
 *        → この PWA が Drive API で要約のファイルを読む → 端末にキャッシュ（drive.js・pull.js）
 *   2. 作る: YouTube アプリの共有 → この PWA → Gemini に動画URLを直接渡す（incoming.js・run.js）
 *        → 結果は端末内（IndexedDB）に置き、daruma-mobile.json として Drive にも上げる（PC が取り込む）
 *
 * サーバーは持たない。このページは静的ファイルで、Drive も Gemini も
 * ブラウザから直接叩く（どこかのサーバーを経由しない）。
 *
 * 同じファイルを PC と両方から書くと衝突するので、1つのファイルの書き手は片方だけにしてある。
 * この端末で変えたものは、まず端末に書き（local.js）、送信待ち（outbox.js）に入れてから Drive に送る（send.js）。
 * 通信は必ず net.js の fetchWithin を通す（返事が来ないまま止まらないように）。
 *
 *   state.js・dom.js どこからも使うもの        data.js     届いたもの・作ったものを1つの一覧に
 *   list.js   一覧    unread.js 新着の棚       detail.js   要約を1つ開いた画面    layout.js 画面の組み立て
 *   notes.js  ノート  requests.js PC に頼む    settings.js 設定                   google.js Google の許可
 */

import { finishLoginFromUrl, prepareGoogle } from './google.js';
import { sharedTarget, handleIncoming } from './incoming.js';
import { initSplitter, applyLayout } from './layout.js';
import { readLocal, localOk, outbox, idb, canChange } from './local.js';
import { loadReadState } from './unread.js';
import { loadCachedArchive } from './drive.js';
import { applyData, recomputeItems } from './data.js';
import { renderCloudStatus } from './settings.js';
import { applyNotes } from './notes.js';
import { renderRequests, watchDrive } from './requests.js';
import { S, markStarted, LS } from './state.js';
import { sendChanges } from './send.js';
import { setStatus, $ } from './dom.js';
import { pullFromDrive } from './pull.js';

(async () => {
  // Google の許可の画面から戻ってきたときは、URL の ?code= を受け取って消す（共有の判定より先に）
  const login = await finishLoginFromUrl();
  // 共有シート由来かどうかは、他の処理より先に確かめて URL から消しておく。
  // 消す前に他の非同期処理が走ると、再読み込み扱いで二重に要約しかねない。
  const shared = sharedTarget();

  // まずキャッシュを出す。オフラインでもすぐ読める状態にしてから通信する。
  initSplitter();
  // この端末の記録は、一覧を作る前に全部読む（消したものが一瞬出ないように。読めないうちに書いて消さないように）
  const local = await readLocal();
  S.mobileDeletes = local.deletes || [];
  S.mobileItems = local.mobile || [];
  S.mobileRequests = local.requests || [];
  S.mobileNotes = local.mobileNotes || [];
  loadReadState(local.readState);
  if (localOk) {
    // 送信待ちができる前の版の記録は、送れたか分からない。1つ目の変更として、1回送る
    if (!local.outbox) for (const x of [...S.mobileRequests, ...S.mobileNotes]) x.rev ??= 1;
    outbox.open(local.outbox, S.mobileItems.length + S.mobileRequests.length + S.mobileNotes.length + S.mobileDeletes.length > 0);
  }
  const cached = await loadCachedArchive().catch(() => null);
  if (cached) applyData(cached);
  const cachedCloud = await idb.get('cloud').catch(() => null);
  if (cachedCloud) {
    S.cloudItems = (cachedCloud.items || []).filter((r) => r && r.videoId && r.quick);
    S.cloudStatus = cachedCloud.status || null;
  }
  renderCloudStatus();
  // 前回、要約の途中で画面を閉じた分。書きかけを「できた」ことにしない（PC にも送らない）
  for (const r of S.mobileItems) {
    if (r.status === 'streaming' || r.status === 'starting') {
      r.status = 'error';
      r.error = '途中で止まりました';
    }
  }
  recomputeItems();
  const cachedNotes = await idb.get('notes').catch(() => null);
  if (cachedNotes) applyNotes(cachedNotes);
  renderRequests();
  watchDrive();
  applyLayout();
  S.started = true;
  markStarted();
  canChange(); // 読めなかったときは、ここで知らせる

  if (shared) {
    handleIncoming(shared);
    if (outbox.pending && navigator.onLine) sendChanges({ quiet: true });
    return; // 共有から来たときは要約が主目的。Drive の取り込みは後回しでよい。
  }

  if (!LS.clientId) {
    setStatus($('status'), '設定から OAuth クライアント ID を登録してください');
    return;
  }
  if (login && !login.ok) {
    // 連携に失敗した直後に取り込みを始めると、その案内で失敗の理由が上書きされて読めない
    setStatus($('status'), login.error, true);
    return;
  }
  if (navigator.onLine) {
    prepareGoogle();
    // 保存済みの許可か更新トークンがあれば、画面を出さずに取り込める
    pullFromDrive({ interactive: false });
  }
})();

if ('serviceWorker' in navigator) {
  /*
   * 新しい版が入ったら（sw.js が入れ替わったら）、開いた直後なら読み直して新しい画面にする。
   * 何もしないと、更新が届いたあと「もう一度開き直すまで」古い画面のままになる。
   * 要約の途中・共有から来た直後・しばらく使ったあとは、読み直さずに知らせるだけにする。
   */
  const hadController = !!navigator.serviceWorker.controller;
  const bootAt = Date.now();
  let swapped = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!hadController || swapped) return; // 初めて入れたときは読み直さなくてよい
    swapped = true;
    const busy =
      S.mobileItems.some((r) => r.status === 'streaming' || r.status === 'starting') ||
      !$('chooser').hidden ||
      !$('noteBar').hidden ||
      location.search.length > 0;
    if (!busy && Date.now() - bootAt < 15_000) location.reload();
    else setStatus($('status'), '新しい版が届きました。アプリを開き直すと切り替わります');
  });
  navigator.serviceWorker.register('sw.js').catch(() => {});
}
