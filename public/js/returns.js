/* Returns follow-up (متابعة الإقرارات): what each taxpayer owes against the returns uploaded here */
(function () {
  const t = window.__t, UI = window.UI, Kit = window.RegisterKit, Rules = window.ReturnsRules;
  const esc = UI.esc;
  const $ = (id) => document.getElementById(id);
  let bound = false, kind = 'vat', data = null, staffReady = null;

  const name = (r) => (window.I18N.lang === 'ar' && r.client_name_ar) || r.client_name;
  const month = (m) => t('ret_months').split('|')[m - 1];
  const span = (from, to) => (from === to ? month(from) : to - from === 11 ? t('ret_whole_year') : to - from === 2 && to % 3 === 0 ? t('ret_quarter', { n: to / 3 }) : `${month(from)} – ${month(to)}`);
  const dmy = (iso) => iso.split('-').reverse().join('/');

  /* The month chooser, for the upload window and the files window. Values: "vat:7-7", "none", "". */
  const toValue = (p) => (!p ? '' : p.kind === 'none' ? 'none' : `${p.kind}:${p.from}-${p.to}`);
  const fromValue = (v) => { const m = /^(\w+):(\d+)-(\d+)$/.exec(v); return v === 'none' ? { kind: 'none' } : m ? { kind: m[1], from: +m[2], to: +m[3] } : null; };
  function periodOptions(folder, value) {
    const opt = (v, text) => `<option value="${v}"${v === value ? ' selected' : ''}>${esc(text)}</option>`;
    const group = (k) => {
      const list = [];
      for (let m = 1; m <= 12; m++) list.push(opt(`${k}:${m}-${m}`, month(m)));
      if (k !== 'ins') { for (let q = 1; q <= 4; q++) list.push(opt(`${k}:${q * 3 - 2}-${q * 3}`, t('ret_quarter', { n: q }))); list.push(opt(`${k}:1-12`, t('ret_whole_year'))); }
      return `<optgroup label="${esc(t('ret_' + k))}">${list.join('')}</optgroup>`;
    };
    return opt('', t('ret_choose')) + folder.kinds.map(group).join('') + opt('none', t('ret_not_return'));
  }
  const guess = (fileName, folder) => toValue(Rules.guess(fileName, folder));

  /* ------------------------------------ report ----------------------------------- */
  const TAG = { y: 'green', n: 'red', d: 'gold', f: 'gray' };
  function cell(c, r) {
    const label = { y: '✓', n: t('miss_missing'), d: t('ret_due_now'), f: t('ret_later') }[c.s];
    if (!label) return `<span class="muted">${c.s === 'u' ? '؟' : '—'}</span>`;
    const tip = `${span(c.from, c.to)}${c.due ? ` — ${t('ret_deadline')} ${dmy(c.due)}` : ''}`;
    const small = c.to > c.from ? `<div class="cell-sub">${esc(span(c.from, c.to))}</div>` : '';
    return small + (c.s === 'y' ? `<button type="button" class="tag green" data-files="${r.id}" title="${esc(tip)}">✓</button>` : `<span class="tag ${TAG[c.s]}" title="${esc(tip)}">${esc(label)}</span>`);
  }
  function freqCell(r) {
    if (r.state === 'off') return `${esc(t('ret_off'))}<div class="cell-sub">${esc(t('ret_off_sub'))}</div>`;
    if (r.state === 'unknown') return `<span class="tag gold">${esc(t('ret_unknown'))}</span><div class="cell-sub">${esc(t('ret_unknown_sub'))}</div>`;
    if (r.state === 'before') return '<span class="muted">—</span>';
    const sub = [r.law && t('ret_law'), r.since && t('ret_since', { m: month(r.since) })].filter(Boolean).join('، ');
    return `${esc(t('ret_' + r.freq))}${sub ? `<div class="cell-sub">${esc(sub)}</div>` : ''}`;
  }
  const WIDE = { off: 'ret_off_row', before: 'ret_before_row', unknown: 'ret_unknown_row' };
  function cells(r) {
    if (r.state !== 'ok' && !r.cells.some((c) => c.s === 'y')) return `<td class="m muted" colspan="12">${esc(t(WIDE[r.state] + (r.state === 'off' ? '_' + kind : '')))}</td>`;
    return r.cells.map((c) => `<td class="m"${c.to > c.from ? ` colspan="${c.to - c.from + 1}"` : ''}>${cell(c, r)}</td>`).join('');
  }

  async function load() {
    const filter = { kind, year: $('retYear').value, group: $('retGroup').value, name: $('retName').value.trim(), accountant: $('retAccountant').value };
    let d;
    try { d = await UI.api('/admin/returns?' + new URLSearchParams(filter)); } catch (e) { return UI.errToast(e); }
    if (filter.kind !== kind) return; // another tab was pressed meanwhile
    data = d;
    draw();
  }

  function draw() {
    const d = data, show = $('retShow').value;
    const rows = d.clients.filter((r) => (show === 'missing' ? r.missing : show === 'unknown' ? r.state === 'unknown' : show === 'untagged' ? r.untagged : true));
    const all = d.clients.flatMap((r) => r.cells), n = (s) => all.filter((c) => c.s === s).length;
    const missing = d.clients.reduce((s, r) => s + r.missing, 0), late = d.clients.filter((r) => r.missing).length;

    $('retPrintTitle').textContent = `${t('returns_report')}: ${t('ret_' + kind)}`;
    const picked = (id) => ($(id).selectedOptions[0] || {}).textContent;
    $('retPrintSub').textContent = [`${t('ret_year')}: ${d.year}`, $('retGroup').value && `${t('central_account')}: ${picked('retGroup')}`, $('retName').value.trim() && `${t('taxpayer_name')}: ${$('retName').value.trim()}`,
      $('retAccountant').value && `${t('accountant')}: ${picked('retAccountant')}`, `${t('ret_k_missing')}: ${missing}`].filter(Boolean).join(' — ');
    const kpi = (v, key, color) => `<div class="stat kpi"><div><div class="stat-v" style="color:var(--${color})">${v}</div><div class="stat-k">${esc(t(key))}</div></div></div>`;
    $('retKpis').innerHTML = kpi(n('y'), 'ret_k_there', 'good') + kpi(missing, 'ret_k_missing', missing ? 'bad' : 'good') + kpi(n('d'), 'ret_k_due', 'warn-ink') + kpi(late, 'ret_k_clients', 'strong');

    $('retEmpty').hidden = rows.length > 0;
    $('retEmpty').textContent = t(show === 'missing' ? 'ret_none_missing' : 'ret_none');
    $('retTbl').innerHTML = !rows.length ? '' : `<thead><tr><th class="ret-name">${esc(t('taxpayer_name'))}</th><th class="ret-freq">${esc(t('ret_freq'))}</th>${t('ret_months').split('|').map((m) => `<th class="m">${esc(m)}</th>`).join('')}<th class="m">${esc(t('miss_missing'))}</th><th class="inc-noprint">${esc(t('ret_untagged'))}</th></tr></thead><tbody>${rows.map((r) => `<tr>
      <td><b>${esc(name(r))}</b><div class="cell-sub">${esc(r.group_name || t('client_group_base'))}</div></td><td>${freqCell(r)}</td>${cells(r)}
      <td class="m">${r.missing ? `<span class="tag red">${r.missing}</span>` : r.state === 'ok' ? '0' : '—'}</td>
      <td class="inc-noprint">${r.untagged ? `<button type="button" class="inc-link" data-files="${r.id}">${esc(t(r.untagged === 1 ? 'ret_file_1' : r.untagged === 2 ? 'ret_file_2' : r.untagged <= 10 ? 'ret_files' : 'ret_files_many', { n: r.untagged }))}</button>` : '<span class="muted">—</span>'}</td></tr>`).join('')}</tbody>`;
    $('retTbl').querySelectorAll('[data-files]').forEach((b) => (b.onclick = () => filesWindow(d.clients.find((r) => r.id === +b.dataset.files))));
  }

  /* ------------------- the months of files already on the portal ------------------- */
  async function filesWindow(r) {
    const { year, can_edit: can } = data;
    let files;
    try { files = (await UI.api('/admin/returns/files?' + new URLSearchParams({ client: r.id, kind, year }))).files; } catch (e) { return UI.errToast(e); }
    files.sort((a, b) => !!a.period - !!b.period);
    const guessed = files.map((f) => (f.period ? '' : guess(f.name, f.folder)));
    const { box } = UI.openModal(`<h2>${esc(t('ret_files_title'))}</h2><p class="sub">${esc(name(r))} — ${esc(t('ret_' + kind))} ${year}${can ? `. ${esc(t('ret_files_hint'))}` : ''}</p>
      <form><div class="ret-files">${files.map((f, i) => `<div class="ret-file"><button type="button" class="inc-link" data-view="${i}"><bdi>${esc(f.name)}</bdi></button>
        <div><select class="input" data-i="${i}" aria-label="${esc(t('ret_period'))}" ${can ? '' : 'disabled'}>${periodOptions(f.folder, toValue(f.period) || guessed[i])}</select>${guessed[i] ? `<div class="cell-sub">${esc(t('ret_guessed'))}</div>` : ''}</div></div>`).join('')}</div>
      <div class="modal-foot"><button type="button" class="btn ghost" data-x="no">${esc(t(can ? 'cancel' : 'close'))}</button>${can ? `<button class="btn primary">${esc(t('incoming_save'))}</button>` : ''}</div></form>`, { wide: true });
    box.querySelector('[data-x=no]').onclick = () => UI.closeModal();
    box.querySelectorAll('[data-view]').forEach((b) => (b.onclick = () => { const f = files[+b.dataset.view]; if (UI.isPreviewable(f.mime)) UI.previewFile(f); else window.open(`/api/file/${f.id}/download`); }));
    box.querySelector('form').onsubmit = async (e) => {
      e.preventDefault();
      const changed = [...box.querySelectorAll('select[data-i]')].map((s) => [files[+s.dataset.i], s.value]).filter(([f, v]) => v !== toValue(f.period)).map(([f, v]) => ({ id: f.id, period: fromValue(v) }));
      if (!changed.length) return UI.closeModal();
      try {
        await UI.api('/admin/returns/files', { method: 'PUT', body: { client_id: r.id, files: changed } });
        UI.closeModal();
        UI.toast(t('saved'), 'ok');
        await load();
      } catch (ex) { UI.errToast(ex); }
    };
  }

  async function show(list) {
    Kit.use(list);
    Kit.fillGroups($('retGroup'));
    Kit.linkGroup('retGroup', 'retName');
    const keep = $('retShow').value;
    $('retShow').innerHTML = [['', 'all'], ['missing', 'ret_only_missing'], ['unknown', 'ret_only_unknown'], ['untagged', 'ret_only_untagged']].map(([v, k]) => `<option value="${v}">${esc(t(k))}</option>`).join('');
    $('retShow').value = keep;
    if (!bound) {
      bound = true;
      const [year, m] = Kit.today().split('-').map(Number);
      $('retYear').innerHTML = Array.from({ length: year - 2014 }, (_, i) => `<option>${year - i}</option>`).join('');
      if (m === 1) $('retYear').value = String(year - 1); // in January last year's returns are the ones being filed
      $('retFilter').onsubmit = (e) => { e.preventDefault(); load(); };
      $('retShow').onchange = () => { if (data) draw(); };
      $('retPrint').onclick = () => UI.printReport(load);
      $('retKinds').querySelectorAll('[data-kind]').forEach((b) => (b.onclick = () => {
        kind = b.dataset.kind;
        $('retKinds').querySelectorAll('[data-kind]').forEach((x) => x.classList.toggle('active', x === b));
        load();
      }));
    }
    staffReady = staffReady || Kit.loadStaff();
    await staffReady;
    Kit.fillAccountants($('retAccountant'));
    load();
  }

  window.Returns = { show, span, periodOptions, guess, fromValue, folderOf: Rules.folderOf };
})();
