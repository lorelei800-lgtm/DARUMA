/*
 * スマホで要約する。Gemini を呼ぶのは job.js（預けて受け取る）と summarize.js（つないだまま待つ）。
 */

import { streamSummary, fetchOEmbed, VIDEO_FPS } from './summarize.js';
import { summarizeByJob, drop, NOT_THIS_WAY } from './job.js';
import { firstBullet } from './summary.js';
import { videoIdFrom } from './videoId.js';
import { tidySummary } from './tidy.js';
import { setStatus, $, fmtTokens } from './dom.js';
import { canChange, saveLocal } from './local.js';
import { S, LS } from './state.js';
import { openSettings } from './settings.js';
import { closeOverlay } from './layout.js';
import { recomputeItems } from './data.js';
import { openDetail, renderDetail, updateStreamBody } from './detail.js';
import { hayCache } from './list.js';
import { renderRequests } from './requests.js';
import { sendChanges } from './send.js';

export const CANCELLED = '中止しました';
/** いま要約している動画。動画ID → 中止するためのもの（AbortController） */
export const running = new Map();
const SAVE_EVERY_MS = 5000;
const short = (s) => (s.length > 24 ? `${s.slice(0, 24)}…` : s);

function upsertMobile(rec) {
  const i = S.mobileItems.findIndex((x) => x.videoId === rec.videoId);
  if (i >= 0) S.mobileItems[i] = rec;
  else S.mobileItems.unshift(rec);
}

/** 預けて受け取る。この頼み方を断られたときだけ、つないだまま待つやり方で読む */
async function* readVideo(ask) {
  try {
    yield* summarizeByJob(ask);
  } catch (e) {
    if (!NOT_THIS_WAY.includes(e.code)) throw e;
    yield { job: null };
    yield* streamSummary(ask);
  }
}

/**
 * 動画URL（または動画ID）を受け取って要約する。いくつ同時に頼んでもよい。
 * 字幕は使わず、Gemini に動画そのものを読ませる（summarize.js の説明を参照）。
 */
export async function runSummarize(input) {
  const videoId = videoIdFrom(input);
  if (!videoId) {
    setStatus($('status'), 'YouTube の動画URLとして読み取れませんでした', true);
    return;
  }
  if (running.has(videoId)) {
    closeOverlay();
    return openDetail(S.mobileItems.find((r) => r.videoId === videoId));
  }
  if (!canChange()) return;
  if (!LS.apiKey) {
    setStatus($('status'), '設定から Gemini API キーを登録してください', true);
    openSettings();
    return;
  }

  running.set(videoId, new AbortController());
  closeOverlay();

  // 先に器を作って画面に出す。待たされている間、何が起きているか見えるようにする。
  const rec = {
    videoId,
    title: '',
    channel: '',
    durationSec: null,
    quick: '',
    deep: '',
    headline: '',
    model: LS.model,
    source: 'video-native',
    updatedAt: Date.now(),
    status: 'starting',
    error: null,
  };
  upsertMobile(rec);
  recomputeItems();
  openDetail(rec);
  // 始めた時に書いておく。途中で閉じても、頼んだことと、書けた所までが残る（次に開いたとき「途中で止まりました」と出す）
  saveLocal({ mobile: S.mobileItems }, { tell: false });
  await follow(rec);
}

/** 前回、要約の途中で閉じた分。預けてあれば続きから受け取り、無ければ止まったことにする（書きかけを「できた」ことにしない） */
export function resumeSummaries() {
  for (const rec of S.mobileItems) {
    if (rec.status !== 'streaming' && rec.status !== 'starting') continue;
    if (rec.job) {
      running.set(rec.videoId, new AbortController());
      Object.assign(rec, { status: 'starting', quick: '' });
      follow(rec);
    } else Object.assign(rec, { status: 'error', error: '途中で止まりました' });
  }
}

/** 要約ができるまでを見届けて、端末に書き、PC に伝える。 */
async function follow(rec) {
  const { videoId } = rec;
  const { signal } = running.get(videoId);
  let savedAt = Date.now();

  // タイトルは要約に必須ではないので、取れなくても止めない。
  if (!rec.title) {
    fetchOEmbed(videoId).then((meta) => {
      if (!meta) return;
      rec.title = meta.title;
      rec.channel = meta.channel;
      recomputeItems();
      if (S.selectedId === videoId) renderDetail(rec);
    });
  }

  let refused = false;
  try {
    for await (const ev of readVideo({ apiKey: LS.apiKey, model: rec.model, videoId, fps: VIDEO_FPS[LS.videoDetail], signal, job: rec.job })) {
      if ('job' in ev) {
        // 預けた番号は、すぐに書く。ここから先は、アプリを閉じても続きから受け取れる
        rec.job = ev.job;
        await saveLocal({ mobile: S.mobileItems }, { tell: false });
      }
      if (ev.finish) rec.gen = { quick: { ...(rec.gen?.quick || {}), finish: ev.finish, tries: 1 } };
      if (ev.refused) refused = true;
      if (ev.cut) rec.gen = { quick: { ...(rec.gen?.quick || {}), cut: true, tries: 1 } };
      if (ev.usage) {
        rec.tokensIn = ev.usage.promptTokenCount || rec.tokensIn || 0;
        rec.tokensOut = ev.usage.candidatesTokenCount || rec.tokensOut || 0;
      }
      if (ev.text) {
        if (rec.status !== 'streaming') {
          rec.status = 'streaming';
          if (S.selectedId === videoId) renderDetail(rec); // ほかの要約を読んでいるときは、その画面を替えない
        }
        rec.quick += ev.text;
        updateStreamBody(rec);
        if (Date.now() - savedAt >= SAVE_EVERY_MS) {
          savedAt = Date.now();
          saveLocal({ mobile: S.mobileItems }, { tell: false });
        }
      }
      if (ev.warning) setStatus($('status'), ev.warning, true);
    }
    rec.status = 'done';
    rec.quick = tidySummary(rec.quick, { durationSec: rec.durationSec });
    rec.headline = firstBullet(rec.quick);
    rec.updatedAt = Date.now();
    if (!rec.quick.trim()) {
      rec.error = refused ? 'この動画は、Geminiが読み込みを断りました。' : '要約が空でした。もう一度お試しください。';
      rec.refused = refused;
      rec.status = 'error';
    }
  } catch (e) {
    rec.status = 'error';
    rec.error = signal.aborted ? CANCELLED : e.message;
    rec.refused = ['REFUSED', 'TOO_LONG'].includes(e.code);
  }
  running.delete(videoId);
  const { job } = rec;
  delete rec.job;
  hayCache.delete(rec); // 本文が入ったので、検索用の文字列を作り直させる
  upsertMobile(rec);
  const done = rec.status === 'done';
  // PC にも頼んでいたら、それは取り消す（スマホで出来たので）
  if (done) S.mobileRequests = S.mobileRequests.filter((x) => x.videoId !== videoId);
  const saved = await saveLocal({ mobile: S.mobileItems, requests: S.mobileRequests }, { tell: done }); // 書きかけは PC に伝えない
  // 端末に書けたら、預けた分は消す。書けなかったら残す（端末の記録には番号が残っているので、次に開いたときに受け取り直せる）
  if (job && saved) drop(job, LS.apiKey, { stop: !done });
  recomputeItems();
  renderRequests();
  if (S.selectedId === videoId) renderDetail(rec);
  if (!done || !LS.clientId) return;

  // 送れなくても要約は端末に残っているので、要約そのものを失敗扱いにはしない
  const r = await sendChanges();
  if (!saved) return; // 端末に書けなかった、という知らせを消さない
  // 何本も頼んだとき・開き直した後は、どの動画の話かが分かるように題名を付ける
  const which = S.selectedId === videoId ? '' : `「${short(rec.title || videoId)}」の要約ができました。`;
  if (r.sent) setStatus($('status'), `${which}PC にも送りました${rec.tokensIn ? `（この要約で読んだ量: ${fmtTokens(rec.tokensIn)} トークン）` : ''}`);
  else setStatus($('status'), `${which || '要約はこの端末に保存しました。'}PCへは、${r.later ? r.why : `まだ送れていません: ${r.why}`}`, !r.later);
}
