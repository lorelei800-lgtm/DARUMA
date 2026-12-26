/*
 * 要約 Markdown から表示用の断片を取り出すヘルパー。
 *
 * service worker（保存時に headline を作る）と store.js（保存済みレコードに
 * headline が無かったときに作り直す）の両方から使うので、ここに置いている。
 * スマホ（web/summary.js）にも同じものを置く。直すのは拡張機能のほうで、node tools/sync-shared.mjs で写す。
 */

/*
 * 1 つのかっこに時刻が並んだもの（[0:22, 5:17]・[2:10-3:40]）を、1 つずつのかっこに分ける
 * （[0:22] [5:17]・[2:10]–[3:40]）。モデルはこう書くことがあり、そのままでは時刻のボタンにならなかった。
 * 描画する前（サイドパネル・アーカイブ・書き出し・スマホ）に通す。
 */
export const TS_ONE = '\\d{1,2}:\\d{2}(?::\\d{2})?';
const TS_SEP = '(?:[,、，;；/／]|[-–—~〜～])';
export const TS_GROUP = new RegExp(`\\[(${TS_ONE}(?:\\s*${TS_SEP}\\s*${TS_ONE})+)\\]`, 'g');
// 見出し（一覧に出す冒頭の 3 行）から時刻を落とすときの形。1 つでも、並んでいても
// 前の空白ごと落とす（「…OS [0:22]。」が「…OS 。」にならないように）
const TS_ANY = new RegExp(`\\s*\\[${TS_ONE}(?:\\s*${TS_SEP}\\s*${TS_ONE})*\\]`, 'g');

/** 保存済みの見出しから時刻を落とす。前の版で作った見出しには [0:22, 5:17] が残っていることがある。 */
export function stripTimestamps(s) {
  if (!s) return s;
  return String(s)
    .split('\n')
    .map((l) => l.replace(TS_ANY, ''))
    .join('\n');
}

export function splitTimestampGroups(text) {
  return String(text ?? '').replace(TS_GROUP, (_, inner) =>
    inner
      .replace(/\s*[-–—~〜～]\s*/g, '–')
      .replace(/\s*[,、，;；/／]\s*/g, ' ')
      .replace(new RegExp(TS_ONE, 'g'), (t) => `[${t}]`)
  );
}

// 3行サマリの箇条書きを先頭から拾う。表示行数はカード側の CSS で絞るので、
// ここでは常に 3 行分を返す。
export function firstBullet(md, max = 3) {
  if (!md) return null;
  const bullets = md
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => /^[-*・]\s+/.test(l))
    .map((l) => l.replace(/^[-*・]\s+/, '').replace(TS_ANY, ''))
    .filter(Boolean);
  if (!bullets.length) return null;
  return bullets.slice(0, max).join('\n').slice(0, 400);
}
