/*
 * 要約を1つ開いた画面。
 */

import { mmss, ymd } from './format.js';
import { renderMarkdown } from './markdown.js';
import { tidySummary } from './tidy.js';
import { gradeLabel, reasonTexts } from './reliability.js';
import { $, el, fmtTokens, timeLink } from './dom.js';
import { markRead } from './unread.js';
import { isWide, pushDetailState } from './layout.js';
import { relOf } from './list.js';
import { deleteSummary } from './data.js';
import { running, runSummarize } from './run.js';
import { S, LS } from './state.js';
import { requestOnPc } from './requests.js';

function markSelection() {
  for (const row of document.querySelectorAll('#list .row')) {
    row.setAttribute('aria-selected', String(row.dataset.videoId === S.selectedId));
  }
}

export function renderDetailPlaceholder() {
  $('detailTitle').textContent = '';
  $('detail').replaceChildren(el('div', 'detail-placeholder', '左の一覧から選んでください'));
}

export function openDetail(r) {
  markRead(r.videoId);
  S.selectedId = r.videoId;
  S.detailTier = r.deep ? 'deep' : 'quick';
  renderDetail(r);
  markSelection();
  $('settingsView').hidden = true;
  $('detailView').hidden = false;
  $('detail').scrollTop = 0;

  // 2ペインのときは一覧を残したまま右側だけ差し替える。
  // 戻る操作も要らないので履歴も積まない。
  if (isWide()) return;

  S.detailOpen = true;
  $('listView').hidden = true;
  pushDetailState();
}

export function renderDetail(r) {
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
    mmss(r.durationSec || null),
    r.source === 'video-native' ? '動画解析' : r.lang ? `字幕 ${r.lang}` : null,
    r.cloud ? 'クラウド' : null,
    // スマホで要約したときに読んだ量（利用料の目安）
    r.tokensIn ? `${fmtTokens(r.tokensIn)} トークン` : null,
    ymd(r.updatedAt),
  ].filter(Boolean)) {
    chips.appendChild(el('span', 'chip', bit));
  }
  // 信頼度（reliability.js）。B・C なら理由も 1 行で出す。印を押すと理由を全部出す
  if ((r.quick || r.deep) && !r.error && !['starting', 'streaming'].includes(r.status)) {
    const t = S.detailTier === 'deep' && r.deep ? 'deep' : 'quick';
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
      b.setAttribute('aria-pressed', String(S.detailTier === v));
      b.addEventListener('click', () => {
        S.detailTier = v;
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
  } else if (running.has(r.videoId)) {
    const stop = el('button', 'btn', '中止');
    const ctl = running.get(r.videoId);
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

  const text = S.detailTier === 'deep' ? r.deep || r.quick : r.quick || r.deep;
  // 書き終わった要約は、形を機械的に直して出す（PC で作った前の要約も直って見える。tidy.js）
  const body = renderMarkdown(r.status === 'streaming' || r.status === 'starting' ? text : tidySummary(text, { durationSec: r.durationSec }), timeLink(r.videoId));
  box.appendChild(body);

  // PC で交わした質問と回答。要約の下に続けて出す。
  for (const turn of r.chat || []) {
    const q = el('div', 'chat-q');
    q.appendChild(el('span', 'chat-label', 'Q'));
    q.appendChild(el('span', 'chat-qtext', turn.q));
    box.appendChild(q);
    if (turn.a) box.appendChild(renderMarkdown(turn.a, timeLink(r.videoId)));
  }
  // 生成中はここだけ差し替える。全体を作り直すとスクロール位置が飛ぶ。
  streamBodyNode = body;

  if (r.status === 'streaming' || r.status === 'starting') box.appendChild(waitingNote(r));
}

const LONG_WAIT_MS = 3 * 60_000;

/** 待っている間の知らせ。止まって見えないように、たった時間を1秒ごとに進める。長くかかっていたら、PC に頼む道も出す */
function waitingNote(r) {
  const box = el('div', 'waiting');
  const now = el('p');
  const how = el('p', 'sub');
  const pc = el('button', 'btn', 'やめてPCに頼む');
  pc.addEventListener('click', () => {
    running.get(r.videoId)?.abort();
    requestOnPc(r.videoId, r);
  });
  box.append(now, how, pc);

  const tick = () => {
    const ms = Date.now() - (r.updatedAt || 0); // 要約の途中は、始めた時刻
    const long = ms > LONG_WAIT_MS && !!LS.clientId;
    now.textContent = `${r.status === 'starting' ? '動画を読み込んでいます…' : '要約中…'} ${mmss(ms / 1000)}`;
    how.textContent = !navigator.onLine
      ? '電波がありません。つながったら受け取ります。'
      : long
        ? '時間がかかっています。PCは字幕を読むので、早く終わることがあります。'
        : r.job
          ? '長い動画は数分かかります。画面を閉じても進み、次に開いたときに受け取ります。'
          : '長い動画は数分かかります。終わるまで、この画面を開いておいてください。';
    pc.hidden = !long;
  };
  tick();
  const timer = setInterval(() => (box.isConnected ? tick() : clearInterval(timer)), 1000);
  return box;
}

// 生成中の本文ノード。renderDetail が張り替えるたびに更新する。
let streamBodyNode = null;

export function updateStreamBody(r) {
  if (!streamBodyNode || S.selectedId !== r.videoId) return;
  const next = renderMarkdown(r.quick, timeLink(r.videoId));
  streamBodyNode.replaceWith(next);
  streamBodyNode = next;
}
