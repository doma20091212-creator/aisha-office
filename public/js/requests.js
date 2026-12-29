/* Requests for missing documents (طلب النواقص): the WhatsApp message, its log and who is late to answer.
   Nothing is sent from here: the employee ticks each document, sends from WhatsApp, then confirms it was sent. */
(function () {
  const t = window.__t, UI = window.UI, Kit = window.RegisterKit, I18N = window.I18N;
  const esc = UI.esc;
  const $ = (id) => document.getElementById(id);
  const TAG = { done: 'green', inbox: 'blue', late: 'red', wait: 'gold' };
  const ORDER = ['late', 'inbox', 'wait', 'done'];
  let bound = false, data = null, staffReady = null;

  const ar = () => I18N.lang === 'ar';
  const name = (r) => (ar() && r.client_name_ar) || r.client_name;
  const person = (en, arName) => (ar() && arName) || en || '—';
  const plural = (key, n) => t(`${key}_${n === 1 ? 1 : n === 2 ? 2 : n <= 10 ? 'few' : 'many'}`, { n });
  const since = (days) => (days ? plural('req_days', days) : t('req_today'));
  const stateTag = (state) => `<span class="tag ${TAG[state]}">${esc(t('req_s_' + state))}</span>`;
  const docName = (i) => `${I18N.doc(i.label)}${i.year ? ` ${i.year}` : ''}`;
  const arrived = (r) => r.items.filter((i) => i.arrived).length;

  /* ------------------------------------ the message ------------------------------------ */
  const message = (lang, d, chosen) => I18N.say(lang, () => [
    t('req_m_to', { name: (lang === 'ar' && d.name_ar) || d.name || d.name_ar }), t('req_m_hello'),
    d.first ? t('req_m_again', { d: Kit.day(d.first) }) : t('req_m_ask'), '',
    ...chosen.map((i, n) => `${n + 1}) ${docName(i)}`), '',
    t('req_m_how'), location.origin, '', t('rp_office'),
  ].join('\n'));

  async function ask(clientId, done) {
    let d;
    try { d = await UI.api('/admin/doc-requests/draft?client=' + clientId); } catch (e) { return UI.errToast(e); }
    if (!d.items.length) { UI.toast(t('req_nothing'), 'ok'); return done && done(); }
    let lang = localStorage.getItem('aso_report_lang') || I18N.lang;
    const { box } = UI.openModal(`<h2>${esc(t(d.first ? 'req_remind_title' : 'req_title'))}</h2><p class="sub">${esc((ar() && d.name_ar) || d.name)}. ${esc(t('req_hint'))}</p>
      <div class="req-two"><div>
        <label class="check req-all"><input type="checkbox" data-all> <span>${esc(t('req_all'))}</span></label>
        <div class="req-items">${d.items.map((i, n) => `<label class="check"><input type="checkbox" data-i="${n}"> <span>${esc(docName(i))}${i.asked ? ` <small class="muted">${esc(t('req_asked'))}</small>` : ''}</span></label>`).join('')}</div>
        <label class="field"><span>${esc(t('wa_number'))}</span><input class="input" data-ph dir="ltr" inputmode="tel" placeholder="01xxxxxxxxx" value="${esc(d.phone || '')}"><small class="wa-warn" data-warn hidden>${esc(t('wa_bad_number'))}</small></label>
      </div><div>
        <div class="modal-foot rp-lang wa-lang">${['ar', 'en'].map((l) => `<button type="button" class="btn sm" data-l="${l}" lang="${l}">${l === 'ar' ? 'العربية' : 'English'}</button>`).join('')}</div>
        <div class="req-msg" data-msg></div></div></div>
      <div class="modal-foot"><button type="button" class="btn ghost" data-x="no">${esc(t('cancel'))}</button><button type="button" class="btn primary wa-btn" data-x="go">${UI.icon('phone')} ${esc(t('req_open_wa'))}</button></div>`, { wide: true });
    const q = (s) => box.querySelector(s), ticks = [...box.querySelectorAll('[data-i]')];
    const chosen = () => ticks.filter((x) => x.checked).map((x) => d.items[+x.dataset.i]);
    const draw = () => {
      const list = chosen(), msg = q('[data-msg]');
      msg.textContent = list.length ? message(lang, d, list) : t('req_pick');
      msg.classList.toggle('empty', !list.length);
      msg.dir = lang === 'ar' ? 'rtl' : 'ltr';
      q('[data-x=go]').disabled = !list.length;
      q('[data-all]').checked = list.length === ticks.length;
      box.querySelectorAll('[data-l]').forEach((b) => { b.classList.toggle('primary', b.dataset.l === lang); b.classList.toggle('ghost', b.dataset.l !== lang); });
    };
    ticks.forEach((x) => (x.onchange = draw));
    q('[data-all]').onchange = (e) => { ticks.forEach((x) => { x.checked = e.target.checked; }); draw(); };
    box.querySelectorAll('[data-l]').forEach((b) => (b.onclick = () => { lang = b.dataset.l; draw(); }));
    q('[data-ph]').oninput = () => { q('[data-warn]').hidden = true; };
    q('[data-x=no]').onclick = () => UI.closeModal();
    q('[data-x=go]').onclick = () => {
      const ph = UI.waNumber(q('[data-ph]').value), list = chosen();
      if (!ph) { q('[data-warn]').hidden = false; return q('[data-ph]').focus(); }
      window.open(`https://wa.me/${ph}?text=${encodeURIComponent(message(lang, d, list))}`, '_blank', 'noopener');
      UI.closeModal();
      confirmSent(d, list, done);
    };
    draw();
  }

  // WhatsApp does not say whether the message went, so the employee does.
  function confirmSent(d, list, done) {
    const { box } = UI.openModal(`<h2>${esc(t('req_sent_q'))}</h2><p class="sub">${esc(t('req_sent_hint'))}</p>
      <ul class="req-sent">${list.map((i) => `<li>${esc(docName(i))}</li>`).join('')}</ul>
      <div class="modal-foot"><button type="button" class="btn ghost" data-x="no">${esc(t('req_sent_no'))}</button><button type="button" class="btn primary" data-x="yes">${esc(t('req_sent_yes'))}</button></div>`);
    box.querySelector('[data-x=no]').onclick = () => UI.closeModal();
    box.querySelector('[data-x=yes]').onclick = async (e) => {
      e.currentTarget.disabled = true;
      try {
        await UI.api('/admin/doc-requests', { method: 'POST', body: { client_id: d.id, keys: list.map((i) => i.key) } });
        UI.closeModal();
        UI.toast(t('req_logged'), 'ok');
        if (done) await done();
      } catch (ex) { UI.errToast(ex); const b = box.querySelector('[data-x=yes]'); if (b) b.disabled = false; }
    };
  }

  /* --------------------------------------- the page --------------------------------------- */
  async function load() {
    try { data = await UI.api('/admin/doc-requests?' + new URLSearchParams({ group: $('reqGroup').value, name: $('reqName').value.trim(), accountant: $('reqAccountant').value })); } catch (e) { return UI.errToast(e); }
    draw();
  }
  function draw() {
    if ($('reqView').hidden) return;
    const all = data.requests, show = $('reqShow').value, n = (s) => all.filter((r) => r.state === s).length;
    const rows = all.filter((r) => (show === 'open' ? r.state !== 'done' : !show || r.state === show)).sort((a, b) => ORDER.indexOf(a.state) - ORDER.indexOf(b.state) || b.days - a.days);
    const picked = (id) => ($(id).selectedOptions[0] || {}).textContent;
    $('missPrintTitle').textContent = t(show === 'late' ? 'req_report_late' : 'req_report');
    $('missPrintSub').textContent = [$('reqGroup').value && `${t('central_account')}: ${picked('reqGroup')}`, $('reqName').value.trim() && `${t('taxpayer_name')}: ${$('reqName').value.trim()}`,
      $('reqAccountant').value && `${t('accountant')}: ${picked('reqAccountant')}`, `${t('req_k_late')}: ${n('late')}`].filter(Boolean).join(' — ');
    const kpi = (v, key, color) => `<div class="stat kpi"><div><div class="stat-v" style="color:var(--${color})">${v}</div><div class="stat-k">${esc(t(key))}</div></div></div>`;
    const left = all.reduce((s, r) => s + r.items.length - arrived(r), 0);
    $('reqKpis').innerHTML = kpi(all.length - n('done'), 'req_k_open', 'strong') + kpi(left, 'req_k_left', left ? 'bad' : 'good') + kpi(n('late'), 'req_k_late', n('late') ? 'bad' : 'good') + kpi(n('done'), 'req_k_done', 'good');
    $('reqEmpty').hidden = rows.length > 0;
    $('reqEmpty').textContent = t(all.length ? 'req_none_here' : 'req_none');
    $('reqTbl').innerHTML = !rows.length ? '' : `<thead><tr>${['taxpayer_name', 'accountant', 'req_first', 'req_last', 'req_times', 'req_arrived', 'req_left', 'req_state'].map((k) => `<th>${esc(t(k))}</th>`).join('')}<th class="inc-noprint"></th></tr></thead><tbody>${rows.map((r) => {
      const wait = r.items.filter((i) => !i.arrived);
      return `<tr><td><b>${esc(name(r))}</b><div class="cell-sub">${esc(r.group_name || t('client_group_base'))}</div></td><td>${esc(person(r.accountant_name, r.accountant_name_ar))}</td>
        <td>${Kit.day(r.log[r.log.length - 1].day)}</td><td>${Kit.day(r.log[0].day)}<div class="cell-sub">${esc(since(r.days))}</div></td><td>${esc(plural('req_x', r.log.length))}</td>
        <td>${esc(t('req_of', { a: arrived(r), b: r.items.length }))}</td><td class="req-left">${wait.length ? esc(wait.slice(0, 3).map(docName).join('، ')) + (wait.length > 3 ? ` +${wait.length - 3}` : '') : '—'}</td><td>${stateTag(r.state)}</td>
        <td class="inc-noprint"><div class="req-acts"><button type="button" class="btn ghost sm" data-log="${r.id}">${esc(t('req_log'))}</button>${r.state === 'late' || r.state === 'wait' ? `<button type="button" class="btn primary sm" data-ask="${r.client_id}">${esc(t('req_remind'))}</button>` : ''}${r.state === 'inbox' ? `<button type="button" class="btn ghost sm" data-inbox>${esc(t('inbox'))}</button>` : ''}</div></td></tr>`;
    }).join('')}</tbody>`;
    $('reqTbl').querySelectorAll('[data-ask]').forEach((b) => (b.onclick = () => ask(+b.dataset.ask, load)));
    $('reqTbl').querySelectorAll('[data-log]').forEach((b) => (b.onclick = () => logWindow(all.find((r) => r.id === +b.dataset.log))));
    $('reqTbl').querySelectorAll('[data-inbox]').forEach((b) => (b.onclick = () => window.AdminNav.go('inbox')));
  }

  function logWindow(r) {
    const { box } = UI.openModal(`<h2>${esc(t('req_log_title'))}</h2><p class="sub">${esc(name(r))} ${stateTag(r.state)}</p>
      <h3>${esc(t('req_log_msgs'))}</h3><ul class="req-log">${r.log.map((l, i) => `<li><b>${esc(t(i === r.log.length - 1 ? 'req_first' : 'req_reminder'))}</b> <span class="muted">${Kit.day(l.day)}</span><div>${esc(person(l.by_name, l.by_name_ar))}، ${esc(plural('req_docs', l.items))}</div></li>`).join('')}</ul>
      <h3>${esc(t('req_log_items'))}</h3><ul class="req-log">${r.items.map((i) => `<li class="${i.arrived ? 'in' : 'no'}"><b>${esc(docName(i))}</b><div class="muted">${esc(!i.arrived ? t('req_not_yet') : i.day ? t('req_arrived_on', { d: Kit.day(i.day) }) : t('req_not_needed'))}</div></li>`).join('')}</ul>
      <div class="modal-foot"><button type="button" class="btn ghost" data-x="no">${esc(t('close'))}</button></div>`);
    box.querySelector('[data-x=no]').onclick = () => UI.closeModal();
  }

  async function show() {
    Kit.fillGroups($('reqGroup'));
    Kit.linkGroup('reqGroup', 'reqName');
    const keep = $('reqShow').value;
    $('reqShow').innerHTML = [['', 'all'], ['late', 'req_s_late'], ['inbox', 'req_s_inbox'], ['wait', 'req_s_wait'], ['open', 'req_only_open'], ['done', 'req_s_done']].map(([v, k]) => `<option value="${v}">${esc(t(k))}</option>`).join('');
    $('reqShow').value = keep;
    if (!bound) {
      bound = true;
      $('reqFilter').onsubmit = (e) => { e.preventDefault(); load(); };
      $('reqShow').onchange = () => { if (data) draw(); };
      $('reqPrint').onclick = () => UI.printReport(load);
    }
    staffReady = staffReady || Kit.loadStaff();
    await staffReady;
    Kit.fillAccountants($('reqAccountant'));
    return load();
  }

  window.DocRequests = { show, ask, stateTag, since };
})();
