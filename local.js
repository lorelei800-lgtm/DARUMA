/*
 * この端末にしか無いもの（要約・PC への頼みごと・ノート・消した要約の控え）は、
 * 起動のときにまとめて読み、変えたら saveLocal で書き、sendChanges（send.js）で Drive に送る。
 *
 * 起動のときに読めなかったら、その回は何も書かず、送りもしない。読めなかっただけなのに
 * 「1件も無い」とみなして書くと、端末の分も Drive の分も消してしまう。
 */

import { createOutbox } from './outbox.js';
import { uploadMobile } from './drive.js';
import { setStatus, $ } from './dom.js';
import { S } from './state.js';

// 要約データは数MBになりうるので localStorage ではなく IndexedDB に置く。
export const idb = {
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

const LOCAL_KEYS = ['mobile', 'requests', 'mobileNotes', 'deletes', 'outbox', 'readState'];
const LOCAL_BROKEN = '端末の記録を読めませんでした。アプリを開き直してください。読めるまで、この端末での変更は受け付けません';
export let localOk = false; // 送信待ちを送れなかったわけ（送れたら空）
export const outbox = createOutbox({ upload: (how) => uploadMobile(how), save: () => idb.set('outbox', outbox.record()).catch(() => {}) });

export async function readLocal() {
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
export function canChange() {
  if (!localOk) setStatus($('status'), LOCAL_BROKEN, true);
  return localOk;
}

/**
 * 端末の記録を書く。書けなければ、わけを画面に出して false。
 * tell: PC にも伝えるもの。送信待ちの番号を、同じ取引で進める（片方だけ残ると送り忘れる）。
 */
export async function saveLocal(values, { tell = true } = {}) {
  if (!localOk) return false;
  if (tell) {
    const n = outbox.change();
    // それぞれが送れたかを画面に出すため、どの変更で入ったかを付けておく
    for (const x of [...S.mobileRequests, ...S.mobileNotes]) x.rev ??= n;
  }
  try {
    await idb.setAll({ ...values, outbox: outbox.record() });
    return true;
  } catch (e) {
    setStatus($('status'), `端末に保存できませんでした。空き容量を確かめてください（${e?.name || '原因不明'}）`, true);
    return false;
  }
}
