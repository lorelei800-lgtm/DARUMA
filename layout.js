/*
 * 画面の組み立て。1画面と2ペインの切り替え、境目の幅、戻る操作、表示（Aa）のシート。
 */

import { installDisplay, mountDisplayControls, currentZoom, preloadFonts } from './display.js';
import { $ } from './dom.js';
import { renderDetailPlaceholder } from './detail.js';
import { renderDiag } from './settings.js';
import { S } from './state.js';

// 表示（文字の大きさ・行間・背景）。boot.js が先に当ててあるので、ここでは検査し直して合わせるだけ
installDisplay();

/*
 * 画面が広いとき（Galaxy Z Fold を開いた状態やタブレット）は
 * 一覧と要約を横に並べる。閉じれば 1 画面に戻る。
 */
// styles.css の 2ペイン用メディアクエリと必ず同じ条件にすること。
// ずれると「CSS は横並びなのに JS が片方を隠す」状態になる。
const WIDE = matchMedia('(min-width: 560px) and (min-height: 560px)');
export const isWide = () => WIDE.matches;

/** 1画面のときだけ、戻るで一覧に帰れるように履歴を積む。 */
export function pushDetailState() {
  if (history.state?.view !== 'detail') history.pushState({ view: 'detail' }, '');
}

/**
 * 折りたたみ・展開で画面の組み立て方が変わるので、その都度整える。
 * 特に「詳細を開いたまま折りたたむ」を取りこぼすと、
 * 一覧と詳細が縦に積み重なって表示されてしまう。
 */
export function applyLayout() {
  if (isWide()) {
    $('listView').hidden = false;
    $('detailView').hidden = false;
    if (!S.selectedId) renderDetailPlaceholder();
    return;
  }
  if (S.detailOpen && S.selectedId) {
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

export function initSplitter() {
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
  if (!isWide() && S.selectedId) S.detailOpen = true;
  applyLayout();
  renderDiag();
});

export function closeOverlay() {
  $('settingsView').hidden = true;
  $('notesView').hidden = true;
  document.querySelector('.shell').hidden = false;
  // 一覧へ帰ったので、この後に折りたたんでも詳細を開き直さない。
  // 選択自体は残しておき、開いたときに右側へ出す。
  S.detailOpen = false;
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
