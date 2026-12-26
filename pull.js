/*
 * Drive から取り込む。いつ見に行くか（開いたとき・戻ったとき・電波が戻ったとき・⟳）も、ここで決める。
 */

import { ymd } from './format.js';
import { unreadCount } from './unread.js';
import { $, setStatus, fadeStatus } from './dom.js';
import { auth, getToken } from './google.js';
import { sendChanges } from './send.js';
import { fetchArchiveFromDrive, cacheIncomplete, INDEX_FILE, fetchIfChanged, findDriveFile, NOTES_FILE, CLOUD_FILE } from './drive.js';
import { outbox, idb, saveLocal, canChange } from './local.js';
import { applyData, applyCloud } from './data.js';
import { applyNotes } from './notes.js';
import { settleRequests, renderRequests, watchDrive } from './requests.js';
import { S, LS } from './state.js';

// 目次だけ先に届いているとき、残りが届くころに見に行く（画面を見ているときだけ。10分ほどであきらめる）
const RECHECK_MS = 60_000;
const RECHECK_MAX = 10;
let recheckTimer = 0;
let rechecks = 0;
function recheckLater(waiting) {
  clearTimeout(recheckTimer);
  if (!waiting) rechecks = 0;
  else if (rechecks < RECHECK_MAX) {
    rechecks++;
    recheckTimer = setTimeout(() => {
      if (document.visibilityState === 'visible' && navigator.onLine) pullFromDrive({ quiet: true });
      else lastPullAt = 0; // 次に画面へ戻ったとき、すぐ見に行く
    }, RECHECK_MS);
  }
}

export async function pullFromDrive({ interactive = false, quiet = false } = {}) {
  const unreadBefore = unreadCount();
  const btn = $('refresh');
  btn.classList.add('spin');
  if (!quiet) setStatus($('status'), 'Drive から取り込んでいます…');
  try {
    // 裏で見に行くとき（quiet）は、Google の画面を出さない。出さずに済む許可が無ければ、次に ⟳ を押すまで待つ
    const token = quiet ? await auth.silentToken().catch(() => null) : await getToken({ interactive });
    if (!token) return void (await sendChanges({ quiet: true })); // 送信待ちがあれば、送れないわけを頼みごとの欄に出す

    // この端末で変えたものを先に送る。送れなくても、取り込みは続ける
    const push = await sendChanges({ token });

    // 手元に何も無い・欠けているときは、指紋が同じでも必ず見に行く（端末のデータを消した後など）。
    const arch = await fetchArchiveFromDrive(token, { force: !S.driveItems.length || cacheIncomplete });
    if (arch.missing) {
      throw new Error(`要約ファイル（${INDEX_FILE}）が Drive に見つかりません。PC 側で一度「Drive へ同期」してください。`);
    }
    lastPullAt = Date.now();
    if (push.sent && outbox.pending) sendChanges({ token }); // 要約のフォルダが変わっていた
    if (!arch.unchanged) {
      await arch.save();
      applyData(arch.data);
    }
    recheckLater(arch.waiting);

    // ノートは無くてもエラーにしない（要約より後から使い始める機能なので）
    try {
      const notes = await fetchIfChanged(token, await findDriveFile(token, NOTES_FILE));
      if (notes.data) {
        await idb.set('notes', notes.data);
        notes.commit();
        applyNotes(notes.data);
        // PC が取り込んだ（daruma-notes.json に載った）ノートは、こちらで持たなくてよい
        const before = S.mobileNotes.length;
        const pcIds = new Set(S.notesData.map((n) => n.id));
        S.mobileNotes = S.mobileNotes.filter((n) => !pcIds.has(n.id));
        if (S.mobileNotes.length !== before && (await saveLocal({ mobileNotes: S.mobileNotes }))) sendChanges({ token });
      }
    } catch (_) {
      /* ノート取得の失敗は要約の取り込みを妨げない */
    }

    // クラウドの要約（v0.23.0〜）。使っていなければファイルが無いだけ
    try {
      const cloud = await fetchIfChanged(token, await findDriveFile(token, CLOUD_FILE));
      if (cloud.data) {
        await idb.set('cloud', cloud.data);
        cloud.commit();
        applyCloud(cloud.data);
      }
    } catch (_) {
      /* クラウドの取得の失敗は要約の取り込みを妨げない */
    }

    const fresh = unreadCount() - unreadBefore;
    if (!quiet || fresh > 0) {
      setStatus(
        $('status'),
        fresh > 0
          ? `新着 ${fresh} 件が届きました`
          : arch.unchanged
            ? `最新です（${S.items.length} 件・${ymd(S.generatedAt)} 時点）`
            : `${S.items.length} 件を取り込みました（${ymd(S.generatedAt)} 時点）${arch.waiting ? '。まだDriveに届いていない要約があります。少し待つと出ます' : ''}`
      );
      fadeStatus(fresh > 0 || arch.waiting ? 8000 : 4000);
    }
    // 利用者が直さないと送れないとき（連携が切れた等）は、取り込みの結果より先に知らせる
    if (!quiet && !push.sent && !push.later) setStatus($('status'), `PCへ送れていないものがあります: ${push.why}`, true);
    if (!quiet) canChange();
    await settleRequests();
  } catch (e) {
    if (!quiet) setStatus($('status'), e.message, true);
  } finally {
    btn.classList.remove('spin');
  }
}

$('refresh').addEventListener('click', () => pullFromDrive({ interactive: false }));

/*
 * ホーム画面から戻ってきたときに取り込み直す。
 * 起動時にしか取りに行かないと、PWA を閉じずに放置している間に
 * PC 側で増えた要約が反映されない。
 */
let lastPullAt = 0;
const PULL_MIN_INTERVAL_MS = 60_000;
/** しばらく取り込んでいなければ取り込む（送信待ちも、その中で送る）。取り込んだばかりなら、送信待ちだけを送る */
function catchUp({ quiet = false } = {}) {
  if (!S.started || document.visibilityState !== 'visible' || !navigator.onLine || !LS.clientId) return;
  if (Date.now() - lastPullAt >= PULL_MIN_INTERVAL_MS) pullFromDrive({ quiet });
  else if (outbox.pending) sendChanges({ quiet: true });
}
document.addEventListener('visibilitychange', () => catchUp());
addEventListener('online', () => {
  renderRequests();
  catchUp({ quiet: true }); // 何も押していないので、Google の画面は出さない
  watchDrive(); // 戻った直後は、まだつながらないことがある。1分おきに送り直す
});
addEventListener('offline', () => renderRequests());
