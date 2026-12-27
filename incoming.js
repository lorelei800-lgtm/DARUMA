/*
 * 共有シート・URL 欄から来た動画を受けて、どこで要約するかを決める。
 */

import { fetchOEmbed } from './summarize.js';
import { videoIdFrom } from './videoId.js';
import { $, setStatus } from './dom.js';
import { S, startUp, LS } from './state.js';
import { openDetail } from './detail.js';
import { requestOnPc } from './requests.js';
import { running, runSummarize } from './run.js';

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

/* ------------------------------------------------- どこで要約するか */

/**
 * 共有シート・URL 欄から来た動画。設定（毎回選ぶ・PC に頼む・スマホで要約）に従う。
 * もう要約がある動画は、要約し直さずにそれを開く。
 */
export async function handleIncoming(input) {
  const videoId = videoIdFrom(input);
  if (!videoId) {
    setStatus($('status'), 'YouTube の動画URLとして読み取れませんでした', true);
    return;
  }
  await startUp; // 開いた直後に貼ったとき
  if (running.has(videoId)) return runSummarize(videoId); // もう要約している。その画面を開くだけ
  const have = S.items.find((r) => r.videoId === videoId && (r.quick || r.deep) && r.status !== 'error');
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
    ? 'Gemini が動画を直接読みます。PC が無くても読めますが、利用料は多めで、長い動画は数分かかります'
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
export function sharedTarget() {
  const p = new URLSearchParams(location.search);
  const raw = [p.get('url'), p.get('text'), p.get('title')].filter(Boolean).join('\n');
  if (!raw) return null;
  history.replaceState(null, '', location.pathname);
  return videoIdFrom(raw);
}
