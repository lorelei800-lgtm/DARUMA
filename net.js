/*
 * 通信には必ず上限を付ける。
 *
 * fetch には時間切れが無い。相手が黙ると「読み込んでいます…」のまま終わらず、次も頼めない。
 * 上限は「何も届かない時間」で決める。全体の長さでは切らない
 * （大きいファイルは、遅い回線では何分もかかる。届き続けているなら待つ）。
 *
 * fetch を直に呼ばず、必ずここを通すこと（スマホの sw.js を除く。試験が見張っている）。
 * AbortSignal.timeout・AbortSignal.any は、古い Safari に無いので使わない。
 *
 * extension/src/lib/net.js と web/net.js は同じもの。直したら、もう片方にも写すこと（試験が見張っている）。
 */

/** 何も届かないまま待つ長さ（ミリ秒） */
export const LIMITS = {
  first: 300_000, // Gemini の最初の1文字まで。動画をそのまま読ませるので長い
  idle: 90_000, // Gemini が書き始めてから、次の続きまで
  drive: 30_000,
  auth: 15_000,
  info: 15_000, // 動画の題名・チャンネルの新着・モデルの一覧など、すぐ返るはずのもの
  wake: 30_000, // 画面を消していた後に、続きが届くのを待つ長さ
};
const ASLEEP_MS = 5000; // 予定よりこれだけ遅れて動いたら、その間は眠っていた

/** code: TIMEOUT（黙ったまま）・OFFLINE（つながらない）・CUT（途中で切れた）・BUSY（相手が混み合っている） */
export function netError(code, message) {
  const e = new Error(message);
  e.code = code;
  return e;
}

/** 待っていれば直るもの（あとで送り直せばよいか） */
export const isNetError = (e) => ['TIMEOUT', 'OFFLINE', 'CUT', 'BUSY'].includes(e?.code);

const howLong = (ms) => (ms >= 120_000 ? `${Math.round(ms / 60_000)}分` : `${Math.round(ms / 1000)}秒`);

/**
 * 上限つきの fetch。
 *   first … 返事の最初の一片が届くまで   idle … その後、次の一片が届くまで
 * 返すのは fetch の Response ではなく、同じ名前の口だけを持つもの（ok・status・text・json・chunks）。
 * 本文を読んでいる間も上限が効くように、本文はここで読む。
 */
export async function fetchWithin(url, init = {}, { first, idle = first } = {}) {
  const ac = new AbortController();
  const outer = init.signal;
  const stop = () => ac.abort();
  let timer = 0;
  let over = 0; // 上限を超えて打ち切ったとき、その長さ
  const wait = (ms) => {
    clearTimeout(timer);
    const due = Date.now() + ms;
    timer = setTimeout(() => {
      // 画面を消していた間は、時計だけが進んでいる。起きてすぐに切らず、届いていないかをもう少し見る
      if (Date.now() - due > ASLEEP_MS) return wait(Math.min(ms, LIMITS.wake));
      over = ms;
      ac.abort();
    }, ms);
  };
  const end = () => {
    clearTimeout(timer);
    outer?.removeEventListener('abort', stop);
  };
  const reason = (e, code, message) => {
    end();
    if (over) return netError('TIMEOUT', `${howLong(over)}待っても返事がないので、打ち切りました`);
    return e instanceof TypeError ? netError(code, message) : e; // 中止（AbortError）は、そのまま
  };

  if (outer?.aborted) throw new DOMException('Aborted', 'AbortError');
  outer?.addEventListener('abort', stop, { once: true });
  wait(first);
  let res;
  try {
    res = await fetch(url, { ...init, signal: ac.signal });
  } catch (e) {
    throw reason(e, 'OFFLINE', 'つながりませんでした。通信の状態を確かめてください');
  }

  async function* chunks() {
    if (!res.body) return end();
    const reader = res.body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        clearTimeout(timer);
        if (done) return;
        yield value;
        wait(idle);
      }
    } catch (e) {
      throw reason(e, 'CUT', '途中で通信が切れました');
    } finally {
      end();
      reader.cancel().catch(() => {}); // 読むのを途中でやめたら、通信も切る
    }
  }
  async function text() {
    const decoder = new TextDecoder();
    let s = '';
    for await (const c of chunks()) s += decoder.decode(c, { stream: true });
    return s + decoder.decode();
  }
  return { ok: res.ok, status: res.status, headers: res.headers, chunks, text, json: async () => JSON.parse(await text()) };
}
