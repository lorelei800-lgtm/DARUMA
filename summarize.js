/*
 * スマホ側での要約。
 *
 * PC 版と違い、ここには yt-dlp のローカルヘルパーが無い。字幕を取る経路が
 * ブラウザ内から塞がれているのは PC でも同じだが（docs/phase0-findings.md）、
 * スマホには代わりに動かせるプロセスが無い。
 *
 * そこで、字幕を介さず **YouTube の URL を Gemini に直接渡して動画そのものを
 * 読ませる**（PC 版の video-native フォールバックと同じ方式）。
 *   - 利点: ヘルパーもサーバも要らず、端末とネットだけで完結する
 *   - 欠点: 字幕方式より桁違いにトークンを使い、長尺動画は高価で遅い
 *
 * Gemini API がブラウザから直接叩けること（CORS 許可）は実測で確認済み。
 * したがってバックエンドは不要で、API キーは端末内にだけ置く。
 *
 * ふだんは、要約を Google に預けて、できたものを受け取る（job.js）。
 * ここの streamSummary は、つないだまま待つやり方。預けるのを断られたときにだけ使う。
 */

import { fetchWithin, LIMITS } from './net.js';

const BASE = 'https://generativelanguage.googleapis.com/v1beta';

/* ------------------------------------------------------------ プロンプト */

// PC 版 (extension/src/lib/prompt.js) のフレーミングを引き継ぐ。
// ただし入力が「文字起こし」ではなく「動画そのもの」なので、その前提だけ差し替える。
export const MOBILE_PROMPT = `
あなたはビジネスパーソン・投資家向けに YouTube 動画を要約するアシスタントです。
読者が「この動画を見る価値があるか」を数秒で判断できるようにすることが目的です。

【入力について】
・入力は動画そのものです。映像と音声の両方から内容を読み取ってください。
・聞き取りが不確かな固有名詞や数値は、断定せず「〜と述べている」程度に留めてください。
・固有名詞は、動画のタイトル・画面に表示される文字（テロップ・字幕・スライド）の表記を正としてください。
・時制: 話者が予定・予想・仮定として述べたこと（「〜する予定」「〜と見込む」「もし〜なら」）は、
　実現した事実のように「〜した」と書かず、予定・予想のまま書いてください。過去の出来事は過去として書くこと。
・話者や出演者の意見は、事実として言い切らず、誰の発言か分かるように書いてください。

【出力の制約】
・前置き・挨拶・「承知しました」等は一切不要。要約内容のみを出力すること。
・文字数の上限は設けません。内容の濃さに応じて必要な分量を使ってください。
・見出しや要点には、それが語られている時刻を必ず添えること。
・時刻の書き方: 角かっこで [m:ss] と書く。1時間以上は [h:mm:ss]（例: [1:05:30]）。
　「[65:30]」のように60分以上を分だけで書かない。コロンを省かない（[1:27:43] を「[127:43]」としない）。丸かっこ「（0:22）」にしない。動画の長さを超える時刻は書かない。
・各節の見出し（##）は1回ずつ書く。該当する内容が無い節は、見出しごと省略する（「なし」と書かない）。
・出力は Markdown。

【出力形式】
## 3行サマリ
- （動画の主題と結論を3行で。ここだけ読めば判断できること）

## 章立て
### [m:ss] 章の見出し
- 要点（1〜2行）

（章は動画の構成に応じて3〜7個）

## 注目データ
- [m:ss] 言及された重要な数値・統計・企業名（なければこの節ごと省略）

## 示唆
- ビジネスパーソン・投資家として注目すべき点や取るべき行動を1〜2点（なければ省略）
`.trim();

/* ------------------------------------------------------------ Gemini */

// 動画を何コマ読むか（1 秒あたり）。Gemini の既定は 1。話が中心の動画なら画面はあまり変わらないので、
// 5 秒に 1 コマでも要約の質はほぼ変わらず、映像のぶんの利用料が 1/5 になる（音声はそのまま全部読む）。
export const VIDEO_FPS = { low: 0.2, normal: 1 };

export const videoUrl = (videoId) => `https://www.youtube.com/watch?v=${videoId}`;
export const ASK = 'この動画を要約してください。';

function buildBody(videoId, { fps } = {}) {
  const video = { fileData: { mimeType: 'video/mp4', fileUri: videoUrl(videoId) } };
  if (fps && fps !== 1) video.videoMetadata = { fps };
  return {
    contents: [
      {
        role: 'user',
        parts: [
          video,
          { text: ASK },
        ],
      },
    ],
    systemInstruction: { parts: [{ text: MOBILE_PROMPT }] },
    generationConfig: {
      temperature: 0.3,
      topP: 0.9,
      // 動画をそのまま読ませるとトークンが跳ね上がる。低解像度で抑える。
      mediaResolution: 'MEDIA_RESOLUTION_LOW',
    },
  };
}

// 内容を理由に断ったときの終了理由。同じ動画なら何度試しても同じで、試すたびに費用がかかる
const REFUSALS = ['SAFETY', 'RECITATION', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'SPII'];

/**
 * SSE の 1 行を解釈する。
 * PC 版と同じ作りにしてある（ストリーム末尾の取りこぼしで要約が切れる問題があったため、
 * 呼び出し側で必ず最後に flush すること）。
 */
function parseLine(line) {
  const trimmed = line.trim();
  if (!trimmed.startsWith('data:')) return [];
  const payload = trimmed.slice(5).trim();
  if (!payload || payload === '[DONE]') return [];

  let json;
  try {
    json = JSON.parse(payload);
  } catch {
    return [{ warning: '応答の一部を解釈できませんでした' }];
  }
  const out = [];
  // 使った量（最後の塊に付いてくる）。どれだけ使ったかを画面に出す
  if (json.usageMetadata) out.push({ usage: json.usageMetadata });
  // 読み込む前に断られたとき。候補（candidates）は付いてこない
  if (json.promptFeedback?.blockReason) out.push({ refused: json.promptFeedback.blockReason });
  const cand = json.candidates && json.candidates[0];
  if (!cand) return out;

  // 考える型のモデルが返す「考えた跡」は、本文ではないので混ぜない
  const text = (cand.content?.parts || []).map((p) => (p.thought ? '' : p.text || '')).join('');
  if (text) out.push({ text });
  if (cand.finishReason) {
    // 終了理由（信頼度に使う。reliability.js）
    out.push({ finish: cand.finishReason });
    if (REFUSALS.includes(cand.finishReason)) out.push({ refused: cand.finishReason, warning: 'Geminiが、内容を理由に途中で止めました' });
    else if (cand.finishReason !== 'STOP') out.push({ warning: `生成が ${cand.finishReason} で終了しました` });
  }
  return out;
}

const no = (code, message) => Object.assign(new Error(message), { code });

/** キーに使える文字だけか。全角や改行が混ざると、送る前にブラウザが断り、「つながりませんでした」に見えてしまう */
export const isKeyText = (s) => /^[\x21-\x7e]+$/.test(s);
const badKey = () => no('BAD_KEY', 'API キーが正しくありません。設定画面で入れ直してください。');

/** 送る前に、キーがあって、使える文字だけかを見る */
export function checkKey(apiKey) {
  if (!apiKey) throw no('NO_API_KEY', 'Gemini API キーが未設定です。設定画面で登録してください。');
  if (!isKeyText(apiKey)) throw badKey();
}

/** 断りの返事（JSON の文字列）から、わけの部分を取り出す。配列に入って返ることがある */
export function faultOf(body) {
  try {
    const j = JSON.parse(body);
    return (Array.isArray(j) ? j[0] : j)?.error || {};
  } catch {
    return {};
  }
}

/**
 * Gemini に断られたわけに、名前（code）と文を付ける。
 *   status … HTTP の番号（預けた後に失敗したときは、番号が無いので 0）
 *   fault  … { code, status, message }。名前は quota_exceeded と RESOURCE_EXHAUSTED のどちらの形でも来る
 *            （意味は ai.google.dev/gemini-api/docs/api-errors 。2026-12-27 に確認）
 * code の BUSY は、待てば通るかもしれないもの。REFUSED と TOO_LONG は、何度試しても同じもの。
 */
export function refusal(status, fault, model) {
  const said = String(fault?.message || '');
  const name = String(typeof fault?.code === 'string' ? fault.code : fault?.status || '').toLowerCase();
  if (status === 401 || name === 'authentication' || /API key (not valid|expired)|reported as leaked/i.test(said)) return badKey();
  if (status === 402 || name === 'payment_required' || /prepa(y|id)|depleted/i.test(said)) return no('NO_BALANCE', 'Geminiの残高がありません。Google AI Studioで足してください。');
  if (status === 429 || /^(resource_exhausted|quota_exceeded|rate_limit_exceeded|too_many_requests)$/.test(name)) {
    return no('QUOTA', `${model} のクォータ上限です。無料枠では動画をそのまま読む方式は特に消費が大きくなります。時間を置くか、別のモデルを試してください。`);
  }
  if (REFUSALS.includes(name.toUpperCase()) || name === 'content_blocked') return no('REFUSED', 'この動画は、Geminiが読み込みを断りました。');
  if (/token count|maximum number of tokens/i.test(said)) return no('TOO_LONG', '動画が長すぎて、Geminiが読み切れませんでした。');
  if (status === 404 || name === 'model_not_found') return no('NO_MODEL', `モデル ${model} が見つかりません。設定画面でモデル名を確認してください。`);
  if (status === 403 || name === 'permission_denied') return no('DENIED', 'Geminiに断られました。動画が非公開か、このキーではGeminiを使えません。');
  if ((status >= 500 && status !== 501) || /^(unavailable|service_unavailable|deadline_exceeded|internal|api_error)$/.test(name)) {
    return no('BUSY', 'Geminiが混み合っています。少し待って、もう一度お試しください。');
  }
  return no('NOT_TAKEN', `Geminiが受け付けませんでした（${status || name || '原因不明'}）。${said.slice(0, 200)}`);
}

/** 要約テキストを少しずつ返す。体感速度はこれで決まる。signal で中止できる。返事が来ないときは、上限（net.js）で打ち切る。 */
export async function* streamSummary({ apiKey, model, videoId, signal, fps }) {
  checkKey(apiKey);
  const res = await fetchWithin(
    `${BASE}/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`,
    // キーは URL に入れない（URL は、通信の記録や開発者画面に残りやすい）
    { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey }, body: JSON.stringify(buildBody(videoId, { fps })), signal },
    LIMITS
  );

  if (!res.ok) throw refusal(res.status, faultOf(await res.text().catch(() => '')), model);

  const decoder = new TextDecoder();
  let buffer = '';
  // 正常に終わった応答は終了理由（断られたときは、断った理由）を付けてくる。無いまま終わったら途中で切れている
  let sawFinish = false;

  for await (const value of res.chunks()) {
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop() ?? ''; // 行の途中は次へ持ち越す
    for (const line of lines) for (const ev of parseLine(line)) {
      if (ev.finish || ev.refused) sawFinish = true;
      yield ev;
    }
  }

  // ストリームが改行で終わらないことがある。ここで流し込まないと要約の末尾が消える。
  buffer += decoder.decode();
  for (const line of buffer.split('\n')) for (const ev of parseLine(line)) {
    if (ev.finish || ev.refused) sawFinish = true;
    yield ev;
  }
  if (!sawFinish) yield { cut: true, warning: '応答が途中で切れた可能性があります' };
}

/* ------------------------------------------------------------ 付随情報 */

/**
 * タイトルとチャンネル名を oEmbed から取る。キー不要で CORS も通る。
 * 取れなくても要約自体は videoId だけで成立するので、失敗は無視してよい。
 */
export async function fetchOEmbed(videoId) {
  try {
    const res = await fetchWithin(
      `https://www.youtube.com/oembed?url=${encodeURIComponent(`https://www.youtube.com/watch?v=${videoId}`)}&format=json`,
      {},
      { first: LIMITS.info }
    );
    if (!res.ok) return null;
    const j = await res.json();
    return { title: j.title || '', channel: j.author_name || '' };
  } catch {
    return null;
  }
}
