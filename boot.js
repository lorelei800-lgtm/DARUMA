/*
 * 表示（文字の大きさ・行間・背景）を、画面を描く前に当てる。
 * app.js（display.js）は読み込みが後なので、ここで当てないと元の表示が一瞬出る。値の検査は display.js でやり直す。
 * index.html の <head> から、本文より先に読む（async・defer・module にしない）。
 */
(function () {
  try {
    var d = JSON.parse(localStorage.getItem('daruma.display') || 'null');
    if (!d) return;
    var r = document.documentElement;
    var lh = { tight: 1.45, normal: 1.72, wide: 2 }[d.lineSpacing];
    var z = Number(d.uiScale);
    if (z >= 70 && z <= 130 && z !== 100) {
      r.style.zoom = String(z / 100);
      r.style.setProperty('--zoom', String(z / 100));
    }
    if (lh) {
      r.style.setProperty('--lh', String(lh));
      r.dataset.spacing = d.lineSpacing;
    }
    // 書体（要約・ノートの本文）。display.js の FONT_FACES と同じ
    var font = {
      mincho: ['"Noto Serif JP", "Noto Serif CJK JP", "Yu Mincho", "YuMincho", "Hiragino Mincho ProN", serif', 'Noto+Serif+JP:wght@400;600'],
      ud: ['"BIZ UDPGothic", "Noto Sans JP", "Noto Sans CJK JP", "Yu Gothic UI", sans-serif', 'BIZ+UDPGothic:wght@400;700'],
      maru: ['"Zen Maru Gothic", "Hiragino Maru Gothic ProN", "Noto Sans JP", "Noto Sans CJK JP", sans-serif', 'Zen+Maru+Gothic:wght@400;700']
    }[d.fontFace];
    if (font) {
      r.style.setProperty('--read-font', font[0]);
      r.dataset.font = d.fontFace;
      var link = document.createElement('link');
      link.id = 'daruma-font-' + d.fontFace;
      link.rel = 'stylesheet';
      link.href = 'https://fonts.googleapis.com/css2?family=' + font[1] + '&display=swap';
      document.head.appendChild(link);
    }
    var bar = { light: '#ffffff', sepia: '#f9f3e3', green: '#e6f2e0', dark: '#1d1c23' }[d.colorTheme];
    if (bar) {
      r.dataset.theme = d.colorTheme;
      document.querySelector('meta[name="theme-color"]').setAttribute('content', bar);
    }
  } catch (e) {}
})();
