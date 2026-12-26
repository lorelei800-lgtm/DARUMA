/*
 * スマホで共有した動画を、PC の拡張機能に要約してもらう。
 *   スマホ: daruma-mobile.json の requests に書いて Drive に上げる（このファイルの書き手はスマホだけ）
 *   PC:     数分おきにそれを見て、字幕で要約し、いつもの同期で要約ファイルに載せる
 *           できなかった理由は daruma-index.json の requests に書く（こちらの書き手は PC だけ）
 * 要約が一覧に届いたら、頼みごとはここから消す。
 */

import { fetchOEmbed } from './summarize.js';
import { saveLocal, canChange, outbox } from './local.js';
import { sendChanges, notSentWhy, WHEN_ONLINE } from './send.js';
import { S, LS } from './state.js';
import { setStatus, $, el } from './dom.js';
import { openSettings } from './settings.js';
import { pullFromDrive } from './pull.js';
import { runSummarize } from './run.js';

const REQ_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
let reqTimer = null;

const hasSummary = (videoId) =>
  S.driveItems.some((r) => r.videoId === videoId && (r.quick || r.deep)) ||
  S.mobileItems.some((r) => r.videoId === videoId && r.status === 'done' && r.quick);

/** 届いた・古くなった頼みごとを片付ける。 */
export async function settleRequests() {
  const now = Date.now();
  const before = S.mobileRequests.length;
  S.mobileRequests = S.mobileRequests.filter((r) => now - (r.at || 0) < REQ_MAX_AGE_MS && !hasSummary(r.videoId));
  if (S.mobileRequests.length !== before && (await saveLocal({ requests: S.mobileRequests }))) sendChanges({ quiet: true });
  renderRequests();
}

export async function requestOnPc(videoId, meta = null) {
  if (!LS.clientId) {
    setStatus($('status'), 'PC に頼むには、設定から Google と連携してください', true);
    openSettings();
    return;
  }
  if (!canChange()) return;
  const cur = S.mobileRequests.find((r) => r.videoId === videoId);
  const rec = { videoId, title: meta?.title || cur?.title || '', channel: meta?.channel || cur?.channel || '', at: Date.now() };
  S.mobileRequests = [rec, ...S.mobileRequests.filter((r) => r.videoId !== videoId)];
  const saved = await saveLocal({ requests: S.mobileRequests });
  renderRequests();
  if (!rec.title) {
    fetchOEmbed(videoId).then((m) => {
      if (!m) return;
      rec.title = m.title;
      rec.channel = m.channel;
      saveLocal({ requests: S.mobileRequests }, { tell: false }); // 題名は PC も自分で調べるので、送り直さない
      renderRequests();
    });
  }
  const r = await sendChanges();
  watchDrive();
  if (r.sent) setStatus($('status'), 'PC に頼みました。PC の Chrome が開いていれば、数分で要約が届きます');
  else if (saved) setStatus($('status'), r.later ? `まだPCに送れていません。${r.why}` : `まだPCに送れていません: ${r.why}`, !r.later);
}

async function cancelRequest(videoId) {
  if (!canChange()) return;
  S.mobileRequests = S.mobileRequests.filter((r) => r.videoId !== videoId);
  await saveLocal({ requests: S.mobileRequests });
  renderRequests();
  const r = await sendChanges();
  if (!r.sent && !r.later) setStatus($('status'), `取り消したことを、まだPCに送れていません: ${r.why}`, true);
}

/** 頼んでいる間・送信待ちがある間は、1 分おきに Drive を見に行く（画面を見ているときだけ）。 */
export function watchDrive() {
  const needed = () => S.mobileRequests.length || outbox.pending;
  if (reqTimer || !needed()) return;
  reqTimer = setInterval(() => {
    if (!needed()) {
      clearInterval(reqTimer);
      reqTimer = null;
      return;
    }
    if (document.visibilityState === 'visible' && navigator.onLine && LS.clientId) {
      if (S.mobileRequests.length) pullFromDrive({ quiet: true }); // 送信待ちも、この中で送る
      else sendChanges({ quiet: true });
    }
    renderRequests(); // 「頼んでから n 分」を進める
  }, 60_000);
}

const agoText = (ms) => {
  const m = Math.floor((Date.now() - ms) / 60000);
  if (m < 1) return 'たった今';
  if (m < 60) return `${m} 分前`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h} 時間前` : `${Math.floor(h / 24)} 日前`;
};

function requestState(r) {
  // まだ Drive に届いていないものを「受け取り待ち」と出すと、待っていれば進むように見える
  if (!outbox.isSent(r.rev)) {
    if (outbox.sending) return { text: 'PCに送っています…' };
    return { text: `まだPCに送れていません。${navigator.onLine ? notSentWhy : WHEN_ONLINE}` };
  }
  const st = S.pcRequestStatus[r.videoId];
  // 前に頼んだときの結果は見ない（頼み直したら、新しい結果を待つ）
  if (st && (st.requestedAt || 0) >= (r.at || 0)) {
    if (st.status === 'running') return { text: 'PC で要約しています…' };
    if (st.status === 'done') return { text: 'PC で要約しました。届くのを待っています…' };
    if (st.status === 'error') {
      const why = st.code === 'NO_SUBTITLES' ? 'この動画には字幕がありません' : st.error || st.code || '原因不明';
      return { text: `PC では要約できませんでした（${why}）`, err: true, retry: !st.final };
    }
  }
  const late = Date.now() - (r.at || 0) > 10 * 60000;
  return { text: `PC の受け取り待ち（${agoText(r.at)}に頼みました）${late ? '。PC の Chrome が閉じていると進みません' : ''}` };
}

export function renderRequests() {
  const box = $('requests');
  box.replaceChildren();
  box.hidden = !S.mobileRequests.length;
  if (!S.mobileRequests.length) return;
  box.appendChild(el('div', 'rq-head', `PC に頼んだ動画（${S.mobileRequests.length}）`));
  for (const r of S.mobileRequests) {
    const row = el('div', 'rq');
    const img = document.createElement('img');
    img.src = `https://i.ytimg.com/vi/${r.videoId}/mqdefault.jpg`;
    img.alt = '';
    img.loading = 'lazy';
    const body = el('div', 'rq-body');
    body.appendChild(el('div', 'rq-t', r.title || r.videoId));
    const state = requestState(r);
    body.appendChild(el('div', `rq-s${state.err ? ' err' : ''}`, state.text));
    const acts = el('div', 'rq-acts');
    if (LS.apiKey) {
      const now = el('button', 'btn', 'スマホで要約');
      now.addEventListener('click', () => runSummarize(r.videoId));
      acts.appendChild(now);
    }
    if (state.retry) {
      const again = el('button', 'btn', 'もう一度頼む');
      again.addEventListener('click', () => requestOnPc(r.videoId, r));
      acts.appendChild(again);
    }
    const cancel = el('button', 'btn', '取り消す');
    cancel.addEventListener('click', () => cancelRequest(r.videoId));
    acts.appendChild(cancel);
    body.appendChild(acts);
    row.append(img, body);
    box.appendChild(row);
  }
}
