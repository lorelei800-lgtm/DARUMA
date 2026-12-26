/*
 * 要約の Markdown を、画面の部品にする。innerHTML は使わない（要約の本文は LLM が書いたものなので、そのまま HTML にしない）。
 *
 * スマホ（web/markdown.js）にも同じものを置く。直すのは拡張機能のほうで、node tools/sync-shared.mjs で写す。
 * 書き出す 1 枚（lib/exporter.js）にも、関数の中身をそのまま書き写す。
 */
import { splitTimestampGroups } from './summary.js';
import { toSeconds } from './format.js';

/** @param timeOf (時刻の文字, 秒) → 時刻の所に置く部品（パネルはボタン、スマホは YouTube へのリンク） */
export function renderMarkdown(md, timeOf) {
  const root = document.createElement('div');
  root.className = 'md';
  let list = null;
  const add = (tag, text, to = root) => appendInline(to.appendChild(document.createElement(tag)), text, timeOf);
  for (const raw of String(md || '').split('\n')) {
    const line = raw.trimEnd();
    const item = /^\s*[-*・]\s+(.*)$/.exec(line);
    if (item) {
      list ||= root.appendChild(document.createElement('ul'));
      add('li', item[1], list);
      continue;
    }
    list = null;
    if (!line.trim()) continue;
    const head = /^(#{1,6})\s+(.*)$/.exec(line);
    if (head) add(head[1].length <= 2 ? 'h2' : 'h3', head[2]);
    else add('p', line);
  }
  return root;
}

/** **太字** を切り出し、残りで時刻を処理する（以前は太字を解釈せず、要約の約 5% で記号のまま出ていた） */
export function appendInline(parent, text, timeOf) {
  text.split(/\*\*([^*\n]+?)\*\*/).forEach((part, i) => {
    if (part) appendTimes(i % 2 ? parent.appendChild(document.createElement('strong')) : parent, part, timeOf);
  });
}

export function appendTimes(parent, text, timeOf) {
  // 奇数番目が時刻。1 つのかっこに並んだ時刻（[0:22, 5:17]）は、先に 1 つずつに分けておく
  splitTimestampGroups(text).split(/\[(\d{1,2}:\d{2}(?::\d{2})?)\]/).forEach((part, i) => {
    if (part) parent.append(i % 2 ? timeOf(part, toSeconds(part)) : part);
  });
}
