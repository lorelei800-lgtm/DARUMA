/*
 * アプリシェルだけをキャッシュする service worker。
 *
 * 要約データはキャッシュしない（IndexedDB 側で持っている）。
 * Google の認証ライブラリと Drive API は絶対にキャッシュしないこと。
 * 古いトークン処理や応答を握ってしまうと、原因の分かりにくい不具合になる。
 */

// アプリ本体（下の SHELL）を変えたら、版番号を上げて、中身の印を付け直すこと。印は tests/web-sw.test.mjs が教える。
// 上げないかぎり、利用者の手元のファイルは入れ替わらない（1つずつ入れ替えると、新旧が混ざるため）。
const CACHE = 'daruma-shell-v28';
const MARK = 'a8e1e857';
const SHELL = [
  './',
  './index.html',
  './boot.js',
  './app.js',
  './state.js',
  './dom.js',
  './local.js',
  './send.js',
  './google.js',
  './drive.js',
  './pull.js',
  './data.js',
  './list.js',
  './unread.js',
  './detail.js',
  './layout.js',
  './run.js',
  './job.js',
  './requests.js',
  './incoming.js',
  './notes.js',
  './settings.js',
  './auth.js',
  './net.js',
  './outbox.js',
  './summarize.js',
  './reliability.js',
  './tidy.js',
  './summary.js',
  './videoId.js',
  './format.js',
  './markdown.js',
  './display.js',
  './styles.css',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-180.png',
];

// manifest.webmanifest は絶対にキャッシュしないこと。
// ここに入れると、ブラウザがインストール時に読む manifest が古いまま固定され、
// share_target を足しても共有先に出ない、といった「更新したのに反映されない」
// 不具合になる。実際にそれで詰まった。

/** 中身の印。改行の違い（手元は CRLF、配るときは LF）は数えない */
async function markOf(texts) {
  const all = new TextEncoder().encode(texts.map((t) => t.replace(/\r\n/g, '\n')).join('\n'));
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', all));
  return [...hash.slice(0, 4)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/*
 * 新しい版は、全部取れて、中身の印が合ったときだけ入れる。
 * 配る側（GitHub Pages）の都合で、しばらく古いファイルが混ざって届くことがある。
 * 合わなければ今の版を使い続け、次に開いたときにもう一度取る。
 *
 * 取り直すときは、ブラウザの HTTP キャッシュ（GitHub Pages は 10 分）を通さない。
 * 通すと、更新の直前に開いていた古いファイルが、新しい版に入ってしまう。
 */
async function install() {
  const got = await Promise.all(SHELL.map(fresh));
  const texts = got.map((g, i) => (SHELL[i].endsWith('.png') ? '' : new TextDecoder().decode(g.body)));
  if ((await markOf(texts)) !== MARK) throw new Error('この版の中身が、まだ全部そろっていません');
  const c = await caches.open(CACHE);
  await Promise.all(SHELL.map((u, i) => c.put(u, new Response(got[i].body, { headers: { 'Content-Type': got[i].type } }))));
  return self.skipWaiting();
}

/** 1つ取る。本文まで読み切ること（読まずに置いておくと、通信の口がふさがって、次のファイルが始まらない） */
async function fresh(u) {
  const res = await fetch(new Request(u, { cache: 'reload' }));
  if (!res.ok) throw new Error(`${u} を取れませんでした（${res.status}）`);
  return { type: res.headers.get('Content-Type') || '', body: await res.arrayBuffer() };
}
self.addEventListener('install', (e) => e.waitUntil(install()));

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches
      .keys()
      // 同じ住所にある、ほかのアプリの分には触らない
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith('daruma-shell-') && k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);

  // 自分のオリジン以外（Google 認証・Drive API・サムネイル）は素通し。
  if (url.origin !== self.location.origin) return;
  if (e.request.method !== 'GET') return;

  // manifest はブラウザがインストール判断に使う。常に取りに行かせる。
  // 一度でも古いものを返すと、インストール済みアプリがその内容で固定される。
  if (url.pathname.endsWith('.webmanifest')) return;

  // 共有シートから起動されると "./?text=..." のように付いてくる。
  // クエリまで一致を求めるとキャッシュに当たらず、オフラインで真っ白になる。
  const opts = e.request.mode === 'navigate' ? { ignoreSearch: true } : undefined;

  // この版のキャッシュだけを見る（入れ替わりの間、前の版の分も残っている）。
  // ここでは入れ直さない。新しくするのは、版を上げたときに、全部まとめて
  e.respondWith(
    caches.open(CACHE).then(async (c) => (await c.match(e.request, opts)) || fetch(e.request).catch(() => c.match('./index.html')))
  );
});
