/* Tax data (البيانات الضريبية): what the taxpayer is registered for, how often they file and the last
   inspected year. The missing documents and returns pages work from it. Opened from the taxpayer's window. */
(function () {
  const t = window.__t, UI = window.UI, esc = UI.esc;
  const TAXES = [['vat', 'td_vat'], ['payroll', 'td_payroll']];

  const opts = (pairs, value) => pairs.map(([v, label]) => `<option value="${esc(v)}" ${String(value || '') === v ? 'selected' : ''}>${esc(label)}</option>`).join('');
  function years(value) {
    const now = new Date().getFullYear(), list = [['', '—'], ['none', t('td_never')]];
    for (let y = now; y >= 2000; y--) list.push([String(y), String(y)]);
    if (/^\d{4}$/.test(value || '') && !list.some(([v]) => v === value)) list.push([value, value]);
    return opts(list, value);
  }
  const field = (label, control) => `<label class="field"><span>${esc(t(label))}</span>${control}</label>`;
  const select = (key, html) => `<select class="input" data-k="${key}">${html}</select>`;
  const date = (key, value) => `<input class="input" type="date" data-k="${key}" value="${esc(value || '')}">`;
  const tick = (key, label, on) => `<label class="check"><input type="checkbox" data-k="${key}" ${on ? 'checked' : ''}> ${esc(t(label))}</label>`;

  async function show(box, clientId, saved) {
    box.innerHTML = `<div class="empty">${esc(t('loading'))}</div>`;
    let d, staff;
    try { [d, { staff }] = await Promise.all([UI.api(`/admin/clients/${clientId}/tax-data`), UI.api('/admin/staff', { busy: false })]); } catch (e) { box.innerHTML = ''; return UI.errToast(e); }
    const i = d.info || {}, ex = i.exams || {}, k = d.folder_case || {}, name = (a) => (window.I18N.lang === 'ar' && a.name_ar) || a.name;
    // Nothing recorded yet: both taxes start switched off until the office turns them on.
    const on = { vat: d.info ? !i.vat_off : !!k.vat, payroll: d.info ? !i.payroll_off : false, ins: !!i.ins };
    const tax = (key, label, body) => `<section class="td-card" data-tax="${key}"><label class="td-switch"><b>${esc(t(label))}</b><input type="checkbox" role="switch" class="sw" data-k="${key}_on" ${on[key] ? 'checked' : ''}></label>
      <div class="td-grid" ${on[key] ? '' : 'hidden'}>${body}</div><p class="muted td-off" ${on[key] ? 'hidden' : ''}>${esc(t('td_not_reg'))}</p></section>`;
    const freq = (key) => `<div class="field"><span>${esc(t('td_freq'))}</span><div class="sg" role="radiogroup" aria-label="${esc(t('td_freq'))}">${[['monthly', 'td_monthly'], ['quarterly', 'td_quarterly'], ['annual', 'td_annual']]
      .map(([v, l]) => `<label><input type="radio" name="td_${key}_freq" data-freq="${key}" value="${v}" ${i[key + '_freq'] === v ? 'checked' : ''}><span>${esc(t(l))}</span></label>`).join('')}</div></div>`;
    box.innerHTML = `<form class="td-wrap"><div class="td-main">
      <section class="td-card"><h3>${esc(t('td_file'))}</h3><div class="td-grid">
        ${field('td_form', select('form', opts([['', '—'], ['one', t('td_form_one')], ['co', t('td_form_co')]], k.form)))}
        ${field('td_act', select('act', opts([['', '—'], ['biz', t('td_act_biz')], ['doc', t('td_act_doc')], ['pro', t('td_act_pro')]], k.act)))}
        ${field('accountant', select('accountant', `<option value="">${esc(t('no_accountant'))}</option>` + staff.filter((a) => a.active || a.id === d.client.accountant_id).map((a) => `<option value="${a.id}" ${a.id === d.client.accountant_id ? 'selected' : ''}>${esc(name(a))}</option>`).join('')))}
        ${field('td_start', date('activity_start', i.activity_start))}${field('td_end', date('end_date', i.end_date))}
        <div class="td-ticks">${tick('imp', 'td_imp', k.imp)}${tick('exp', 'td_exp', k.exp)}${tick('tay', 'td_tay', k.tay)}</div></div></section>
      <section class="td-card"><h3>${esc(t('td_income'))}</h3><div class="td-grid">${field('td_exam', select('income_exam', years((ex.income || {}).last)))}</div></section>
      ${TAXES.map(([key, label]) => tax(key, label, freq(key) + field('td_since', date(key + '_start', i[key + '_start'])) + field('td_exam', select(key + '_exam', years((ex[key] || {}).last))))).join('')}
      ${tax('ins', 'td_ins', field('td_ins_since', date('ins_since', i.ins_since)))}
      </div>
      <aside class="td-side"><h3>${esc(t('td_need'))}</h3><dl data-x="sum"></dl>${d.can_edit ? `<button class="btn" type="submit">${esc(t('td_save'))}</button>` : ''}</aside></form>`;
    const el = (key) => box.querySelector(`[data-k="${key}"]`), form = box.querySelector('form');
    if (!d.can_edit) box.querySelectorAll('input,select').forEach((x) => { x.disabled = true; });
    const picked = (key) => (box.querySelector(`[data-freq="${key}"]:checked`) || {}).value || '';

    function read() {
      const g = (key) => el(key).value, isOn = (key) => el(key + '_on').checked;
      const info = { activity_start: g('activity_start'), end_date: g('end_date'), ins: isOn('ins'), ins_since: g('ins_since'), exams: { income: { last: g('income_exam') } } };
      for (const [key] of TAXES) { info[key + '_off'] = !isOn(key); info[key + '_start'] = g(key + '_start'); info[key + '_freq'] = picked(key); info.exams[key] = { last: g(key + '_exam') }; }
      const kase = g('form') && g('act') ? { form: g('form'), act: g('act'), vat: isOn('vat'), imp: el('imp').checked, exp: el('exp').checked, tay: el('tay').checked, man: k.man || {} } : null;
      return { info, folder_case: kase, accountant_id: g('accountant') || null };
    }
    function summary() {
      const { info, folder_case: kase } = read(), rows = [];
      for (const [key, label] of TAXES) {
        if (info[key + '_off']) continue;
        const f = info[key + '_freq'], from = window.ReturnsRules.owedFrom({ ...info, exams: info.exams }, key);
        rows.push([t(label), `${f ? t('td_' + f) : t('td_unset')}${from ? ' ' + t('td_from', { y: from }) : ''}`]);
      }
      if (info.ins) rows.push([t('td_ins'), t('td_monthly')]);
      const inc = window.ReturnsRules.owedFrom(info, 'income'); if (inc) rows.push([t('td_income'), t('td_from', { y: inc })]);
      if (kase) rows.push([t('td_need_legal'), t('td_need_legal_v')]);
      box.querySelector('[data-x=sum]').innerHTML = rows.length ? rows.map(([a, b]) => `<dt>${esc(a)}</dt><dd>${esc(b)}</dd>`).join('') : `<dd class="td-none">${esc(t('td_need_none'))}</dd>`;
    }
    form.oninput = () => {
      box.querySelectorAll('[data-tax]').forEach((s) => { const y = s.querySelector('.sw').checked; s.querySelector('.td-grid').hidden = !y; s.querySelector('.td-off').hidden = y; });
      summary();
    };
    form.onsubmit = async (e) => {
      e.preventDefault();
      try { await UI.api(`/admin/clients/${clientId}/tax-data`, { method: 'PUT', body: read() }); UI.toast(t('saved'), 'ok'); if (saved) saved(); } catch (ex2) { UI.errToast(ex2); }
    };
    summary();
  }
  window.TaxData = { show };
})();
