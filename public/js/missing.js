/* Missing documents (المستندات الناقصة): legal documents apart from the tax years, which must be complete after the
   last tax inspection. The office copy shows everything; the taxpayer's copy only what the office asks them for. */
(function () {
  const t = window.__t, UI = window.UI, Kit = window.RegisterKit, I18N = window.I18N;
  const esc = UI.esc;
  const $ = (id) => document.getElementById(id);
  const VIEWS = { legal: 'legalView', years: 'yearsView', print: 'printView', requests: 'reqView' };
  let canEdit = false, bound = false, view = 'legal', data = null;

  const ar = () => I18N.lang === 'ar';
  const name = (r) => (ar() && r.client_name_ar) || r.client_name;
  const group = (r) => r.group_name || t('client_group_base');
  const chosen = (id) => ($(id).selectedOptions[0] || {}).textContent;
  const dmy = (iso) => iso.split('-').reverse().join('/');
  const sum = (list) => list.reduce((s, n) => s + n, 0);
  const plural = (key, n) => t(`${key}_${n === 1 ? 1 : n === 2 ? 2 : n <= 10 ? 'few' : 'many'}`, { n });
  const title = (d) => (d.split ? t('ret_doc_' + d.kind) : I18N.doc(d.label));
  const current = () => Number(data.today.slice(0, 4));
  const gapsOf = (v) => (v === 0 ? 1 : v && v.gaps ? v.gaps.length : 0);
  const missing = (c, docs) => sum(docs.map((d) => gapsOf(c.docs[d.key])));
  // «7 documents and 1 analysis»
  const say = (c, docs) => [['md_doc', docs.filter((d) => !d.analysis)], ['md_an', docs.filter((d) => d.analysis)]]
    .map(([key, list]) => [key, missing(c, list)]).filter(([, n]) => n).map(([key, n]) => plural(key, n)).join(t('md_and'));

  const legalDocs = () => data.docs.filter((d) => !d.year);
  // One row per yearly document, with the document of each year in it.
  const rowKey = (d) => d.key.split('|').filter((p) => p !== String(d.year)).join('|');
  const yearDocs = (item, year) => data.docs.filter((d) => d.year && (!item || rowKey(d) === item) && (!year || d.year === Number(year)));
  function rowsOf(docs) {
    const rows = new Map();
    for (const d of docs) { const k = rowKey(d); if (!rows.has(k)) rows.set(k, { doc: d, at: new Map() }); rows.get(k).at.set(d.year, d); }
    return [...rows.values()];
  }
  const NOT_OWED = ['na', 'seen', 'lapsed', 'case', 'exempt'];
  // Newest first. A year stays only when something in it is owed, or was filed.
  const yearsOf = (c, docs) => [...new Set(docs.map((d) => d.year))].filter((y) => docs.some((d) => d.year === y && !NOT_OWED.includes(c.docs[d.key]))).sort((a, b) => b - a);

  /* ------------------------------- the blocks of a taxpayer's report ------------------------------- */
  const button = (c, d, exempt, text, cls) => (canEdit
    ? `<button type="button" class="${cls} inc-noprint" data-exempt="${exempt}" data-client="${c.id}" data-key="${esc(d.key)}" title="${esc(t(exempt ? 'miss_mark_exempt' : 'miss_restore'))}">${esc(text)}</button>` : '');

  function exams(c) {
    const rows = window.ReturnsRules.TAXES.filter((x) => c.exams[x].last !== 'na').map((x) => {
      const { last, from } = c.exams[x], year = /^\d{4}$/.test(last);
      const owed = from ? (from > current() ? t('md_nothing_owed') : t(year ? 'md_from_to' : 'md_from_start', { a: from, b: current() })) : t('md_needs_review');
      return `<tr><th>${esc(t('md_tax_' + x))}</th><td>${esc(year ? last : t(last === 'none' ? 'md_never' : 'md_not_recorded'))}</td><td class="${from ? '' : 'rv'}">${esc(owed)}</td></tr>`;
    });
    return rows.length ? `<table class="md-t md-exm"><thead><tr>${['md_h_tax', 'md_h_last', 'md_h_owed'].map((k) => `<th>${esc(t(k))}</th>`).join('')}</tr></thead><tbody>${rows.join('')}</tbody></table>` : '';
  }

  function mapCell(c, d) {
    const v = d ? c.docs[d.key] : 'na', td = (cls, html) => `<td class="${cls}">${html}</td>`;
    if (v === 0) return td('no', `✗ ${esc(t('miss_missing'))}`);
    if (v > 0) return td('ok', `✓ ${esc(t(d.kind ? 'md_there' : 'md_full'))}`);
    if (v.s === 'ok') return td('ok', `✓ ${esc(t('md_full'))}`);
    if (v.s === 'gap') return td('no', `✗ ${esc(t('md_missing_of', { a: v.gaps.length, b: v.due }))}`);
    if (v === 'unk' || v.s === 'tag') return td('rv', esc(t('md_review')));
    if (v === 'exempt') return td('mu', `${button(c, d, 0, t('miss_exempt'), 'inc-link')}<span class="${canEdit ? 'md-print' : ''}">${esc(t('miss_exempt'))}</span>`);
    const text = { later: 'miss_not_due', seen: 'md_seen', lapsed: 'md_lapsed', case: 'miss_exempt' }[v];
    return td('mu', text ? esc(t(text)) : '—');
  }
  function yearMap(c, docs, years) {
    const shown = [...years].reverse();
    const rows = rowsOf(docs).filter((r) => shown.some((y) => r.at.has(y) && !['na', 'case'].includes(c.docs[r.at.get(y).key])));
    return `<div class="md-scroll"><table class="md-t md-map"><thead><tr><th>${esc(t('md_h_item'))}</th>${shown.map((y) => `<th>${y}${y === current() ? `<small>${esc(t('md_current'))}</small>` : ''}</th>`).join('')}</tr></thead>
      <tbody>${rows.map((r) => `<tr><th>${esc(title(r.doc))}</th>${shown.map((y) => mapCell(c, r.at.get(y))).join('')}</tr>`).join('')}</tbody>
      <tfoot><tr><th>${esc(t('md_total'))}</th>${shown.map((y) => { const n = missing(c, docs.filter((d) => d.year === y)); return `<td class="${n ? 'no' : 'ok'}">${n}</td>`; }).join('')}</tr></tfoot></table></div>`;
  }

  const strip = (v) => `<div class="md-st">${v.cells.filter((x) => v.f === 'monthly' || x.s !== 'x').map((x) => `<i class="${x.s}" title="${esc(window.Returns.span(x.from, x.to))}">${x.from === x.to ? x.from : esc(x.to - x.from === 11 ? t('md_year_word') : x.to % 3 === 0 && x.to - x.from < 3 ? t('ret_quarter', { n: x.to / 3 }) : `${x.from}-${x.to}`)}</i>`).join('')}</div>`;
  const legend = () => `<p class="md-lgd">${[['y', 'md_there'], ['n', 'miss_missing'], ['f', 'md_not_owed']].map(([s, k]) => `<span class="md-st"><i class="${s}">1</i></span> ${esc(t(k))}`).join(' ')}</p>`;

  function detail(c, docs, years, office) {
    const rows = rowsOf(docs), days = (iso) => Math.round((Date.parse(data.today) - Date.parse(iso)) / 864e5);
    let no = 0;
    const bodies = years.map((y) => {
      const here = rows.map((r) => r.at.get(y)).filter((d) => d && gapsOf(c.docs[d.key]));
      if (!here.length) return '';
      return `<tbody><tr class="band"><td colspan="${office ? 6 : 3}"><div><b>${esc(t('md_year', { y }))}${y === current() ? ` (${esc(t('md_current'))})` : ''}</b><span>${c.filed.includes(y) || !office ? '' : `${esc(t('md_no_files'))} `}${esc(t('md_missing_n', { n: say(c, here) }))}</span></div></td></tr>${here.map((d) => {
        const v = c.docs[d.key], names = v.gaps ? v.gaps.map(([a, b]) => window.Returns.span(a, b)) : [t('md_whole_year', { y })];
        return `<tr><td class="d0">${++no}</td><td><b>${esc(title(d))}</b>${v.gaps ? `<small>${esc(t('ret_' + v.f))}${ar() ? '، ' : ', '}${esc(t('md_have_of', { a: v.have, b: v.due }))}</small>` : ''}${office ? button(c, d, 1, t('miss_exempt'), 'inc-link md-na') : ''}</td>
          ${office ? `<td data-l="${esc(t('md_h_type'))}">${esc(t(d.analysis ? 'md_type_an' : 'md_type_doc'))}</td><td>${v.cells ? strip(v) : `<span class="muted">${esc(t('md_once'))}</span>`}</td>` : ''}
          <td class="mis" data-l="${esc(t('miss_missing'))}">${names.map((x) => `<span>${esc(x)}</span>`).join('')}</td>
          ${office ? `<td data-l="${esc(t('md_h_late'))}">${v.late ? `${dmy(v.late)}<small>${esc(plural('req_days', days(v.late)))}</small>` : `<span class="muted">${esc(t('md_year_over'))}</span>`}</td>` : ''}</tr>`;
      }).join('')}</tbody>`;
    }).join('');
    if (!bodies) return '';
    const heads = office ? [['rp_h_no', 'd0'], ['md_h_item', 'd1'], ['md_h_type', 'd2'], ['md_h_months', ''], ['md_h_names', 'd4'], ['md_h_late', 'd5']] : [['rp_h_no', 'd0'], ['md_h_item', ''], ['md_h_names', '']];
    return `<div class="md-wrap"><table class="md-t md-dt"><thead><tr>${heads.map(([k, cls]) => `<th class="${cls}">${esc(t(k))}</th>`).join('')}</tr></thead>${bodies}</table></div>`;
  }

  // What cannot be judged yet, and what the office does about it.
  function review(c, docs) {
    const out = window.ReturnsRules.TAXES.filter((x) => c.exams[x].last !== 'na' && !c.exams[x].from).map((x) => (c.exams[x].last === 'none'
      ? [t('md_r_start', { x: t('md_tax_' + x) }), t('md_r_start_do')] : [t('md_r_exam', { x: t('md_tax_' + x) }), t('md_r_exam_do')]));
    for (const { doc, at } of rowsOf(docs)) {
      const years = (test) => [...at.values()].filter((d) => test(c.docs[d.key])).sort((a, b) => a.year - b.year);
      for (const d of years((v) => v && v.s === 'tag')) out.push([t('md_r_tag', { x: `${title(d)} ${d.year}`, n: c.docs[d.key].n }), t('md_r_tag_do')]);
      const unknown = years((v) => v === 'unk').map((d) => d.year).join(ar() ? '، ' : ', '), key = doc.kind === 'ins' ? 'md_r_ins' : 'md_r_freq';
      if (unknown) out.push([t(key, { x: title(doc), y: unknown }), t(key + '_do')]);
    }
    return out;
  }
  const reviewTable = (rows) => `<table class="md-t md-rv"><thead><tr><th>${esc(t('md_h_problem'))}</th><th>${esc(t('md_h_do'))}</th></tr></thead><tbody>${rows.map(([a, b]) => `<tr><td><b>${esc(a)}</b></td><td>${esc(b)}</td></tr>`).join('')}</tbody></table>`;

  /* -------------------------------------------- views -------------------------------------------- */
  const only = () => $('missShow').value === 'missing';

  function drawLegal() {
    const docs = legalDocs(), rows = data.clients.filter((c) => !only() || missing(c, docs));
    $('missCount').textContent = `${t('taxpayers_count')}: ${data.clients.length} — ${t('md_c_legal')}: ${data.clients.filter((c) => missing(c, docs)).length} — ${t('md_c_docs')}: ${sum(data.clients.map((c) => missing(c, docs)))}`;
    const ask = (c) => {
      const r = c.request, sub = r ? `<div class="cell-sub">${esc(t('req_last_msg', { d: window.DocRequests.since(r.days) }))}</div>` : '';
      if (r && r.state === 'inbox') return window.DocRequests.stateTag('inbox') + sub;
      return c.askable ? `<button type="button" class="btn ${r ? 'ghost' : 'primary'} sm" data-ask="${c.id}">${esc(t(r ? 'req_remind' : 'req_ask'))}</button>${sub}` : '<span class="muted">—</span>';
    };
    $('legalView').innerHTML = !docs.length || !rows.length ? `<div class="card empty">${esc(t(docs.length ? 'miss_none' : 'miss_no_docs'))}</div>` : `<div class="card table-card inc-scroll"><table class="tbl md-legal"><thead><tr>${['taxpayer_name', 'md_legal_missing', 'md_there', 'req_col'].map((k) => `<th>${esc(t(k))}</th>`).join('')}</tr></thead><tbody>${rows.map((c) => {
      const no = docs.filter((d) => c.docs[d.key] === 0), have = docs.filter((d) => c.docs[d.key] > 0), off = docs.filter((d) => c.docs[d.key] === 'exempt');
      return `<tr><td><b>${esc(name(c))}</b><div class="cell-sub">${esc(group(c))}</div></td>
        <td>${no.map((d) => button(c, d, 1, title(d), 'tag red') || `<span class="tag red">${esc(title(d))}</span>`).join(' ') || `<span class="tag green">✓ ${esc(t('md_full'))}</span>`}</td>
        <td><b>${esc(t('req_of', { a: have.length, b: have.length + no.length }))}</b><div class="cell-sub">${esc(have.map(title).join(ar() ? '، ' : ', '))}</div>${off.length ? `<div class="cell-sub">${esc(t('miss_exempt'))}: ${off.map((d) => button(c, d, 0, title(d), 'inc-link') || esc(title(d))).join(ar() ? '، ' : ', ')}</div>` : ''}</td>
        <td>${ask(c)}</td></tr>`;
    }).join('')}</tbody></table></div>`;
  }

  function drawYears() {
    const docs = yearDocs($('missItem').value, $('missYear').value), all = yearDocs('', $('missYear').value);
    const rows = data.clients.filter((c) => !only() || missing(c, docs));
    const total = (list) => sum(data.clients.map((c) => missing(c, list)));
    $('missCount').textContent = `${t('taxpayers_count')}: ${data.clients.length} — ${t('md_c_years')}: ${data.clients.filter((c) => missing(c, docs)).length} — ${t('md_c_docs')}: ${total(docs.filter((d) => !d.analysis))} — ${t('md_c_an')}: ${total(docs.filter((d) => d.analysis))}`;
    $('yearsView').innerHTML = rows.map((c) => {
      const years = yearsOf(c, all), n = missing(c, docs), rv = review(c, docs.filter((d) => years.includes(d.year))), parts = detail(c, docs, years, true), box = exams(c);
      return `<article class="card md-card"><header><div><h2>${esc(name(c))}</h2><span class="muted">${esc(group(c))}</span></div><b class="${n ? 'no' : rv.length ? 'rv' : 'ok'}">${esc(n ? t('md_missing_n', { n: say(c, docs) }) : rv.length ? t('md_needs_review') : `✓ ${t('md_full')}`)}</b></header>
        <div class="md-two">${box ? `<section><h3>${esc(t('md_s_exam'))}</h3>${box}</section>` : ''}<section><h3>${esc(t('md_s_map'))}</h3>${years.length ? yearMap(c, docs, years) : `<p class="muted">${esc(t('md_nothing_owed'))}</p>`}</section></div>
        ${parts ? `<section class="md-sec"><h3>${esc(t('md_s_detail'))}</h3>${legend()}${parts}</section>` : ''}${rv.length ? `<section class="md-sec"><h3>${esc(t('md_s_review'))}</h3>${reviewTable(rv)}</section>` : ''}</article>`;
    }).join('') || `<div class="card empty">${esc(t(data.docs.length ? 'miss_none' : 'miss_no_docs'))}</div>`;
  }

  /* ------------------------------------------ printed copies ------------------------------------------ */
  const office = () => $('missCopy').value !== 'client';
  const copyDocs = () => data.docs.filter((d) => office() || d.ask);
  const printed = () => data.clients.filter((c) => !only() || missing(c, copyDocs()));

  function paper(c) {
    const mine = office(), docs = copyDocs(), legal = docs.filter((d) => !d.year), yearly = docs.filter((d) => d.year), years = yearsOf(c, yearly);
    const no = legal.filter((d) => c.docs[d.key] === 0), parts = detail(c, yearly, years, mine), rv = mine ? review(c, yearly.filter((d) => years.includes(d.year))) : [], box = mine ? exams(c) : '';
    const counts = [[no.length, 'md_k_legal'], [missing(c, yearly.filter((d) => !d.analysis)), 'md_k_docs'], ...(mine ? [[missing(c, yearly.filter((d) => d.analysis)), 'md_k_an']] : [])];
    const kpi = (n, k, cls) => `<div class="fr-kpi ${cls}"><b>${n}</b><span>${esc(t(k))}</span></div>`;
    const sec = (h, html) => `<div class="fr-sec"><h4>${esc(h)}</h4>${html}</div>`;
    const note = (k, good) => `<p class="fr-empty ${good ? 'fr-good' : ''}">${esc(t(k))}</p>`;
    return `<div class="fr-paper" dir="${I18N.dir}" lang="${I18N.lang}">${window.FileReport.letterhead(true, `MS-${data.today.replace(/-/g, '')}-${c.id}`, data.today)}<div class="fr-body">
      <div class="fr-title"><div><h2>${esc(t(mine ? 'md_p_office' : 'md_p_client'))}</h2>${ar() ? `<small>${mine ? 'MISSING DOCUMENTS AND ANALYSES' : 'REQUIRED DOCUMENTS'}</small>` : ''}</div><div class="meta">${mine ? esc(t('md_copy_office')) : ''}</div></div>
      <div class="fr-who"><div><div class="lab">${esc(t(mine ? 'taxpayer_name' : 'rp_to'))}</div><div class="nm">${esc(name(c))}</div>${c.group_name ? `<div class="sub">${esc(c.group_name)}</div>` : ''}</div></div>
      <div class="fr-kpis md-k${counts.length + 1}">${counts.map(([n, k]) => kpi(n, k, n ? 'r' : 'g')).join('')}${kpi(sum(counts.map(([n]) => n)), 'md_total', '')}</div>
      ${sec(t('md_p_legal'), no.length ? `<ol class="md-ol">${no.map((d) => `<li>${esc(title(d))}</li>`).join('')}</ol>` : note('md_legal_full', true))}
      ${mine ? sec(t('md_p_years'), box || note('md_nothing_owed')) + (years.length ? sec(t('md_s_map'), yearMap(c, yearly, years)) : '') : ''}
      ${sec(t(mine ? 'md_s_detail' : 'md_p_years_client'), parts ? (mine ? legend() : '') + parts : rv.length ? note('md_only_review') : note('md_years_full', true))}
      ${rv.length ? sec(t('md_s_review'), reviewTable(rv)) : ''}
      ${mine ? window.FileReport.signatures() : `<div class="fr-notes">${esc(t('md_please'))}</div>`}
      <div class="fr-foot"><span>${esc(t(mine ? 'md_internal' : 'rp_confidential'))}</span><span>${dmy(data.today)}</span></div></div></div>`;
  }

  function drawPrint() {
    const list = printed();
    $('missCount').textContent = `${t('taxpayers_count')}: ${list.length}. ${t(office() ? 'md_copy_office_hint' : 'md_copy_client_hint')}`;
    $('printView').innerHTML = list.map(paper).join('') || `<div class="card empty">${esc(t('miss_none'))}</div>`;
  }

  /* --------------------------------------------- page --------------------------------------------- */
  function draw() {
    if (!data || view === 'requests') return;
    // A view that is not shown is emptied, so a report sent by link never carries the other copy.
    for (const v of ['legal', 'years', 'print']) if (v !== view) $(VIEWS[v]).innerHTML = '';
    ({ legal: drawLegal, years: drawYears, print: drawPrint })[view]();
    const box = $(VIEWS[view]);
    box.querySelectorAll('[data-ask]').forEach((b) => (b.onclick = () => window.DocRequests.ask(+b.dataset.ask, load)));
    box.querySelectorAll('[data-exempt]').forEach((b) => (b.onclick = async () => {
      const exempt = b.dataset.exempt === '1';
      if (exempt && !(await UI.confirmBox(t('miss_exempt_confirm'), false))) return;
      try {
        await UI.api('/admin/missing-docs/exempt', { method: 'PUT', body: { client_id: +b.dataset.client, key: b.dataset.key, exempt } });
        await load();
      } catch (e) { UI.errToast(e); }
    }));
  }

  function fill(id, pairs, fallback = '') {
    const keep = $(id).options.length ? $(id).value : fallback;
    $(id).innerHTML = pairs.map(([v, k]) => `<option value="${esc(v)}">${esc(k)}</option>`).join('');
    $(id).value = pairs.some(([v]) => String(v) === keep) ? keep : fallback;
  }

  async function load() {
    let d;
    try { d = await UI.api('/admin/missing-docs?' + new URLSearchParams({ year: 'all', group: $('missGroup').value, name: $('missName').value.trim() })); } catch (e) { return UI.errToast(e); }
    data = d;
    const yearly = yearDocs();
    fill('missYear', [['', t('miss_all_years')], ...[...new Set(yearly.map((x) => x.year))].filter((y) => d.clients.some((c) => yearsOf(c, yearly).includes(y))).sort((a, b) => b - a).map((y) => [y, y])]);
    fill('missItem', [['', t('all')], ...rowsOf(yearly).map((r) => [rowKey(r.doc), title(r.doc)])]);
    const n = (docs) => sum(d.clients.map((c) => missing(c, docs)));
    $('missNLegal').textContent = n(legalDocs()) || '';
    $('missNYears').textContent = n(yearly) || '';
    draw();
  }

  function open(v) {
    view = v;
    $('missTabs').querySelectorAll('[data-view]').forEach((b) => b.classList.toggle('active', b.dataset.view === v));
    for (const [k, id] of Object.entries(VIEWS)) $(id).hidden = k !== v;
    $('missFilter').hidden = v === 'requests';
    $('missCount').hidden = v === 'requests';
    $('missYearBox').hidden = $('missItemBox').hidden = v !== 'years';
    $('missCopyBox').hidden = v !== 'print';
    $('missPrint').textContent = t(v === 'print' ? 'print_report' : 'md_tab_print');
    $('tab-missing').dataset.print = v === 'requests' ? 'RQ|DOCUMENT REQUESTS REPORT' : 'own';
    if (v !== 'requests') { for (const id of ['reqTbl', 'reqKpis']) $(id).innerHTML = ''; return data ? draw() : load(); }
    for (const k of ['legal', 'years', 'print']) $(VIEWS[k]).innerHTML = '';
    return window.DocRequests.show();
  }

  function print() {
    if (view !== 'print') return open('print');
    const list = printed();
    if (!list.length) return UI.toast(t('miss_none'), 'ok');
    // A taxpayer may only be sent their own taxpayer copy (or their central account's); the rest goes to staff.
    const one = list.length === 1, account = $('missGroup').value && $('missGroup').value !== 'none';
    UI.printReport(draw, null, { client: one ? list[0].id : undefined, staffOnly: office() || !(one || account) });
  }

  function show(list, allowed) {
    canEdit = allowed; Kit.use(list);
    Kit.fillGroups($('missGroup'));
    Kit.linkGroup('missGroup', 'missName');
    fill('missShow', [['', t('all')], ['missing', t('miss_only')]], 'missing');
    fill('missCopy', [['office', t('md_copy_office_full')], ['client', t('md_copy_client_full')]], 'office');
    if (!bound) {
      bound = true;
      $('missFilter').onsubmit = (e) => { e.preventDefault(); load(); };
      for (const id of ['missShow', 'missYear', 'missItem', 'missCopy']) $(id).onchange = draw;
      $('missPrint').onclick = print;
      $('missTabs').querySelectorAll('[data-view]').forEach((b) => (b.onclick = () => open(b.dataset.view)));
    }
    data = null;
    open(view);
  }

  window.Missing = { show };
})();
