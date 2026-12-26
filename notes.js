/*
 * ノート。読む画面と、要約の文字を選んで作るところ。
 */

import { mmss, ymd, searchKey } from './format.js';
import { $, el, setStatus } from './dom.js';
import { S, LS } from './state.js';
import { outbox, canChange, saveLocal } from './local.js';
import { sendChanges } from './send.js';

let noteTerm = ''; // 探す言葉

export function applyNotes(nd) {
  S.notesData = (nd?.notes || []).slice();
  if (!$('notesView').hidden) renderNotes();
}

// PC から届いたノートと、この端末で作ってまだ PC に取り込まれていないノート
function allNotes() {
  const pcIds = new Set(S.notesData.map((n) => n.id));
  return [...S.mobileNotes.filter((n) => !pcIds.has(n.id)), ...S.notesData].sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
}

function filteredNotes() {
  const q = searchKey(noteTerm);
  const list = allNotes();
  if (!q) return list;
  return list.filter((n) => searchKey(`${n.text} ${n.memo} ${n.videoTitle} ${n.channel}`).includes(q));
}

export function renderNotes() {
  const box = $('noteList');
  box.replaceChildren();
  const rows = filteredNotes();

  if (!S.notesData.length && !S.mobileNotes.length) {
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
        a.textContent = mmss(n.timestampSec);
        a.href = `https://www.youtube.com/watch?v=${videoId}&t=${Math.floor(n.timestampSec)}s`;
        a.target = '_blank';
        a.rel = 'noopener';
        foot.appendChild(a);
      }
      foot.appendChild(el('span', null, ymd(n.createdAt)));
      // まだ PC に取り込まれていない、この端末のノート
      if (S.mobileNotes.some((m) => m.id === n.id)) {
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
  if (text.length >= 4 && inSummary && S.selectedId) {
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
  if (!text || !S.selectedId || !canChange()) return;
  const r = S.items.find((x) => x.videoId === S.selectedId) || {};
  let memo = '';
  if (withMemo) {
    const v = window.prompt('メモ（空でも可）', '');
    if (v === null) return;
    memo = v.trim();
  }
  const now = Date.now();
  S.mobileNotes.unshift({
    id: crypto.randomUUID ? crypto.randomUUID() : `m-${now}-${Math.random().toString(36).slice(2)}`,
    videoId: S.selectedId,
    videoTitle: r.title || '',
    channel: r.channel || '',
    text,
    memo,
    timestampSec: firstTs(text),
    tier: S.detailTier === 'deep' ? 'deep' : 'quick',
    createdAt: now,
    updatedAt: now,
  });
  const saved = await saveLocal({ mobileNotes: S.mobileNotes });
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
