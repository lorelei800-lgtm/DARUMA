/*
 * DARUMA PWA — 要約を読み、スマホからも要約する。
 *
 * データの流れは2本ある:
 *   1. 読む: 拡張機能（PC） → Drive デスクトップ版の同期フォルダ → Drive クラウド
 *        → この PWA が Drive API で daruma-archive.json を読む → 端末にキャッシュ
 *   2. 作る: YouTube アプリの共有 → この PWA → Gemini に動画URLを直接渡す
 *        → 結果は端末内（IndexedDB）に置き、daruma-mobile.json として Drive にも上げる（PC が取り込む）
 *
 * サーバーは持たない。このページは静的ファイルで、Drive も Gemini も
 * ブラウザから直接叩く（どこかのサーバーを経由しない）。
 *
 * 同じファイルを PC と両方から書くと衝突するので、1つのファイルの書き手は片方だけにしてある。
 * この端末で変えたものは、まず端末に書き、送信待ち（outbox.js）に入れてから Drive に送る。
 * 通信は必ず net.js の fetchWithin を通す（返事が来ないまま止まらないように）。
 */

import { createAuth } from './auth.js';
import { fetchWithin, isNetError, netError, LIMITS } from './net.js';
import { createOutbox } from './outbox.js';
import { parseVideoId, streamSummary, isKeyText, fetchOEmbed, firstBullet, VIDEO_FPS, splitTimestampGroups, stripTimestamps } from './summarize.js';
import { tidySummary } from './tidy.js';
import { assessSummary, gradeLabel, reasonTexts } from './reliability.js';
import { installDisplay, mountDisplayControls, currentZoom, preloadFonts } from './display.js';

// 表示（文字の大きさ・行間・背景）。boot.js が先に当ててあるので、ここでは検査し直して合わせるだけ
installDisplay();

// PC の拡張機能（v0.13〜）は、要約を「要約した月」ごとのファイルに分けて書く。
//   daruma-index.json    目次（全件数と、月ごとのファイル名・件数）
//   daruma-YYYY-MM.json  その月の要約
// 1件増えても変わるのはその月のファイルだけなので、こちらも変わった月だけ落とせばよい。
// 目次が無いとき（PC が v0.12 まで）は、全件入りの daruma-archive.json を読む。
const INDEX_FILE = 'daruma-index.json';
const MONTH_FILE = /^daruma-\d{4}-\d{2}\.json$/;
const DATA_FILE = 'daruma-archive.json';
const NOTES_FILE = 'daruma-notes.json';
// スマホで作った要約はこの別ファイルに書く。PC が書く daruma-archive.json を
// 両側から書くと衝突するので、書き手を1つに保ったまま合流させる。
const MOBILE_FILE = 'daruma-mobile.json';
// クラウド（Google Apps Script、cloud/daruma-cloud.gs）が、PC が閉じている間に要約して書くファイル。読むだけ
const CLOUD_FILE = 'daruma-cloud.json';
// drive.file は「このアプリが作ったファイル」だけを扱える権限。
// Drive 全体への書き込み権限は要らない。
const SCOPE = [
  'https://www.googleapis.com/auth/drive.readonly',
  'https://www.googleapis.com/auth/drive.file',
].join(' ');
const DEFAULT_MODEL = 'gemini-3.6-flash';
// Google の許可が戻ってくる先（このページ自身）。Google Cloud の「承認済みのリダイレクト URI」に登録する
const REDIRECT_URI = location.origin + location.pathname;

const $ = (id) => document.getElementById(id);

let items = [];
// Drive から取り込んだ分と、この端末で要約した分は別々に持つ。
// 混ぜて1つにすると、Drive を取り込み直したときに端末側の要約が消える。
let driveItems = [];
let mobileItems = [];
// クラウドが作った要約（daruma-cloud.json）。PC が取り込んで要約ファイルに載るまでは、こちらから出す
let cloudItems = [];
let cloudStatus = null;
let term = '';
let generatedAt = 0;
let notesData = [];
let noteTerm = '';
// PC に頼んだ動画（v0.20.0〜）。daruma-mobile.json の requests に載せて Drive に上げる
let mobileRequests = [];
// PC が daruma-index.json に書く、頼みごとの状態（できた・できなかった）
let pcRequestStatus = {};
// この端末で作ったノート。PC が取り込んで daruma-notes.json に載るまでは、こちらで持つ
let mobileNotes = [];
// この端末で消した要約 [{ videoId, at }]。PC に伝えるまで持つ（daruma-mobile.json の deletes）
let mobileDeletes = [];
// PC で消した要約 { 動画ID: 消した時刻 }（daruma-index.json の deleted）
let pcDeleted = {};
const DELETE_KEEP_MS = 30 * 24 * 60 * 60 * 1000;
let tokenClient = null;

/* ------------------------------------------------------------ 保存領域 */

const LS = {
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

const auth = createAuth({
  getClientId: () => LS.clientId,
  getClientSecret: () => LS.clientSecret,
  scope: SCOPE,
});

// 要約データは数MBになりうるので localStorage ではなく IndexedDB に置く。
const idb = {
  db: null,
  async open() {
    if (this.db) return this.db;
    const opened = (...version) =>
      new Promise((resolve, reject) => {
        const r = indexedDB.open('daruma-pwa', ...version);
        r.onupgradeneeded = () => r.result.createObjectStore('kv');
        r.onsuccess = () => resolve(r.result);
        r.onerror = () => reject(r.error);
      });
    // 新しい版の画面が、形を変えた後（この画面だけが古い）。いまの形のまま使う
    const db = await opened(1).catch((e) => (e?.name === 'VersionError' ? opened() : Promise.reject(e)));
    db.onclose = () => (this.db = null); // 端末の都合で切れることがある。次に使うときに開き直す
    // 新しい版の画面が形を変えようとしたら、閉じて道を空ける（閉じないと、向こうがいつまでも始まらない）
    db.onversionchange = () => {
      db.close();
      this.db = null;
    };
    return (this.db = db);
  },
  /** いくつかをまとめて読む。1つでも読めなければ失敗にする（「無い」と「読めなかった」を取り違えないため） */
  async getAll(keys) {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('kv', 'readonly');
      const got = keys.map((k) => [k, tx.objectStore('kv').get(k)]);
      tx.oncomplete = () => resolve(Object.fromEntries(got.map(([k, g]) => [k, g.result])));
      tx.onabort = () => reject(tx.error);
    });
  },
  /** いくつかをまとめて書く。全部書けるか、1つも書かないか */
  async setAll(values) {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('kv', 'readwrite');
      for (const [k, v] of Object.entries(values)) tx.objectStore('kv').put(v, k);
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error);
    });
  },
  async get(key) {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const t = db.transaction('kv', 'readonly').objectStore('kv').get(key);
      t.onsuccess = () => resolve(t.result);
      t.onerror = () => reject(t.error);
    });
  },
  async set(key, value) {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('kv', 'readwrite');
      tx.objectStore('kv').put(value, key);
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error);
    });
  },
};

/* ------------------------------------------- 端末の記録と、送信待ち */

/*
 * この端末にしか無いもの（要約・PC への頼みごと・ノート・消した要約の控え）は、
 * 起動のときにまとめて読み、変えたら saveLocal で書き、sendChanges で Drive に送る。
 *
 * 起動のときに読めなかったら、その回は何も書かず、送りもしない。読めなかっただけなのに
 * 「1件も無い」とみなして書くと、端末の分も Drive の分も消してしまう。
 */
const LOCAL_KEYS = ['mobile', 'requests', 'mobileNotes', 'deletes', 'outbox', 'readState'];
const WHEN_ONLINE = '電波が戻ったら送ります';
const LOCAL_BROKEN = '端末の記録を読めませんでした。アプリを開き直してください。読めるまで、この端末での変更は受け付けません';
let localOk = false; // 起動のときに読めたか
let notSentWhy = ''; // 送信待ちを送れなかったわけ（送れたら空）
const outbox = createOutbox({ upload: (how) => uploadMobile(how), save: () => idb.set('outbox', outbox.record()).catch(() => {}) });

async function readLocal() {
  for (let i = 0; i < 2; i++) {
    try {
      const got = await idb.getAll(LOCAL_KEYS);
      localOk = true;
      return got;
    } catch {
      idb.db = null; // 開き直して、もう1回だけ試す
    }
  }
  return {};
}

/** この端末での変更を受け付けられるか。だめなら、わけを画面に出す */
function canChange() {
  if (!localOk) setStatus($('status'), LOCAL_BROKEN, true);
  return localOk;
}

/**
 * 端末の記録を書く。書けなければ、わけを画面に出して false。
 * tell: PC にも伝えるもの。送信待ちの番号を、同じ取引で進める（片方だけ残ると送り忘れる）。
 */
async function saveLocal(values, { tell = true } = {}) {
  if (!localOk) return false;
  if (tell) {
    const n = outbox.change();
    // それぞれが送れたかを画面に出すため、どの変更で入ったかを付けておく
    for (const x of [...mobileRequests, ...mobileNotes]) x.rev ??= n;
  }
  try {
    await idb.setAll({ ...values, outbox: outbox.record() });
    return true;
  } catch (e) {
    setStatus($('status'), `端末に保存できませんでした。空き容量を確かめてください（${e?.name || '原因不明'}）`, true);
    return false;
  }
}

/**
 * 送信待ちを Drive に送る。返り値は { sent } か { sent: false, why, later }。
 * 送れなくても待ちに残っていて、電波が戻ったとき・開いたとき・取り込むときと、画面を見ている間は1分おきに送り直す。
 *   later: 待っていれば送れる（電波・混み合い）   それ以外は、利用者が直す必要がある（連携が切れた等）
 */
async function sendChanges(how) {
  if (!LS.clientId) return { sent: false, why: '', later: true }; // 送る先が無い（連携していない）
  const turn = outbox.flush(how);
  renderRequests();
  try {
    await turn;
    notSentWhy = '';
    return { sent: true };
  } catch (e) {
    const later = !navigator.onLine || isNetError(e);
    notSentWhy = !navigator.onLine ? WHEN_ONLINE : later ? '1分おきに送り直します' : e.message;
    watchDrive();
    return { sent: false, why: notSentWhy, later };
  } finally {
    renderRequests();
    if (!$('notesView').hidden) renderNotes();
  }
}

/* ------------------------------------------------------------ 共通 */

const el = (tag, cls, text) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
};

const fmtDur = (s) => {
  if (!s) return '';
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const x = s % 60;
  const p = (n) => String(n).padStart(2, '0');
  return h ? `${h}:${p(m)}:${p(x)}` : `${m}:${p(x)}`;
};

const fmtDate = (ms) => {
  if (!ms) return '';
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
};

// 日本語だと「ドンキ」で「ドン・キホーテ」を探せないと使いにくい。
// 中黒・空白・句読点を落とし、全角半角と大小文字を揃えてから比較する。
const norm = (s) =>
  String(s || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s・･、。,.\-‐−–—_]/g, '');

/**
 * 状態表示。
 * 文中に URL があればリンクにする。対処先の URL を出しても
 * タップできなければ意味がないため。
 */
function setStatus(node, text, isErr = false) {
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
function fadeStatus(ms) {
  const shown = $('status').textContent;
  setTimeout(() => {
    if ($('status').textContent === shown) setStatus($('status'), '');
  }, ms);
}

/* ------------------------------------------------------- markdown */

const TS_RE = /\[(\d{1,2}:\d{2}(?::\d{2})?)\]/g;
const tsToSeconds = (ts) => {
  const p = ts.split(':').map(Number);
  return p.length === 3 ? p[0] * 3600 + p[1] * 60 + p[2] : p[0] * 60 + p[1];
};

// **太字** を切り出し、残りでタイムスタンプを処理する（以前は記号のまま出ていた）。
function appendInline(parent, text, videoId) {
  text.split(/\*\*([^*\n]+?)\*\*/).forEach((part, i) => {
    if (!part) return;
    appendTimestamps(i % 2 ? parent.appendChild(document.createElement('strong')) : parent, part, videoId);
  });
}

function appendTimestamps(parent, text, videoId) {
  text = splitTimestampGroups(text); // [0:22, 5:17] → [0:22] [5:17]
  let last = 0;
  text.replace(TS_RE, (match, ts, idx) => {
    if (idx > last) parent.appendChild(document.createTextNode(text.slice(last, idx)));
    const a = el('a', 'ts', ts);
    // アプリが入っていれば YouTube アプリが該当時刻から開く
    a.href = `https://www.youtube.com/watch?v=${videoId}&t=${tsToSeconds(ts)}s`;
    a.target = '_blank';
    a.rel = 'noopener';
    parent.appendChild(a);
    last = idx + match.length;
    return match;
  });
  if (last < text.length) parent.appendChild(document.createTextNode(text.slice(last)));
}

function renderMarkdown(md, videoId) {
  const root = el('div', 'md');
  let list = null;
  for (const raw of (md || '').split('\n')) {
    const line = raw.trimEnd();
    if (/^\s*[-*・]\s+/.test(line)) {
      if (!list) {
        list = el('ul');
        root.appendChild(list);
      }
      const li = el('li');
      appendInline(li, line.replace(/^\s*[-*・]\s+/, ''), videoId);
      list.appendChild(li);
      continue;
    }
    list = null;
    if (!line.trim()) continue;
    const h = line.match(/^(#{1,6})\s+(.*)$/);
    if (h) {
      const node = el(h[1].length <= 2 ? 'h2' : 'h3');
      appendInline(node, h[2], videoId);
      root.appendChild(node);
      continue;
    }
    const p = el('p');
    appendInline(p, line, videoId);
    root.appendChild(p);
  }
  return root;
}

/* ------------------------------------------------------------ 一覧 */

/*
 * 期間で遡る（PC のアーカイブ画面と同じ考え方）。
 * 千件を超えると、1本のリストをスクロールして遡るのは現実的でない。
 * 日付は「要約した日」（createdAt）。updatedAt は質問するたびに進むので使わない。
 */
const summarizedAt = (r) => r.createdAt || r.updatedAt || 0;
const monthKey = (ms) => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
};
const monthLabel = (k) => `${k.slice(0, 4)}年${Number(k.slice(5))}月`;
let period = '';

function inPeriod(r) {
  if (!period) return true;
  const at = summarizedAt(r);
  if (period === '7d') return at >= Date.now() - 7 * 864e5;
  if (period === '30d') return at >= Date.now() - 30 * 864e5;
  return monthKey(at) === period;
}

function renderPeriod() {
  const sel = $('period');
  const counts = new Map();
  for (const r of items) {
    const k = monthKey(summarizedAt(r));
    counts.set(k, (counts.get(k) || 0) + 1);
  }
  const opt = (v, label) => {
    const o = document.createElement('option');
    o.value = v;
    o.textContent = label;
    return o;
  };
  // 選んでいた月が消えた（データを消した等）ときは「すべて」に戻す
  if (period && period.length === 7 && !counts.has(period)) period = '';
  sel.replaceChildren(
    opt('', 'すべての期間'),
    opt('7d', '直近7日'),
    opt('30d', '直近30日'),
    ...[...counts.keys()].sort().reverse().map((k) => opt(k, `${monthLabel(k)}（${counts.get(k)}）`))
  );
  sel.value = period;
}

$('period').addEventListener('change', (e) => {
  period = e.target.value;
  $('list').scrollTop = 0;
  renderList();
});

// 検索用に整えた文字列は、要約ごとに一度だけ作って覚えておく。
// 1文字打つたびに全要約（計 11MB）を整え直すと、スマホでは入力が引っかかる。
// 質問と回答も対象にする（「あの質問をした動画」を探せるように）。
const hayCache = new WeakMap();
function haystack(r) {
  let h = hayCache.get(r);
  if (h === undefined) {
    const chat = (r.chat || []).map((c) => `${c.q} ${c.a}`).join(' ');
    h = norm(`${r.title} ${r.channel} ${r.quick || ''} ${r.deep || ''} ${chat}`);
    hayCache.set(r, h);
  }
  return h;
}

// 最初の1文字で全部を整えると、数千件では入力が引っかかる。一覧が変わったら、手の空いたときに少しずつ作っておく
const whenIdle =
  globalThis.requestIdleCallback?.bind(globalThis) ||
  // Safari には無いので、50 ミリ秒おきに 10 ミリ秒ずつ働く
  ((f) =>
    setTimeout(() => {
      const end = performance.now() + 10;
      f({ timeRemaining: () => end - performance.now() });
    }, 50));
let warmTurn = 0;
function warmSearch() {
  const turn = ++warmTurn;
  let i = 0;
  whenIdle(function step(d) {
    if (turn !== warmTurn) return; // 一覧がまた変わった。新しい方に任せる
    while (i < items.length && d.timeRemaining() > 2) haystack(items[i++]);
    if (i < items.length) whenIdle(step);
  });
}

function filtered() {
  const t = norm(term);
  return items.filter((r) => {
    if (unreadOnly && !isUnread(r)) return false;
    if (!inPeriod(r)) return false;
    if (!t) return true;
    return haystack(r).includes(t);
  });
}

// スマホで千件を一度に描くと開くたびに重い。見える分から順に足していく。
const CHUNK = 80;

function renderList() {
  const box = $('list');
  box.replaceChildren();
  box.onscroll = null;
  const rows = filtered();

  if (!items.length) {
    box.appendChild(
      el(
        'div',
        'empty',
        'まだ要約がありません。上の 🔗 から YouTube の URL を貼るか、YouTube アプリの共有から DARUMA を選んでください。PC で作った要約を読むには、設定から Google と連携します。'
      )
    );
    return;
  }
  if (!rows.length) {
    box.appendChild(el('div', 'empty', '該当なし'));
    return;
  }

  const selIdx = selectedId ? rows.findIndex((r) => r.videoId === selectedId) : -1;
  let shown = 0;
  let lastMonth = null;
  const appendUpTo = (n) => {
    const end = Math.min(rows.length, n);
    const frag = document.createDocumentFragment();
    for (; shown < end; shown++) {
      const r = rows[shown];
      const m = monthKey(summarizedAt(r));
      if (m !== lastMonth) {
        lastMonth = m;
        frag.appendChild(el('div', 'month', monthLabel(m)));
      }
      frag.appendChild(buildRow(r));
    }
    box.appendChild(frag);
    if (shown >= rows.length) box.onscroll = null;
  };
  appendUpTo(Math.max(CHUNK, selIdx + 20));
  if (shown < rows.length) {
    box.onscroll = () => {
      if (box.scrollTop + box.clientHeight > box.scrollHeight - 1200) appendUpTo(shown + CHUNK);
    };
  }
}

function buildRow(r) {
    const row = el('div', 'row');
    const img = document.createElement('img');
    img.src = `https://i.ytimg.com/vi/${r.videoId}/mqdefault.jpg`;
    img.alt = '';
    img.loading = 'lazy';

    const body = el('div');
    body.appendChild(el('div', 't', r.title || r.videoId));
    const meta = el('div', 'm');
    const working = r.status === 'streaming' || r.status === 'starting';
    for (const bit of [
      r.channel,
      fmtDur(r.durationSec),
      working ? '要約中…' : fmtDate(summarizedAt(r)),
      r.error ? (r.quick ? '途中まで' : r.error === CANCELLED ? '中止' : '失敗') : null,
      r.deep ? '深掘り済' : null,
    ].filter(Boolean)) {
      meta.appendChild(el('span', null, bit));
    }
    // 信頼度が低いものだけ一覧にも出す（A は普通なので出さない）。途中で止まったものは、そもそも計れない
    if (!working && !r.error && (r.quick || r.deep)) {
      const rel = relOf(r);
      if (rel.grade !== 'A') meta.appendChild(el('span', `rel-${rel.grade}`, gradeLabel(rel)));
    }
    body.appendChild(meta);
    if (isUnread(r)) row.classList.add('unread');
    if (r.headline) body.appendChild(el('div', 'h', stripTimestamps(r.headline)));

    row.dataset.videoId = r.videoId;
    row.setAttribute('aria-selected', String(selectedId === r.videoId));
    row.append(img, body);
    row.addEventListener('click', () => openDetail(r));
    return row;
}

/* ------------------------------------------------------------ 詳細 */

let detailTier = 'quick';
let selectedId = null;
// 「いま詳細を全画面で開いているか」。selectedId とは別に持つ必要がある。
// 1画面のときに戻るで一覧へ帰っても選択は残しておきたいが、
// その状態で折りたたみ直したときに詳細を開き直してはいけないため。
let detailOpen = false;

/*
 * 画面が広いとき（Galaxy Z Fold を開いた状態やタブレット）は
 * 一覧と要約を横に並べる。閉じれば 1 画面に戻る。
 */
// styles.css の 2ペイン用メディアクエリと必ず同じ条件にすること。
// ずれると「CSS は横並びなのに JS が片方を隠す」状態になる。
const WIDE = matchMedia('(min-width: 560px) and (min-height: 560px)');
const isWide = () => WIDE.matches;

function markSelection() {
  for (const row of document.querySelectorAll('#list .row')) {
    row.setAttribute('aria-selected', String(row.dataset.videoId === selectedId));
  }
}

function renderDetailPlaceholder() {
  $('detailTitle').textContent = '';
  $('detail').replaceChildren(el('div', 'detail-placeholder', '左の一覧から選んでください'));
}

function openDetail(r) {
  markRead(r.videoId);
  selectedId = r.videoId;
  detailTier = r.deep ? 'deep' : 'quick';
  renderDetail(r);
  markSelection();
  $('settingsView').hidden = true;
  $('detailView').hidden = false;
  $('detail').scrollTop = 0;

  // 2ペインのときは一覧を残したまま右側だけ差し替える。
  // 戻る操作も要らないので履歴も積まない。
  if (isWide()) return;

  detailOpen = true;
  $('listView').hidden = true;
  pushDetailState();
}

/** 1画面のときだけ、戻るで一覧に帰れるように履歴を積む。 */
function pushDetailState() {
  if (history.state?.view !== 'detail') history.pushState({ view: 'detail' }, '');
}

/**
 * 折りたたみ・展開で画面の組み立て方が変わるので、その都度整える。
 * 特に「詳細を開いたまま折りたたむ」を取りこぼすと、
 * 一覧と詳細が縦に積み重なって表示されてしまう。
 */
function applyLayout() {
  if (isWide()) {
    $('listView').hidden = false;
    $('detailView').hidden = false;
    if (!selectedId) renderDetailPlaceholder();
    return;
  }
  if (detailOpen && selectedId) {
    $('listView').hidden = true;
    $('detailView').hidden = false;
    pushDetailState(); // 折りたたんだ直後でも戻るで一覧へ帰れるように
  } else {
    $('detailView').hidden = true;
    $('listView').hidden = false;
  }
}

/* ------------------------------------------------------ 仕切りの幅 */

/*
 * 2ペインの境目をドラッグして一覧の幅を変えられるようにする。
 * 指で操作する前提なので、当たり判定は CSS 側で見た目の線より広げてある。
 */
const PANE_DEFAULT = 360;
const PANE_MIN = 220;      // 一覧側の下限
const PANE_MIN_RIGHT = 260; // 要約側に最低限残す幅
let paneW = PANE_DEFAULT;

function clampPane(w) {
  // 文字の大きさ（zoom）を変えていると、CSS の px で見た画面の幅は innerWidth / zoom になる
  const max = Math.max(PANE_MIN, innerWidth / currentZoom() - PANE_MIN_RIGHT);
  return Math.round(Math.min(Math.max(w, PANE_MIN), max));
}

function applyPaneWidth(w, persist) {
  paneW = clampPane(w);
  document.querySelector('.shell').style.setProperty('--pane-w', `${paneW}px`);
  const hint = $('splitterHint');
  if (hint) hint.textContent = `${paneW}px`;
  if (persist) localStorage.setItem('daruma.paneW', String(paneW));
}

function initSplitter() {
  const stored = Number(localStorage.getItem('daruma.paneW'));
  applyPaneWidth(Number.isFinite(stored) && stored > 0 ? stored : PANE_DEFAULT, false);

  const splitter = $('splitter');
  let dragging = false;
  let startX = 0;
  let startW = 0;

  /*
   * ドラッグ中かどうかは自前のフラグで持ち、移動と終了は window で受ける。
   * setPointerCapture に頼ると、捕捉に失敗したときにドラッグごと死ぬうえ、
   * 指が要素の外へ出た瞬間に追従しなくなる。捕捉は「できたら使う」程度に留める。
   */
  splitter.addEventListener('pointerdown', (e) => {
    if (!isWide()) return;
    dragging = true;
    startX = e.clientX;
    startW = paneW;
    try {
      splitter.setPointerCapture(e.pointerId);
    } catch {
      /* 捕捉できなくても window 監視で動く */
    }
    splitter.classList.add('dragging');
    const hint = $('splitterHint');
    if (hint) hint.style.opacity = '1';
    e.preventDefault();
  });

  addEventListener('pointermove', (e) => {
    if (!dragging) return;
    // 指の動き（画面の px）を CSS の px に直す（文字の大きさを変えているとき）
    applyPaneWidth(startW + (e.clientX - startX) / currentZoom(), false);
  });

  const end = (e) => {
    if (!dragging) return;
    dragging = false;
    try {
      splitter.releasePointerCapture(e.pointerId);
    } catch {
      /* 捕捉していなければ何もしなくてよい */
    }
    splitter.classList.remove('dragging');
    const hint = $('splitterHint');
    if (hint) hint.style.opacity = '0';
    applyPaneWidth(paneW, true); // 離したときに憶える
  };
  addEventListener('pointerup', end);
  addEventListener('pointercancel', end);

  // ダブルタップで既定値に戻す
  splitter.addEventListener('dblclick', () => applyPaneWidth(PANE_DEFAULT, true));

  // キーボードでも動かせるようにする
  splitter.addEventListener('keydown', (e) => {
    const step = e.shiftKey ? 40 : 16;
    if (e.key === 'ArrowLeft') applyPaneWidth(paneW - step, true);
    else if (e.key === 'ArrowRight') applyPaneWidth(paneW + step, true);
    else if (e.key === 'Home') applyPaneWidth(PANE_DEFAULT, true);
    else return;
    e.preventDefault();
  });
}

// 画面の大きさが変わったら、はみ出さないように収め直す
addEventListener('resize', () => applyPaneWidth(paneW, false));

// 画面を開いた/閉じた瞬間に組み直す
WIDE.addEventListener('change', () => {
  // 2ペインから1画面へ移るとき、直前に見ていた項目は開いたままにする
  if (!isWide() && selectedId) detailOpen = true;
  applyLayout();
  renderDiag();
});

function renderDetail(r) {
  $('detailTitle').textContent = r.channel || 'DARUMA';
  const box = $('detail');
  box.replaceChildren();

  const head = el('div', 'dhead');
  const img = document.createElement('img');
  img.src = `https://i.ytimg.com/vi/${r.videoId}/hqdefault.jpg`;
  img.alt = '';
  head.appendChild(img);
  head.appendChild(el('h1', null, r.title || r.videoId));

  const chips = el('div', 'chips-static');
  for (const bit of [
    r.channel,
    fmtDur(r.durationSec),
    r.source === 'video-native' ? '動画解析' : r.lang ? `字幕 ${r.lang}` : null,
    r.cloud ? 'クラウド' : null,
    // スマホで要約したときに読んだ量（利用料の目安）
    r.tokensIn ? `${fmtTokens(r.tokensIn)} トークン` : null,
    fmtDate(r.updatedAt),
  ].filter(Boolean)) {
    chips.appendChild(el('span', 'chip', bit));
  }
  // 信頼度（reliability.js）。B・C なら理由も 1 行で出す。印を押すと理由を全部出す
  if ((r.quick || r.deep) && !r.error && !['starting', 'streaming'].includes(r.status)) {
    const t = detailTier === 'deep' && r.deep ? 'deep' : 'quick';
    const rel = relOf(r, t);
    const chip = el('span', `chip rel rel-${rel.grade}`, gradeLabel(rel));
    chips.appendChild(chip);
    const why = el('p', 'rel-why', reasonTexts(rel).slice(0, 2).join(' ／ '));
    why.hidden = rel.grade === 'A';
    chip.addEventListener('click', () => {
      why.textContent = reasonTexts(rel).join(' ／ ');
      why.hidden = false;
    });
    head.appendChild(why);
  }
  head.appendChild(chips);
  box.appendChild(head);

  const bar = el('div', 'dbar');
  const open = el('a', 'btn primary', 'YouTube で開く');
  open.href = `https://www.youtube.com/watch?v=${r.videoId}`;
  open.target = '_blank';
  open.rel = 'noopener';
  bar.appendChild(open);

  if (r.quick && r.deep) {
    for (const [v, label] of [['quick', '要約'], ['deep', '深掘り']]) {
      const b = el('button', 'btn', label);
      b.setAttribute('aria-pressed', String(detailTier === v));
      b.addEventListener('click', () => {
        detailTier = v;
        renderDetail(r);
      });
      bar.appendChild(b);
    }
  }
  // 要らない要約を消す（要約の途中は出さない）
  if (!['starting', 'streaming'].includes(r.status)) {
    const del = el('button', 'btn del', '削除');
    del.addEventListener('click', () => deleteSummary(r));
    bar.appendChild(del);
  } else if (running?.videoId === r.videoId) {
    const stop = el('button', 'btn', '中止');
    const { ctl } = running;
    stop.addEventListener('click', () => {
      stop.disabled = true;
      ctl.abort();
    });
    bar.appendChild(stop);
  }
  box.appendChild(bar);

  if (r.error) {
    const note = el('div', 'stopped');
    note.appendChild(el('p', null, r.error));
    if (r.quick) note.appendChild(el('p', 'sub', '書けた所までを出しています。'));
    if (r.refused) {
      // 何度試しても同じなので「もう一度」は出さない（試すたびに費用がかかる）
      note.appendChild(el('p', 'sub', 'スマホで何度試しても同じです。PCは字幕を読むので、要約できることがあります。'));
      if (LS.clientId) {
        const ask = el('button', 'btn', 'PCに頼む');
        ask.addEventListener('click', () => {
          ask.disabled = true;
          requestOnPc(r.videoId, r);
        });
        note.appendChild(ask);
      }
    } else if (LS.apiKey && r.source === 'video-native') {
      const again = el('button', 'btn', 'もう一度要約する');
      again.addEventListener('click', () => runSummarize(r.videoId));
      note.appendChild(again);
    }
    box.appendChild(note);
  }

  const text = detailTier === 'deep' ? r.deep || r.quick : r.quick || r.deep;
  // 書き終わった要約は、形を機械的に直して出す（PC で作った前の要約も直って見える。tidy.js）
  const body = renderMarkdown(r.status === 'streaming' || r.status === 'starting' ? text : tidySummary(text, { durationSec: r.durationSec }), r.videoId);
  box.appendChild(body);

  // PC で交わした質問と回答。要約の下に続けて出す。
  for (const turn of r.chat || []) {
    const q = el('div', 'chat-q');
    q.appendChild(el('span', 'chat-label', 'Q'));
    q.appendChild(el('span', 'chat-qtext', turn.q));
    box.appendChild(q);
    if (turn.a) box.appendChild(renderMarkdown(turn.a, r.videoId));
  }
  // 生成中はここだけ差し替える。全体を作り直すとスクロール位置が飛ぶ。
  streamBodyNode = body;

  if (r.status === 'streaming' || r.status === 'starting') {
    box.appendChild(el('div', 'status', r.status === 'starting' ? '動画を読み込んでいます…' : '要約中…'));
  }
}

// 生成中の本文ノード。renderDetail が張り替えるたびに更新する。
let streamBodyNode = null;

function updateStreamBody(r) {
  if (!streamBodyNode || selectedId !== r.videoId) return;
  const next = renderMarkdown(r.quick, r.videoId);
  streamBodyNode.replaceWith(next);
  streamBodyNode = next;
}

function closeOverlay() {
  $('settingsView').hidden = true;
  $('notesView').hidden = true;
  document.querySelector('.shell').hidden = false;
  // 一覧へ帰ったので、この後に折りたたんでも詳細を開き直さない。
  // 選択自体は残しておき、開いたときに右側へ出す。
  detailOpen = false;
  applyLayout();
}

$('back').addEventListener('click', () => history.back());
$('closeSettings').addEventListener('click', () => history.back());

// Android の戻るジェスチャで一覧に戻れるようにする。
// 表示のシート（Aa）が開いているときは、シートだけ閉じる（詳細を開いたまま）
window.addEventListener('popstate', () => {
  if (!$('displaySheet').hidden) {
    $('displaySheet').hidden = true;
    return;
  }
  closeOverlay();
});

/* ------------------------------------------------------------ 表示（Aa） */

mountDisplayControls($('displayControlsSettings'));
function openDisplaySheet() {
  preloadFonts(); // 書体の見本のため（開いたときだけ）
  mountDisplayControls($('displayControlsSheet'));
  $('displaySheet').hidden = false;
  history.pushState({ view: 'display' }, '');
}
const closeDisplaySheet = () => {
  if (!$('displaySheet').hidden) history.back(); // popstate で閉じる
};
$('openDisplay').addEventListener('click', openDisplaySheet);
$('openDisplay2').addEventListener('click', openDisplaySheet);
$('displayClose').addEventListener('click', closeDisplaySheet);
$('displaySheet').addEventListener('click', (e) => {
  if (e.target === $('displaySheet')) closeDisplaySheet();
});

/* ------------------------------------------------------------ 認証 */

/*
 * Google のログインの部品。使うのは、連携を覚えていないとき（1 時間ごとに Google の画面で許可をもらう方式）だけなので、
 * そのときに初めて読み込む。ふだんは、よそのプログラムをこの画面で動かさない。
 */
let googlePart = null;
function loadGoogle() {
  googlePart ||= new Promise((resolve, reject) => {
    const s = document.createElement('script');
    const fail = () => {
      clearTimeout(timer);
      s.remove();
      googlePart = null; // 次に要るときに、もう一度読む
      reject(new Error('Google のライブラリを読み込めませんでした。電波を確かめて、もう一度お試しください'));
    };
    const timer = setTimeout(fail, LIMITS.auth);
    s.onload = () => {
      clearTimeout(timer);
      resolve();
    };
    s.onerror = fail;
    s.src = 'https://accounts.google.com/gsi/client';
    document.head.append(s);
  });
  return googlePart;
}
/** 要りそうなら先に読んでおく。押してから読むと、許可の画面がポップアップの制限に止められることがある */
const prepareGoogle = () => void (!(auth.hasRefreshToken() && auth.canUseRefresh()) && navigator.onLine && loadGoogle().catch(() => {}));

async function ensureTokenClient() {
  if (tokenClient) return tokenClient;
  if (!LS.clientId) throw new Error('OAuth クライアント ID が未設定です（設定画面で入力してください）');
  await loadGoogle();
  tokenClient = google.accounts.oauth2.initTokenClient({
    client_id: LS.clientId,
    scope: SCOPE,
    callback: () => {}, // requestToken 側で差し替える
  });
  return tokenClient;
}

async function requestToken({ interactive }) {
  const client = await ensureTokenClient();
  return new Promise((resolve, reject) => {
    // Google 側が成功も失敗も知らせてこないことがある（確認画面が開けなかった等）。
    // 待ち続けると「取り込んでいます…」のまま戻らなくなるので、時間で切る。
    const timer = setTimeout(
      () => reject(new Error('Google の認証が完了しませんでした。設定から「Google と連携する」を押し直してください。')),
      interactive ? 180_000 : 45_000
    );
    client.callback = (res) => {
      clearTimeout(timer);
      if (res.error) return reject(new Error(res.error_description || res.error));
      // 端末に保存して、1 時間以内の開き直し・更新では認証の画面を出さない
      resolve(auth.remember(res.access_token, res.expires_in));
    };
    client.error_callback = (err) => {
      clearTimeout(timer);
      reject(new Error(err?.message || '認証に失敗しました'));
    };
    // 一度許可していれば prompt なしで通る。初回だけ同意画面が出る。
    client.requestAccessToken({ prompt: interactive ? 'consent' : '' });
  });
}

async function getToken({ interactive = false } = {}) {
  // 保存済みの許可 → 更新トークンで裏で受け取る、の順。どちらも無いときだけ Google のライブラリに頼る
  const silent = await auth.silentToken();
  if (silent) return silent;
  return requestToken({ interactive });
}

/* ------------------------------------------------------------ Drive */

async function driveFetch(url, token) {
  const get = (t) => fetchWithin(url, { headers: { Authorization: `Bearer ${t}` } }, { first: LIMITS.drive });
  let res = await get(token);
  if (res.status === 401) {
    // 保存していた許可が先に無効になっていた。更新トークンがあれば受け取り直して 1 回だけやり直す
    auth.forgetAccess();
    const fresh = await auth.silentToken().catch(() => null);
    if (fresh && fresh !== token) res = await get(fresh);
  }
  if (res.ok) return res;

  // 生のエラー本文をそのまま出すと、肝心の対処先 URL が途中で切れて読めない。
  // よくある原因は個別に判定して、何をすればよいかだけを伝える。
  let body = null;
  try {
    body = await res.json();
  } catch {
    /* JSON でないこともある */
  }
  const msg = body?.error?.message || '';
  const reason = `${body?.error?.status || ''} ${body?.error?.errors?.[0]?.reason || ''}`;

  if (res.status === 403 && /has not been used in project|SERVICE_DISABLED|accessNotConfigured/i.test(`${msg} ${reason}`)) {
    const project = (msg.match(/project (\d+)/) || [])[1];
    const link =
      'https://console.cloud.google.com/apis/library/drive.googleapis.com' +
      (project ? `?project=${project}` : '');
    throw new Error(
      `Google Cloud で Drive API が有効になっていません。次のページで「有効にする」を押し、数分待ってから ⟳ をもう一度押してください: ${link}`
    );
  }
  if (res.status === 401) {
    throw new Error('認証の有効期限が切れました。設定から「Google と連携する」を押し直してください。');
  }
  if (res.status === 403) {
    throw new Error(`Drive へのアクセスが拒否されました (403)。${msg.slice(0, 220)}`);
  }
  throw driveError(res.status, `Drive エラー ${res.status}。${msg.slice(0, 220)}`);
}

/** 混み合っているだけなら、あとでやり直せる印を付ける */
const driveError = (status, message) => Object.assign(status === 429 || status >= 500 ? netError('BUSY', message) : new Error(message), { status });

/*
 * 要約のフォルダ（PC の Drive デスクトップ版が同期している所）。目次のある所がそれで、ほかのファイルはその中だけで探す。
 *
 * Drive の検索は、人から共有されたファイルも返す。名前だけで選ぶと、だれかが同じ名前のファイルを共有したときに、
 * そちらを読んでしまう。共有されたものを読むのは、自分の目次を一度も見つけていないときだけにする
 * （PC の Drive が別のアカウントで、フォルダを共有してもらっている場合）。
 */
const FOLDER_KEY = 'daruma.folder'; // 自分の目次を見つけたフォルダ
let folder = localStorage.getItem(FOLDER_KEY) || '';

/** 名前の合うファイルを、新しい順に返す。within: このフォルダの直下だけ */
async function searchDrive(token, name, within = '') {
  const q = encodeURIComponent(`name = '${name}' and trashed = false${within && ` and '${within}' in parents`}`);
  const url =
    `https://www.googleapis.com/drive/v3/files?q=${q}` +
    `&fields=files(id,name,parents,ownedByMe,md5Checksum,modifiedTime)&orderBy=modifiedTime desc&pageSize=100`;
  return (await (await driveFetch(url, token)).json()).files || [];
}

/** 目次（PC が v0.12 までのときは、全件入りのファイル）を探し、要約のフォルダを決める。無ければ null */
async function findIndex(token) {
  let shared = null;
  for (const name of [INDEX_FILE, DATA_FILE]) {
    const files = await searchDrive(token, name);
    const mine = files.find((f) => f.ownedByMe);
    if (mine) {
      const id = mine.parents?.[0] || '';
      if (id !== folder) {
        folder = id;
        localStorage.setItem(FOLDER_KEY, id);
        // 前のフォルダに送ったものは、PC から見えない。この端末の分を、もう一度全部送る
        if (mobileItems.length + mobileRequests.length + mobileNotes.length + mobileDeletes.length) await saveLocal({});
      }
      return mine;
    }
    shared ||= files[0] || null;
  }
  if (localStorage.getItem(FOLDER_KEY)) return null;
  folder = shared?.parents?.[0] || '';
  return shared;
}

/** 要約のフォルダの中のファイルを1つ探す。無ければ null。mine: 自分のものだけ（書き込むとき） */
async function findDriveFile(token, name, { mine = false } = {}) {
  const files = await searchDrive(token, name, folder).catch((e) => {
    if (folder && e.status === 404) return []; // 覚えていたフォルダが、もう無い
    throw e;
  });
  return files.find((f) => f.ownedByMe) || (mine ? null : files[0]) || null;
}

function forgetFolder() {
  folder = '';
  localStorage.removeItem(FOLDER_KEY);
}

/*
 * 前回取り込んだときから変わっていなければ、ダウンロードしない。
 *
 * 要約ファイルは 11MB を超えている。アプリに戻るたびに丸ごと落とし直すと、
 * 外出先では通信量を使い、表示も待たされる。先に Drive 上の指紋（md5）だけを見て、
 * 同じなら手元の分をそのまま使う。
 *
 * 戻り値: { missing } / { unchanged } / { data, commit }。
 * commit は端末への保存が済んでから呼ぶ（保存に失敗したのに「取り込み済み」と覚えないため）。
 */
const pulledKey = (name) => `daruma.pulled.${name}`;
const driveStamp = (f) => `${f.id}:${f.md5Checksum || f.modifiedTime}`;
async function fetchIfChanged(token, f, { force = false } = {}) {
  if (!f) return { missing: true };
  const stamp = driveStamp(f);
  if (!force && localStorage.getItem(pulledKey(f.name)) === stamp) return { unchanged: true };
  const data = await (await driveFetch(`https://www.googleapis.com/drive/v3/files/${f.id}?alt=media`, token)).json();
  return { data, commit: () => localStorage.setItem(pulledKey(f.name), stamp) };
}

const monthCacheKey = (name) => `m:${name}`;
// 端末に覚えた月のファイルが欠けている（保存の途中で閉じた等）。次の取り込みで必ず落とし直す。
let cacheIncomplete = false;

/** フォルダ直下のファイルの指紋を1回でまとめて取る。{ 名前: {id, md5Checksum, ...} } */
async function listDriveFolder(token, folderId) {
  const out = new Map();
  let pageToken = '';
  do {
    const q = encodeURIComponent(`'${folderId}' in parents and trashed = false`);
    const url =
      `https://www.googleapis.com/drive/v3/files?q=${q}&orderBy=modifiedTime desc&pageSize=1000` +
      `&fields=nextPageToken,files(id,name,md5Checksum,modifiedTime)${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''}`;
    const j = await (await driveFetch(url, token)).json();
    // 同じ名前が2つあるときは新しい方（並びが新しい順なので先に来た方）
    for (const f of j.files || []) if (!out.has(f.name)) out.set(f.name, f);
    pageToken = j.nextPageToken || '';
  } while (pageToken);
  return out;
}

/** 月ごとの中身を1つの一覧にまとめる。同じ動画が2つの月にあれば新しい方。 */
function assembleMonths(meta, parts) {
  const map = new Map();
  for (const p of parts) {
    for (const r of p?.items || []) {
      if (!r?.videoId) continue;
      const cur = map.get(r.videoId);
      if (!cur || (r.updatedAt || 0) > (cur.updatedAt || 0)) map.set(r.videoId, r);
    }
  }
  return { version: 1, generatedAt: meta.generatedAt || 0, count: map.size, items: [...map.values()], requests: meta.requests || {}, deleted: meta.deleted || {} };
}

/** 端末に覚えている Drive 由来の要約。月ごとに覚えていれば組み立てる。 */
async function loadCachedArchive() {
  const a = await idb.get('archive').catch(() => null);
  if (!a) return null;
  if (!Array.isArray(a.months)) return a; // PC が v0.12 までのときの全件ファイル
  const parts = await Promise.all(a.months.map((f) => idb.get(monthCacheKey(f)).catch(() => null)));
  cacheIncomplete = parts.some((p) => !p);
  return assembleMonths(a, parts);
}

/*
 * その月のファイルが、目次と同じ時点のものか。
 * PC は月のファイルと目次を続けて書くが、Drive に届く順は決まっていない。小さい目次が先に届くことが多く、
 * そのとき Drive にある月のファイルは、まだ古い。両方に、件数と「中身が最後に変わった時刻」が入っているので比べる。
 */
const sameAsIndex = (m, data) =>
  !!data && (m.count === undefined || (data.items || []).length === m.count) && (!m.updatedAt || !data.generatedAt || data.generatedAt === m.updatedAt);

/**
 * Drive の要約を取り込む。変わっていなければ落とさない。
 * 戻り値: { missing } / { unchanged } / { data, save, downloaded, waiting }。
 * save は画面に出す前に呼ぶ（端末に覚えてから「取り込み済み」とする）。
 * waiting は、目次に載っているのに、まだ Drive に届いていない（古いまま・読めないままの）月の数。
 */
async function fetchArchiveFromDrive(token, { force = false } = {}) {
  const idx = await findIndex(token);
  if (idx?.name !== INDEX_FILE) {
    const arch = await fetchIfChanged(token, idx, { force });
    if (!arch.data) return arch;
    return {
      data: arch.data,
      downloaded: 1,
      save: async () => {
        await idb.set('archive', arch.data);
        arch.commit();
      },
    };
  }
  const stamp = driveStamp(idx);
  if (!force && localStorage.getItem(pulledKey(INDEX_FILE)) === stamp) return { unchanged: true };
  const index = await (await driveFetch(`https://www.googleapis.com/drive/v3/files/${idx.id}?alt=media`, token)).json();
  const list = (index.months || []).filter((m) => MONTH_FILE.test(m?.file || ''));
  const months = list.map((m) => m.file);
  const listing = folder ? await listDriveFolder(token, folder) : null;

  const parts = [];
  let downloaded = 0;
  let waiting = 0;
  for (const m of list) {
    const name = m.file;
    const f = listing ? listing.get(name) : await findDriveFile(token, name);
    const mine = await idb.get(monthCacheKey(name)).catch(() => null); // 前に取り込んだ分
    const fstamp = f && driveStamp(f);
    let data = f && localStorage.getItem(pulledKey(name)) === fstamp ? mine : null;
    if (f && !data) {
      const res = await driveFetch(`https://www.googleapis.com/drive/v3/files/${f.id}?alt=media`, token);
      try {
        data = await res.json();
      } catch (e) {
        if (!(e instanceof SyntaxError)) throw e; // 読めない形なのは、書き込みの途中か壊れているとき。ほかの月は出す
      }
      if (data) {
        await idb.set(monthCacheKey(name), data);
        localStorage.setItem(pulledKey(name), fstamp);
        downloaded++;
      }
    }
    // まだ無い・読めない・目次より古い（PC からの送信の途中）。届くまでは、手元の分を出しておく
    if (!sameAsIndex(m, data)) waiting++;
    parts.push(data || mine);
  }
  // requests: PC が書く「頼みごとの状態」（PC に頼む、v0.20.0〜）
  const meta = { version: 2, generatedAt: index.generatedAt || 0, count: index.count || 0, months, requests: index.requests || {}, deleted: index.deleted || {} };
  return {
    data: assembleMonths(meta, parts),
    downloaded,
    waiting,
    save: async () => {
      await idb.set('archive', meta);
      cacheIncomplete = parts.some((p) => !p);
      // まだ届いていない月があるときは目次を「取り込み済み」にしない。次の取り込みでまた見に行く。
      if (!waiting) localStorage.setItem(pulledKey(INDEX_FILE), stamp);
    },
  };
}

/* --------------------------------------------- スマホ→PC の書き戻し */

/**
 * アップロード系は driveFetch（GET 用）を通さないので、失敗をここで解釈する。
 * 権限不足は「再連携すれば直る」ことが分からないと詰むので、必ずそう伝える。
 */
async function checkUpload(res) {
  if (res.ok) return res.text().catch(() => {}); // 200 が返れば届いている。残りは読み捨てる
  let msg = '';
  try {
    msg = (await res.json())?.error?.message || '';
  } catch {
    /* JSON でないこともある */
  }
  if (res.status === 401) auth.forgetAccess();
  if (res.status === 401 || res.status === 403) {
    throw new Error(
      '書き込みの権限がありません。設定から「Google と連携する」を押し直して、追加の許可を与えてください。'
    );
  }
  throw driveError(res.status, `Drive への書き込みに失敗 (${res.status}) ${msg.slice(0, 160)}`);
}

/*
 * この端末の分を daruma-mobile.json として、要約のフォルダに上げる。そこは PC の Drive デスクトップ版が
 * 同期しているので、PC のローカルにも降りてきて、拡張機能が取り込む（別のアカウント連携を増やさずに済む）。
 *
 * 呼ぶのは送信待ち（outbox）だけ。送りたいときは sendChanges を使う。
 *   quiet: 裏で送るとき。Google の画面を出さずに済む許可だけを使う（圏外のときも同じ。画面は開けない）
 *   taken: 中身を作った瞬間に呼ぶ（どの変更までが入ったかを、送信待ちが控える）
 */
async function uploadMobile({ token, quiet = false, taken }) {
  token = token || (quiet || !navigator.onLine ? await auth.silentToken() : await getToken({ interactive: false }));
  if (!token) throw netError('NO_TOKEN', 'Google の許可が切れています。⟳ を押すと受け取り直します');

  let existing = folder && (await findDriveFile(token, MOBILE_FILE, { mine: true }));
  if (!existing) {
    await findIndex(token); // 作る前に、要約のフォルダを確かめ直す（PC の保存先が変わっていることがある）
    existing = await findDriveFile(token, MOBILE_FILE, { mine: true });
  }
  token = auth.cachedToken() || token; // 上の問い合わせの間に、許可を受け取り直していることがある

  const send = async (method, url, type, body) =>
    // 送る時間の分も待つ（1秒に20KBしか送れない回線でも足りるように）
    checkUpload(await fetchWithin(url, { method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': type }, body }, { first: LIMITS.drive + body.length / 7 }));

  // ここで中身を作る（待っている間に変えた分も入る）
  taken();
  const payload = JSON.stringify({
    version: 1,
    generatedAt: Date.now(),
    device: 'mobile',
    count: mobileItems.length,
    // 生成途中や失敗したものは送らない。PC 側に半端な要約を混ぜない。
    items: mobileItems.filter((r) => r.status === 'done' && r.quick),
    // PC に頼んだ動画（PC の拡張機能が数分おきに見て要約する）
    requests: mobileRequests.map(({ videoId, title, channel, at }) => ({ videoId, title, channel, at })),
    // この端末で作ったノート（PC が取り込む）
    notes: mobileNotes.map(({ rev, ...n }) => n),
    // この端末で消した要約（PC が当てて、Drive からも消す）
    deletes: mobileDeletes,
  });

  if (existing) {
    // 中身だけ差し替える。作り直すと ID が変わり、PC 側で重複して見える。
    return send('PATCH', `https://www.googleapis.com/upload/drive/v3/files/${existing.id}?uploadType=media`, 'application/json', payload);
  }

  const boundary = 'daruma' + Math.random().toString(36).slice(2);
  const meta = { name: MOBILE_FILE, mimeType: 'application/json', ...(folder ? { parents: [folder] } : {}) };
  const body =
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n` +
    `--${boundary}\r\nContent-Type: application/json\r\n\r\n${payload}\r\n` +
    `--${boundary}--`;

  return send('POST', 'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart', `multipart/related; boundary=${boundary}`, body);
}

// 目次だけ先に届いているとき、残りが届くころに見に行く（画面を見ているときだけ。10分ほどであきらめる）
const RECHECK_MS = 60_000;
const RECHECK_MAX = 10;
let recheckTimer = 0;
let rechecks = 0;
function recheckLater(waiting) {
  clearTimeout(recheckTimer);
  if (!waiting) rechecks = 0;
  else if (rechecks < RECHECK_MAX) {
    rechecks++;
    recheckTimer = setTimeout(() => {
      if (document.visibilityState === 'visible' && navigator.onLine) pullFromDrive({ quiet: true });
      else lastPullAt = 0; // 次に画面へ戻ったとき、すぐ見に行く
    }, RECHECK_MS);
  }
}

async function pullFromDrive({ interactive = false, quiet = false } = {}) {
  const unreadBefore = unreadCount();
  const btn = $('refresh');
  btn.classList.add('spin');
  if (!quiet) setStatus($('status'), 'Drive から取り込んでいます…');
  try {
    // 裏で見に行くとき（quiet）は、Google の画面を出さない。出さずに済む許可が無ければ、次に ⟳ を押すまで待つ
    const token = quiet ? await auth.silentToken().catch(() => null) : await getToken({ interactive });
    if (!token) return void (await sendChanges({ quiet: true })); // 送信待ちがあれば、送れないわけを頼みごとの欄に出す

    // この端末で変えたものを先に送る。送れなくても、取り込みは続ける
    const push = await sendChanges({ token });

    // 手元に何も無い・欠けているときは、指紋が同じでも必ず見に行く（端末のデータを消した後など）。
    const arch = await fetchArchiveFromDrive(token, { force: !driveItems.length || cacheIncomplete });
    if (arch.missing) {
      throw new Error(`要約ファイル（${INDEX_FILE}）が Drive に見つかりません。PC 側で一度「Drive へ同期」してください。`);
    }
    lastPullAt = Date.now();
    if (push.sent && outbox.pending) sendChanges({ token }); // 要約のフォルダが変わっていた
    if (!arch.unchanged) {
      await arch.save();
      applyData(arch.data);
    }
    recheckLater(arch.waiting);

    // ノートは無くてもエラーにしない（要約より後から使い始める機能なので）
    try {
      const notes = await fetchIfChanged(token, await findDriveFile(token, NOTES_FILE));
      if (notes.data) {
        await idb.set('notes', notes.data);
        notes.commit();
        applyNotes(notes.data);
        // PC が取り込んだ（daruma-notes.json に載った）ノートは、こちらで持たなくてよい
        const before = mobileNotes.length;
        const pcIds = new Set(notesData.map((n) => n.id));
        mobileNotes = mobileNotes.filter((n) => !pcIds.has(n.id));
        if (mobileNotes.length !== before && (await saveLocal({ mobileNotes }))) sendChanges({ token });
      }
    } catch (_) {
      /* ノート取得の失敗は要約の取り込みを妨げない */
    }

    // クラウドの要約（v0.23.0〜）。使っていなければファイルが無いだけ
    try {
      const cloud = await fetchIfChanged(token, await findDriveFile(token, CLOUD_FILE));
      if (cloud.data) {
        await idb.set('cloud', cloud.data);
        cloud.commit();
        applyCloud(cloud.data);
      }
    } catch (_) {
      /* クラウドの取得の失敗は要約の取り込みを妨げない */
    }

    const fresh = unreadCount() - unreadBefore;
    if (!quiet || fresh > 0) {
      setStatus(
        $('status'),
        fresh > 0
          ? `新着 ${fresh} 件が届きました`
          : arch.unchanged
            ? `最新です（${items.length} 件・${fmtDate(generatedAt)} 時点）`
            : `${items.length} 件を取り込みました（${fmtDate(generatedAt)} 時点）${arch.waiting ? '。まだDriveに届いていない要約があります。少し待つと出ます' : ''}`
      );
      fadeStatus(fresh > 0 || arch.waiting ? 8000 : 4000);
    }
    // 利用者が直さないと送れないとき（連携が切れた等）は、取り込みの結果より先に知らせる
    if (!quiet && !push.sent && !push.later) setStatus($('status'), `PCへ送れていないものがあります: ${push.why}`, true);
    if (!quiet) canChange();
    await settleRequests();
  } catch (e) {
    if (!quiet) setStatus($('status'), e.message, true);
  } finally {
    btn.classList.remove('spin');
  }
}

/**
 * Drive 由来と端末由来をひとつの一覧にまとめ直す。
 * 同じ動画が両方にある場合は新しい方を採る。
 */
// 消した要約か（消した後に作り直したものは消えていない扱い）
function isDeleted(r) {
  const at = Math.max(pcDeleted[r.videoId] || 0, mobileDeletes.find((d) => d.videoId === r.videoId)?.at || 0);
  return at > 0 && (r.updatedAt || r.createdAt || 0) <= at;
}

function recomputeItems() {
  const map = new Map();
  for (const r of driveItems) if (!isDeleted(r)) map.set(r.videoId, r);
  // クラウドの要約は、PC・スマホの要約が無い動画にだけ出す（PC が字幕で作ったほうが正確）
  for (const r of cloudItems) if (r?.videoId && r.quick && !map.has(r.videoId) && !isDeleted(r)) map.set(r.videoId, r);
  for (const r of mobileItems) {
    if (isDeleted(r)) continue;
    const cur = map.get(r.videoId);
    if (cur && r.status === 'error' && (cur.quick || cur.deep)) continue; // 途中で止まったものより、読める要約
    if (!cur || (r.updatedAt || 0) >= (cur.updatedAt || 0)) map.set(r.videoId, r);
  }
  // 要約した日の新しい順（質問しただけの古い動画が先頭に来ないように）
  items = [...map.values()].sort((a, b) => summarizedAt(b) - summarizedAt(a));
  renderUnread();
  renderPeriod();
  renderList();
  warmSearch();
}

function applyCloud(data) {
  cloudItems = (data?.items || []).filter((r) => r && r.videoId && r.quick);
  cloudStatus = data?.status || null;
  recomputeItems();
  renderCloudStatus();
}

/** 設定に出す、クラウドの動き（最後に動いた時刻・今日の本数・エラー）。 */
function renderCloudStatus() {
  const st = cloudStatus;
  const box = $('cloudStatus');
  if (!box) return;
  if (!st) {
    setStatus(box, 'クラウドの要約は使っていません');
    return;
  }
  const d = new Date(st.lastRunAt || 0);
  const hm = `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  const bits = [`クラウドが最後に動いた時刻 ${st.lastRunAt ? hm : '—'}`];
  if (st.paused) bits.push('一時停止中');
  else if (st.dailyLimit) bits.push(`今日 ${st.today || 0} / ${st.dailyLimit} 本`);
  bits.push(`届いている要約 ${cloudItems.length} 件`);
  // 30 分おきに動くはずなので、半日止まっていれば知らせる
  const stale = st.lastRunAt && Date.now() - st.lastRunAt > 12 * 60 * 60 * 1000;
  if (stale) bits.push('半日以上動いていません');
  if (st.error) bits.push(`エラー: ${st.error}`);
  setStatus(box, bits.join('・'), !!(st.error || stale));
}

function applyData(data) {
  driveItems = (data?.items || []).slice();
  generatedAt = data?.generatedAt || 0;
  pcRequestStatus = data?.requests || {};
  pcDeleted = data?.deleted || {};
  settleLocal();
  recomputeItems();
  setStatus(
    $('dataStatus'),
    driveItems.length
      ? `${driveItems.length} 件 / 取り込み日時 ${fmtDate(generatedAt)}`
      : 'まだ取り込んでいません'
  );
}

/* ------------------------------------------------- スマホ側での要約 */

const CANCELLED = '中止しました';
let running = null; // いま要約している動画 { videoId, ctl }
const SAVE_EVERY_MS = 5000;

function upsertMobile(rec) {
  const i = mobileItems.findIndex((x) => x.videoId === rec.videoId);
  if (i >= 0) mobileItems[i] = rec;
  else mobileItems.unshift(rec);
}

/**
 * 動画URL（または動画ID）を受け取って要約する。
 * 字幕は使わず、Gemini に動画そのものを読ませる（summarize.js の説明を参照）。
 */
async function runSummarize(input) {
  const videoId = parseVideoId(input);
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
  saveLocal({ mobile: mobileItems }, { tell: false });
  let savedAt = Date.now();

  // タイトルは要約に必須ではないので、取れなくても止めない。
  fetchOEmbed(videoId).then((meta) => {
    if (!meta) return;
    rec.title = meta.title;
    rec.channel = meta.channel;
    recomputeItems();
    if (selectedId === videoId) renderDetail(rec);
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
          saveLocal({ mobile: mobileItems }, { tell: false });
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
  if (done) mobileRequests = mobileRequests.filter((x) => x.videoId !== videoId);
  const saved = await saveLocal({ mobile: mobileItems, requests: mobileRequests }, { tell: done }); // 書きかけは PC に伝えない
  recomputeItems();
  renderRequests();
  if (selectedId === videoId) renderDetail(rec);
  if (!done || !LS.clientId) return;

  // 送れなくても要約は端末に残っているので、要約そのものを失敗扱いにはしない
  const r = await sendChanges();
  if (!saved) return; // 端末に書けなかった、という知らせを消さない
  if (r.sent) setStatus($('status'), `PC にも送りました${rec.tokensIn ? `（この要約で読んだ量: ${fmtTokens(rec.tokensIn)} トークン）` : ''}`);
  else setStatus($('status'), `要約はこの端末に保存しました。PCへは、${r.later ? r.why : `まだ送れていません: ${r.why}`}`, !r.later);
}

$('summarizeBtn').addEventListener('click', () => {
  const v = $('ytUrl').value.trim();
  if (v) {
    $('ytUrl').value = '';
    showUrlBar(false);
    handleIncoming(v);
  }
});
$('ytUrl').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') $('summarizeBtn').click();
});

// URL を貼る欄は畳んでおき、🔗 で開く
function showUrlBar(on) {
  $('summarizeBar').hidden = !on;
  $('openUrl').setAttribute('aria-expanded', String(on));
  if (on) $('ytUrl').focus();
}
$('openUrl').addEventListener('click', () => showUrlBar($('summarizeBar').hidden));

const fmtTokens = (n) => (n >= 10000 ? `${(n / 10000).toFixed(1)} 万` : String(n));

/* ------------------------------------------------- PC に頼む（v0.20.0〜） */

/*
 * スマホで共有した動画を、PC の拡張機能に要約してもらう。
 *   スマホ: daruma-mobile.json の requests に書いて Drive に上げる（このファイルの書き手はスマホだけ）
 *   PC:     数分おきにそれを見て、字幕で要約し、いつもの同期で要約ファイルに載せる
 *           できなかった理由は daruma-index.json の requests に書く（こちらの書き手は PC だけ）
 * 要約が一覧に届いたら、頼みごとはここから消す。
 */
const REQ_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
let reqTimer = null;

const hasSummary = (videoId) =>
  driveItems.some((r) => r.videoId === videoId && (r.quick || r.deep)) ||
  mobileItems.some((r) => r.videoId === videoId && r.status === 'done' && r.quick);

/** 届いた・古くなった頼みごとを片付ける。 */
async function settleRequests() {
  const now = Date.now();
  const before = mobileRequests.length;
  mobileRequests = mobileRequests.filter((r) => now - (r.at || 0) < REQ_MAX_AGE_MS && !hasSummary(r.videoId));
  if (mobileRequests.length !== before && (await saveLocal({ requests: mobileRequests }))) sendChanges({ quiet: true });
  renderRequests();
}

async function requestOnPc(videoId, meta = null) {
  if (!LS.clientId) {
    setStatus($('status'), 'PC に頼むには、設定から Google と連携してください', true);
    openSettings();
    return;
  }
  if (!canChange()) return;
  const cur = mobileRequests.find((r) => r.videoId === videoId);
  const rec = { videoId, title: meta?.title || cur?.title || '', channel: meta?.channel || cur?.channel || '', at: Date.now() };
  mobileRequests = [rec, ...mobileRequests.filter((r) => r.videoId !== videoId)];
  const saved = await saveLocal({ requests: mobileRequests });
  renderRequests();
  if (!rec.title) {
    fetchOEmbed(videoId).then((m) => {
      if (!m) return;
      rec.title = m.title;
      rec.channel = m.channel;
      saveLocal({ requests: mobileRequests }, { tell: false }); // 題名は PC も自分で調べるので、送り直さない
      renderRequests();
    });
  }
  const r = await sendChanges();
  watchDrive();
  if (r.sent) setStatus($('status'), 'PC に頼みました。PC の Chrome が開いていれば、数分で要約が届きます');
  else if (saved) setStatus($('status'), r.later ? `まだPCに送れていません。${r.why}` : `まだPCに送れていません: ${r.why}`, !r.later);
}

async function cancelRequest(videoId) {
  if (!canChange()) return;
  mobileRequests = mobileRequests.filter((r) => r.videoId !== videoId);
  await saveLocal({ requests: mobileRequests });
  renderRequests();
  const r = await sendChanges();
  if (!r.sent && !r.later) setStatus($('status'), `取り消したことを、まだPCに送れていません: ${r.why}`, true);
}

/** 頼んでいる間・送信待ちがある間は、1 分おきに Drive を見に行く（画面を見ているときだけ）。 */
function watchDrive() {
  const needed = () => mobileRequests.length || outbox.pending;
  if (reqTimer || !needed()) return;
  reqTimer = setInterval(() => {
    if (!needed()) {
      clearInterval(reqTimer);
      reqTimer = null;
      return;
    }
    if (document.visibilityState === 'visible' && navigator.onLine && LS.clientId) {
      if (mobileRequests.length) pullFromDrive({ quiet: true }); // 送信待ちも、この中で送る
      else sendChanges({ quiet: true });
    }
    renderRequests(); // 「頼んでから n 分」を進める
  }, 60_000);
}

const agoText = (ms) => {
  const m = Math.floor((Date.now() - ms) / 60000);
  if (m < 1) return 'たった今';
  if (m < 60) return `${m} 分前`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h} 時間前` : `${Math.floor(h / 24)} 日前`;
};

function requestState(r) {
  // まだ Drive に届いていないものを「受け取り待ち」と出すと、待っていれば進むように見える
  if (!outbox.isSent(r.rev)) {
    if (outbox.sending) return { text: 'PCに送っています…' };
    return { text: `まだPCに送れていません。${navigator.onLine ? notSentWhy : WHEN_ONLINE}` };
  }
  const st = pcRequestStatus[r.videoId];
  // 前に頼んだときの結果は見ない（頼み直したら、新しい結果を待つ）
  if (st && (st.requestedAt || 0) >= (r.at || 0)) {
    if (st.status === 'running') return { text: 'PC で要約しています…' };
    if (st.status === 'done') return { text: 'PC で要約しました。届くのを待っています…' };
    if (st.status === 'error') {
      const why = st.code === 'NO_SUBTITLES' ? 'この動画には字幕がありません' : st.error || st.code || '原因不明';
      return { text: `PC では要約できませんでした（${why}）`, err: true, retry: !st.final };
    }
  }
  const late = Date.now() - (r.at || 0) > 10 * 60000;
  return { text: `PC の受け取り待ち（${agoText(r.at)}に頼みました）${late ? '。PC の Chrome が閉じていると進みません' : ''}` };
}

function renderRequests() {
  const box = $('requests');
  box.replaceChildren();
  box.hidden = !mobileRequests.length;
  if (!mobileRequests.length) return;
  box.appendChild(el('div', 'rq-head', `PC に頼んだ動画（${mobileRequests.length}）`));
  for (const r of mobileRequests) {
    const row = el('div', 'rq');
    const img = document.createElement('img');
    img.src = `https://i.ytimg.com/vi/${r.videoId}/mqdefault.jpg`;
    img.alt = '';
    img.loading = 'lazy';
    const body = el('div', 'rq-body');
    body.appendChild(el('div', 'rq-t', r.title || r.videoId));
    const state = requestState(r);
    body.appendChild(el('div', `rq-s${state.err ? ' err' : ''}`, state.text));
    const acts = el('div', 'rq-acts');
    if (LS.apiKey) {
      const now = el('button', 'btn', 'スマホで要約');
      now.addEventListener('click', () => runSummarize(r.videoId));
      acts.appendChild(now);
    }
    if (state.retry) {
      const again = el('button', 'btn', 'もう一度頼む');
      again.addEventListener('click', () => requestOnPc(r.videoId, r));
      acts.appendChild(again);
    }
    const cancel = el('button', 'btn', '取り消す');
    cancel.addEventListener('click', () => cancelRequest(r.videoId));
    acts.appendChild(cancel);
    body.appendChild(acts);
    row.append(img, body);
    box.appendChild(row);
  }
}

/* ------------------------------------------------- どこで要約するか */

/**
 * 共有シート・URL 欄から来た動画。設定（毎回選ぶ・PC に頼む・スマホで要約）に従う。
 * もう要約がある動画は、要約し直さずにそれを開く。
 */
async function handleIncoming(input) {
  const videoId = parseVideoId(input);
  if (!videoId) {
    setStatus($('status'), 'YouTube の動画URLとして読み取れませんでした', true);
    return;
  }
  await startUp; // 開いた直後に貼ったとき
  const have = items.find((r) => r.videoId === videoId && (r.quick || r.deep) && r.status !== 'error');
  if (have) {
    openDetail(have);
    setStatus($('status'), 'この動画はもう要約があります');
    return;
  }
  const mode = LS.shareMode;
  if (mode === 'pc' && LS.clientId) return requestOnPc(videoId);
  if (mode === 'phone' && LS.apiKey) return runSummarize(videoId);
  openChooser(videoId);
}

let chooserVideo = null;
function openChooser(videoId) {
  chooserVideo = videoId;
  $('chooserThumb').src = `https://i.ytimg.com/vi/${videoId}/mqdefault.jpg`;
  $('chooserTitle').textContent = '';
  fetchOEmbed(videoId).then((m) => {
    if (m && chooserVideo === videoId) $('chooserTitle').textContent = m.title;
  });
  $('choosePc').disabled = !LS.clientId;
  $('choosePc').querySelector('.cd').textContent = LS.clientId
    ? 'PC が字幕で要約します。安く正確で、PC の Chrome が開いていれば数分で届きます'
    : '使うには、設定で Google と連携してください';
  $('choosePhone').disabled = !LS.apiKey;
  $('choosePhone').querySelector('.cd').textContent = LS.apiKey
    ? 'Gemini が動画を直接読みます。すぐ読めますが、利用料は多めです'
    : '使うには、設定で Gemini API キーを登録してください';
  $('chooserRemember').checked = false;
  $('chooser').hidden = false;
}
const closeChooser = () => {
  $('chooser').hidden = true;
  chooserVideo = null;
};
$('chooserCancel').addEventListener('click', closeChooser);
$('chooser').addEventListener('click', (e) => {
  if (e.target === $('chooser')) closeChooser();
});
for (const [id, mode] of [['choosePc', 'pc'], ['choosePhone', 'phone']]) {
  $(id).addEventListener('click', () => {
    const v = chooserVideo;
    if ($('chooserRemember').checked) LS.shareMode = mode;
    closeChooser();
    if (!v) return;
    if (mode === 'pc') requestOnPc(v, { title: $('chooserTitle').textContent });
    else runSummarize(v);
  });
}

/**
 * 共有シートから起動されたときは URL にパラメータが乗ってくる。
 * 読み取ったら履歴から消す。残しておくと、再読み込みのたびに要約が走ってしまう。
 */
function sharedTarget() {
  const p = new URLSearchParams(location.search);
  const raw = [p.get('url'), p.get('text'), p.get('title')].filter(Boolean).join('\n');
  if (!raw) return null;
  history.replaceState(null, '', location.pathname);
  return parseVideoId(raw);
}

/* ------------------------------------------------------------ ノート */

function applyNotes(nd) {
  notesData = (nd?.notes || []).slice();
  if (!$('notesView').hidden) renderNotes();
}

// PC から届いたノートと、この端末で作ってまだ PC に取り込まれていないノート
function allNotes() {
  const pcIds = new Set(notesData.map((n) => n.id));
  return [...mobileNotes.filter((n) => !pcIds.has(n.id)), ...notesData].sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
}

function filteredNotes() {
  const q = normNote(noteTerm);
  const list = allNotes();
  if (!q) return list;
  return list.filter((n) => normNote(`${n.text} ${n.memo} ${n.videoTitle} ${n.channel}`).includes(q));
}

const normNote = (s) =>
  String(s || '').normalize('NFKC').toLowerCase().replace(/[\s・･、。,.\-‐−–—_]/g, '');

const mmssN = (sec) => {
  if (sec == null) return '';
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  const p = (n) => String(n).padStart(2, '0');
  return h ? `${h}:${p(m)}:${p(s)}` : `${m}:${p(s)}`;
};

function renderNotes() {
  const box = $('noteList');
  box.replaceChildren();
  const rows = filteredNotes();

  if (!notesData.length && !mobileNotes.length) {
    box.appendChild(el('div', 'empty', 'まだノートがありません。要約の文章を選ぶと追加できます（スマホでも PC でも）。'));
    return;
  }
  if (!rows.length) {
    box.appendChild(el('div', 'empty', '該当なし'));
    return;
  }

  const byVideo = new Map();
  for (const n of rows) {
    if (!byVideo.has(n.videoId)) byVideo.set(n.videoId, []);
    byVideo.get(n.videoId).push(n);
  }

  for (const [videoId, group] of byVideo) {
    const head = el('div', 'note-group-head');
    const img = document.createElement('img');
    img.src = group[0].thumb || `https://i.ytimg.com/vi/${videoId}/mqdefault.jpg`;
    img.alt = '';
    img.loading = 'lazy';
    const meta = el('div');
    meta.appendChild(el('div', 'ngt', group[0].videoTitle || videoId));
    meta.appendChild(el('div', 'ngm', [group[0].channel, `${group.length} 件`].filter(Boolean).join(' · ')));
    head.append(img, meta);
    box.appendChild(head);

    for (const n of group) {
      const card = el('div', 'note-card');
      card.appendChild(el('div', 'nq', n.text));
      if (n.memo) card.appendChild(el('div', 'nm', n.memo));
      const foot = el('div', 'nf');
      if (n.timestampSec != null) {
        const a = document.createElement('a');
        a.className = 'ts';
        a.textContent = mmssN(n.timestampSec);
        a.href = `https://www.youtube.com/watch?v=${videoId}&t=${Math.floor(n.timestampSec)}s`;
        a.target = '_blank';
        a.rel = 'noopener';
        foot.appendChild(a);
      }
      foot.appendChild(el('span', null, fmtDate(n.createdAt)));
      // まだ PC に取り込まれていない、この端末のノート
      if (mobileNotes.some((m) => m.id === n.id)) {
        const where = !LS.clientId ? '' : outbox.isSent(n.rev) ? '・PCの取り込み待ち' : '・まだPCに送れていません';
        foot.appendChild(el('span', 'src', `スマホ${where}`));
      }
      card.appendChild(foot);
      box.appendChild(card);
    }
  }
}

function openNotes() {
  document.querySelector('.shell').hidden = true;
  $('settingsView').hidden = true;
  $('notesView').hidden = false;
  renderNotes();
  history.pushState({ view: 'notes' }, '');
}

$('openNotes').addEventListener('click', openNotes);
$('closeNotes').addEventListener('click', () => history.back());
$('noteQ').addEventListener('input', (e) => {
  noteTerm = e.target.value;
  renderNotes();
});

/* ------------------------------------------------------------ 設定 */

function openSettings() {
  $('originHint').textContent = location.origin;
  $('clientId').value = LS.clientId;
  $('clientSecret').value = LS.clientSecret;
  $('redirectHint').textContent = REDIRECT_URI;
  renderAuthMode();
  $('apiKey').value = LS.apiKey;
  $('mobileModel').value = LS.model;
  $('videoDetail').value = LS.videoDetail;
  $('shareMode').value = LS.shareMode;
  prepareGoogle();
  renderDiag();
  preloadFonts(); // 「表示」の書体の見本のため（開いたときだけ）
  // 設定は 2ペインでも全画面で出す
  document.querySelector('.shell').hidden = true;
  $('notesView').hidden = true;
  $('settingsView').hidden = false;
  history.pushState({ view: 'settings' }, '');
}

$('openSettings').addEventListener('click', openSettings);

function renderAuthMode() {
  $('authMode').textContent = auth.hasRefreshToken()
    ? '今の状態: 連携を覚えています（開くたびの認証は要りません）'
    : LS.clientSecret
      ? '今の状態: シークレットは保存済み。「Google と連携する」を 1 回押すと、次から認証が要らなくなります'
      : '今の状態: 1 時間ごとに認証が要ります（シークレットを入れると要らなくなります）';
}

$('saveClientId').addEventListener('click', () => {
  LS.clientId = $('clientId').value.trim();
  LS.clientSecret = $('clientSecret').value.trim();
  tokenClient = null; // 作り直させる
  renderAuthMode();
  setStatus($('authStatus'), '保存しました。「Google と連携する」を押してください。');
});

$('saveApiKey').addEventListener('click', () => {
  const key = $('apiKey').value.trim();
  if (key && !isKeyText(key)) {
    setStatus($('apiKeyStatus'), 'キーに使えない文字（全角や空白）が入っています。Google AI Studioから、もう一度コピーしてください。', true);
    return;
  }
  LS.apiKey = key;
  LS.model = $('mobileModel').value.trim();
  setStatus(
    $('apiKeyStatus'),
    LS.apiKey
      ? `保存しました（モデル: ${LS.model}）。YouTube の共有から DARUMA を選べます。`
      : 'キーを空にしました。スマホ側での要約はできません。',
    !LS.apiKey
  );
});

// 動画の読み方・共有したときの動きは、選んだ瞬間に保存する
$('videoDetail').addEventListener('change', () => {
  LS.videoDetail = $('videoDetail').value;
  setStatus($('prefStatus'), '保存しました');
});
$('shareMode').addEventListener('change', () => {
  LS.shareMode = $('shareMode').value;
  setStatus($('prefStatus'), '保存しました');
});

$('signIn').addEventListener('click', async () => {
  try {
    LS.clientId = $('clientId').value.trim();
    LS.clientSecret = $('clientSecret').value.trim();
    tokenClient = null;
    forgetFolder(); // 別のアカウントにつなぎ直すことがある
    if (LS.clientId && LS.clientSecret) {
      // 最初の 1 回だけ Google の画面へ。許可するとこのページに戻り、更新トークンを保存する
      setStatus($('authStatus'), 'Google の画面に移ります…');
      await auth.beginLogin(REDIRECT_URI);
      return;
    }
    auth.forgetAccess();
    await getToken({ interactive: true });
    setStatus($('authStatus'), '連携しました');
    await pullFromDrive();
  } catch (e) {
    setStatus($('authStatus'), e.message, true);
  }
});

$('signOut').addEventListener('click', async () => {
  await auth.signOut();
  forgetFolder();
  renderAuthMode();
  setStatus($('authStatus'), '連携を解除しました');
});

$('clearCache').addEventListener('click', async () => {
  // 消すのは Drive から取り込んだ分だけ。
  // この端末で作った要約は Drive に無いので、消すと取り返しがつかない。
  const meta = await idb.get('archive').catch(() => null);
  for (const f of meta?.months || []) await idb.set(monthCacheKey(f), null);
  await idb.set('archive', null);
  await idb.set('cloud', null);
  cloudItems = [];
  // 「取り込み済み」の覚えも消す。残すと、次の取り込みで「変わっていない」と判断して
  // 何も落とさず、消したまま戻らなくなる。ノートは消していないので、ノートの覚えは残す。
  for (const k of Object.keys(localStorage)) {
    if (k.startsWith('daruma.pulled.') && k !== pulledKey(NOTES_FILE)) localStorage.removeItem(k);
  }
  cacheIncomplete = false;
  driveItems = [];
  generatedAt = 0;
  selectedId = null;
  recomputeItems();
  applyLayout();
  setStatus(
    $('dataStatus'),
    mobileItems.length
      ? `取り込んだ要約を消しました（この端末で作った ${mobileItems.length} 件は残しています）`
      : '取り込んだ要約を消しました'
  );
});

/*
 * アプリ本体の入れ替え。
 *
 * service worker がアプリシェルをキャッシュしているため、更新しても
 * 次に開くまで古い画面が出る。ここで明示的に捨てて読み直せるようにする。
 * （「取り込んだ要約を消す」は要約データだけで、アプリ本体は消えない）
 */
$('updateApp').addEventListener('click', async () => {
  setStatus($('diag'), '更新しています…');
  try {
    // 消すのは、このアプリの分だけ（同じ住所に、ほかのアプリが入っていることがある）
    const here = new URL('./', location.href).href;
    for (const r of await navigator.serviceWorker.getRegistrations()) if (r.scope === here) await r.unregister();
    for (const k of await caches.keys()) if (k.startsWith('daruma-shell-')) await caches.delete(k);
  } catch {
    /* 消せなくても読み直しは試みる */
  }
  location.reload();
});

/** 画面サイズと 2ペインの判定結果。効かないときの切り分けに使う。 */
function renderDiag() {
  const node = $('diag');
  if (!node) return;
  const base = `画面 ${innerWidth} × ${innerHeight} px ／ 2ペイン: ${isWide() ? '有効' : '無効（560×560 以上で有効）'}`;
  setStatus(node, base);
  // 端末に保存してあるアプリの版（sw.js の CACHE）。更新が効いたかを確かめるのに使う
  globalThis.caches
    ?.keys()
    .then((keys) => {
      const v = keys.find((k) => k.startsWith('daruma-shell-'));
      if (v && node.textContent === base) setStatus(node, `アプリ ${v.replace('daruma-shell-', '')} ／ ${base}`);
    })
    .catch(() => {});
}
addEventListener('resize', renderDiag);

$('refresh').addEventListener('click', () => pullFromDrive({ interactive: false }));

/*
 * ホーム画面から戻ってきたときに取り込み直す。
 * 起動時にしか取りに行かないと、PWA を閉じずに放置している間に
 * PC 側で増えた要約が反映されない。
 */
let lastPullAt = 0;
const PULL_MIN_INTERVAL_MS = 60_000;

// 起動のときの読み込みが済んだか。済む前に変えると、読んだ分で上書きされる
let started = false;
let markStarted;
const startUp = new Promise((r) => (markStarted = r));
/** しばらく取り込んでいなければ取り込む（送信待ちも、その中で送る）。取り込んだばかりなら、送信待ちだけを送る */
function catchUp({ quiet = false } = {}) {
  if (!started || document.visibilityState !== 'visible' || !navigator.onLine || !LS.clientId) return;
  if (Date.now() - lastPullAt >= PULL_MIN_INTERVAL_MS) pullFromDrive({ quiet });
  else if (outbox.pending) sendChanges({ quiet: true });
}
document.addEventListener('visibilitychange', () => catchUp());
addEventListener('online', () => {
  renderRequests();
  catchUp({ quiet: true }); // 何も押していないので、Google の画面は出さない
  watchDrive(); // 戻った直後は、まだつながらないことがある。1分おきに送り直す
});
addEventListener('offline', () => renderRequests()); // 「電波が戻ったら送ります」に変える
$('q').addEventListener('input', (e) => {
  term = e.target.value;
  renderList();
});

/* ------------------------------------------------------------ 起動 */

(async () => {
  // Google の許可の画面から戻ってきたときは、URL の ?code= を受け取って消す（共有の判定より先に）
  const login = await finishLoginFromUrl();
  // 共有シート由来かどうかは、他の処理より先に確かめて URL から消しておく。
  // 消す前に他の非同期処理が走ると、再読み込み扱いで二重に要約しかねない。
  const shared = sharedTarget();

  // まずキャッシュを出す。オフラインでもすぐ読める状態にしてから通信する。
  initSplitter();
  // この端末の記録は、一覧を作る前に全部読む（消したものが一瞬出ないように。読めないうちに書いて消さないように）
  const local = await readLocal();
  mobileDeletes = local.deletes || [];
  mobileItems = local.mobile || [];
  mobileRequests = local.requests || [];
  mobileNotes = local.mobileNotes || [];
  loadReadState(local.readState);
  if (localOk) {
    // 送信待ちができる前の版の記録は、送れたか分からない。1つ目の変更として、1回送る
    if (!local.outbox) for (const x of [...mobileRequests, ...mobileNotes]) x.rev ??= 1;
    outbox.open(local.outbox, mobileItems.length + mobileRequests.length + mobileNotes.length + mobileDeletes.length > 0);
  }
  const cached = await loadCachedArchive().catch(() => null);
  if (cached) applyData(cached);
  const cachedCloud = await idb.get('cloud').catch(() => null);
  if (cachedCloud) {
    cloudItems = (cachedCloud.items || []).filter((r) => r && r.videoId && r.quick);
    cloudStatus = cachedCloud.status || null;
  }
  renderCloudStatus();
  // 前回、要約の途中で画面を閉じた分。書きかけを「できた」ことにしない（PC にも送らない）
  for (const r of mobileItems) {
    if (r.status === 'streaming' || r.status === 'starting') {
      r.status = 'error';
      r.error = '途中で止まりました';
    }
  }
  recomputeItems();
  const cachedNotes = await idb.get('notes').catch(() => null);
  if (cachedNotes) applyNotes(cachedNotes);
  renderRequests();
  watchDrive();
  applyLayout();
  started = true;
  markStarted();
  canChange(); // 読めなかったときは、ここで知らせる

  if (shared) {
    handleIncoming(shared);
    if (outbox.pending && navigator.onLine) sendChanges({ quiet: true });
    return; // 共有から来たときは要約が主目的。Drive の取り込みは後回しでよい。
  }

  if (!LS.clientId) {
    setStatus($('status'), '設定から OAuth クライアント ID を登録してください');
    return;
  }
  if (login && !login.ok) {
    // 連携に失敗した直後に取り込みを始めると、その案内で失敗の理由が上書きされて読めない
    setStatus($('status'), login.error, true);
    return;
  }
  if (navigator.onLine) {
    prepareGoogle();
    // 保存済みの許可か更新トークンがあれば、画面を出さずに取り込める
    pullFromDrive({ interactive: false });
  }
})();

async function finishLoginFromUrl() {
  const q = new URLSearchParams(location.search);
  if (!q.has('code') && !q.has('error')) return null;
  let r = null;
  try {
    r = await auth.completeLogin(location.search, REDIRECT_URI);
  } catch (e) {
    r = { ok: false, error: `連携に失敗しました: ${e.message}` };
  }
  if (r) history.replaceState(null, '', location.pathname);
  if (r?.ok) setStatus($('status'), r.gotRefresh ? 'Google と連携しました。次からは開くたびの認証は要りません。' : 'Google と連携しました。');
  return r;
}

/* ------------------------------------------------- 新着（未読）の棚 */

/*
 * 自動で届いた要約（先回り要約・PC に頼んだもの）を、Kindle の新着のように並べる。
 * 「新着」= この機能を使い始めた後に要約され、まだ開いていないもの。
 * 使い始める前の数千件を全部「未読」にしないよう、最初に開いた時刻を境目にする。
 * 既読はこの端末だけで覚える（PC には送らない）。
 */
let readState = { since: 0, read: {} };
let unreadOnly = false;
const READ_KEEP = 5000;

const saveReadState = () => localOk && idb.set('readState', readState).catch(() => {});

function loadReadState(v) {
  if (v && v.since) readState = { since: v.since, read: v.read || {} };
  else {
    readState = { since: Date.now(), read: {} };
    saveReadState();
  }
}

function isUnread(r) {
  if (!r || r.status === 'starting' || r.status === 'streaming' || r.status === 'error') return false;
  if (!(r.quick || r.deep)) return false;
  return summarizedAt(r) > readState.since && !readState.read[r.videoId];
}

const unreadCount = () => items.reduce((n, r) => n + (isUnread(r) ? 1 : 0), 0);

function markRead(videoId) {
  if (readState.read[videoId]) return;
  readState.read[videoId] = Date.now();
  trimRead();
  saveReadState();
  // 行の印を外し、数を出し直す（一覧は作り直さない。スクロール位置を保つ）
  document.querySelector(`#list .row[data-video-id="${CSS.escape(videoId)}"]`)?.classList.remove('unread');
  renderUnread();
}

/**
 * 読んだ記録が増えすぎたら、要約した日の古いものから捨てる。捨てた分は「この時刻より前は読んだ」という境目（since）を
 * 進めて表す（捨てるだけだと、読んだ要約が新着に戻る）。いま一覧に無いものは、いつの要約か分からないので残す。
 */
function trimRead() {
  const over = Object.keys(readState.read).length - READ_KEEP;
  if (over <= 0) return;
  const known = items.filter((r) => readState.read[r.videoId]).sort((a, b) => summarizedAt(a) - summarizedAt(b));
  for (const r of known.slice(0, over)) {
    readState.since = Math.max(readState.since, summarizedAt(r));
    delete readState.read[r.videoId];
  }
}

function renderUnread() {
  const n = unreadCount();
  const btn = $('unreadBtn');
  btn.textContent = `新着 ${n}`;
  btn.hidden = !n && !unreadOnly;
  btn.setAttribute('aria-pressed', String(unreadOnly));
  $('unreadBar').hidden = !unreadOnly;
  $('unreadText').textContent = n ? `まだ開いていない要約 ${n} 件` : '新着はすべて読みました';
  $('markAllRead').hidden = !n;
  // ホーム画面のアイコンに数を出す（対応している端末だけ）
  if (navigator.setAppBadge) (n ? navigator.setAppBadge(n) : navigator.clearAppBadge?.())?.catch?.(() => {});
}

$('unreadBtn').addEventListener('click', () => {
  unreadOnly = !unreadOnly;
  $('list').scrollTop = 0;
  renderUnread();
  renderList();
});
$('markAllRead').addEventListener('click', () => {
  const now = Date.now();
  for (const r of items) if (isUnread(r)) readState.read[r.videoId] = now;
  trimRead();
  saveReadState();
  unreadOnly = false;
  renderUnread();
  renderList();
});

// 信頼度（reliability.js）。表示する層（深掘りがあれば深掘り）で計る
function relOf(r, t = r.deep ? 'deep' : 'quick') {
  return assessSummary({
    text: tidySummary(r[t] || r.quick || r.deep, { durationSec: r.durationSec }),
    source: r.source,
    track: r.track,
    durationSec: r.durationSec,
    check: r.checks?.[t],
    verify: r.verify?.[t],
    gen: r.gen?.[t],
  });
}

/* ------------------------------------------------- 要約を消す */

/*
 * この端末から消し、daruma-mobile.json の deletes で PC に伝える。PC が消して同期すると、
 * daruma-index.json の deleted に載り、Drive の要約ファイルからも消える。
 * PC が当てたもの（deleted に載ったもの）と、古くなったものは、こちらの控えから外す（settleLocal）。
 */
async function deleteSummary(r) {
  if (!canChange()) return;
  if (!window.confirm(`「${r.title || r.videoId}」の要約を削除します。\n\nこのスマホから消え、PC・Drive からも消えます（PC の Chrome が開いているとき）。元に戻せません。\n\n削除しますか？`)) return;
  const at = Date.now();
  mobileDeletes = [{ videoId: r.videoId, at }, ...mobileDeletes.filter((d) => d.videoId !== r.videoId)];
  mobileItems = mobileItems.filter((x) => x.videoId !== r.videoId);
  const saved = await saveLocal({ deletes: mobileDeletes, mobile: mobileItems });
  selectedId = null;
  recomputeItems();
  if (detailOpen) history.back();
  else renderDetailPlaceholder();
  if (saved) setStatus($('status'), '削除しました');
  const sent = await sendChanges();
  if (saved && !sent.sent && sent.why) setStatus($('status'), `削除しました。PCへは、${sent.later ? sent.why : `まだ伝えられていません: ${sent.why}`}`, !sent.later);
}

/** PC の目次を読んだら、この端末で持たなくてよくなったものを片付ける（持ち続けると、送るたびに全部を送る）。 */
function settleLocal() {
  const now = Date.now();
  const before = mobileDeletes.length + mobileItems.length;
  // PC が当てた削除と、古い控え。PC の記録のほうが古ければ、それは前に消したときのもので、今回の分はまだ伝わっていない
  mobileDeletes = mobileDeletes.filter((d) => !((pcDeleted[d.videoId] || 0) >= d.at) && now - (d.at || 0) < DELETE_KEEP_MS);
  // 端末で作った要約のうち、消したものと、同じか新しいものを PC が持っているもの。要約の途中の動画には触らない
  const onPc = new Map(driveItems.filter((r) => r.quick || r.deep).map((r) => [r.videoId, r.updatedAt || 0]));
  mobileItems = mobileItems.filter((r) => r.videoId === running?.videoId || (!isDeleted(r) && !(onPc.get(r.videoId) >= (r.updatedAt || 0))));
  // 控えが減っただけなので、急いで送らなくてよい。次に送るときに一緒に伝わる（PC は同じ削除を二度当てても同じ）
  if (mobileDeletes.length + mobileItems.length !== before) saveLocal({ deletes: mobileDeletes, mobile: mobileItems }, { tell: false });
}

/* ------------------------------------------------- スマホでノートを作る（v0.20.0〜） */

/*
 * 要約の文字を選ぶと、画面の下に「ノートに追加」の帯を出す（Android の選択メニューと重ならないよう下に固定）。
 * ノートは端末に置き、daruma-mobile.json の notes で PC に送る。PC が取り込んで daruma-notes.json に
 * 載ったら、こちらの分は消す（pullFromDrive を参照）。
 */
let pendingSel = '';
document.addEventListener('selectionchange', () => {
  const sel = window.getSelection();
  const text = sel ? sel.toString().trim() : '';
  const anchorNode = sel && sel.anchorNode;
  const inSummary = anchorNode && (anchorNode.nodeType === 1 ? anchorNode : anchorNode.parentElement)?.closest?.('#detail .md');
  if (text.length >= 4 && inSummary && selectedId) {
    pendingSel = text;
    $('noteBar').hidden = false;
  } else if (!text) {
    // 帯を押した瞬間に選択が外れる端末があるので、少し待ってから消す
    setTimeout(() => {
      if (!window.getSelection()?.toString().trim()) $('noteBar').hidden = true;
    }, 400);
  }
});

const firstTs = (text) => {
  const m = String(text).match(/(\d{1,2}):(\d{2})(?::(\d{2}))?/);
  if (!m) return null;
  return m[3] ? +m[1] * 3600 + +m[2] * 60 + +m[3] : +m[1] * 60 + +m[2];
};

async function addMobileNote(withMemo) {
  const text = pendingSel;
  if (!text || !selectedId || !canChange()) return;
  const r = items.find((x) => x.videoId === selectedId) || {};
  let memo = '';
  if (withMemo) {
    const v = window.prompt('メモ（空でも可）', '');
    if (v === null) return;
    memo = v.trim();
  }
  const now = Date.now();
  mobileNotes.unshift({
    id: crypto.randomUUID ? crypto.randomUUID() : `m-${now}-${Math.random().toString(36).slice(2)}`,
    videoId: selectedId,
    videoTitle: r.title || '',
    channel: r.channel || '',
    text,
    memo,
    timestampSec: firstTs(text),
    tier: detailTier === 'deep' ? 'deep' : 'quick',
    createdAt: now,
    updatedAt: now,
  });
  const saved = await saveLocal({ mobileNotes });
  window.getSelection()?.removeAllRanges();
  pendingSel = '';
  $('noteBar').hidden = true;
  if (saved) setStatus($('status'), 'ノートに追加しました');
  const sent = await sendChanges();
  if (saved && !sent.sent && sent.why) setStatus($('status'), `ノートに追加しました。PCへは、${sent.later ? sent.why : `まだ送れていません: ${sent.why}`}`, !sent.later);
}
for (const [id, memo] of [['noteAdd', false], ['noteAddMemo', true]]) {
  // 押した瞬間に選択が外れないよう、既定の動きを止める
  $(id).addEventListener('pointerdown', (e) => e.preventDefault());
  $(id).addEventListener('click', () => addMobileNote(memo));
}

if ('serviceWorker' in navigator) {
  /*
   * 新しい版が入ったら（sw.js が入れ替わったら）、開いた直後なら読み直して新しい画面にする。
   * 何もしないと、更新が届いたあと「もう一度開き直すまで」古い画面のままになる。
   * 要約の途中・共有から来た直後・しばらく使ったあとは、読み直さずに知らせるだけにする。
   */
  const hadController = !!navigator.serviceWorker.controller;
  const bootAt = Date.now();
  let swapped = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!hadController || swapped) return; // 初めて入れたときは読み直さなくてよい
    swapped = true;
    const busy =
      mobileItems.some((r) => r.status === 'streaming' || r.status === 'starting') ||
      !$('chooser').hidden ||
      !$('noteBar').hidden ||
      location.search.length > 0;
    if (!busy && Date.now() - bootAt < 15_000) location.reload();
    else setStatus($('status'), '新しい版が届きました。アプリを開き直すと切り替わります');
  });
  navigator.serviceWorker.register('sw.js').catch(() => {});
}
