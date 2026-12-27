/*
 * どこからも使うもの。手元のデータと、いま見ているもの（S）、端末に置く設定（LS）。
 */

/** いくつもの部分から書き換えるもの。import した変数には書けないので、S.名前 で読み書きする */
export const S = {
  /** 一覧に出すもの（下の3つをまとめた結果。data.js の recomputeItems） */
  items: [],
  // Drive から取り込んだ分と、この端末で要約した分は別々に持つ。
  // 混ぜて1つにすると、Drive を取り込み直したときに端末側の要約が消える。
  driveItems: [],
  mobileItems: [],
  // クラウドが作った要約（daruma-cloud.json）。PC が取り込んで要約ファイルに載るまでは、こちらから出す
  cloudItems: [],
  cloudStatus: null,
  /** PC が要約ファイルを書いた時刻 */
  generatedAt: 0,
  /** PC から届いたノート（daruma-notes.json） */
  notesData: [],
  // この端末で作ったノート。PC が取り込んで daruma-notes.json に載るまでは、こちらで持つ
  mobileNotes: [],
  // PC に頼んだ動画（v0.20.0〜）。daruma-mobile.json の requests に載せて Drive に上げる
  mobileRequests: [],
  // PC が daruma-index.json に書く、頼みごとの状態（できた・できなかった）
  pcRequestStatus: {},
  // この端末で消した要約 [{ videoId, at }]。PC に伝えるまで持つ（daruma-mobile.json の deletes）
  mobileDeletes: [],
  // PC で消した要約 { 動画ID: 消した時刻 }（daruma-index.json の deleted）
  pcDeleted: {},

  /** 開いている要約と、その層（要約か深掘りか） */
  selectedId: null,
  detailTier: 'quick',
  // 「いま詳細を全画面で開いているか」。selectedId とは別に持つ必要がある。
  // 1画面のときに戻るで一覧へ帰っても選択は残しておきたいが、
  // その状態で折りたたみ直したときに詳細を開き直してはいけないため。
  detailOpen: false,

  // 起動のときの読み込みが済んだか。済む前に変えると、読んだ分で上書きされる
  started: false,
};
/** 起動のときの読み込みが済むのを待つ */
export let markStarted;
export const startUp = new Promise((r) => (markStarted = r));

// PC の要約と同じモデル。ほぼ考えずに書き始めるので、長い動画でも待つ時間が短く、利用料も安い
const DEFAULT_MODEL = 'gemini-3.5-flash-lite';
// v27 までの既定。考えてから書くので、長い動画では何分も黙る。設定の「保存」を押すと既定の名前がそのまま入るので、
// これが入っている端末は、1回だけ今の既定に替える（その後に設定で選んだものは、そのまま使う）
const OLD_DEFAULT = 'gemini-3.6-flash';
if (!localStorage.getItem('daruma.modelMoved')) {
  if (localStorage.getItem('daruma.model') === OLD_DEFAULT) localStorage.setItem('daruma.model', DEFAULT_MODEL);
  localStorage.setItem('daruma.modelMoved', '1');
}

/** 端末に置く設定（localStorage） */
export const LS = {
  get clientId() {
    return localStorage.getItem('daruma.clientId') || '';
  },
  set clientId(v) {
    localStorage.setItem('daruma.clientId', v);
  },
  // クライアント シークレットも、この端末から Google のトークンの窓口にだけ送る。
  // 入れておくと「更新トークン」を使えて、開くたびの認証が要らなくなる（auth.js）
  get clientSecret() {
    return localStorage.getItem('daruma.clientSecret') || '';
  },
  set clientSecret(v) {
    if (v) localStorage.setItem('daruma.clientSecret', v);
    else localStorage.removeItem('daruma.clientSecret');
  },
  // Gemini のキーはこの端末から出さない。送り先は Gemini API だけ。
  get apiKey() {
    return localStorage.getItem('daruma.apiKey') || '';
  },
  set apiKey(v) {
    localStorage.setItem('daruma.apiKey', v);
  },
  get model() {
    return localStorage.getItem('daruma.model') || DEFAULT_MODEL;
  },
  set model(v) {
    localStorage.setItem('daruma.model', v || DEFAULT_MODEL);
  },
  // 動画を何コマ読むか（summarize.js の VIDEO_FPS）。既定は少なめ（利用料を抑える）
  get videoDetail() {
    const v = localStorage.getItem('daruma.videoDetail');
    return v === 'normal' ? 'normal' : 'low';
  },
  set videoDetail(v) {
    localStorage.setItem('daruma.videoDetail', v === 'normal' ? 'normal' : 'low');
  },
  // 共有・URL から来たとき: ask（毎回選ぶ）・pc（PC に頼む）・phone（スマホで要約）
  get shareMode() {
    const v = localStorage.getItem('daruma.shareMode');
    return ['pc', 'phone'].includes(v) ? v : 'ask';
  },
  set shareMode(v) {
    localStorage.setItem('daruma.shareMode', ['pc', 'phone'].includes(v) ? v : 'ask');
  },
};
