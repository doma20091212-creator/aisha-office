/* Premium interaction layer built on Motion (https://motion.dev). Purely additive:
   every effect degrades to the existing CSS-only look if Motion fails to load
   or the visitor has requested reduced motion. */
(function () {
  if (!window.Motion) return;
  const { animate, stagger, press } = window.Motion;
  const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const EASE_OUT = [0.22, 1, 0.36, 1];

  function ready(fn) {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', fn);
    else fn();
  }

  /* ---------------- auth page: entrance choreography + parallax ---------------- */
  function initAuth() {
    if (!document.body.classList.contains('auth-body')) return;
    if (reduceMotion) return;

    const items = document.querySelectorAll('.auth-brand, #loginCard > h1, #loginCard .field, #loginCard .btn');
    if (items.length) animate(items, { opacity: [0, 1], y: [10, 0] }, { delay: stagger(0.05), duration: 0.5, ease: EASE_OUT });
  }

  /* ---------------- lists/tables: stagger reveal when content actually changes ---------------- */
  function initListReveal() {
    if (reduceMotion) return;
    const targets = [
      { sel: '#clientsTbl', rows: 'tbody tr' },
      { sel: '#allFilesTbl', rows: 'tbody tr' },
      { sel: '#adminsTbl', rows: 'tbody tr' },
      { sel: '#portfoliosTbl', rows: 'tbody tr' },
      { sel: '#inboxList', rows: '.inbox-item' },
      { sel: '#myFiles', rows: '.frow' },
      { sel: '#myFolders', rows: '.fold-card' },
      { sel: '#sentList', rows: 'li' },
    ];
    targets.forEach(({ sel, rows }) => {
      const el = document.querySelector(sel);
      if (!el) return;
      // Fingerprint on row count + textContent length: stable across e.g. a checkbox
      // toggle (which only flips a `checked` attribute, not text), so we only replay
      // the reveal when the actual visible content changes.
      let lastKey = '';
      const mo = new MutationObserver(() => {
        const items = el.querySelectorAll(rows);
        if (!items.length) return;
        const key = items.length + ':' + el.textContent.length;
        if (key === lastKey) return;
        lastKey = key;
        animate(items, { opacity: [0, 1], y: [6, 0] }, { delay: stagger(Math.min(0.04, 0.3 / items.length)), duration: 0.35, ease: EASE_OUT })
          .finished.then(() => items.forEach((x) => { x.style.transform = ''; })).catch(() => {});
      });
      mo.observe(el, { childList: true, subtree: true });
    });
  }

  /* ---------------- empty states: fade in when unhidden ---------------- */
  function initEmptyReveal() {
    if (reduceMotion) return;
    document.querySelectorAll('.empty').forEach((el) => {
      const mo = new MutationObserver(() => {
        if (!el.hidden) animate(el, { opacity: [0, 1], y: [6, 0] }, { duration: 0.3, ease: EASE_OUT });
      });
      mo.observe(el, { attributes: true, attributeFilter: ['hidden'] });
    });
  }

  /* ---------------- figures: count up to the new value instead of jumping ---------------- */
  function initCountUp() {
    if (reduceMotion) return;
    document.querySelectorAll('#stClients, #stFiles, #stUnread').forEach((el) => {
      let shown = 0, busy = false;
      const mo = new MutationObserver(() => {
        if (busy) return;
        const unit = el.textContent.replace(/[0-9]/g, '') === '%' ? '%' : '';
        const target = parseInt(el.textContent.replace(/[^0-9]/g, ''), 10);
        if (!Number.isFinite(target) || target === shown) { shown = Number.isFinite(target) ? target : shown; return; }
        const from = shown; shown = target; busy = true;
        animate(from, target, {
          duration: Math.min(1.1, 0.5 + Math.abs(target - from) * 0.02), ease: EASE_OUT,
          onUpdate: (v) => { el.textContent = Math.round(v) + unit; },
        }).finished.then(() => { el.textContent = target + unit; busy = false; }, () => { busy = false; });
      });
      mo.observe(el, { childList: true, characterData: true, subtree: true });
    });
  }

  /* ---------------- office panel: each page eases in when you switch to it ---------------- */
  function initTabTransitions() {
    if (reduceMotion) return;
    document.querySelectorAll('section.tab, #companiesPanel, #portfoliosPanel').forEach((el) => {
      new MutationObserver(() => {
        if (el.hidden) return;
        animate(el, { opacity: [0, 1], y: [10, 0] }, { duration: 0.45, ease: EASE_OUT })
          .finished.then(() => { el.style.transform = ''; }).catch(() => {});
      }).observe(el, { attributes: true, attributeFilter: ['hidden'] });
    });
  }

  /* ---------------- messages: new bubbles glide in, conversations settle in ---------------- */
  function initMessageMotion() {
    if (reduceMotion) return;
    const list = () => document.getElementById('msgList');
    const thread = document.getElementById('msgThread');
    if (thread) {
      let lastKey = '', lastCount = 0;
      new MutationObserver(() => {
        const l = list(); if (!l) return;
        const bubbles = l.querySelectorAll('.msg-bubble');
        const head = thread.querySelector('.cell-main');
        const key = head ? head.textContent : '';
        if (key !== lastKey) {
          lastKey = key; lastCount = bubbles.length;
          animate(thread.querySelectorAll('.msg-head, .msg-list, .msg-compose'), { opacity: [0, 1] }, { duration: 0.35, ease: EASE_OUT });
          return;
        }
        if (bubbles.length > lastCount) {
          const fresh = [...bubbles].slice(lastCount);
          animate(fresh, { opacity: [0, 1], y: [12, 0], scale: [0.98, 1] }, { delay: stagger(0.06), duration: 0.5, ease: EASE_OUT });
        }
        lastCount = bubbles.length;
      }).observe(thread, { childList: true, subtree: true });
    }
    const threads = document.getElementById('msgThreads');
    if (threads) {
      let lastKey = '';
      new MutationObserver(() => {
        const items = threads.querySelectorAll('.msg-ti');
        const key = [...items].map((x) => x.dataset.cid).join(',');
        if (!items.length || key === lastKey) return;
        lastKey = key;
        animate(items, { opacity: [0, 1], x: [document.documentElement.dir === 'rtl' ? 8 : -8, 0] }, { delay: stagger(0.03), duration: 0.4, ease: EASE_OUT });
      }).observe(threads, { childList: true });
    }
  }

  /* ---------------- client page: sections arrive one after another ---------------- */
  function initClientEntrance() {
    if (reduceMotion || !document.body.classList.contains('client-body')) return;
    const parts = document.querySelectorAll('.cli-hello, .cli-cards > *, .cli-main > .card.sec');
    if (!parts.length) return;
    animate(parts, { opacity: [0, 1], y: [12, 0] }, { delay: stagger(0.06), duration: 0.5, ease: EASE_OUT })
      .finished.then(() => parts.forEach((p) => { p.style.transform = ''; })).catch(() => {});
  }

  ready(() => {
    initAuth();
    initListReveal();
    initEmptyReveal();
    initCountUp();
    initTabTransitions();
    initMessageMotion();
    initClientEntrance();
  });
})();
