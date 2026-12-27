/*
 * 動画の要約を Google に預けて、できたものを受け取る（Gemini の Interactions API の background）。
 *
 * つないだまま待つやり方（summarize.js の streamSummary）は、長い動画に弱い。書き始めるまで何分も黙るので、
 * その間に画面を消す・電波が変わる・アプリを閉じると、そこまでの分を失う。止まっているのとも見分けられない。
 * 預ければ、要約は Google の側で進む。預けた番号を端末に書いておけば、閉じても、次に開いたときに受け取れる。
 *
 * 決まりごと（公式の説明。2026-12-27 に確認）
 *   ai.google.dev/gemini-api/docs/background-execution
 *   ai.google.dev/gemini-api/docs/video-understanding
 *   - 頼むとすぐ番号が返る。混雑・上限・断りも、後から status: failed で分かる
 *   - 預けた分（動画の URL と要約）は、消すまで Google に残る（有料は 55 日、無料は 1 日）。受け取ったら消す（drop）
 *   - ブラウザから送れる見出しは content-type と x-goog-api-key だけ（Api-Revision を付けると、送る前に止められる）
 */

import { fetchWithin, LIMITS, isNetError } from './net.js';
import { MOBILE_PROMPT, ASK, videoUrl, checkKey, faultOf, refusal } from './summarize.js';

const HOST = 'https://generativelanguage.googleapis.com/';
// background の例は、どれも v1beta。形が合わないと断られたら v1 も試す（断られただけなら、費用はかからない）
const VERSIONS = ['v1beta', 'v1'];
/** この頼み方では受け付けてもらえない。別の頼み方なら通るかもしれない */
export const NOT_THIS_WAY = ['NOT_TAKEN', 'NO_MODEL'];
// これ以上は変わらない状態。ほか（in_progress など）は、まだ作っている
const ENDED = ['completed', 'incomplete', 'failed', 'cancelled', 'budget_exceeded', 'requires_action', 'requires_continuation'];

/** 待ち方（ミリ秒） */
export const PACE = {
  ask: 60_000, // 頼んでから、番号が返るまで
  look: 3000, // 見に行く間隔。1分を過ぎたら間を空ける
  lookLater: 6000,
  max: 30 * 60_000, // これだけたっても終わらなければ、やめる
  again: [2000, 6000], // 混み合っていたとき、頼み直すまで
};

const call = (path, apiKey, { body, ...init } = {}, first = LIMITS.info) =>
  fetchWithin(HOST + path, { ...init, ...(body && { body: JSON.stringify(body) }), headers: { ...(body && { 'Content-Type': 'application/json' }), 'x-goog-api-key': apiKey } }, { first });

/** 少し待つ。画面に戻ったとき・電波が戻ったときは、すぐ続ける */
function nap(ms, signal) {
  return new Promise((resolve, reject) => {
    const ears = new AbortController(); // 下の聞き耳を、まとめて外すため
    const on = { signal: ears.signal };
    const end = (done, v) => {
      clearTimeout(timer);
      ears.abort();
      done(v);
    };
    const go = () => end(resolve);
    const stop = () => end(reject, new DOMException('Aborted', 'AbortError'));
    const timer = setTimeout(go, ms);
    if (signal?.aborted) return stop();
    signal?.addEventListener('abort', stop, on);
    addEventListener('online', go, on);
    document.addEventListener('visibilitychange', () => document.visibilityState === 'visible' && go(), on);
  });
}

/** 預ける。返すのは、受け取りに行く先（v1beta/interactions/番号） */
async function leave({ apiKey, model, videoId, fps, signal }) {
  const body = {
    model,
    background: true,
    system_instruction: MOBILE_PROMPT,
    input: [
      // 映像と音声を読ませる。形は実験 E8（docs/service/e8）で、本物の Gemini に通ったもの
      { type: 'video', uri: videoUrl(videoId), resolution: 'low', processing: { type: 'static', content_layers: ['frames', 'audio'], fps } },
      { type: 'text', text: ASK },
    ],
    generation_config: { temperature: 0.3, top_p: 0.9 },
  };
  for (const version of VERSIONS) {
    const path = `${version}/interactions`;
    const res = await call(path, apiKey, { method: 'POST', body, signal }, PACE.ask);
    if (res.ok) return `${path}/${encodeURIComponent((await res.json()).id)}`;
    const e = refusal(res.status, faultOf(await res.text().catch(() => '')), model);
    if (!NOT_THIS_WAY.includes(e.code) || version === VERSIONS.at(-1)) throw e;
  }
}
/** できるまで見に行く。つながらないときも、仕事は Google の側で進んでいるので、つながるまで待つ */
async function finished(job, { apiKey, model, signal }) {
  for (;;) {
    let now = null;
    try {
      const res = await call(job.path, apiKey, { signal });
      if (res.ok) now = await res.json();
      else if (res.status === 404) throw new Error('Googleに預けた要約が、残っていませんでした。もう一度要約してください。');
      else if (res.status < 500 && res.status !== 429) throw refusal(res.status, faultOf(await res.text().catch(() => '')), model);
      // 混み合っているだけなら、また見に行く
    } catch (e) {
      if (!isNetError(e)) throw e;
    }
    if (ENDED.includes(now?.status)) return now;
    const age = Date.now() - job.at;
    if (now && age > PACE.max) throw new Error(`${Math.round(PACE.max / 60_000)}分たっても終わらないので、やめました。`);
    await nap(age < 60_000 ? PACE.look : PACE.lookLater, signal);
  }
}

/** できたものを、streamSummary と同じ形の知らせにする */
function* read(done, model) {
  const u = done.usage || {};
  yield { usage: { promptTokenCount: (u.total_input_tokens || 0) + (u.total_tool_use_tokens || 0), candidatesTokenCount: u.total_output_tokens || 0 } };
  if (done.status === 'cancelled') throw new Error('Googleの側で、途中で止まりました。');
  if (done.status === 'failed') throw refusal(0, done.errors?.[0] || done.error, model);
  const text = (done.steps || [])
    .filter((s) => s.type === 'model_output')
    .flatMap((s) => s.content || [])
    .map((c) => (c.type === 'text' ? c.text || '' : ''))
    .join('');
  if (text) yield { text };
  yield done.status === 'completed' ? { finish: 'STOP' } : { finish: 'MAX_TOKENS', warning: '要約が途中で切れた可能性があります' };
}

/**
 * 要約を預けて、できるまで待つ。
 *   { job } の知らせが来たら、端末に書いておくこと。その job を渡してもう一度呼ぶと、頼み直さずに続きから受け取る。
 * 受け取った後（やめたとき・失敗したときも）は、drop で Google の側の分を消すこと。
 */
export async function* summarizeByJob({ job, ...ask }) {
  checkKey(ask.apiKey);
  for (let tries = job?.tries || 1; ; tries++) {
    try {
      if (!job) yield { job: (job = { path: await leave(ask), at: Date.now(), tries }) };
      yield* read(await finished(job, ask), ask.model);
      return;
    } catch (e) {
      if (e.code !== 'BUSY' || tries > PACE.again.length) throw e;
      if (job) drop(job, ask.apiKey);
      job = null;
      await nap(PACE.again[tries - 1], ask.signal);
    }
  }
}

/** Google の側に預けた分を消す。stop なら、先に止める。うまくいかなくても、決まった日数がたてば消える */
export async function drop(job, apiKey, { stop = false } = {}) {
  try {
    if (stop) await (await call(`${job.path}/cancel`, apiKey, { method: 'POST' })).text();
    await (await call(job.path, apiKey, { method: 'DELETE' })).text();
  } catch {
    /* 消せなくても、要約には困らない */
  }
}
