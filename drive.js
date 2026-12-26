/*
 * Drive にある要約のファイルを読む・この端末の分を上げる。
 */

import { fetchWithin, netError, LIMITS } from './net.js';
import { auth, getToken } from './google.js';
import { saveLocal, idb } from './local.js';
import { S } from './state.js';

// PC の拡張機能（v0.13〜）は、要約を「要約した月」ごとのファイルに分けて書く。
//   daruma-index.json    目次（全件数と、月ごとのファイル名・件数）
//   daruma-YYYY-MM.json  その月の要約
// 1件増えても変わるのはその月のファイルだけなので、こちらも変わった月だけ落とせばよい。
// 目次が無いとき（PC が v0.12 まで）は、全件入りの daruma-archive.json を読む。
export const INDEX_FILE = 'daruma-index.json';
const MONTH_FILE = /^daruma-\d{4}-\d{2}\.json$/;
const DATA_FILE = 'daruma-archive.json';
export const NOTES_FILE = 'daruma-notes.json';
// スマホで作った要約はこの別ファイルに書く。PC が書く daruma-archive.json を
// 両側から書くと衝突するので、書き手を1つに保ったまま合流させる。
const MOBILE_FILE = 'daruma-mobile.json';
// クラウド（Google Apps Script、cloud/daruma-cloud.gs）が、PC が閉じている間に要約して書くファイル。読むだけ
export const CLOUD_FILE = 'daruma-cloud.json';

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
        if (S.mobileItems.length + S.mobileRequests.length + S.mobileNotes.length + S.mobileDeletes.length) await saveLocal({});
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
export async function findDriveFile(token, name, { mine = false } = {}) {
  const files = await searchDrive(token, name, folder).catch((e) => {
    if (folder && e.status === 404) return []; // 覚えていたフォルダが、もう無い
    throw e;
  });
  return files.find((f) => f.ownedByMe) || (mine ? null : files[0]) || null;
}

export function forgetFolder() {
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
export async function fetchIfChanged(token, f, { force = false } = {}) {
  if (!f) return { missing: true };
  const stamp = driveStamp(f);
  if (!force && localStorage.getItem(pulledKey(f.name)) === stamp) return { unchanged: true };
  const data = await (await driveFetch(`https://www.googleapis.com/drive/v3/files/${f.id}?alt=media`, token)).json();
  return { data, commit: () => localStorage.setItem(pulledKey(f.name), stamp) };
}

const monthCacheKey = (name) => `m:${name}`;
// 端末に覚えた月のファイルが欠けている（保存の途中で閉じた等）。次の取り込みで必ず落とし直す。
export let cacheIncomplete = false;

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
export async function loadCachedArchive() {
  const a = await idb.get('archive').catch(() => null);
  if (!a) return null;
  if (!Array.isArray(a.months)) return a; // PC が v0.12 までのときの全件ファイル
  const parts = await Promise.all(a.months.map((f) => idb.get(monthCacheKey(f)).catch(() => null)));
  cacheIncomplete = parts.some((p) => !p);
  return assembleMonths(a, parts);
}

/** Drive から取り込んで、端末に覚えている分を捨てる（ノートは残す） */
export async function forgetArchive() {
  const meta = await idb.get('archive').catch(() => null);
  for (const f of meta?.months || []) await idb.set(monthCacheKey(f), null);
  await idb.set('archive', null);
  await idb.set('cloud', null);
  // 「取り込み済み」の覚えも消す。残すと、次の取り込みで「変わっていない」と判断して
  // 何も落とさず、消したまま戻らなくなる。ノートは消していないので、ノートの覚えは残す。
  for (const k of Object.keys(localStorage)) {
    if (k.startsWith('daruma.pulled.') && k !== pulledKey(NOTES_FILE)) localStorage.removeItem(k);
  }
  cacheIncomplete = false;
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
export async function fetchArchiveFromDrive(token, { force = false } = {}) {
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
export async function uploadMobile({ token, quiet = false, taken }) {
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
    count: S.mobileItems.length,
    // 生成途中や失敗したものは送らない。PC 側に半端な要約を混ぜない。
    items: S.mobileItems.filter((r) => r.status === 'done' && r.quick),
    // PC に頼んだ動画（PC の拡張機能が数分おきに見て要約する）
    requests: S.mobileRequests.map(({ videoId, title, channel, at }) => ({ videoId, title, channel, at })),
    // この端末で作ったノート（PC が取り込む）
    notes: S.mobileNotes.map(({ rev, ...n }) => n),
    // この端末で消した要約（PC が当てて、Drive からも消す）
    deletes: S.mobileDeletes,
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
