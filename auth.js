/*
 * Google の許可を覚えておき、開くたびに認証の画面を出さないための部品。
 *
 * 2 つの段がある:
 *   1. 受け取った許可（アクセストークン。1 時間有効）を端末に保存する。
 *      1 時間以内に開き直したり更新したりしても、認証の画面は出ない。
 *   2. クライアント シークレットが設定されていれば、最初の 1 回だけ Google の画面で許可をもらい、
 *      「更新トークン」を端末に保存する。以後は画面を出さずに、裏で新しい許可を受け取る。
 *      （Google のトークンの窓口は、ブラウザから直接呼べる。CORS が許されている）
 *
 * 更新トークン・シークレットはこの端末の localStorage にだけ置く。送り先は Google だけ。
 * fetch と保存先を差し替えられるようにしてあるのは、テストのため。
 */

import { fetchWithin, LIMITS } from './net.js';

export const AUTH_ENDPOINT = 'https://accounts.google.com/o/oauth2/v2/auth';
export const TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token';
export const REVOKE_ENDPOINT = 'https://oauth2.googleapis.com/revoke';

const K = {
  access: 'daruma.accessToken', // { token, exp }
  refresh: 'daruma.refreshToken',
  pending: 'daruma.oauthPending', // { state, verifier, at }
};
// 期限の少し前に新しいものへ替える
const EARLY_MS = 2 * 60 * 1000;
const PENDING_MAX_MS = 15 * 60 * 1000;

/** 許可が切れていて、利用者がもう一度「連携する」を押す必要がある */
export class ReconnectNeeded extends Error {
  constructor(message) {
    super(message);
    this.name = 'ReconnectNeeded';
  }
}

const b64url = (bytes) =>
  btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');

export function randomString(cryptoImpl = globalThis.crypto, n = 32) {
  const a = new Uint8Array(n);
  cryptoImpl.getRandomValues(a);
  return b64url(a);
}

export async function pkceChallenge(verifier, cryptoImpl = globalThis.crypto) {
  const digest = await cryptoImpl.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  return b64url(new Uint8Array(digest));
}

export function createAuth({
  storage = globalThis.localStorage,
  fetchImpl = (url, init) => fetchWithin(url, init, { first: LIMITS.auth }),
  cryptoImpl = globalThis.crypto,
  now = () => Date.now(),
  getClientId,
  getClientSecret,
  scope,
}) {
  let mem = null; // { token, exp }
  let refreshing = null;

  const readJson = (k) => {
    try {
      return JSON.parse(storage.getItem(k) || 'null');
    } catch {
      return null;
    }
  };

  function cachedToken() {
    const t = mem || readJson(K.access);
    if (t && t.token && now() < t.exp - EARLY_MS) {
      mem = t;
      return t.token;
    }
    return null;
  }

  function saveToken(token, expiresInSec) {
    mem = { token, exp: now() + (Number(expiresInSec) || 3600) * 1000 };
    storage.setItem(K.access, JSON.stringify(mem));
    return token;
  }

  const hasRefreshToken = () => !!storage.getItem(K.refresh);
  const canUseRefresh = () => !!(getClientId() && getClientSecret());

  async function postForm(url, params) {
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(params).toString(),
    });
    let body = null;
    try {
      body = await res.json();
    } catch {
      body = null;
    }
    return { ok: res.ok, status: res.status, body: body || {} };
  }

  async function refreshNow() {
    const refresh_token = storage.getItem(K.refresh);
    const r = await postForm(TOKEN_ENDPOINT, {
      grant_type: 'refresh_token',
      refresh_token,
      client_id: getClientId(),
      client_secret: getClientSecret(),
    });
    if (r.ok && r.body.access_token) {
      if (r.body.refresh_token) storage.setItem(K.refresh, r.body.refresh_token);
      return saveToken(r.body.access_token, r.body.expires_in);
    }
    // 取り消された・期限切れ（「テスト中」のアプリは 7 日で切れる）・シークレット違い
    if (r.body.error === 'invalid_grant' || r.body.error === 'invalid_client' || r.body.error === 'unauthorized_client') {
      storage.removeItem(K.refresh);
      throw new ReconnectNeeded(
        r.body.error === 'invalid_grant'
          ? 'Google との連携が切れました。設定から「Google と連携する」を押してください。'
          : 'クライアント ID かシークレットが違うようです。設定を確かめて、連携し直してください。'
      );
    }
    throw new Error(`Google から許可を受け取れませんでした（${r.body.error_description || r.body.error || r.status}）`);
  }

  /**
   * 使える許可を返す。保存済み → 更新トークン → null（呼び出し側が昔の方式に任せる）の順。
   */
  async function silentToken() {
    const c = cachedToken();
    if (c) return c;
    if (hasRefreshToken() && canUseRefresh()) {
      if (!refreshing) refreshing = refreshNow().finally(() => (refreshing = null));
      return refreshing;
    }
    return null;
  }

  /** 最初の 1 回の許可の画面へ移る（この画面に戻ってくる）。 */
  async function beginLogin(redirectUri, { assign = (u) => globalThis.location.assign(u) } = {}) {
    const verifier = randomString(cryptoImpl, 48);
    const state = randomString(cryptoImpl, 16);
    storage.setItem(K.pending, JSON.stringify({ state, verifier, at: now() }));
    const p = new URLSearchParams({
      client_id: getClientId(),
      redirect_uri: redirectUri,
      response_type: 'code',
      scope,
      access_type: 'offline', // 更新トークンをもらう
      prompt: 'consent', // 前に許可していても、更新トークンを必ず出してもらう
      include_granted_scopes: 'true',
      code_challenge: await pkceChallenge(verifier, cryptoImpl),
      code_challenge_method: 'S256',
      state,
    });
    const url = `${AUTH_ENDPOINT}?${p}`;
    assign(url);
    return url;
  }

  /**
   * Google から戻ってきた URL の ?code= を受け取る。
   * 戻り値: null（関係ない URL）| { ok: true } | { ok: false, error }
   */
  async function completeLogin(search, redirectUri) {
    const q = new URLSearchParams(search);
    const code = q.get('code');
    const error = q.get('error');
    const state = q.get('state');
    if (!code && !error) return null;
    const pending = readJson(K.pending);
    // 自分が始めたものでなければ、何もしない（よその誘導を受け付けない）
    if (!pending) return null;
    storage.removeItem(K.pending);
    if (!state || pending.state !== state) return { ok: false, error: '連携の確認が合いませんでした。もう一度お試しください。' };
    if (now() - pending.at > PENDING_MAX_MS) return { ok: false, error: '時間が経ちすぎました。もう一度「Google と連携する」を押してください。' };
    if (error) return { ok: false, error: error === 'access_denied' ? '許可されませんでした。' : `Google の画面でエラー: ${error}` };

    const r = await postForm(TOKEN_ENDPOINT, {
      grant_type: 'authorization_code',
      code,
      redirect_uri: redirectUri,
      client_id: getClientId(),
      client_secret: getClientSecret(),
      code_verifier: pending.verifier,
    });
    if (!r.ok || !r.body.access_token) {
      return { ok: false, error: `許可を受け取れませんでした（${r.body.error_description || r.body.error || r.status}）` };
    }
    if (r.body.refresh_token) storage.setItem(K.refresh, r.body.refresh_token);
    saveToken(r.body.access_token, r.body.expires_in);
    return { ok: true, gotRefresh: !!r.body.refresh_token };
  }

  /** 連携の解除。端末の記録を消し、Google 側の許可も取り消す。 */
  async function signOut() {
    const t = storage.getItem(K.refresh) || (mem || readJson(K.access))?.token;
    mem = null;
    storage.removeItem(K.access);
    storage.removeItem(K.refresh);
    storage.removeItem(K.pending);
    if (t) await postForm(REVOKE_ENDPOINT, { token: t }).catch(() => {});
  }

  /** 古い方式（Google のライブラリ）で受け取った許可も保存しておく */
  const remember = (token, expiresInSec) => saveToken(token, expiresInSec);
  const forgetAccess = () => {
    mem = null;
    storage.removeItem(K.access);
  };

  return { silentToken, beginLogin, completeLogin, signOut, remember, forgetAccess, hasRefreshToken, canUseRefresh, cachedToken };
}
