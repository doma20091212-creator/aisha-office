/* A computer notification when something the user started ends while they are on another tab or app.
   Every operation in the portal ends with a toast, so a toast raised while the page is out of sight
   is also sent as a notification. A long wait that ends without one (a report, a slow page) and
   downloads are followed here. Needs the portal's own tab to stay open. */
(function () {
  const LONG = 4000;          // a silent wait shorter than this is not worth a notification
  const SETTLE = 1200;        // a new request inside this time is the same operation going on
  const DL_EVERY = 2000, DL_MAX = 30 * 60e3;
  const OFF = 'aso_notify_off';
  const t = (k) => window.I18N.t(k);
  const supported = 'Notification' in window;
  const away = () => document.hidden || !document.hasFocus();
  const isOff = () => localStorage.getItem(OFF) === '1';
  const isOn = () => supported && Notification.permission === 'granted' && !isOff();

  /* ------------------------------- the tab title ------------------------------ */
  let title = document.title, mark = '';
  const drawTitle = () => { document.title = mark + title; };
  function setTitle(v) { title = v; drawTitle(); }

  /* ------------------------------- notification ------------------------------- */
  // Heard even when the computer hides the browser's notifications.
  let audio = null;
  function chime() {
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext; if (!Ctx) return;
      audio = audio || new Ctx();
      if (audio.state === 'suspended') audio.resume();
      [880, 1320].forEach((f, i) => {
        const o = audio.createOscillator(), g = audio.createGain(), at = audio.currentTime + i * 0.14;
        o.frequency.value = f; o.type = 'sine';
        g.gain.setValueAtTime(0.0001, at); g.gain.exponentialRampToValueAtTime(0.18, at + 0.02); g.gain.exponentialRampToValueAtTime(0.0001, at + 0.25);
        o.connect(g).connect(audio.destination); o.start(at); o.stop(at + 0.3);
      });
    } catch { /* audio blocked until the page has been clicked once */ }
  }
  // Each notification has its own tag: one that reuses a tag still in the computer's
  // notification list replaces it silently, so a second "1 file uploaded" never appeared.
  let count = 0;
  function show(msg, kind) {
    chime();
    try {
      const n = new Notification(t(kind === 'err' ? 'nt_failed' : 'nt_done'), {
        body: msg, tag: `ops-${Date.now()}-${++count}`, icon: '/assets/app-icon.png', lang: window.I18N.lang, dir: window.I18N.dir,
      });
      n.onclick = () => { window.focus(); n.close(); };
      n.onerror = () => { if (!away()) window.UI.toast(t('nt_os_blocked'), 'err'); };
      return true;
    } catch { return false; } // phones only allow this from a service worker
  }
  let last = 0;               // when the last result was told
  function done(msg, kind) {
    last = Date.now();
    if (!away()) return;
    mark = kind === 'err' ? '✕ ' : '✓ ';
    drawTitle();
    if (isOn()) show(msg, kind);
  }

  const waiting = [];         // things to do once the user is back on the page
  function back() {
    if (away()) return;
    if (mark) { mark = ''; drawTitle(); }
    waiting.splice(0).forEach((fn) => fn());
  }
  window.addEventListener('focus', back);
  document.addEventListener('visibilitychange', back);
  const whenBack = (fn) => (away() ? waiting.push(fn) : fn());

  /* ------------------------- waits that end without a toast ------------------------ */
  let running = 0, from = 0, settle = null;
  function busy(on) {
    running = Math.max(0, running + (on ? 1 : -1));
    clearTimeout(settle);
    if (on) { if (!from) from = Date.now(); return; }
    if (running) return;
    const end = Date.now();
    settle = setTimeout(() => {
      const start = from; from = 0;
      if (end - start >= LONG && last < start) done(t('nt_ready'));
    }, SETTLE);
  }

  /* --------------------------------- downloads -------------------------------- */
  // The browser saves the file by itself, so the server is asked when it has sent all of it.
  function track(url) {
    const id = [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join('');
    const until = Date.now() + DL_MAX;
    const look = async () => {
      let state = 'wait';
      try {
        const r = await fetch('/api/download-status/' + id, { credentials: 'same-origin' });
        if (r.status === 401) return;
        if (r.ok) state = (await r.json()).state;
      } catch { /* offline for a moment: ask again */ }
      if (state === 'done') done(t('nt_downloaded'));
      else if (state === 'failed') done(t('nt_download_failed'), 'err');
      else if (Date.now() < until) setTimeout(look, DL_EVERY);
    };
    setTimeout(look, DL_EVERY);
    const u = new URL(url, location.href);
    u.searchParams.set('dl', id);
    return u.pathname + u.search;
  }
  function download(url) { ask(); location.href = track(url); }
  document.addEventListener('click', (e) => {
    const a = e.target.closest && e.target.closest('a[download]');
    if (!a || !a.getAttribute('href').startsWith('/api/')) return;
    ask();
    a.href = track(a.getAttribute('href'));
  }, true);

  /* -------------------------------- permission -------------------------------- */
  // The office is asked once, on its first upload or download. Clients turn it on from their menu.
  function ask() {
    if (!supported || isOff() || Notification.permission !== 'default' || !document.body.classList.contains('app-body')) return;
    Notification.requestPermission().then(label, () => {});
  }
  function label() {
    const el = document.getElementById('opsNotifyState');
    if (!el) return;
    const key = isOn() ? 'nt_on' : 'nt_off';
    el.setAttribute('data-i18n', key); // so a language switch redraws it
    el.textContent = t(key);
  }
  async function toggle() {
    if (isOn()) { localStorage.setItem(OFF, '1'); label(); return window.UI.toast(t('nt_turned_off')); }
    localStorage.removeItem(OFF);
    if (Notification.permission === 'default') { try { await Notification.requestPermission(); } catch { /* read below */ } }
    label();
    if (!isOn()) return window.UI.toast(t('nt_blocked'), 'err');
    // A sample straight away, so a computer that hides the browser's notifications is noticed now.
    window.UI.toast(t(show(t('nt_test'), 'ok') ? 'nt_turned_on' : 'nt_unsupported'));
  }
  const btn = document.getElementById('opsNotifyBtn');
  if (btn) { btn.hidden = !supported; btn.addEventListener('click', toggle); label(); }

  window.Notify = { done, busy, ask, download, whenBack, setTitle, chime };
})();
