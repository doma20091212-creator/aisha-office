/* Shared helpers: API client, toasts, modal stack, dropzone, session */
(function () {
  const t = (k, v) => window.I18N.t(k, v);
  window.__t = t;
  const Motion = window.Motion;
  const reduceMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;


  /* ---------------- HTML escaping (filenames/names are user input) ---------- */
  function esc(s) {
    return String(s ?? '')
      .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
      .replaceAll('"', '&quot;').replaceAll("'", '&#39;');
  }

  /* ------------------------------- session ---------------------------------- */
  const APP = { user: null, csrf: null };
  window.APP = APP;

  /* ---------------------------- global loading UI ---------------------------- */
  let busyCount = 0;
  let busyTimer = null;
  function setBusy(on, message) {
    if (window.Notify) window.Notify.busy(on);
    const el = document.getElementById('processLoader');
    const text = document.getElementById('processLoaderText');
    if (!el) return;
    if (on) {
      busyCount++;
      if (message && text) text.textContent = message;
      if (busyCount === 1) {
        clearTimeout(busyTimer);
        busyTimer = setTimeout(() => { el.classList.add('show'); el.setAttribute('aria-hidden', 'false'); }, 160);
      }
    } else {
      busyCount = Math.max(0, busyCount - 1);
      if (busyCount === 0) {
        clearTimeout(busyTimer);
        el.classList.remove('show');
        el.setAttribute('aria-hidden', 'true');
      }
    }
  }
  function finishPageLoad() {
    const el = document.getElementById('pageLoader');
    if (el) el.classList.add('hide');
  }
  window.addEventListener('load', () => setTimeout(finishPageLoad, 120));
  document.addEventListener('DOMContentLoaded', () => {
    document.querySelectorAll('[data-i18n]').forEach((el) => {
      const key = el.getAttribute('data-i18n');
      if (window.I18N && window.I18N.t) el.textContent = window.I18N.t(key);
    });
  });

  async function api(path, opts = {}) {
    const showBusy = opts.busy !== false;
    if (showBusy) setBusy(true, opts.loadingMessage || t('processing'));
    const init = { method: opts.method || 'GET', headers: {}, credentials: 'same-origin' };
    if (window.Notify && opts.body instanceof FormData) window.Notify.ask();
    if (opts.csrf !== false) init.headers['x-csrf-token'] = APP.csrf || '';
    if (opts.body !== undefined && !(opts.body instanceof FormData)) {
      init.headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(opts.body);
    } else if (opts.body instanceof FormData) {
      init.body = opts.body;
    }
    let res;
    try { res = await fetch('/api' + path, init); }
    catch { throw { code: 'net' }; }
    finally { if (showBusy) setBusy(false); }
    let data = {};
    try { data = await res.json(); } catch { data = {}; }
    if (res.status === 401 && !path.startsWith('/login')) { location.href = '/'; throw { code: data.error || 'auth' }; }
    if (!res.ok) throw { code: data.error || 'server_error', extra: data };
    return data;
  }

  /* -------------------------------- modal stack -------------------------------- */
  const stack = [];
  function openModal(html, { wide, onClose } = {}) {
    const wrap = document.createElement('div');
    wrap.className = 'modal-wrap';
    wrap.innerHTML = `<div class="modal${wide ? ' wide' : ''}"></div>`;
    document.body.appendChild(wrap);
    const box = wrap.firstElementChild;
    box.innerHTML = html;
    box.querySelectorAll('[data-i18n]').forEach((el) => { el.textContent = t(el.getAttribute('data-i18n')); });
    box.querySelectorAll('[data-i18n-ph]').forEach((el) => { el.setAttribute('placeholder', t(el.getAttribute('data-i18n-ph'))); });
    const entry = { wrap, box, onClose };
    // Only treat this as a backdrop click if it's inside the wrap's actual content
    // box — e.target === wrap is also true when the click lands on the wrap's own
    // scrollbar (e.g. dragging it on a tall modal), which must never close the modal.
    wrap.addEventListener('mousedown', (e) => {
      if (e.target === wrap && e.offsetX <= wrap.clientWidth && e.offsetY <= wrap.clientHeight && !wrap.classList.contains('noclose')) closeModal();
    });
    const escFn = (e) => {
      if (e.key === 'Escape' && stack[stack.length - 1] === entry && !wrap.classList.contains('noclose')) closeModal();
    };
    document.addEventListener('keydown', escFn);
    entry.detach = () => document.removeEventListener('keydown', escFn);
    stack.push(entry);
    const first = box.querySelector('input:not([type=hidden]),textarea,select,button.btn.primary');
    if (first) setTimeout(() => first.focus(), 50);
    if (Motion && !reduceMotion) {
      box.style.animation = 'none';
      Motion.animate(wrap, { opacity: [0, 1] }, { duration: 0.3, ease: 'easeOut' });
      Motion.animate(box, { opacity: [0, 1], y: [14, 0], scale: [0.98, 1] }, { duration: 0.45, ease: [0.16, 1, 0.3, 1] });
    }
    return entry;
  }
  function closeModal() {
    const e = stack.pop();
    if (!e) return;
    e.detach && e.detach();
    // Strip ids immediately (before the ~160ms fade-out finishes and the node is
    // actually removed) so a closing modal can never be found by
    // document.getElementById()/querySelector('#...') while a freshly-opened
    // modal reuses the same ids (e.g. a "save, then reopen" flow) — otherwise
    // the new modal's own script wiring can silently read/write into the old,
    // about-to-vanish DOM instead of the new one.
    if (e.box.id) e.box.removeAttribute('id');
    e.box.querySelectorAll('[id]').forEach((el) => el.removeAttribute('id'));
    const finish = () => { e.wrap.remove(); if (e.onClose) e.onClose(); };
    if (Motion && !reduceMotion) {
      Motion.animate(e.box, { opacity: [1, 0], y: [0, 8], scale: [1, 0.97] }, { duration: 0.16, ease: [0.4, 0, 1, 1] });
      const backdrop = Motion.animate(e.wrap, { opacity: [1, 0] }, { duration: 0.16, ease: 'easeIn' });
      (backdrop.finished || Promise.resolve()).then(finish).catch(finish);
    } else {
      finish();
    }
  }

  // Drains the entire modal stack. Safer than a fixed number of closeModal()
  // calls when a flow needs to land back on a freshly-reopened modal — guessing
  // the stack depth wrong leaves stale, duplicate-id modals stuck underneath.
  function closeAllModals() { while (stack.length) closeModal(); }

  function confirmBox(msg, danger = true) {
    return new Promise((resolve) => {
      let yes = false;
      openModal(`
        <h2>${esc(t('confirm'))}</h2>
        <p class="sub">${esc(msg)}</p>
        <div class="modal-foot">
          <button class="btn ghost" data-x="no">${esc(t('cancel'))}</button>
          <button class="btn ${danger ? 'danger' : 'primary'}" data-x="yes">${esc(t('confirm'))}</button>
        </div>`, { onClose: () => resolve(yes) });
      const top = stack[stack.length - 1].box;
      top.querySelector('[data-x=no]').onclick = () => closeModal();
      top.querySelector('[data-x=yes]').onclick = () => { yes = true; closeModal(); };
    });
  }

  /* ------------------------------ report printing ------------------------------ */
  // Every printed report asks which language to print in, redraws itself in that
  // language, prints, then goes back to the page's own language.
  // In the office pages the same window also sends the report on WhatsApp, to the
  // taxpayer, the employee or both. opts.client = the taxpayer the report is about;
  // opts.staffOnly = it must not be sent to a taxpayer.
  function printReport(redraw, done, opts = {}) {
    const I = window.I18N, pageLang = I.lang;
    const last = localStorage.getItem('aso_report_lang') || pageLang;
    const office = document.body.classList.contains('app-body');
    let pick = null, wa = null;
    const { box } = openModal(`<h2>${esc(t('rp_lang_title'))}</h2><p class="sub">${esc(t('rp_lang_hint'))}</p>
      <div class="modal-foot rp-lang">${['ar', 'en'].map((l) => `<button type="button" class="btn ${l === last ? 'primary' : 'ghost'}" data-l="${l}" lang="${l}">${l === 'ar' ? 'العربية' : 'English'}</button>`).join('')}</div>
      ${office ? `<div class="rp-wa"><p class="sub">${esc(t('wa_or_send'))}</p><div class="modal-foot rp-wa-btns">${(opts.staffOnly ? ['u'] : ['c', 'u', 'cu']).map((m) => `<button type="button" class="btn ghost wa-btn" data-w="${m}">${icon('phone')} ${esc(t('wa_to_' + m))}</button>`).join('')}</div></div>` : ''}`,
    { onClose: () => (pick ? go(pick) : wa ? waSend(wa) : null) });
    box.querySelectorAll('[data-l]').forEach((b) => (b.onclick = () => { pick = b.dataset.l; closeModal(); }));
    box.querySelectorAll('[data-w]').forEach((b) => (b.onclick = () => { wa = b.dataset.w; closeModal(); }));

    async function go(l, then) {
      localStorage.setItem('aso_report_lang', l);
      let title = '';
      const back = async () => {
        window.removeEventListener('afterprint', back);
        if (I.lang !== pageLang) {
          I.use(pageLang);
          // the whole page, not just the report: switching the language rewrote every label on it
          try { if (window.__onLangChange) window.__onLangChange(); else if (redraw) await redraw(); } catch { /* the report reports its own errors */ }
        }
        if (done) done();
        if (then) then(title);
      };
      if (l !== pageLang) I.use(l);
      try { if (redraw) await redraw(); } catch (e) { errToast(e); return back(); }
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      title = reportTitle();
      window.addEventListener('afterprint', back);
      window.print();
    }

    // The report drawn in language l, copied as it would print, then the page goes back to its own language.
    async function snap(l) {
      localStorage.setItem('aso_report_lang', l);
      let out = null;
      if (l !== pageLang) I.use(l);
      try {
        if (redraw) await redraw();
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        window.dispatchEvent(new Event('beforeprint'));     // the office letterhead goes on the printed tabs
        const title = reportTitle();
        // the message goes in the report's language
        out = { lang: l, title, html: reportSnapshot(), msg: [t('wa_msg', { title }), t('wa_msg_link')] };
      } catch (e) { errToast(e); }
      if (I.lang !== pageLang) {
        I.use(pageLang);
        try { if (window.__onLangChange) window.__onLangChange(); else if (redraw) await redraw(); } catch { /* the report reports its own errors */ }
      }
      if (done) done();
      return out;
    }

    // 1) who and which language  2) the report is uploaded  3) each WhatsApp chat opens with its link
    // Without the upload (no connection, too big): print → «Save as PDF» and drop the file in the chat.
    async function waSend(mode) {
      let list;
      try { list = await recipients(); } catch (e) { return errToast(e); }
      const nm = (p) => (I.lang === 'ar' ? p.name_ar || p.name : p.name || p.name_ar) || '';
      const find = (arr, v) => { const n = String(v || '').trim(); return n ? arr.find((p) => p.name === n || p.name_ar === n || nm(p) === n) : null; };
      const saved = JSON.parse(localStorage.getItem('aso_wa_last') || '{}');
      const c0 = (opts.client && list.clients.find((c) => c.id === Number(opts.client))) || list.clients.find((c) => c.id === saved.c) || null;
      const u0 = (c0 && mode === 'cu' && list.staff.find((u) => u.id === c0.accountant_id)) || list.staff.find((u) => u.id === saved.u) || null;
      let lang = last;
      const field = (k, arr, p0) => `<div class="wa-row"><label class="field"><span>${esc(t('wa_' + k))}</span><input class="input" id="wa_${k}" list="wa_${k}_l" autocomplete="off" value="${esc(p0 ? nm(p0) : '')}">
          <datalist id="wa_${k}_l">${arr.map((p) => `<option value="${esc(nm(p))}">`).join('')}</datalist></label>
        <label class="field"><span>${esc(t('wa_number'))}</span><input class="input" id="wa_${k}_ph" dir="ltr" inputmode="tel" placeholder="01xxxxxxxxx" value="${esc(p0 ? p0.phone || '' : '')}"><small class="wa-warn" id="wa_${k}_w" hidden>${esc(t('wa_bad_number'))}</small></label></div>`;
      const { box: b2 } = openModal(`<h2>${icon('phone')} ${esc(t('wa_title_' + mode))}</h2>
        <div class="modal-foot rp-lang wa-lang">${['ar', 'en'].map((l) => `<button type="button" class="btn ${l === lang ? 'primary' : 'ghost'}" data-l="${l}" lang="${l}">${l === 'ar' ? 'العربية' : 'English'}</button>`).join('')}</div>
        ${mode !== 'u' ? field('client', list.clients, c0) : ''}${mode !== 'c' ? field('staff', list.staff, u0) : ''}
        <p class="wa-steps">${esc(t('wa_link_hint'))}</p>
        <div class="modal-foot"><button type="button" class="btn ghost" data-x="no">${esc(t('cancel'))}</button><button type="button" class="btn primary" data-x="go">${esc(t('wa_next'))}</button></div>`);
      const $ = (id) => b2.querySelector('#' + id);
      b2.querySelectorAll('[data-l]').forEach((b) => (b.onclick = () => {
        lang = b.dataset.l; b2.querySelectorAll('[data-l]').forEach((x) => { x.classList.toggle('primary', x === b); x.classList.toggle('ghost', x !== b); });
      }));
      // a number WhatsApp would refuse is marked under its box as soon as it shows
      const warn = (k) => { const i = $('wa_' + k + '_ph'), w = $('wa_' + k + '_w'); if (!i || !w) return true; const bad = !!i.value.trim() && !waNumber(i.value); w.hidden = !bad; i.classList.toggle('wa-bad', bad); return !bad; };
      ['client', 'staff'].forEach((k) => { const i = $('wa_' + k + '_ph'); if (i) { i.addEventListener('input', () => warn(k)); warn(k); } });
      const bind = (k, arr, after) => { const i = $('wa_' + k); if (i) i.addEventListener('input', () => { const p = find(arr, i.value); if (p) { $('wa_' + k + '_ph').value = p.phone || ''; warn(k); if (after) after(p); } }); };
      bind('client', list.clients, (c) => {
        const u = mode === 'cu' && list.staff.find((x) => x.id === c.accountant_id);
        if (u) { $('wa_staff').value = nm(u); $('wa_staff_ph').value = u.phone || ''; warn('staff'); }
      });
      bind('staff', list.staff);
      b2.querySelector('[data-x=no]').onclick = () => closeModal();
      b2.querySelector('[data-x=go]').onclick = () => {
        const to = [];
        for (const k of mode === 'c' ? ['client'] : mode === 'u' ? ['staff'] : ['client', 'staff']) {
          const ph = waNumber($('wa_' + k + '_ph').value), name = $('wa_' + k).value.trim();
          if (!ph && $('wa_' + k + '_ph').value.trim()) { warn(k); toast(t('wa_bad_number_who', { who: t('wa_' + k) }), 'err'); return $('wa_' + k + '_ph').focus(); }
          if (!ph) { toast(t('wa_need_number', { who: t('wa_' + k) }), 'err'); return $('wa_' + k + '_ph').focus(); }
          to.push({ k, name, ph });
        }
        const pc = find(list.clients, $('wa_client') && $('wa_client').value), pu = find(list.staff, $('wa_staff') && $('wa_staff').value);
        localStorage.setItem('aso_wa_last', JSON.stringify({ c: pc ? pc.id : saved.c, u: pu ? pu.id : saved.u }));
        const btn = b2.querySelector('[data-x=go]'); btn.disabled = true; btn.textContent = t('wa_preparing');
        closeModal();
        snap(lang).then(async (r) => {
          if (!r || !r.html) return;
          let url = '';
          try { url = (await api('/admin/report-share', { method: 'POST', body: { lang: r.lang, title: r.title, html: r.html }, loadingMessage: t('wa_preparing') })).url; } catch (e) { /* send it as a saved PDF instead */ }
          if (url) return waOpen(to, r.title, url, r.msg);
          toast(t('wa_no_link'), 'err');
          go(lang, (title) => waOpen(to, title));
        });
      };
    }
  }
  // The report's own heading, from the office tab that is open now
  function reportTitle() {
    const tab = document.querySelector('main.content > section.tab:not([hidden])');
    const h = tab && (tab.querySelector('.fr-paper .fr-title h2') || tab.querySelector('.inc-print-head h2') || tab.querySelector('h2'));
    const nav = document.querySelector('.navlink.active [data-i18n]');
    if (!h) return (nav && nav.textContent.trim()) || t('wa_report');
    const c = h.cloneNode(true); c.querySelectorAll('small').forEach((s) => s.remove());
    return c.textContent.trim() || t('wa_report');
  }
  let recipCache = null;
  async function recipients() {
    if (!recipCache || Date.now() - recipCache.at > 5 * 60e3) recipCache = { at: Date.now(), data: await api('/admin/report-recipients', { busy: false }) };
    return recipCache.data;
  }
  // 01xxxxxxxxx (Egypt) → 201xxxxxxxxx, the form wa.me wants; '' for a number WhatsApp would refuse.
  // An Egyptian number must be a mobile (010, 011, 012, 015); another country needs its code.
  function waNumber(v) {
    let n = String(v || '').replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d))).replace(/[^\d+]/g, '');
    const intl = /^(\+|00)/.test(n);
    n = n.replace(/^\+/, '').replace(/^00/, '').replace(/\+/g, '');
    if (!intl && /^0\d{10}$/.test(n)) n = '2' + n;          // 01xxxxxxxxx
    else if (!intl && /^1\d{9}$/.test(n)) n = '20' + n;     // 1xxxxxxxxx, the 0 left out
    if (/^20/.test(n)) return /^201[0125]\d{8}$/.test(n) ? n : '';
    return /^[1-9]\d{8,14}$/.test(n) ? n : '';
  }
  // The report as it prints: the open office tab, with its charts kept as pictures.
  function reportSnapshot() {
    const tab = document.querySelector('main.content > section.tab:not([hidden])');
    if (!tab) throw Object.assign(new Error('no report'), { code: 'not_found' });
    const copy = tab.cloneNode(true); copy.querySelectorAll('.inc-noprint').forEach((el) => el.remove());   // the filters and buttons stay in the office
    const live = [...tab.querySelectorAll('canvas')].filter((c) => !c.closest('.inc-noprint')), copies = copy.querySelectorAll('canvas');
    copies.forEach((c, i) => { try { const img = document.createElement('img'); img.src = live[i].toDataURL('image/png'); img.style.cssText = c.style.cssText; img.width = live[i].clientWidth || live[i].width; img.className = c.className; c.replaceWith(img); } catch { c.remove(); } });
    copy.querySelectorAll('input,select,textarea').forEach((el) => { if (el.tagName === 'SELECT') { const o = el.options[el.selectedIndex]; if (o) o.setAttribute('selected', ''); } else el.setAttribute('value', el.value); });
    return copy.outerHTML;
  }
  function waOpen(to, title, url, words) {
    const [m1, m2] = words || [t('wa_msg', { title }), t('wa_msg_link')];
    const msg = `${m1}${url ? `\n${m2}\n${url}` : ''}\n${t('rp_office')}`;
    const { box } = openModal(`<h2>${icon('phone')} ${esc(t('wa_open_title'))}</h2><p class="sub">${esc(t(url ? 'wa_open_hint_link' : 'wa_open_hint'))}</p>
      <div class="modal-foot wa-open">${to.map((x, i) => `<button type="button" class="btn primary wa-btn" data-i="${i}">${icon('phone')} ${esc(t('wa_open_to', { who: t('wa_' + x.k), name: x.name || '+' + x.ph }))}</button>`).join('')}
      <button type="button" class="btn ghost" data-x="done">${esc(t('wa_done'))}</button></div>`);
    box.querySelectorAll('[data-i]').forEach((b) => (b.onclick = () => {
      window.open(`https://wa.me/${to[b.dataset.i].ph}?text=${encodeURIComponent(msg)}`, '_blank', 'noopener');
      b.classList.replace('primary', 'ghost'); b.textContent = b.textContent.trim();
    }));
    box.querySelector('[data-x=done]').onclick = () => closeModal();
  }

  /* -------------------------------- toasts ---------------------------------- */
  // Raised while the user is on another tab, it is also a computer notification (notify.js) and
  // stays on the page until they are back. own: the caller sends its own notification.
  function toast(msg, kind, { own } = {}) {
    if (window.Notify && !own) window.Notify.done(msg, kind);
    let wrap = document.getElementById('toasts');
    if (!wrap) { wrap = document.createElement('div'); wrap.className = 'toasts'; wrap.id = 'toasts'; document.body.appendChild(wrap); }
    const el = document.createElement('div');
    el.className = 'toast ' + (kind || '');
    el.textContent = msg;
    wrap.appendChild(el);
    if (Motion && !reduceMotion) {
      el.style.animation = 'none';
      Motion.animate(el, { opacity: [0, 1], y: [14, 0], scale: [0.95, 1] }, { type: 'spring', stiffness: 480, damping: 30 });
    }
    const leave = () => setTimeout(() => {
      if (Motion && !reduceMotion) {
        const a = Motion.animate(el, { opacity: [1, 0], y: [0, -8] }, { duration: 0.25, ease: 'easeIn' });
        (a.finished || Promise.resolve()).then(() => el.remove()).catch(() => el.remove());
      } else {
        el.style.opacity = '0'; el.style.transition = 'opacity .3s'; setTimeout(() => el.remove(), 320);
      }
    }, 3600);
    if (window.Notify) window.Notify.whenBack(leave); else leave();
  }
  function errToast(e) {
    if (e && e.code === 'must_change_password') return; // the new-password window is already open
    toast(t('err_' + (e && e.code ? e.code : 'server_error')), 'err');
  }

  /* --------------------------- password change UI ------------------------------ */
  function boot() { } // placeholder to keep order explicit; real boot below after helpers

  async function bootInto(requireRole) {
    const s = await api('/session', { csrf: false });
    if (!s.user) { location.href = '/'; throw 'no-session'; }
    // A multi-company owner uses the client page (company picker first, then that company's view).
    const roleOk = !requireRole || s.user.role === requireRole || (requireRole === 'client' && s.user.role === 'portfolio');
    if (!roleOk) { location.href = s.user.role === 'admin' ? '/admin' : '/client'; throw 'wrong-role'; }
    APP.user = s.user;
    APP.portfolio = s.portfolio || null;
    APP.csrf = s.csrf;
    if (s.user.must_change) forcePasswordModal();
    const who = document.getElementById('whoName'); if (who) who.textContent = s.user.name;
    const av = document.getElementById('whoAvatar'); if (av) av.textContent = (s.user.name || '?').trim()[0].toUpperCase();
    return s.user;
  }

  function passwordModal() {
    const entry = openModal(`
      <h2>${esc(t('change_password'))}</h2>
      <p class="sub">—</p>
      <form id="pwForm">
        <label class="field"><span>${esc(t('current_password'))}</span><input class="input" type="password" id="curPw" required autocomplete="current-password" maxlength="120"></label>
        <label class="field"><span>${esc(t('new_password'))}</span><input class="input" type="password" id="newPw" required minlength="8" autocomplete="new-password" maxlength="120"></label>
        <label class="field"><span>${esc(t('confirm_password'))}</span><input class="input" type="password" id="newPw2" required autocomplete="new-password" maxlength="120"></label>
        <div class="form-error" id="pwErr" hidden></div>
        <div class="modal-foot">
          <button type="button" class="btn ghost" id="pwCancel">${esc(t('cancel'))}</button>
          <button type="submit" class="btn primary">${esc(t('save_password'))}</button>
        </div>
      </form>`);
    entry.box.querySelector('.sub').textContent = '';
    entry.box.querySelector('#pwCancel').onclick = () => closeModal();
    entry.box.querySelector('#pwForm').onsubmit = async (e) => {
      e.preventDefault();
      const err = entry.box.querySelector('#pwErr');
      err.hidden = true;
      const np = entry.box.querySelector('#newPw').value;
      if (np !== entry.box.querySelector('#newPw2').value) { err.textContent = t('passwords_match_needed'); err.hidden = false; return; }
      try {
        await api('/password', { method: 'POST', body: { current: entry.box.querySelector('#curPw').value, next: np } });
        APP.user.must_change = false;
        entry.onClose = null;
        closeModal();
        toast(t('saved'), 'ok');
      } catch (ex) {
        err.textContent = t('err_' + (ex.code || 'server_error'));
        err.hidden = false;
      }
    };
  }

  /* Forced, un-dismissable on first login */
  function forcePasswordModal() {
    const entry = openModal(`
      <h2>${esc(t('must_change_title'))}</h2>
      <p class="sub">${esc(t('change_required'))}</p>
      <form id="fPwForm">
        <label class="field"><span>${esc(t('current_password'))}</span><input class="input" type="password" id="fCur" required autocomplete="current-password"></label>
        <label class="field"><span>${esc(t('new_password'))}</span><input class="input" type="password" id="fNew" required minlength="8" autocomplete="new-password"></label>
        <label class="field"><span>${esc(t('confirm_password'))}</span><input class="input" type="password" id="fNew2" required autocomplete="new-password"></label>
        <div class="form-error" id="fErr" hidden></div>
        <button class="btn primary block" type="submit">${esc(t('save_password'))}</button>
      </form>`);
    entry.wrap.classList.add('noclose');
    entry.box.querySelector('#fPwForm').onsubmit = async (e) => {
      e.preventDefault();
      const err = entry.box.querySelector('#fErr');
      err.hidden = true;
      const np = entry.box.querySelector('#fNew').value;
      if (np !== entry.box.querySelector('#fNew2').value) { err.textContent = t('passwords_match_needed'); err.hidden = false; return; }
      try {
        await api('/password', { method: 'POST', body: { current: entry.box.querySelector('#fCur').value, next: np } });
        location.reload();
      } catch (ex) { err.textContent = t('err_' + (ex.code || 'server_error')); err.hidden = false; }
    };
  }

  /* -------------------------------- icons ------------------------------------ */
  const SVG = (d) => `<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path fill="currentColor" d="${d}"/></svg>`;
  const ICONS = {
    download: '<svg class="i" viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 15V3" /><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" /><path d="m7 10 5 5 5-5" /></svg>',
    trash: '<svg class="i" viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 11v6" /><path d="M14 11v6" /><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6" /><path d="M3 6h18" /><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" /></svg>',
    pencil: '<svg class="i" viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z" /><path d="m15 5 4 4" /></svg>',
    move: '<svg class="i" viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 13h8" /><path d="M2 9V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H20a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2v-1" /><path d="m7 16 3-3-3-3" /></svg>',
    folder: '<svg class="i" viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z" /></svg>',
    inbox: '<svg class="i" viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="22 12 16 12 14 15 10 15 8 12 2 12" /><path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11" /></svg>',
    key: '<svg class="i" viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.586 17.414A2 2 0 0 0 2 18.828V21a1 1 0 0 0 1 1h3a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h1a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h.172a2 2 0 0 0 1.414-.586l.814-.814a6.5 6.5 0 1 0-4-4z" /><circle cx="16.5" cy="7.5" r=".5" fill="currentColor" /></svg>',
    x: '<svg class="i" viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 6 6 18" /><path d="m6 6 12 12" /></svg>',
    upload: '<svg class="i" viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3v12" /><path d="m17 8-5-5-5 5" /><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" /></svg>',
    file: '<svg class="i" viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 22a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h8a2.4 2.4 0 0 1 1.704.706l3.588 3.588A2.4 2.4 0 0 1 20 8v12a2 2 0 0 1-2 2z" /><path d="M14 2v5a1 1 0 0 0 1 1h5" /><path d="M10 9H8" /><path d="M16 13H8" /><path d="M16 17H8" /></svg>',
    eye: '<svg class="i" viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.062 12.348a1 1 0 0 1 0-.696 10.75 10.75 0 0 1 19.876 0 1 1 0 0 1 0 .696 10.75 10.75 0 0 1-19.876 0" /><circle cx="12" cy="12" r="3" /></svg>',
    chat: '<svg class="i" viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M22 17a2 2 0 0 1-2 2H6.828a2 2 0 0 0-1.414.586l-2.202 2.202A.71.71 0 0 1 2 21.286V5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2z" /></svg>',
    note: '<svg class="i" viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 9a2.4 2.4 0 0 0-.706-1.706l-3.588-3.588A2.4 2.4 0 0 0 15 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2z" /><path d="M15 3v5a1 1 0 0 0 1 1h5" /></svg>',
    lock: '<svg class="i" viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect width="18" height="11" x="3" y="11" rx="2" ry="2" /><path d="M7 11V7a5 5 0 0 1 10 0v4" /></svg>',
    phone: '<svg class="i" viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="6" y="2" width="12" height="20" rx="2" ry="2" /><path d="M12 18h.01" /></svg>',
    check: '<svg class="i" viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5" /></svg>',
  };
  const extOf = (name) => { const m = String(name || '').match(/\.([A-Za-z0-9]{1,5})$/); return m ? m[1].toLowerCase() : ''; };
  // A small sheet that names the file's type: PDF, XLSX, JPG…
  function fileType(name) { const e = extOf(name); return `<div class="f-ico" data-ext="${esc(e)}"><span>${esc(e || '•')}</span></div>`; }
  function icon(name) { return ICONS[name] || ICONS.file; }

  /* ------------------------------- file preview ------------------------------- */
  // Keep in sync with PREVIEWABLE_MIMES in server.js.
  const PREVIEWABLE_MIMES = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/bmp', 'application/pdf']);
  function isPreviewable(mime) { return PREVIEWABLE_MIMES.has(String(mime || '').toLowerCase()); }

  function previewFile(file) {
    const previewUrl = `/api/file/${file.id}/download?disposition=inline`;
    const downloadUrl = `/api/file/${file.id}/download`;
    const isPdf = String(file.mime || '').toLowerCase() === 'application/pdf';
    const body = isPdf
      ? `<iframe src="${previewUrl}" style="width:100%;height:75vh;border:0;border-radius:10px;background:#fff" title="${esc(file.name)}"></iframe>`
      : `<div style="text-align:center"><img src="${previewUrl}" alt="${esc(file.name)}" style="max-width:100%;max-height:75vh;border-radius:10px"></div>`;
    const entry = openModal(`
      <div class="modal-head">
        <div><h2 style="word-break:break-word">${esc(file.name)}</h2></div>
        <div style="display:flex;gap:6px;flex:none">
          <a class="iconbtn" href="${downloadUrl}" download title="${esc(t('download'))}">${icon('download')}</a>
          <button class="iconbtn" id="previewCloseX" title="${esc(t('close'))}">${icon('x')}</button>
        </div>
      </div>
      ${body}
    `, { wide: true });
    entry.box.querySelector('#previewCloseX').onclick = () => closeModal();
  }

  /* ------------------------------- dropzone ----------------------------------- */
  function wireDropzone(zoneEl, inputEl, onFiles) {
    if (!zoneEl || !inputEl) return;
    const open = () => inputEl.click();
    zoneEl.addEventListener('click', open);
    zoneEl.addEventListener('keydown', (e) => { if (e.target === zoneEl && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); open(); } });
    ['dragenter', 'dragover'].forEach((ev) => zoneEl.addEventListener(ev, (e) => { e.preventDefault(); zoneEl.classList.add('drag'); }));
    ['dragleave', 'drop'].forEach((ev) => zoneEl.addEventListener(ev, (e) => { e.preventDefault(); zoneEl.classList.remove('drag'); }));
    zoneEl.addEventListener('drop', (e) => { if (e.dataTransfer && e.dataTransfer.files.length) onFiles([...e.dataTransfer.files]); });
    inputEl.addEventListener('change', () => { if (inputEl.files.length) { onFiles([...inputEl.files]); inputEl.value = ''; } });
  }

  const ALLOW_EXT = /\.(pdf|doc|docx|xls|xlsx|xlsm|csv|txt|rtf|odt|ods|ppt|pptx|zip|rar|7z|jpe?g|png|webp|gif|heic|tiff?)$/i;
  function clientCheckFiles(list) {
    const maxMB = 25, maxN = 12;
    const out = [];
    for (const f of list) {
      if (f.size > maxMB * 1024 * 1024) { toast(`${f.name}: ${t('err_file_too_large')}`, 'err'); continue; }
      if (!ALLOW_EXT.test(f.name)) { toast(`${f.name}: ${t('err_file_type_not_allowed')}`, 'err'); continue; }
      out.push(f);
    }
    if (out.length > maxN) { toast(t('err_too_many_files'), 'err'); return out.slice(0, maxN); }
    return out;
  }

  function logout() {
    api('/logout', { method: 'POST' }).finally(() => (location.href = '/'));
  }

  function bindTopActions() {
    const lb = document.getElementById('langBtn');
    if (lb) lb.onclick = () => { window.I18N.toggle(); window.I18N.apply(); if (window.__onLangChange) window.__onLangChange(); };
    const pw = document.getElementById('pwBtn'); if (pw) pw.onclick = () => passwordModal();
    const lo = document.getElementById('logoutBtn'); if (lo) lo.onclick = logout;
  }

  /* ------------------------------- search --------------------------------- */
  // Multi-word "AND" substring matching: every word in the query must appear
  // somewhere in the combined fields, in any order and regardless of
  // separators (so "invoice march" matches "March_Invoice_2024.pdf").
  function searchMatch(fields, query) {
    // من غير فرق بين أ/إ/آ/ا و ة/ه و ى/ي والتشكيل
    const fold = (s) => String(s ?? '').toLowerCase().replace(/[أإآٱ]/g, 'ا').replace(/ة/g, 'ه').replace(/ى/g, 'ي').replace(/[\u064B-\u0652\u0640]/g, '');
    const q = fold(query).trim();
    if (!q) return true;
    const words = q.split(/\s+/).filter(Boolean);
    const hay = fold((Array.isArray(fields) ? fields : [fields]).filter((v) => v != null && v !== '').join(' '));
    return words.every((w) => hay.includes(w));
  }

  async function loadBrand() {
    try {
      const b = await api('/brand', { csrf: false });
      const ar = window.I18N.lang === 'ar';
      const n = document.getElementById('brandName'); if (n) n.textContent = ar ? (b.name_ar || b.name_en) : (b.name_en || '');
      const sn = document.getElementById('sideName'); if (sn) sn.textContent = ar ? (b.name_ar || '') : (b.name_en || '');
      const tg = document.getElementById('brandTag'); if (tg) tg.textContent = ar ? (b.tagline_ar || '') : (b.tagline_en || '');
    } catch {}
  }

  window.UI = { fileType, esc, api, setBusy, finishPageLoad, boot: bootInto, toast, errToast, openModal, closeModal, closeAllModals, confirmBox, printReport, passwordModal, icon, wireDropzone, clientCheckFiles, waNumber, logout, bindTopActions, loadBrand, searchMatch, isPreviewable, previewFile };
})();
