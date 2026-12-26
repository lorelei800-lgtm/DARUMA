/*
 * Google の許可をもらう（Drive を読み書きするため）。更新トークンの扱いは auth.js。
 */

import { createAuth } from './auth.js';
import { LIMITS } from './net.js';
import { LS } from './state.js';
import { setStatus, $ } from './dom.js';

// drive.file は「このアプリが作ったファイル」だけを扱える権限。
// Drive 全体への書き込み権限は要らない。
const SCOPE = [
  'https://www.googleapis.com/auth/drive.readonly',
  'https://www.googleapis.com/auth/drive.file',
].join(' ');
// Google の許可が戻ってくる先（このページ自身）。Google Cloud の「承認済みのリダイレクト URI」に登録する
export const REDIRECT_URI = location.origin + location.pathname;
/** 1 時間ごとに許可をもらう方式で使う、Google の部品（initTokenClient の返り値） */
let tokenClient = null;

export const auth = createAuth({
  getClientId: () => LS.clientId,
  getClientSecret: () => LS.clientSecret,
  scope: SCOPE,
});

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
export const prepareGoogle = () => void (!(auth.hasRefreshToken() && auth.canUseRefresh()) && navigator.onLine && loadGoogle().catch(() => {}));

/** クライアント ID を変えたとき。次に使うときに作り直す */
export const resetGoogle = () => void (tokenClient = null);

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

export async function getToken({ interactive = false } = {}) {
  // 保存済みの許可 → 更新トークンで裏で受け取る、の順。どちらも無いときだけ Google のライブラリに頼る
  const silent = await auth.silentToken();
  if (silent) return silent;
  return requestToken({ interactive });
}

export async function finishLoginFromUrl() {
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
