/*
 * 表示の大きさ・行間・背景（2026-12〜）。PC の拡張機能（extension/src/ui/display.js）と同じ選択肢・同じ値。
 *
 * 大きさは CSS の zoom を画面全体にかける（文字だけでなく余白やボタンも一緒に変わる。PC と同じ）。
 *   画面の高さ（100dvh）は zoom で一緒に伸び縮みしてしまうので、styles.css で --zoom で割り戻す。
 * 行間は --lh（要約・ノートの本文の line-height）と data-spacing（詰めるときの段落の間隔）。
 * 背景は data-theme（styles.css の色の組）。'auto' のときは付けず、端末の明暗に従う。
 * 書体は --read-font と data-font。要約・ノートの本文だけに効く（下の FONT_FACES）。
 *
 * 設定はこの端末だけに保存する（PC とは画面の大きさが違うので、同期しない）。
 * 開いた瞬間に元の表示が一瞬出ないよう、index.html の <head> でも同じ値を先に当てている。
 */

export const SCALE_MIN = 70;
export const SCALE_MAX = 130;
export const SCALE_STEP = 2;
export const LINE_SPACINGS = { tight: 1.45, normal: 1.72, wide: 2 };
export const COLOR_THEMES = ['auto', 'light', 'sepia', 'green', 'dark'];
/*
 * 書体（2026-12〜）。Kindle のように、要約・ノートの本文だけを変える（ボタンや見出しの帯は変えない）。
 * ゴシック以外は、選んだときだけ Google Fonts から書体を読み込む（書体のファイルを取りに行くだけで、
 * 要約や個人の情報は送らない）。読み込めないとき（オフライン）は、端末にある近い書体で出る。
 * PC（extension/src/ui/display.js）と同じ選択肢・同じ書体。
 */
export const FONT_FACES = {
  gothic: { stack: null, family: null },
  mincho: {
    stack: '"Noto Serif JP", "Noto Serif CJK JP", "Yu Mincho", "YuMincho", "Hiragino Mincho ProN", serif',
    family: 'Noto+Serif+JP:wght@400;600',
  },
  ud: {
    stack: '"BIZ UDPGothic", "Noto Sans JP", "Noto Sans CJK JP", "Yu Gothic UI", sans-serif',
    family: 'BIZ+UDPGothic:wght@400;700',
  },
  maru: {
    stack: '"Zen Maru Gothic", "Hiragino Maru Gothic ProN", "Noto Sans JP", "Noto Sans CJK JP", sans-serif',
    family: 'Zen+Maru+Gothic:wght@400;700',
  },
};
export const FONT_KEYS = Object.keys(FONT_FACES);
export const FONT_LABELS = { gothic: 'ゴシック', mincho: '明朝', ud: 'UD ゴシック', maru: '丸ゴシック' };

/** その書体を読み込む CSS の URL。ゴシック（端末の書体）は null。 */
export function fontCssUrl(key) {
  const f = FONT_FACES[key]?.family;
  return f ? `https://fonts.googleapis.com/css2?family=${f}&display=swap` : null;
}

/** 書体の CSS を <head> に足す（同じものは 1 回だけ）。文字を描くときに要る分だけが落ちてくる。 */
export function loadFont(key) {
  const href = fontCssUrl(key);
  if (!href || typeof document === 'undefined' || !document.head) return;
  const id = `daruma-font-${key}`;
  if (document.getElementById(id)) return;
  const link = document.createElement('link');
  link.id = id;
  link.rel = 'stylesheet';
  link.href = href;
  document.head.appendChild(link);
}
export const DISPLAY_DEFAULTS = { uiScale: 100, lineSpacing: 'normal', colorTheme: 'auto', fontFace: 'gothic' };

export const THEME_LABELS = { auto: '自動', light: '白', sepia: 'セピア', green: '緑', dark: '黒' };
export const SPACING_LABELS = { tight: '詰める', normal: '標準', wide: '広げる' };

// 上の帯（ステータスバー）の色。見出しの帯（--surface）と同じ色にして、境目を出さない
export const BAR_COLORS = { light: '#ffffff', sepia: '#f9f3e3', green: '#e6f2e0', dark: '#1d1c23' };

export const STORE_KEY = 'daruma.display';

export function normalizeDisplay(v = {}) {
  const n = Math.round(Number(v?.uiScale));
  const uiScale = Number.isFinite(n) && n >= SCALE_MIN && n <= SCALE_MAX ? n : DISPLAY_DEFAULTS.uiScale;
  const lineSpacing = Object.hasOwn(LINE_SPACINGS, v?.lineSpacing) ? v.lineSpacing : DISPLAY_DEFAULTS.lineSpacing;
  const colorTheme = COLOR_THEMES.includes(v?.colorTheme) ? v.colorTheme : DISPLAY_DEFAULTS.colorTheme;
  const fontFace = Object.hasOwn(FONT_FACES, v?.fontFace) ? v.fontFace : DISPLAY_DEFAULTS.fontFace;
  return { uiScale, lineSpacing, colorTheme, fontFace };
}

/** 大きさを 1 段階上げる（dir=1）・下げる（dir=-1）。端ではそのまま。 */
export function stepScale(current, dir) {
  const c = normalizeDisplay({ uiScale: current }).uiScale;
  const next = dir > 0 ? Math.floor(c / SCALE_STEP) * SCALE_STEP + SCALE_STEP : Math.ceil(c / SCALE_STEP) * SCALE_STEP - SCALE_STEP;
  return Math.max(SCALE_MIN, Math.min(SCALE_MAX, next));
}

/** いまの背景が暗いか。'auto' のときは端末の設定に従う。 */
export function isDarkTheme(theme, prefersDark) {
  return theme === 'auto' ? !!prefersDark : theme === 'dark';
}

/** 上の帯の色。'auto' のときは端末の明暗で白か黒。 */
export function barColor(theme, prefersDark) {
  if (theme === 'auto') return prefersDark ? BAR_COLORS.dark : BAR_COLORS.light;
  return BAR_COLORS[theme] || BAR_COLORS.light;
}

export function loadDisplay(storage = globalThis.localStorage) {
  try {
    return normalizeDisplay(JSON.parse(storage?.getItem(STORE_KEY) || 'null') || {});
  } catch {
    return normalizeDisplay({});
  }
}

const prefersDark = () =>
  typeof matchMedia === 'function' && matchMedia('(prefers-color-scheme: dark)').matches;

/** 画面に当てる。保存はしない（saveDisplay を使う）。 */
export function applyDisplay(v, root = document.documentElement) {
  const d = normalizeDisplay(v);
  root.style.zoom = d.uiScale === 100 ? '' : String(d.uiScale / 100);
  root.style.setProperty('--zoom', String(d.uiScale / 100));
  root.style.setProperty('--lh', String(LINE_SPACINGS[d.lineSpacing]));
  root.dataset.spacing = d.lineSpacing;
  if (d.colorTheme === 'auto') delete root.dataset.theme;
  else root.dataset.theme = d.colorTheme;
  // 書体は本文（.md・ノート）にだけ効く --read-font で（styles.css）
  const stack = FONT_FACES[d.fontFace].stack;
  if (stack) {
    root.style.setProperty('--read-font', stack);
    root.dataset.font = d.fontFace;
  } else {
    root.style.removeProperty?.('--read-font');
    delete root.dataset.font;
  }
  loadFont(d.fontFace);
  if (typeof document !== 'undefined') {
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', barColor(d.colorTheme, prefersDark()));
  }
  return d;
}

/** 保存して、すぐ当てる。 */
export function saveDisplay(patch, storage = globalThis.localStorage) {
  const d = applyDisplay({ ...loadDisplay(storage), ...patch });
  try {
    storage?.setItem(STORE_KEY, JSON.stringify(d));
  } catch {
    /* 保存できなくても表示は変わる */
  }
  return d;
}

/** いま画面にかかっている倍率。指の位置（画面の px）を CSS の px に直すときに使う。 */
export function currentZoom(root = document.documentElement) {
  return parseFloat(root.style.zoom) || 1;
}

/*
 * 表示の操作（大きさ・行間・背景）を container の中に作る。
 * 設定画面と「Aa」で開く下からのシートの 2 か所に置くので、どちらで変えても両方そろうようにする。
 */
const mounted = new Set();

function h(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
}

function sync() {
  const d = loadDisplay();
  for (const box of mounted) {
    box.querySelector('.dc-val').textContent = `${d.uiScale}%`;
    box.querySelector('.dc-minus').disabled = d.uiScale <= SCALE_MIN;
    box.querySelector('.dc-plus').disabled = d.uiScale >= SCALE_MAX;
    const val = box.querySelector('.dc-val');
    val.disabled = d.uiScale === 100;
    val.title = d.uiScale === 100 ? '' : '押すと標準（100%）に戻す';
    for (const b of box.querySelectorAll('[data-spacing-v]')) b.setAttribute('aria-pressed', String(b.dataset.spacingV === d.lineSpacing));
    for (const b of box.querySelectorAll('[data-theme-v]')) b.setAttribute('aria-pressed', String(b.dataset.themeV === d.colorTheme));
    for (const b of box.querySelectorAll('[data-font-v]')) b.setAttribute('aria-pressed', String(b.dataset.fontV === d.fontFace));
  }
}

export function mountDisplayControls(container) {
  if (!container || mounted.has(container)) return;
  container.replaceChildren();
  container.classList.add('dc');

  const size = h('div', 'dc-row');
  size.appendChild(h('span', 'dc-label', '文字の大きさ'));
  const sg = h('div', 'dc-seg');
  const minus = h('button', 'dc-minus', 'A−');
  minus.setAttribute('aria-label', '小さく');
  // 真ん中の % を押すと標準（100%）に戻す（PC の画面の上の操作と同じ）
  const val = h('button', 'dc-val', '100%');
  const plus = h('button', 'dc-plus', 'A＋');
  plus.setAttribute('aria-label', '大きく');
  sg.append(minus, val, plus);
  size.append(sg);
  minus.addEventListener('click', () => (saveDisplay({ uiScale: stepScale(loadDisplay().uiScale, -1) }), sync()));
  plus.addEventListener('click', () => (saveDisplay({ uiScale: stepScale(loadDisplay().uiScale, 1) }), sync()));
  val.addEventListener('click', () => (saveDisplay({ uiScale: 100 }), sync()));

  const sp = h('div', 'dc-row');
  sp.appendChild(h('span', 'dc-label', '行間'));
  const spg = h('div', 'dc-seg');
  for (const k of Object.keys(LINE_SPACINGS)) {
    const b = h('button', null, SPACING_LABELS[k]);
    b.dataset.spacingV = k;
    b.addEventListener('click', () => (saveDisplay({ lineSpacing: k }), sync()));
    spg.appendChild(b);
  }
  sp.appendChild(spg);

  const th = h('div', 'dc-row');
  th.appendChild(h('span', 'dc-label', '背景'));
  const tg = h('div', 'dc-themes');
  for (const k of COLOR_THEMES) {
    const b = h('button', 'dc-theme');
    b.dataset.themeV = k;
    b.setAttribute('aria-label', THEME_LABELS[k]);
    const sw = h('span', 'dc-swatch');
    sw.dataset.swatch = k;
    b.append(sw, h('span', 'dc-tname', THEME_LABELS[k]));
    b.addEventListener('click', () => (saveDisplay({ colorTheme: k }), sync()));
    tg.appendChild(b);
  }
  th.appendChild(tg);

  // 書体（Kindle のように、それぞれの書体で見本を出す）。見本の書体は、操作を開いたときに preloadFonts で読み込む
  const ft = h('div', 'dc-row');
  ft.appendChild(h('span', 'dc-label', '書体'));
  const fg = h('div', 'dc-fonts');
  for (const k of FONT_KEYS) {
    const b = h('button', 'dc-font');
    b.dataset.fontV = k;
    b.setAttribute('aria-label', FONT_LABELS[k]);
    const sample = h('span', 'dc-fsample', '亜あ');
    sample.style.fontFamily = FONT_FACES[k].stack || '';
    b.append(sample, h('span', 'dc-tname', FONT_LABELS[k]));
    b.addEventListener('click', () => (saveDisplay({ fontFace: k }), sync()));
    fg.appendChild(b);
  }
  ft.appendChild(fg);

  container.append(size, sp, th, ft);
  mounted.add(container);
  sync();
}

/** 書体の見本を出す前に（「Aa」のシート・設定を開いたとき）。起動しただけでは Google Fonts に取りに行かない */
export function preloadFonts() {
  for (const k of FONT_KEYS) loadFont(k);
}

let installed = false;
/** 起動時に一度。保存してある値を当て、端末の明暗が変わったら上の帯の色を合わせ直す。 */
export function installDisplay() {
  if (installed || typeof document === 'undefined') return;
  installed = true;
  applyDisplay(loadDisplay());
  if (typeof matchMedia === 'function') {
    matchMedia('(prefers-color-scheme: dark)').addEventListener?.('change', () => applyDisplay(loadDisplay()));
  }
  // 別のタブ（ブラウザで開いているとき）で変えた分も合わせる
  addEventListener('storage', (e) => {
    if (e.key === STORE_KEY) {
      applyDisplay(loadDisplay());
      sync();
    }
  });
}
