/*
 * 設定の画面。
 */

import { isKeyText } from './summarize.js';
import { dayTime } from './format.js';
import { preloadFonts } from './display.js';
import { $, setStatus } from './dom.js';
import { S, LS } from './state.js';
import { REDIRECT_URI, prepareGoogle, auth, resetGoogle, getToken } from './google.js';
import { forgetFolder, forgetArchive } from './drive.js';
import { pullFromDrive } from './pull.js';
import { recomputeItems } from './data.js';
import { applyLayout, isWide } from './layout.js';

/** 設定に出す、クラウドの動き（最後に動いた時刻・今日の本数・エラー）。 */
export function renderCloudStatus() {
  const st = S.cloudStatus;
  const box = $('cloudStatus');
  if (!box) return;
  if (!st) {
    setStatus(box, 'クラウドの要約は使っていません');
    return;
  }
  const bits = [`クラウドが最後に動いた時刻 ${dayTime(st.lastRunAt) || '—'}`];
  if (st.paused) bits.push('一時停止中');
  else if (st.dailyLimit) bits.push(`今日 ${st.today || 0} / ${st.dailyLimit} 本`);
  bits.push(`届いている要約 ${S.cloudItems.length} 件`);
  // 30 分おきに動くはずなので、半日止まっていれば知らせる
  const stale = st.lastRunAt && Date.now() - st.lastRunAt > 12 * 60 * 60 * 1000;
  if (stale) bits.push('半日以上動いていません');
  if (st.error) bits.push(`エラー: ${st.error}`);
  setStatus(box, bits.join('・'), !!(st.error || stale));
}

export function openSettings() {
  $('originHint').textContent = location.origin;
  $('clientId').value = LS.clientId;
  $('clientSecret').value = LS.clientSecret;
  $('redirectHint').textContent = REDIRECT_URI;
  renderAuthMode();
  $('apiKey').value = LS.apiKey;
  $('mobileModel').value = LS.model;
  $('videoDetail').value = LS.videoDetail;
  $('shareMode').value = LS.shareMode;
  prepareGoogle();
  renderDiag();
  preloadFonts(); // 「表示」の書体の見本のため（開いたときだけ）
  // 設定は 2ペインでも全画面で出す
  document.querySelector('.shell').hidden = true;
  $('notesView').hidden = true;
  $('settingsView').hidden = false;
  history.pushState({ view: 'settings' }, '');
}

$('openSettings').addEventListener('click', openSettings);

function renderAuthMode() {
  $('authMode').textContent = auth.hasRefreshToken()
    ? '今の状態: 連携を覚えています（開くたびの認証は要りません）'
    : LS.clientSecret
      ? '今の状態: シークレットは保存済み。「Google と連携する」を 1 回押すと、次から認証が要らなくなります'
      : '今の状態: 1 時間ごとに認証が要ります（シークレットを入れると要らなくなります）';
}

$('saveClientId').addEventListener('click', () => {
  LS.clientId = $('clientId').value.trim();
  LS.clientSecret = $('clientSecret').value.trim();
  resetGoogle();
  renderAuthMode();
  setStatus($('authStatus'), '保存しました。「Google と連携する」を押してください。');
});

$('saveApiKey').addEventListener('click', () => {
  const key = $('apiKey').value.trim();
  if (key && !isKeyText(key)) {
    setStatus($('apiKeyStatus'), 'キーに使えない文字（全角や空白）が入っています。Google AI Studioから、もう一度コピーしてください。', true);
    return;
  }
  LS.apiKey = key;
  LS.model = $('mobileModel').value.trim();
  setStatus(
    $('apiKeyStatus'),
    LS.apiKey
      ? `保存しました（モデル: ${LS.model}）。YouTube の共有から DARUMA を選べます。`
      : 'キーを空にしました。スマホ側での要約はできません。',
    !LS.apiKey
  );
});

// 動画の読み方・共有したときの動きは、選んだ瞬間に保存する
$('videoDetail').addEventListener('change', () => {
  LS.videoDetail = $('videoDetail').value;
  setStatus($('prefStatus'), '保存しました');
});
$('shareMode').addEventListener('change', () => {
  LS.shareMode = $('shareMode').value;
  setStatus($('prefStatus'), '保存しました');
});

$('signIn').addEventListener('click', async () => {
  try {
    LS.clientId = $('clientId').value.trim();
    LS.clientSecret = $('clientSecret').value.trim();
    resetGoogle();
    forgetFolder(); // 別のアカウントにつなぎ直すことがある
    if (LS.clientId && LS.clientSecret) {
      // 最初の 1 回だけ Google の画面へ。許可するとこのページに戻り、更新トークンを保存する
      setStatus($('authStatus'), 'Google の画面に移ります…');
      await auth.beginLogin(REDIRECT_URI);
      return;
    }
    auth.forgetAccess();
    await getToken({ interactive: true });
    setStatus($('authStatus'), '連携しました');
    await pullFromDrive();
  } catch (e) {
    setStatus($('authStatus'), e.message, true);
  }
});

$('signOut').addEventListener('click', async () => {
  await auth.signOut();
  forgetFolder();
  renderAuthMode();
  setStatus($('authStatus'), '連携を解除しました');
});

$('clearCache').addEventListener('click', async () => {
  // 消すのは Drive から取り込んだ分だけ。
  // この端末で作った要約は Drive に無いので、消すと取り返しがつかない。
  await forgetArchive();
  S.cloudItems = [];
  S.driveItems = [];
  S.generatedAt = 0;
  S.selectedId = null;
  recomputeItems();
  applyLayout();
  setStatus(
    $('dataStatus'),
    S.mobileItems.length
      ? `取り込んだ要約を消しました（この端末で作った ${S.mobileItems.length} 件は残しています）`
      : '取り込んだ要約を消しました'
  );
});

/*
 * アプリ本体の入れ替え。
 *
 * service worker がアプリシェルをキャッシュしているため、更新しても
 * 次に開くまで古い画面が出る。ここで明示的に捨てて読み直せるようにする。
 * （「取り込んだ要約を消す」は要約データだけで、アプリ本体は消えない）
 */
$('updateApp').addEventListener('click', async () => {
  setStatus($('diag'), '更新しています…');
  try {
    // 消すのは、このアプリの分だけ（同じ住所に、ほかのアプリが入っていることがある）
    const here = new URL('./', location.href).href;
    for (const r of await navigator.serviceWorker.getRegistrations()) if (r.scope === here) await r.unregister();
    for (const k of await caches.keys()) if (k.startsWith('daruma-shell-')) await caches.delete(k);
  } catch {
    /* 消せなくても読み直しは試みる */
  }
  location.reload();
});

/** 画面サイズと 2ペインの判定結果。効かないときの切り分けに使う。 */
export function renderDiag() {
  const node = $('diag');
  if (!node) return;
  const base = `画面 ${innerWidth} × ${innerHeight} px ／ 2ペイン: ${isWide() ? '有効' : '無効（560×560 以上で有効）'}`;
  setStatus(node, base);
  // 端末に保存してあるアプリの版（sw.js の CACHE）。更新が効いたかを確かめるのに使う
  globalThis.caches
    ?.keys()
    .then((keys) => {
      const v = keys.find((k) => k.startsWith('daruma-shell-'));
      if (v && node.textContent === base) setStatus(node, `アプリ ${v.replace('daruma-shell-', '')} ／ ${base}`);
    })
    .catch(() => {});
}
addEventListener('resize', renderDiag);
