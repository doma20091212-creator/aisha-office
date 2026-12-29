/* Standard folders: one editable layout, applied to the chosen taxpayers */
(function () {
  const t = window.__t, UI = window.UI;
  const esc = UI.esc;
  const label = (c) => (window.I18N.lang === 'ar' && c.name_ar) || c.name;
  const FC = window.FolderCase;
  const caseLabel = (c) => (c ? `${t('fc_' + c.form)} · ${t('fc_' + c.act)}` : t('fc_none'));
  const FIRST_YEAR = 2022;
  const WORKERS = 3; // taxpayers built at the same time

  async function open(clients) {
    let data;
    try { data = await UI.api('/admin/folder-template?from=' + FIRST_YEAR); } catch (e) { return UI.errToast(e); }
    let layout = data.layout;
    let running = false, stop = false, dirty = false;
    let status = new Map(data.clients.map((c) => [c.id, c.missing]));
    let cases = new Map(data.clients.map((c) => [c.id, c.case]));
    let draft = null, caseDirty = false; // the case being edited for the ticked taxpayers
    const list = clients.filter((c) => status.has(c.id)).sort((a, b) => label(a).localeCompare(label(b)));
    const picked = new Set();
    const results = new Map();
    const groups = new Map(list.filter((c) => c.group_id).map((c) => [String(c.group_id), c.group_name]));
    const years = [];
    for (let y = data.year; y >= 2015; y--) years.push(y);

    const { box, wrap } = UI.openModal(`<h2>${esc(t('ft_title'))}</h2><p class="sub">${esc(t('ft_hint'))}</p>
      <details class="ft-layout"><summary>${esc(t('ft_layout'))}: <span data-x="names"></span></summary>
        <div data-x="rows"></div>
        <div class="ft-bar" ${data.can_edit ? '' : 'hidden'}><button type="button" class="btn ghost sm" data-x="add">+ ${esc(t('ft_add'))}</button></div>
      </details>
      <div class="ft-bar" data-x="savebar" hidden><button type="button" class="btn primary sm" data-x="save">${esc(t('ft_save'))}</button><span class="inc-warn">${esc(t('ft_save_first'))}</span></div>
      <section class="fc" data-x="case"></section>
      <h3>${esc(t('ft_choose'))}</h3>
      <div class="inc-filters">
        <label class="field"><span>${esc(t('central_account'))}</span><select class="input" data-x="group"><option value="">${esc(t('all'))}</option>${[...groups].map(([id, n]) => `<option value="${id}">${esc(n)}</option>`).join('')}<option value="none">${esc(t('client_group_base'))}</option></select></label>
        <label class="field"><span>${esc(t('fc_filter'))}</span><select class="input" data-x="cfilter"><option value="">${esc(t('all'))}</option><option value="none">${esc(t('fc_none'))}</option>${['co-biz', 'one-biz', 'one-doc', 'one-pro', 'co-doc', 'co-pro'].map((k) => `<option value="${k}">${esc(caseLabel({ form: k.split('-')[0], act: k.split('-')[1] }))}</option>`).join('')}</select></label>
        <label class="field"><span>${esc(t('ft_from'))}</span><select class="input" data-x="from">${years.map((y) => `<option ${y === FIRST_YEAR ? 'selected' : ''}>${y}</option>`).join('')}</select></label>
      </div>
      <p class="muted">${esc(t('ft_next_year', { year: data.year + 1 }))}</p>
      <label class="check ft-all"><input type="checkbox" data-x="all"><b>${esc(t('ft_all'))}</b></label>
      <div class="ft-clients" data-x="clients"></div>
      <p class="muted" data-x="progress" aria-live="polite"></p>
      <div class="modal-foot"><button type="button" class="btn ghost" data-x="close">${esc(t('close'))}</button><button type="button" class="btn primary" data-x="apply"></button></div>`, { wide: true });
    const x = (n) => box.querySelector(`[data-x=${n}]`);

    /* ---------------------------- layout editor ---------------------------- */
    const blank = () => ({ name: '', internal: false, required: false, items: [] });
    function changed() { dirty = true; draw(); }

    function row(node, siblings, level) {
      const el = document.createElement('div');
      el.className = 'ft-row';
      el.style.paddingInlineStart = level * 22 + 'px';
      const off = data.can_edit ? '' : 'disabled';
      el.innerHTML = `<input class="input" data-f="name" maxlength="80" value="${esc(node.name)}" placeholder="${esc(t('inc_folder_name'))}" aria-label="${esc(t('inc_folder_name'))}" ${off}>
        ${level === 0 ? `<label class="check"><input type="checkbox" data-f="yearly" ${node.yearly ? 'checked' : ''} ${off}> ${esc(t('ft_yearly'))}</label>` : ''}
        <label class="check"><input type="checkbox" data-f="internal" ${node.internal ? 'checked' : ''} ${off}> ${esc(t('ft_internal'))}</label>
        ${level > 0 ? `<label class="check"><input type="checkbox" data-f="required" ${node.required ? 'checked' : ''} ${off}> ${esc(t('ft_required'))}</label>` : ''}
        ${data.can_edit && level < 2 ? `<button type="button" class="iconbtn" data-b="add" title="${esc(t('ft_add_inside'))}" aria-label="${esc(t('ft_add_inside'))}">+</button>` : ''}
        ${data.can_edit ? `<button type="button" class="iconbtn danger" data-b="del" title="${esc(t('ft_remove'))}" aria-label="${esc(t('ft_remove'))}">${UI.icon('x')}</button>` : ''}`;
      const f = (n) => el.querySelector(`[data-f=${n}]`);
      f('name').oninput = () => { node.name = f('name').value; changed(); };
      f('internal').onchange = () => { node.internal = f('internal').checked; changed(); };
      if (f('required')) f('required').onchange = () => { node.required = f('required').checked; changed(); };
      if (f('yearly')) f('yearly').onchange = () => { node.yearly = f('yearly').checked; changed(); };
      const b = (n) => el.querySelector(`[data-b=${n}]`);
      if (b('add')) b('add').onclick = () => { const item = blank(); node.items.push(item); drawLayout(item); changed(); };
      if (b('del')) b('del').onclick = () => { siblings.splice(siblings.indexOf(node), 1); drawLayout(); changed(); };
      return el;
    }
    function drawLayout(focus) {
      x('rows').innerHTML = '';
      const walk = (nodes, level) => nodes.forEach((n) => {
        const el = row(n, nodes, level);
        x('rows').append(el);
        if (n === focus) el.querySelector('input').focus();
        walk(n.items, level + 1);
      });
      walk(layout, 0);
    }

    async function refresh(keepResults) {
      const asked = x('from').value;
      try {
        const d = await UI.api('/admin/folder-template?from=' + asked);
        if (x('from').value !== asked) return;
        status = new Map(d.clients.map((c) => [c.id, c.missing]));
        cases = new Map(d.clients.map((c) => [c.id, c.case]));
        if (!keepResults) results.clear();
        draw();
      } catch (e) { UI.errToast(e); }
    }

    /* ------------------------------- file case ------------------------------- */
    const same = (a, b) => {
      const flat = (c) => (c ? JSON.stringify([c.form, c.act, ...FC.EXTRAS.map((k) => !!c[k]), Object.entries(c.man || {}).sort()]) : '');
      return flat(a) === flat(b);
    };
    const target = () => shown().filter((c) => picked.has(c.id));

    // Until something is changed, the panel shows the case the ticked taxpayers share.
    let mixed = false;
    function syncCase() {
      if (caseDirty) return;
      const list = target().map((c) => cases.get(c.id) || null);
      mixed = list.some((c) => !same(c, list[0]));
      draft = !mixed && list[0] ? { ...list[0], man: { ...list[0].man } } : null;
    }
    function drawCase() {
      const focus = x('case').contains(document.activeElement) ? document.activeElement.dataset.k : null;
      const off = running ? 'disabled' : '';
      const seg = (name, keys) => `<fieldset ${off}><legend>${esc(t('fc_' + name))}</legend><div class="fc-seg">${keys.map((k) => `<label><input type="radio" name="fc_${name}" data-k="${name}:${k}" ${draft && draft[name] === k ? 'checked' : ''}><span>${esc(t('fc_' + k))}</span></label>`).join('')}</div></fieldset>`;
      const ready = draft && draft.form && draft.act;
      const pro = draft && draft.act && draft.act !== 'biz';
      const legal = data.layout.find(FC.isLegal);
      const docs = ready && legal ? legal.items : [];
      const chip = (n) => `<button type="button" class="fc-doc" data-k="doc:${esc(n.name)}" ${off}>${UI.icon('folder')}<span>${esc(window.I18N.doc(n.name))}${Object.prototype.hasOwnProperty.call(draft.man, FC.fold(n.name)) ? `<small>${esc(t('fc_manual'))}</small>` : ''}</span></button>`;
      const yes = docs.filter((n) => FC.legalOn(draft, n.name)), no = docs.filter((n) => !FC.legalOn(draft, n.name));
      const n = target().length, saved = target().some((c) => cases.get(c.id));
      x('case').innerHTML = `<h3>${esc(t('fc_title'))}</h3><p class="muted">${esc(t(mixed && !caseDirty ? 'fc_mixed' : 'fc_hint'))}</p>
        <div class="fc-opts">${seg('form', ['one', 'co'])}${seg('act', ['biz', 'doc', 'pro'])}</div>
        ${ready ? `<fieldset ${off}><legend>${esc(t('fc_extras'))}</legend><div class="fc-extras">${FC.EXTRAS.filter((k) => !pro || k === 'tay').map((k) => `<label class="check"><input type="checkbox" data-k="extra:${k}" ${draft[k] ? 'checked' : ''}> ${esc(t('fc_' + k))}</label>`).join('')}</div>${pro ? `<p class="muted">${esc(t('fc_pro_note'))}</p>` : ''}</fieldset>` : ''}
        ${docs.length ? `<b class="fc-cap">${esc(t('fc_yes'))} (${yes.length})</b><div class="fc-docs">${yes.map(chip).join('')}</div>
        ${no.length ? `<b class="fc-cap">${esc(t('fc_no'))}</b><div class="fc-docs no">${no.map(chip).join('')}</div>` : ''}<p class="muted">${esc(t('fc_flip'))}</p>` : ''}
        <div class="ft-bar"><button type="button" class="btn primary sm" data-k="save" ${ready && caseDirty && !running ? '' : 'disabled'}>${esc(t('fc_save', { n }))}</button>${saved ? `<button type="button" class="btn ghost sm" data-k="clear" ${off}>${esc(t('fc_clear'))}</button>` : ''}</div>`;
      if (focus) { const el = [...x('case').querySelectorAll('[data-k]')].find((e) => e.dataset.k === focus); if (el) el.focus(); }
    }
    const edit = (change) => { draft = { form: '', act: '', vat: false, imp: false, exp: false, tay: false, man: {}, ...draft, ...change }; caseDirty = true; draw(); };
    x('case').onchange = (e) => {
      const [kind, k] = (e.target.dataset.k || '').split(':');
      if (kind === 'extra') edit({ [k]: e.target.checked, man: {} });
      else if (kind === 'form' || kind === 'act') edit({ [kind]: k, man: {}, ...(kind === 'act' && k !== 'biz' ? { vat: false, imp: false, exp: false } : {}) });
    };
    x('case').onclick = async (e) => {
      const b = e.target.closest('button[data-k]');
      if (!b) return;
      if (b.dataset.k === 'save') return saveCase();
      if (b.dataset.k === 'clear') {
        const ids = target().filter((c) => cases.get(c.id)).map((c) => c.id);
        if (await UI.confirmBox(t('fc_clear_confirm', { n: ids.length }), false)) await putCase(ids, null);
        return;
      }
      const name = b.dataset.k.slice(4), key = FC.fold(name), on = !FC.legalOn(draft, name), man = { ...draft.man };
      delete man[key];
      if (FC.legalOn({ ...draft, man }, name) !== on) man[key] = on;
      edit({ man });
    };
    async function putCase(ids, value) {
      try {
        await UI.api('/admin/folder-case', { method: 'PUT', body: { clients: ids, case: value } });
        caseDirty = false;
        UI.toast(t('saved'), 'ok');
        await refresh();
        return true;
      } catch (e) { UI.errToast(e); return false; }
    }
    async function saveCase() {
      const list = target();
      if (!list.length) { UI.toast(t('fc_pick'), 'err'); return false; }
      const changed = list.filter((c) => cases.get(c.id) && !same(cases.get(c.id), draft)).length;
      if (changed && list.length > 1 && !(await UI.confirmBox(t('fc_overwrite', { n: changed }), false))) return false;
      return putCase(list.map((c) => c.id), draft);
    }

    /* ------------------------------ taxpayers ------------------------------ */
    const inCase = (c) => { const v = x('cfilter').value, k = cases.get(c.id); return !v || (v === 'none' ? !k : !!k && `${k.form}-${k.act}` === v); };
    const shown = () => list.filter((c) => inCase(c) && (!x('group').value || (x('group').value === 'none' ? !c.group_id : String(c.group_id) === x('group').value)));
    const todo = () => shown().filter((c) => picked.has(c.id) && status.get(c.id) > 0);

    function draw() {
      x('names').textContent = layout.map((s) => s.name).filter(Boolean).join(' — ');
      x('savebar').hidden = !dirty;
      const rows = shown();
      x('clients').innerHTML = rows.map((c) => {
        const missing = status.get(c.id), result = results.get(c.id);
        const tag = result === 'fail' ? ['red', `${t('ft_failed')} — ${t('ft_missing')}: ${missing}`] : missing ? [result === 'busy' ? 'blue' : 'gold', `${t('ft_missing')}: ${missing}`] : ['green', t('ft_complete')];
        return `<label class="check"><input type="checkbox" value="${c.id}" ${picked.has(c.id) ? 'checked' : ''} ${running ? 'disabled' : ''}><span class="ft-name">${esc(label(c))}</span>${cases.get(c.id) ? `<span class="tag blue">${esc(caseLabel(cases.get(c.id)))}</span>` : ''}<span class="tag ${tag[0]}">${esc(tag[1])}</span></label>`;
      }).join('') || `<p class="muted">${esc(t('no_clients'))}</p>`;
      x('clients').querySelectorAll('input').forEach((i) => (i.onchange = () => { if (i.checked) picked.add(+i.value); else picked.delete(+i.value); draw(); }));
      x('all').checked = rows.length > 0 && rows.every((c) => picked.has(c.id));
      x('all').disabled = running || !rows.length;
      syncCase();
      drawCase();
      const n = todo().length;
      x('apply').textContent = running ? t('ft_stop') : `${t('ft_apply')} (${caseDirty ? target().length : n})`;
      x('apply').disabled = running ? stop : dirty || (caseDirty ? !(draft.form && draft.act && target().length) : !n);
      ['group', 'cfilter', 'from', 'close', 'save', 'add'].forEach((k) => { x(k).disabled = running; });
      x('rows').querySelectorAll('input, button').forEach((el) => { el.disabled = running || !data.can_edit; });
    }

    async function apply() {
      if (running) { stop = true; draw(); return; }
      if (caseDirty && !(await saveCase())) return; // the folders depend on the case, so it is saved first
      const queue = todo();
      if (!queue.length) return;
      const total = queue.reduce((s, c) => s + status.get(c.id), 0);
      const amount = t('ft_amount', { clients: queue.length, folders: total });
      if (!(await UI.confirmBox(t('ft_confirm', { amount }), false))) return;
      if (running || !box.isConnected) return; // closed or started while confirming
      running = true; stop = false;
      results.clear();
      wrap.classList.add('noclose');
      const from = x('from').value;
      const waiting = [...queue];
      let done = 0, created = 0, failed = 0;
      const report = () => { x('progress').textContent = `${t('ft_working')} ${created} / ${total}`; draw(); };

      async function build(c) {
        results.set(c.id, 'busy');
        // The server works in short turns so a slow Drive never times the request out.
        for (;;) {
          const r = await UI.api(`/admin/clients/${c.id}/apply-template`, { method: 'POST', body: { from }, busy: false });
          created += r.created;
          status.set(c.id, r.remaining);
          report();
          if (!r.remaining) { done++; results.delete(c.id); picked.delete(c.id); return; }
          if (stop) { results.delete(c.id); return; }
          if (!r.created) throw { code: 'server_error' };
        }
      }
      async function worker() {
        while (!stop && waiting.length) {
          const c = waiting.shift();
          try { await build(c); } catch (e) {
            failed++; results.set(c.id, 'fail');
            UI.errToast(e);
            // Drive or the connection is down: the rest would fail the same way.
            if (['drive_auth_failed', 'net'].includes(e.code)) stop = true;
          }
          report();
        }
      }
      report();
      await Promise.all(Array.from({ length: WORKERS }, worker));
      running = false; stop = false;
      window.Notify.done(`${t('ft_done')}: ${done} — ${t('ft_created')}: ${created}${failed ? ` — ${t('ft_failed')}: ${failed}` : ''}`, failed ? 'err' : 'ok');
      wrap.classList.remove('noclose');
      if (!box.isConnected) return;
      x('progress').textContent = `${t('ft_done')}: ${done} — ${t('ft_created')}: ${created}${failed ? ` — ${t('ft_failed')}: ${failed}` : ''}`;
      draw();
      if (failed) await refresh(true); // a failed taxpayer may have received some folders
    }

    drawLayout();
    x('add').onclick = () => { const s = { ...blank(), yearly: false }; layout.push(s); drawLayout(s); changed(); };
    x('save').onclick = async () => {
      try {
        layout = (await UI.api('/admin/folder-template', { method: 'PUT', body: { layout } })).layout;
        data.layout = layout;
        dirty = false;
        drawLayout();
        UI.toast(t('saved'), 'ok');
        await refresh();
      } catch (e) { UI.errToast(e); }
    };
    x('group').onchange = draw;
    x('cfilter').onchange = draw;
    x('from').onchange = () => refresh();
    x('all').onchange = () => { const on = x('all').checked; shown().forEach((c) => { if (on) picked.add(c.id); else picked.delete(c.id); }); draw(); };
    x('close').onclick = () => UI.closeModal();
    x('apply').onclick = apply;
    draw();
  }

  window.FolderTemplate = { open };
})();
