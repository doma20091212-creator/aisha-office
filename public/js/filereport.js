/* تقرير ملف الممول: بيتبعت للممول. ممول واحد أو حساب مركزي بكل شركاته، رسمي أو غير رسمي */
(function () {
  const t = window.__t, UI = window.UI, Kit = window.RegisterKit || {};
  const esc = UI.esc;
  const $ = (id) => document.getElementById(id);
  const SOON_DAYS = 30;
  const fold = (s) => String(s || '').trim().toLowerCase().replace(/[أإآ]/g, 'ا').replace(/ة/g, 'ه').replace(/ى/g, 'ي');
  let clients = [], bound = false, last = null;

  const day = (iso) => (iso ? iso.split('-').reverse().join('/') : '—');
  const ar = () => window.I18N.lang === 'ar';
  const nameOf = (c) => (ar() ? c.name_ar || c.name : c.name || c.name_ar);
  const doc = (s) => window.I18N.doc(s);
  // «3 شركات» / «12 شركة» — English has one plural
  const count = (many, one, n) => t(`rp_${many}`, { n, w: t(`rp_${one}_${n > 10 ? 'many' : 'few'}`) });
  const num = (n) => Number(n || 0).toLocaleString('en-US');

  function clientByName(v) {
    const n = fold(v);
    const hits = n ? clients.filter((c) => fold(c.name) === n || fold(c.name_ar) === n) : [];
    return hits.length === 1 ? hits[0] : null;
  }

  function expiry(d) {
    if (d.days_left === null || d.days_left === undefined) return '—';
    if (d.days_left < 0) return `<span class="fr-st no">${t('fr_expired', { d: day(d.expires_on) })}</span>`;
    if (d.days_left <= SOON_DAYS) return `<span class="fr-st soon">${t('fr_expires', { d: day(d.expires_on) })}</span>`;
    return `<span class="fr-st ok">${t('fr_valid_until', { d: day(d.expires_on) })}</span>`;
  }
  function legalState(d) {
    if (d.fresh) return `<span class="fr-st nw">${t('fr_new')} ✦${d.count > 1 ? ` (${d.count})` : ''}</span>`;
    if (d.count) return `<span class="fr-st ok">${t('fr_available')}${d.count > 1 ? ` (${d.count})` : ''}</span>`;
    if (d.exempt) return `<span class="fr-st na">${t('fr_not_applicable')}</span>`;
    return d.required ? `<span class="fr-st no">${t('fr_missing')}</span>` : `<span class="fr-st na">${t('fr_unavailable')}</span>`;
  }
  function yearCell(cell, required, year, current) {
    if (cell.n) return `<span class="fr-ck">✓${cell.n > 1 ? ` <small>${cell.n}</small>` : ''}</span>`;
    if (cell.exempt) return `<span class="fr-mu">${t('fr_na_short')}</span>`;
    if (cell.office) return '<span class="fr-mu">—</span>';
    return required && year < current ? '<span class="fr-x">✗</span>' : '<span class="fr-mu">—</span>';
  }

  function chart(months) {
    const max = Math.max(1, ...months.map((m) => m.n));
    return `<div class="fr-chart">${months.map((m, i) => `<div class="${i === months.length - 1 ? 'cur' : ''}" style="height:${Math.max(3, Math.round(m.n / max * 100))}%"><span>${m.n}</span></div>`).join('')}</div>
      <div class="fr-months">${months.map((m) => { const [y, mm] = m.month.split('-'); return `<span>${t('rp_months').split('|')[Number(mm) - 1]}${months.length > 6 || mm === '01' ? `<br>${y}` : ''}</span>`; }).join('')}</div>`;
  }

  // أقسام ممول واحد (بتتكرر لكل شركة في الحساب المركزي)
  function clientBody(c, d, current) {
    const N = t('rp_secs').split('|');
    const sec = (n, title, html) => `<div class="fr-sec"><h4>${N[n]}${ar() ? ':' : '.'} ${esc(title)}</h4>${html}</div>`;
    const tbl = (head, rows) => `<table class="fr-t"><thead><tr>${head.map((h) => `<th>${esc(t(h))}</th>`).join('')}</tr></thead><tbody>${rows.join('')}</tbody></table>`;
    const y = c.years;
    return [
      sec(0, t('fr_s_legal'), tbl(['rp_h_no', 'rp_h_doc', 'rp_h_state', 'fr_h_last', 'fr_h_validity'],
        c.legal.map((x, i) => `<tr><td>${i + 1}</td><td>${esc(doc(x.label))}</td><td>${legalState(x)}</td><td>${day(x.last)}</td><td>${expiry(x)}</td></tr>`))),
      c.year_rows.length ? sec(1, t('fr_s_years'), `<table class="fr-t fr-yr"><thead><tr><th>${esc(t('rp_h_doc'))}</th>${y.map((v) => `<th>${v}${v === current ? esc(t('fr_current')) : ''}</th>`).join('')}</tr></thead><tbody>${
        c.year_rows.map((r) => `<tr><td>${esc(r.split ? t('ret_doc_' + r.kind) : doc(r.label))}</td>${r.cells.map((cell, i) => `<td>${yearCell(cell, r.required, y[i], current)}</td>`).join('')}</tr>`).join('')}</tbody></table>`) : '',
      sec(2, t('fr_s_chart'), chart(c.months)),
      sec(3, t('fr_s_recent', { n: num(c.totals.fresh) }), c.recent.length ? tbl(['fr_h_date', 'rp_h_doc', 'fr_h_section'],
        c.recent.map((r) => `<tr><td class="fr-nw">${day(r.day)}</td><td><bdi>${esc(r.name)}</bdi></td><td>${esc(doc(r.folder))}</td></tr>`)
          .concat(c.more ? [`<tr><td colspan="3" class="fr-more">${esc(t('fr_more', { n: num(c.more) }))}</td></tr>`] : [])) : `<p class="fr-empty">${esc(t('fr_none_recent'))}</p>`),
      sec(4, t('fr_s_needed'), c.needed.length ? tbl(['rp_h_no', 'fr_h_needed_doc', 'fr_h_year'],
        c.needed.map((r, i) => `<tr><td>${i + 1}</td><td>${esc(doc(r.label))}</td><td>${r.year || '—'}</td></tr>`)) : `<p class="fr-empty fr-good">${esc(t('fr_none_needed'))}</p>`),
    ].join('');
  }

  const kpis = (x) => `<div class="fr-kpis"><div class="fr-kpi"><b>${num(x.files)}</b><span>${esc(t('fr_k_total'))}</span></div><div class="fr-kpi g"><b dir="ltr">+${num(x.fresh)}</b><span>${esc(t('fr_h_new'))}</span></div>
    <div class="fr-kpi"><b>${x.legal_have} / ${x.legal_total}</b><span>${esc(t('fr_k_legal'))}</span></div><div class="fr-kpi ${x.needed ? 'r' : 'g'}"><b>${num(x.needed)}</b><span>${esc(t('fr_k_needed'))}</span></div>
    <div class="fr-kpi ${x.expiring ? 'y' : ''}"><b>${num(x.expiring)}</b><span>${esc(t('fr_k_expiring'))}</span></div></div>`;
  const meter = (label, v) => `<div class="fr-meter"><div class="lab">${esc(label)}</div><div class="v">${v}%</div><div class="fr-bar"><i style="width:${v}%"></i></div></div>`;

  const signatures = () => `<div class="fr-sign">${['rp_prepared', 'rp_reviewed', 'rp_approved'].map((k) => `<div>${esc(t(k))}</div>`).join('')}</div>`;

  // ترويسة المكتب، مشتركة مع تقرير تواريخ الانتهاء
  const letterhead = (official, ref, today) => (official ? `<img class="fr-wm" src="/assets/logo.png" alt="">
      <div class="fr-head"><div class="fr-ring"><img src="/assets/logo-white.png" alt=""></div><div><div class="t1">${window.I18N.lang === 'ar' ? 'المكتب الاستشاري' : 'Consulting Office'}</div><div class="t2">ACCOUNTING · AUDITING · TAXATION</div><div class="t3">${esc(t('rp_office'))}</div></div>
        <div class="ref">${esc(t('rp_ref'))}: <bdi>${ref}</bdi><br>${esc(t('rp_issued'))}: ${day(today)}</div></div>
      <div class="fr-micro">${'CONSULTING OFFICE · ACCOUNTING · AUDITING · TAXATION · '.repeat(6)}</div>` : '<div class="fr-plain"></div>');

  function documentHtml(d, official) {
    const current = Number(d.today.slice(0, 4));
    const group = d.group !== null, list = d.clients;
    const ref = `FR-${d.today.replace(/-/g, '')}-${group ? 'G' + list.length : list[0].id}`;
    const head = letterhead(official, ref, d.today);
    const title = group ? [t('fr_title_group'), 'GROUP FILES STATUS REPORT'] : [t('fr_title_one'), 'CLIENT FILE STATUS REPORT'];
    const total = (k) => list.reduce((s, c) => s + c.totals[k], 0);
    const avg = Math.round(list.reduce((s, c) => s + c.totals.complete, 0) / list.length);
    const one = list[0];
    const who = group
      ? `<div><div class="lab">${esc(t('rp_to'))}</div><div class="nm">${esc(d.group || '—')}</div><div class="sub">${esc(count('companies', 'company', list.length))}</div></div>${meter(t('fr_avg_complete'), avg)}`
      : `<div><div class="lab">${esc(t('rp_to'))}</div><div class="nm">${esc(nameOf(one))}</div>${one.group_name ? `<div class="sub">${esc(t('fr_group_of', { g: one.group_name }))}</div>` : ''}</div>${meter(t('fr_complete'), one.totals.complete)}`;
    const summary = group ? `<div class="fr-sec"><h4>${esc(t('fr_companies_sum'))}</h4><table class="fr-t"><thead><tr>${['fr_h_company', 'fr_h_docs', 'fr_h_new', 'fr_h_legal', 'fr_h_needed', 'fr_h_complete'].map((k) => `<th>${esc(t(k))}</th>`).join('')}</tr></thead><tbody>${
      list.map((c) => `<tr><td><b>${esc(nameOf(c))}</b></td><td>${num(c.totals.files)}</td><td><span dir="ltr">+${num(c.totals.fresh)}</span></td><td>${c.totals.legal_have} / ${c.totals.legal_total}</td><td>${c.totals.needed ? `<span class="fr-st no">${c.totals.needed}</span>` : '<span class="fr-st ok">0</span>'}</td><td>${c.totals.complete}%</td></tr>`).join('')
      }<tr class="fr-sum"><td>${esc(t('rp_total'))}</td><td>${num(total('files'))}</td><td><span dir="ltr">+${num(total('fresh'))}</span></td><td>—</td><td>${num(total('needed'))}</td><td>${avg}%</td></tr></tbody></table></div>` : '';
    const body = group
      ? list.map((c, i) => `<div class="fr-client${i ? '' : ' first'}"><div class="fr-ch"><span>${i + 1}) ${esc(nameOf(c))}</span><span>${esc(t('fr_complete_pct', { v: c.totals.complete }))}</span></div>${kpis(c.totals)}${clientBody(c, d, current)}</div>`).join('')
      : kpis(one.totals) + clientBody(one, d, current);
    const foot = official ? signatures() : '';
    return `<div class="fr-paper ${official ? '' : 'informal'}" dir="${window.I18N.dir}" lang="${window.I18N.lang}">${head}<div class="fr-body">
      <div class="fr-title"><div><h2>${esc(title[0])}</h2>${ar() ? `<small>${title[1]}</small>` : ''}</div><div class="meta">${esc(t('rp_period'))}: ${day(d.from)} — ${day(d.to)}${official ? '' : `<br>${esc(t('rp_issued'))}: ${day(d.today)}`}</div></div>
      <div class="fr-who">${who}</div>${summary}${body}
      <div class="fr-notes"><b>${esc(t('rp_notes'))}</b> ${esc(t('fr_notes_text'))}</div>
      ${foot}<div class="fr-foot"><span>${official ? esc(t('rp_confidential')) : ''}</span><span>${day(d.today)}</span></div></div></div>`;
  }

  async function load() {
    const err = $('frErr'); err.hidden = true;
    const name = $('frName').value.trim(), group = $('frGroup').value;
    const q = { from: $('frFrom').value, to: $('frTo').value };
    if (name) { const c = clientByName(name); if (!c) { err.textContent = t('fr_not_found'); err.hidden = false; return; } q.client = c.id; }
    else if (group && group !== 'none') q.group = group;
    else { err.textContent = t('fr_pick'); err.hidden = false; return; }
    try { last = await UI.api('/admin/file-report?' + new URLSearchParams(q)); } catch (e) { return UI.errToast(e); }
    draw();
  }
  function draw() { if (last) $('frDoc').innerHTML = documentHtml(last, $('frMode').value !== 'informal'); }

  function show(list) {
    clients = list; Kit.use(list); Kit.fillGroups($('frGroup'));
    const g = $('frGroup'); g.options[0].textContent = '—'; g.options[g.options.length - 1].hidden = true;    // «بدون حساب مركزي» مش حساب يتعمله تقرير
    if (!bound) {
      bound = true;
      Kit.linkGroup('frGroup', 'frName');
      const today = Kit.today();
      $('frFrom').value = today.slice(0, 4) + '-01-01'; $('frTo').value = today;
      $('frFilter').onsubmit = (e) => { e.preventDefault(); load(); };
      $('frMode').onchange = draw;
      $('frName').addEventListener('change', () => { if (clientByName($('frName').value)) $('frFilter').requestSubmit(); });
      $('frPrint').onclick = async () => { if (!last) await load(); if (last) UI.printReport(draw, null, { client: (clientByName($('frName').value) || {}).id }); };
    }
  }

  // باقي التقارير (الوارد، الرفع، الإنجاز، الشامل، النواقص): وقت الطباعة بتاخد نفس ترويسة المكتب وتنسيقه
  const PRINTED = { incoming: ['IN', 'INCOMING REGISTER REPORT'], uploads: ['UP', 'DOCUMENT UPLOADS REPORT'], work: ['WR', 'DAILY WORK REPORT'], perf: ['PF', 'PERFORMANCE REPORT'], missing: ['MS', 'MISSING DOCUMENTS REPORT'], returns: ['RT', 'TAX RETURNS FOLLOW-UP'] };
  window.addEventListener('beforeprint', () => {
    const tab = Object.keys(PRINTED).map((k) => $('tab-' + k)).find((el) => el && !el.hidden);
    if (!tab) return;
    // a tab that draws its own paper (missing documents) already has the letterhead
    if (tab.dataset.print === 'own') { tab.classList.remove('rp'); tab.querySelectorAll('.rp-lh,.rp-foot').forEach((el) => el.remove()); return; }
    const [code, en] = tab.dataset.print ? tab.dataset.print.split('|') : PRINTED[tab.id.slice(4)];
    const today = Kit.today();
    const head = tab.querySelector('.inc-print-head');
    tab.classList.add('rp');
    tab.querySelectorAll('.rp-lh,.rp-foot').forEach((el) => el.remove());
    head.insertAdjacentHTML('beforebegin', `<div class="rp-lh">${letterhead(true, `${code}-${today.replace(/-/g, '')}`, today)}</div>`);
    const h2 = head.querySelector('h2');
    h2.querySelectorAll('small').forEach((el) => el.remove());
    if (ar()) h2.insertAdjacentHTML('beforeend', `<small>${en}</small>`);
    tab.insertAdjacentHTML('beforeend', `<div class="fr-foot rp-foot"><span>${esc(t('rp_footer'))}</span><span>${esc(t('rp_issued'))}: ${day(today)}</span></div>`);
  });

  window.FileReport = { show, letterhead, documentHtml, signatures, count };
})();
