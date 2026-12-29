/* Light or dark look, chosen from the account menu. Saved in this browser only. */
(function () {
  const root = document.documentElement;
  const save = (v) => { try { localStorage.setItem('aso_mode', v); } catch { /* private window: the choice lasts for this visit */ } };
  function paint() {
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.content = getComputedStyle(root).getPropertyValue('--page').trim();
    const b = document.getElementById('modeBtn');
    if (b) { b.setAttribute('aria-checked', String(root.dataset.mode === 'dark')); }
  }
  const btn = document.getElementById('modeBtn');
  if (btn) btn.onclick = () => { root.dataset.mode = root.dataset.mode === 'dark' ? 'light' : 'dark'; save(root.dataset.mode); paint(); };
  paint();
})();
