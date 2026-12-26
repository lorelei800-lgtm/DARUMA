/*
 * スマホで要約する。Gemini を呼ぶのは summarize.js。
 */

import { streamSummary, fetchOEmbed, VIDEO_FPS } from './summarize.js';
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
export let running = null; // いま要約している動画 { videoId, ctl }
const SAVE_EVERY_MS = 5000;

function upsertMobile(rec) {
  const i = S.mobileItems.findIndex((x) => x.videoId === rec.videoId);
  if (i >= 0) S.mobileItems[i] = rec;
  else S.mobileItems.unshift(rec);
}

/**
 * 動画URL（または動画ID）を受け取って要約する。
 * 字幕は使わず、Gemini に動画そのものを読ませる（summarize.js の説明を参照）。
 */
export async function runSummarize(input) {
  const videoId = videoIdFrom(input);
  if (!videoId) {
    setStatus($('status'), 'YouTube の動画URLとして読み取れませんでした', true);
    return;
  }
  if (running) {
    setStatus($('status'), '別の要約を実行中です。終わるまで待つか、その動画を開いて「中止」を押してください', true);
    return;
  }
  if (!canChange()) return;
  if (!LS.apiKey) {
    setStatus($('status'), '設定から Gemini API キーを登録してください', true);
    openSettings();
    return;
  }

  const ctl = new AbortController();
  running = { videoId, ctl };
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
  let savedAt = Date.now();

  // タイトルは要約に必須ではないので、取れなくても止めない。
  fetchOEmbed(videoId).then((meta) => {
    if (!meta) return;
    rec.title = meta.title;
    rec.channel = meta.channel;
    recomputeItems();
    if (S.selectedId === videoId) renderDetail(rec);
  });

  try {
    let refused = false;
    for await (const ev of streamSummary({ apiKey: LS.apiKey, model: LS.model, videoId, fps: VIDEO_FPS[LS.videoDetail], signal: ctl.signal })) {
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
          renderDetail(rec);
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
    rec.error = ctl.signal.aborted ? CANCELLED : e.message;
  }
  running = null;
  hayCache.delete(rec); // 本文が入ったので、検索用の文字列を作り直させる
  upsertMobile(rec);
  const done = rec.status === 'done';
  // PC にも頼んでいたら、それは取り消す（スマホで出来たので）
  if (done) S.mobileRequests = S.mobileRequests.filter((x) => x.videoId !== videoId);
  const saved = await saveLocal({ mobile: S.mobileItems, requests: S.mobileRequests }, { tell: done }); // 書きかけは PC に伝えない
  recomputeItems();
  renderRequests();
  if (S.selectedId === videoId) renderDetail(rec);
  if (!done || !LS.clientId) return;

  // 送れなくても要約は端末に残っているので、要約そのものを失敗扱いにはしない
  const r = await sendChanges();
  if (!saved) return; // 端末に書けなかった、という知らせを消さない
  if (r.sent) setStatus($('status'), `PC にも送りました${rec.tokensIn ? `（この要約で読んだ量: ${fmtTokens(rec.tokensIn)} トークン）` : ''}`);
  else setStatus($('status'), `要約はこの端末に保存しました。PCへは、${r.later ? r.why : `まだ送れていません: ${r.why}`}`, !r.later);
}
