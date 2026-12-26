/*
 * YouTube の動画の番号（11 文字）の見分け方。
 * スマホ（web/videoId.js）にも同じものを置く。直すのは拡張機能のほうで、node tools/sync-shared.mjs で写す。
 */

/** 動画の番号の形か。外から来たものは、使う前にこれで確かめる */
export const isVideoId = (v) => typeof v === 'string' && /^[\w-]{11}$/.test(v);

/**
 * 貼ったもの・共有されたもの（番号そのもの・動画の住所・「題名と住所」）から、動画の番号を取り出す。無ければ null。
 * 共有シートから渡ってくる文字列は形式が一定しない（YouTube アプリは「題名の次の行に住所」を寄越すこともある）ので、
 * 文字列の全体から探す
 */
export function videoIdFrom(text) {
  const s = String(text || '').trim();
  // 11 文字の英単語（programming など）は、番号とみなさない。本物の番号がたまたまこの形になるのは、1 万に 1 つ
  if (isVideoId(s)) return /^([A-Za-z][a-z]{10}|[A-Z]{11})$/.test(s) ? null : s;
  // watch?v=・短縮・ショート・ライブ・埋め込み
  return /(?:[?&]v=|youtu\.be\/|\/(?:shorts|live|embed)\/)([\w-]{11})(?![\w-])/.exec(s)?.[1] || null;
}
