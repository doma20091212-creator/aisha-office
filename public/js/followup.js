/* Follow-up pages: today and expiry dates (missing documents: missing.js) */
(function () {
  const t = window.__t, UI = window.UI, Kit = window.RegisterKit;
  const esc = UI.esc;
  const $ = (id) => document.getElementById(id);
  const SOON_DAYS = 30;
  const MAX_ROWS = 8;
  let clients = [];
  let canEdit = false;

  const name = (r) => (window.I18N.lang === 'ar' && r.client_name_ar) || r.client_name;
  const groupName = (r) => r.group_name || t('client_group_base');
  const chosen = (select) => (select.selectedOptions[0] || {}).textContent;
  const prepare = (list, allowed) => { clients = list; canEdit = allowed; Kit.use(list); };
  const options = (select, pairs, fallback = '') => {
    const keep = select.options.length ? select.value : fallback;
    select.innerHTML = pairs.map(([v, k]) => `<option value="${v}">${esc(k)}</option>`).join('');
    select.value = keep;
  };

  function expiryTag(days) {
    if (days < 0) return `<span class="tag red">${esc(t('exp_expired_since', { n: -days }))}</span>`;
    if (days === 0) return `<span class="tag red">${esc(t('exp_today'))}</span>`;
    return `<span class="tag ${days <= SOON_DAYS ? 'gold' : 'green'}">${esc(t('exp_left', { n: days }))}</span>`;
  }

  /* ---------------------------------- today ---------------------------------- */
  function setBadge(n) {
    const b = $('expiryBadge');
    b.hidden = !n;
    b.textContent = n;
  }

  async function today(list) {
    prepare(list, canEdit);
    try {
      const d = await UI.api('/admin/today');
      setBadge(d.expiring.length);
      const go = (tab, extra = '') => `data-go="${tab}" ${extra}`;
      const row = (icon, title, sub, state, btn, where) => `<li class="tk-row"><span class="tk-ic">${UI.icon(icon)}</span><div class="tk-txt"><b>${title}</b><small>${sub}</small></div><span class="tk-st">${state}</span><button type="button" class="btn soft" ${where}>${esc(btn)}</button></li>`;
      const st = (kind, text) => `<span class="st ${kind}">${esc(text)}</span>`;
      // Files of one taxpayer waiting in the inbox make one line.
      const inbox = new Map();
      for (const r of d.inbox) { if (!inbox.has(r.client_id)) inbox.set(r.client_id, []); inbox.get(r.client_id).push(r); }
      const now = Kit.today();
      const rows = [
        ...[...inbox.values()].map((l) => row('inbox', t('tk_sent', { x: esc(name(l[0])), f: l.length === 1 ? `<bdi>${esc(l[0].name)}</bdi>` : `${l.length} ${esc(t('files_count'))}` }), Kit.day(l[0].day), l[0].day === now ? st('ok', t('tk_new')) : st('warn', t('tk_wait')), t('tk_sort'), go('inbox'))),
        ...(d.messages || []).map((r) => row('chat', t('tk_msg', { x: esc(name(r)) }), `«<bdi>${esc(r.message.slice(0, 90))}</bdi>»`, st('ok', t('tk_new')), t('tk_reply'), go('messages', `data-client="${r.client_id}"`))),
        ...(d.late || []).map((r) => row('phone', t('tk_late', { x: esc(name(r)) }), esc(t('tk_late_n', { n: r.docs, d: r.days })), st('bad', t('tk_late_tag')), t('tk_remind'), go('missing'))),
        ...d.incoming.slice(0, MAX_ROWS).map((r) => row('file', t('tk_incoming', { x: esc(r.taxpayer_name) }), `${esc(r.subject)}، ${Kit.day(r.received_date)}`, st('warn', t('tk_wait')), t('tk_link'), go('incoming'))),
      ];
      const n = inbox.size + (d.messages || []).length + (d.late || []).length + d.incoming.length;
      document.getElementById('pageTitle').textContent = !n ? t('tk_none') : n === 1 ? t('tk_one') : t('tk_many', { n });
      const tile = (r) => `<li><button type="button" class="tile ${r.days_left < 0 ? 'bad' : r.days_left <= 7 ? 'warn' : ''}" data-go="expiry"><span class="tile-n">${r.days_left < 0 ? `<b>${esc(t('tk_expired'))}</b> ${esc(t('tk_ago', { n: -r.days_left }))}` : r.days_left === 0 ? `<b>${esc(t('tk_today'))}</b>` : `<b>${r.days_left}</b> ${esc(t('tk_day'))}`}</span><span class="tile-t"><b>${esc(window.I18N.doc(r.doc_name))}</b><small>${esc(name(r))}</small></span></button></li>`;
      $('todayCards').innerHTML = `
        ${d.expiring.length ? `<section class="tk-sec"><div class="tk-head"><h2>${esc(t('tk_expiring'))}</h2>${d.expiring.length > MAX_ROWS ? `<button type="button" class="btn soft sm" data-go="expiry">${esc(t('tk_all_exp'))} (${d.expiring.length})</button>` : ''}</div><ul class="tiles">${d.expiring.slice(0, MAX_ROWS).map(tile).join('')}</ul></section>` : ''}
        <section class="card tk-card"><h2>${esc(t('tk_todo'))}</h2>${rows.length ? `<ul class="tk-list">${rows.join('')}</ul>` : `<p class="tk-none">${esc(t('tk_none'))}</p>`}${d.incoming.length > MAX_ROWS ? `<button type="button" class="btn soft sm" data-go="incoming">${esc(t('today_open'))} (${d.incoming.length})</button>` : ''}</section>
        ${d.uploads.length ? `<section class="card tk-card"><h2>${esc(t('tk_uploads'))}</h2><ul class="tk-list">${d.uploads.slice(0, MAX_ROWS).map((r) => `<li class="tk-row"><span class="tk-ic">${UI.icon('upload')}</span><div class="tk-txt"><b><bdi>${esc(r.name)}</bdi></b><small>${esc(name(r))}، <bdi>${esc(r.folder_path || t('main_folder'))}</bdi></small></div></li>`).join('')}</ul>${d.uploads.length > MAX_ROWS ? `<button type="button" class="btn soft sm" data-go="uploads">${esc(t('today_open'))} (${d.uploads.length})</button>` : ''}</section>` : ''}`;
      $('todayCards').querySelectorAll('[data-go]').forEach((b) => (b.onclick = () => {
        if (b.dataset.go === 'incoming') window.Incoming.preset = 'no';
        if (b.dataset.go === 'messages') return window.AdminNav.talk(+b.dataset.client);
        window.AdminNav.go(b.dataset.go);
        if (b.dataset.go === 'missing') { const r = document.querySelector('#missTabs [data-view=requests]'); if (r) r.click(); }
      }));
    } catch (e) { UI.errToast(e); }
  }

  /* -------------------------------- expiry dates ------------------------------- */
  let expBound = false;
  let expiries = [];

  const clientOptions = (selected) => `<option value="">—</option>${clients.slice().sort((a, b) => Kit.label(a).localeCompare(Kit.label(b))).map((c) => `<option value="${c.id}" ${c.id === selected ? 'selected' : ''}>${esc(Kit.label(c))}</option>`).join('')}`;

  async function loadExpiries() {
    const filter = { group: $('expGroup').value, name: $('expName').value.trim(), state: $('expState').value };
    try { expiries = (await UI.api('/admin/expiries?' + new URLSearchParams(filter))).expiries; } catch (e) { return UI.errToast(e); }
    $('expPrintTitle').textContent = t('expiry_dates');
    $('expPrintSub').textContent = [
      filter.group && `${t('central_account')}: ${chosen($('expGroup'))}`,
      filter.name && `${t('taxpayer_name')}: ${filter.name}`,
      filter.state && chosen($('expState')),
      `${t('entries_count')}: ${expiries.length}`,
    ].filter(Boolean).join(' — ');
    $('expEmpty').hidden = expiries.length > 0;
    $('expEmpty').textContent = t('exp_empty');
    $('expTbl').innerHTML = !expiries.length ? '' : `<thead><tr>${['central_account', 'taxpayer_name', 'exp_doc', 'exp_date', 'status', 'incoming_notes'].map((k) => `<th>${esc(t(k))}</th>`).join('')}<th class="inc-noprint"></th></tr></thead><tbody>${expiries.map((r) => `<tr><td>${esc(groupName(r))}</td><td><b>${esc(name(r))}</b></td><td>${esc(r.doc_name)}</td><td>${Kit.day(r.expires_on)}</td><td>${expiryTag(r.days_left)}</td><td>${esc(r.notes)}</td>
      <td class="inc-noprint">${r.can_edit ? `<div class="row-actions"><button type="button" class="iconbtn" data-edit="${r.id}" title="${esc(t('exp_renew'))}">${UI.icon('pencil')}</button><button type="button" class="iconbtn danger" data-del="${r.id}" title="${esc(t('incoming_delete'))}">${UI.icon('trash')}</button></div>` : ''}</td></tr>`).join('')}</tbody>`;
    $('expTbl').querySelectorAll('[data-edit]').forEach((b) => (b.onclick = () => renew(expiries.find((r) => r.id === +b.dataset.edit))));
    $('expTbl').querySelectorAll('[data-del]').forEach((b) => (b.onclick = async () => {
      if (!(await UI.confirmBox(t('exp_delete_confirm')))) return;
      try { await UI.api('/admin/expiries/' + b.dataset.del, { method: 'DELETE' }); await reloadExpiries(); } catch (e) { UI.errToast(e); }
    }));
  }

  // نسخة الطباعة: تقرير بيتبعت للممول، بنفس شكل تقرير ملف الممول
  const dmy = (iso) => (iso ? iso.split('-').reverse().join('/') : '—');
  function expState(days) {
    if (days < 0) return `<span class="fr-st no">${esc(t('ex_ago', { n: -days }))}</span>`;
    if (days === 0) return `<span class="fr-st no">${esc(t('ex_today'))}</span>`;
    if (days <= SOON_DAYS) return `<span class="fr-st soon">${esc(t('ex_in', { n: days }))}</span>`;
    return `<span class="fr-st ok">${esc(t('ex_valid'))}</span>`;
  }
  function expiryDoc() {
    const official = $('expMode').value !== 'informal';
    const today = Kit.today();
    const rows = expiries.slice().sort((a, b) => a.days_left - b.days_left);
    const byClient = new Map();
    for (const r of rows) { if (!byClient.has(r.client_id)) byClient.set(r.client_id, []); byClient.get(r.client_id).push(r); }
    const list = [...byClient.values()];
    const one = list.length === 1 ? list[0][0] : null;
    const group = $('expGroup').value;
    const to = one ? esc(name(one)) : group ? esc(chosen($('expGroup'))) : esc(t('ex_dear_all'));
    const count = window.FileReport.count;
    const sub = esc(one ? (one.group_name ? t('fr_group_of', { g: one.group_name }) : '') : group ? count('companies', 'company', list.length) : count('taxpayers', 'taxpayer', list.length));
    const n = (f) => rows.filter(f).length;
    const expired = n((r) => r.days_left <= 0), soon = n((r) => r.days_left > 0 && r.days_left <= SOON_DAYS);
    const kpi = (v, label, cls = '') => `<div class="fr-kpi ${cls}"><b>${v}</b><span>${esc(label)}</span></div>`;
    const tbl = (rs) => `<table class="fr-t exp-t"><thead><tr>${['rp_h_no', 'rp_h_doc', 'ex_h_date', 'rp_h_state', 'ex_h_notes'].map((k) => `<th>${esc(t(k))}</th>`).join('')}</tr></thead><tbody>${
      rs.map((r, i) => `<tr><td>${i + 1}</td><td><b>${esc(window.I18N.doc(r.doc_name))}</b></td><td class="fr-nw">${dmy(r.expires_on)}</td><td>${expState(r.days_left)}</td><td>${esc(r.notes || '')}</td></tr>`).join('')}</tbody></table>`;
    const body = !rows.length ? `<p class="fr-empty">${esc(t('ex_none'))}</p>`
      : one ? `<div class="fr-sec"><h4>${esc(t('ex_s_docs'))}</h4>${tbl(list[0])}</div>`
        : list.map((rs, i) => `<div class="fr-sec"><h4>${i + 1}) ${esc(name(rs[0]))}${!group && rs[0].group_name ? ` <span class="fr-mu">— ${esc(rs[0].group_name)}</span>` : ''}</h4>${tbl(rs)}</div>`).join('');
    const ref = `EX-${today.replace(/-/g, '')}-${one ? one.client_id : 'L' + rows.length}`;
    $('expReport').innerHTML = `<div class="fr-paper ${official ? '' : 'informal'}" dir="${window.I18N.dir}" lang="${window.I18N.lang}">${window.FileReport.letterhead(official, ref, today)}<div class="fr-body">
      <div class="fr-title"><div><h2>${esc(t('ex_title'))}</h2>${window.I18N.lang === 'ar' ? '<small>DOCUMENT EXPIRY REPORT</small>' : ''}</div><div class="meta">${official ? '' : `${esc(t('rp_issued'))}: ${dmy(today)}`}</div></div>
      <div class="fr-who"><div><div class="lab">${esc(t('rp_to'))}</div><div class="nm">${to}</div>${sub ? `<div class="sub">${sub}</div>` : ''}</div></div>
      <div class="fr-kpis exp-kpis">${kpi(rows.length, t('fr_k_total'))}${kpi(expired, t('ex_k_expired'), expired ? 'r' : 'g')}${kpi(soon, t('ex_in', { n: SOON_DAYS }), soon ? 'y' : '')}${kpi(rows.length - expired - soon, t('ex_valid'), 'g')}</div>
      ${body}
      ${expired + soon ? `<div class="fr-notes"><b>${esc(t('ex_please_label'))}:</b> ${esc(t('ex_please'))}</div>` : `<div class="fr-notes fr-good">${esc(t('ex_all_valid'))}</div>`}
      ${official ? window.FileReport.signatures() : ''}
      <div class="fr-foot"><span>${official ? esc(t('rp_confidential')) : ''}</span><span>${dmy(today)}</span></div></div></div>`;
  }

  async function reloadExpiries() { await loadExpiries(); refreshBadge(); }

  function renew(r) {
    const { box } = UI.openModal(`<h2>${esc(t('exp_renew'))}</h2><p class="sub">${esc(name(r))}</p><form>
      <label class="field"><span>${esc(t('exp_doc'))}</span><input class="input" data-x="doc" list="expDocs" maxlength="120" required value="${esc(r.doc_name)}"></label>
      <label class="field"><span>${esc(t('exp_date'))}</span><input class="input" data-x="date" type="date" required value="${r.expires_on}"></label>
      <label class="field"><span>${esc(t('incoming_notes'))}</span><input class="input" data-x="notes" maxlength="300" value="${esc(r.notes)}"></label>
      <div class="modal-foot"><button type="button" class="btn ghost" data-x="no">${esc(t('cancel'))}</button><button class="btn primary">${esc(t('incoming_save'))}</button></div></form>`);
    const x = (n) => box.querySelector(`[data-x=${n}]`);
    x('no').onclick = () => UI.closeModal();
    box.querySelector('form').onsubmit = async (e) => {
      e.preventDefault();
      try {
        await UI.api('/admin/expiries/' + r.id, { method: 'PUT', body: { doc_name: x('doc').value.trim(), expires_on: x('date').value, notes: x('notes').value.trim() } });
        UI.closeModal();
        UI.toast(t('saved'), 'ok');
        await reloadExpiries();
      } catch (ex) { UI.errToast(ex); }
    };
  }

  // إضافة كل مستندات الممول مرة واحدة: سطر لكل مستند معتاد، واللي له تاريخ بس هو اللي بيتحفظ
  function bulkAdd() {
    const docs = t('exp_doc_list').split('|');
    const row = (doc = '', fixed = true) => `<div class="exp-bulk-row" data-doc="${esc(doc)}">
      ${fixed ? `<div class="exp-bulk-name"><b>${esc(doc)}</b><small data-x="was"></small></div>` : `<input class="input" data-x="name" list="expDocs" maxlength="120" placeholder="${esc(t('exp_doc'))}">`}
      <input class="input" data-x="date" type="date" aria-label="${esc(t('exp_date'))}">
      <input class="input" data-x="notes" maxlength="300" placeholder="${esc(t('incoming_notes'))}"></div>`;
    const { box } = UI.openModal(`<h2>${esc(t('exp_bulk'))}</h2><p class="sub">${esc(t('exp_bulk_hint'))}</p><form>
      <label class="field"><span>${esc(t('taxpayer_name'))}</span><select class="input" data-x="client" required>${clientOptions(Number($('expClient').value))}</select></label>
      <div class="exp-bulk-head"><span>${esc(t('exp_doc'))}</span><span>${esc(t('exp_date'))}</span><span>${esc(t('incoming_notes'))}</span></div>
      <div class="exp-bulk-list">${docs.map((d) => row(d)).join('')}</div>
      <button type="button" class="btn ghost sm" data-x="more">+ ${esc(t('exp_bulk_more'))}</button>
      <div class="modal-foot"><button type="button" class="btn ghost" data-x="no">${esc(t('cancel'))}</button><button class="btn primary">${esc(t('incoming_save'))}</button></div></form>`, { wide: true });
    const x = (n) => box.querySelector(`[data-x=${n}]`);
    const list = box.querySelector('.exp-bulk-list');
    x('no').onclick = () => UI.closeModal();
    x('more').onclick = () => { list.insertAdjacentHTML('beforeend', row('', false)); list.lastElementChild.querySelector('input').focus(); };
    // لما يتختار الممول: نملا التواريخ المسجلة له قبل كده
    const fill = async () => {
      list.querySelectorAll('.exp-bulk-row').forEach((r) => { if (!r.dataset.doc) return r.remove(); r.querySelector('[data-x=date]').value = r.querySelector('[data-x=notes]').value = ''; r.querySelector('[data-x=was]').textContent = ''; });
      const id = Number(x('client').value);
      if (!id) return;
      let rows;
      try { rows = (await UI.api('/admin/expiries?' + new URLSearchParams({ client: id }))).expiries; } catch (e) { return UI.errToast(e); }
      if (Number(x('client').value) !== id) return;
      const key = (s) => s.trim().toLowerCase();
      for (const e of rows) {
        let r = [...list.children].find((el) => el.dataset.doc && key(el.dataset.doc) === key(e.doc_name));
        if (!r) { list.insertAdjacentHTML('beforeend', row('', false)); r = list.lastElementChild; r.querySelector('[data-x=name]').value = e.doc_name; }
        r.querySelector('[data-x=date]').value = e.expires_on;
        r.querySelector('[data-x=notes]').value = e.notes || '';
        const was = r.querySelector('[data-x=was]');
        if (was) was.textContent = t('exp_recorded');
      }
    };
    x('client').onchange = fill;
    fill();
    box.querySelector('form').onsubmit = async (e) => {
      e.preventDefault();
      const items = [...list.children].map((r) => ({
        doc_name: (r.dataset.doc || r.querySelector('[data-x=name]').value).trim(),
        expires_on: r.querySelector('[data-x=date]').value,
        notes: r.querySelector('[data-x=notes]').value.trim(),
      })).filter((i) => i.doc_name && i.expires_on);
      if (!items.length) return UI.toast(t('exp_bulk_none'), 'err');
      try {
        const d = await UI.api('/admin/expiries/bulk', { method: 'POST', body: { client_id: Number(x('client').value), items } });
        UI.closeModal();
        UI.toast(t('exp_bulk_saved', { a: d.added, u: d.updated }), 'ok');
        await reloadExpiries();
      } catch (ex) { UI.errToast(ex); }
    };
  }

  function expiry(list, allowed) {
    prepare(list, allowed);
    Kit.fillGroups($('expGroup'));
    Kit.linkGroup('expGroup', 'expName');
    options($('expState'), [['', t('all')], ['soon', t('exp_soon')], ['expired', t('exp_expired')]]);
    const keep = Number($('expClient').value);
    $('expClient').innerHTML = clientOptions(keep);
    $('expDocs').innerHTML = t('exp_doc_list').split('|').map((d) => `<option value="${esc(d)}"></option>`).join('');
    if (!expBound) {
      expBound = true;
      $('expFilter').onsubmit = (e) => { e.preventDefault(); loadExpiries(); };
      $('expPrint').onclick = () => UI.printReport(expiryDoc);
      $('expBulk').onclick = bulkAdd;
      $('expForm').onsubmit = async (e) => {
        e.preventDefault();
        try {
          await UI.api('/admin/expiries', { method: 'POST', body: { client_id: +$('expClient').value, doc_name: $('expDoc').value.trim(), expires_on: $('expDate').value, notes: $('expNotes').value.trim() } });
          UI.toast(t('saved'), 'ok');
          $('expDoc').value = $('expDate').value = $('expNotes').value = '';
          await reloadExpiries();
        } catch (ex) { UI.errToast(ex); }
      };
    }
    $('expForm').hidden = !canEdit;
    loadExpiries();
  }

  async function refreshBadge() {
    try { setBadge((await UI.api('/admin/expiries?state=alert', { busy: false })).expiries.length); } catch { /* the page itself reports errors */ }
  }

  window.Followup = { today, expiry };
})();
