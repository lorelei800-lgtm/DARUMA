/*
 * 送信待ち（outbox.js）を Drive に送る。
 */

import { isNetError } from './net.js';
import { LS } from './state.js';
import { outbox } from './local.js';
import { renderRequests, watchDrive } from './requests.js';
import { $ } from './dom.js';
import { renderNotes } from './notes.js';

export const WHEN_ONLINE = '電波が戻ったら送ります'; // 起動のときに読めたか
export let notSentWhy = '';

/**
 * 送信待ちを Drive に送る。返り値は { sent } か { sent: false, why, later }。
 * 送れなくても待ちに残っていて、電波が戻ったとき・開いたとき・取り込むときと、画面を見ている間は1分おきに送り直す。
 *   later: 待っていれば送れる（電波・混み合い）   それ以外は、利用者が直す必要がある（連携が切れた等）
 */
export async function sendChanges(how) {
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
