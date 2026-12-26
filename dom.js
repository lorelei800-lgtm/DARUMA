/*
 * 画面の部品。
 */

/** id で探す */
export const $ = (id) => document.getElementById(id);

export const el = (tag, cls, text) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
};

/**
 * 状態表示。
 * 文中に URL があればリンクにする。対処先の URL を出しても
 * タップできなければ意味がないため。
 */
export function setStatus(node, text, isErr = false) {
  node.replaceChildren();
  node.classList.toggle('err', !!isErr);
  if (!text) return;

  const m = String(text).match(/https?:\/\/\S+/);
  if (!m) {
    node.textContent = text;
    return;
  }
  const url = m[0];
  const at = text.indexOf(url);
  node.appendChild(document.createTextNode(text.slice(0, at)));
  const a = document.createElement('a');
  a.href = url;
  a.target = '_blank';
  a.rel = 'noopener';
  a.textContent = url;
  node.appendChild(a);
  node.appendChild(document.createTextNode(text.slice(at + url.length)));
}

/** しばらくしたら上の知らせを消す。その間に別の知らせが出ていたら、消さない */
export function fadeStatus(ms) {
  const shown = $('status').textContent;
  setTimeout(() => {
    if ($('status').textContent === shown) setStatus($('status'), '');
  }, ms);
}

// アプリが入っていれば、YouTubeのアプリが、その時刻から開く
export const timeLink = (videoId) => (time, sec) => {
  const a = el('a', 'ts', time);
  a.href = `https://www.youtube.com/watch?v=${videoId}&t=${sec}s`;
  a.target = '_blank';
  a.rel = 'noopener';
  return a;
};

/** 読んだ量（トークン）を、短く */
export const fmtTokens = (n) => (n >= 10000 ? `${(n / 10000).toFixed(1)} 万` : String(n));
