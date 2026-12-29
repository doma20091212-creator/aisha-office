/* Periodic tax returns (متابعة الإقرارات): which months a taxpayer owes a return for, which folder
   holds which return, and the month written in a file's name. Shared by the server and the office pages. */
(function (root, make) {
  if (typeof module === 'object' && module.exports) module.exports = make();
  else root.ReturnsRules = make();
})(typeof self !== 'undefined' ? self : this, function () {
  const KINDS = ['vat', 'payroll', 'ins'];
  const pad = (n) => String(n).padStart(2, '0');
  const ym = (y, m) => `${y}-${pad(m)}`;
  const lastDay = (y, m) => new Date(Date.UTC(y, m, 0)).getUTCDate();

  // Same folding as foldText in server.js, for names of folders and files.
  const fold = (s) => String(s || '').trim().replace(/\s+/g, ' ').toLowerCase()
    .replace(/[أإآ]/g, 'ا').replace(/ة/g, 'ه').replace(/ى/g, 'ي').replace(/ـ/g, '')
    .replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)));

  /* A folder path (names from the root down): { year, kinds } when it holds returns, else null. */
  function folderOf(names) {
    let year = null, kinds = null;
    for (const raw of names) {
      const n = fold(raw), y = n.match(/^(?:الحالي[ه]? )?\(?(20\d{2})\)?(?: \(?الحالي[ه]?\)?)?$/);
      if (y) { year = Number(y[1]); kinds = null; continue; }
      if (!year || kinds) continue;
      if (n.includes('القيمه المضافه')) kinds = ['vat'];
      else {
        const k = [n.includes('مرتبات') && 'payroll', n.includes('تامينات') && 'ins'].filter(Boolean);
        if (k.length) kinds = k;
      }
    }
    return year && kinds ? { year, kinds } : null;
  }

  /* ------------------------------ the month in a name ------------------------------ */
  const MONTHS = [['يناير', 'january', 'jan'], ['فبراير', 'february', 'feb'], ['مارس', 'march', 'mar'], ['ابريل', 'april', 'apr'], ['مايو', 'may'], ['يونيو', 'يونيه', 'june', 'jun'],
    ['يوليو', 'يوليه', 'july', 'jul'], ['اغسطس', 'august', 'aug'], ['سبتمبر', 'september', 'sept', 'sep'], ['اكتوبر', 'october', 'oct'], ['نوفمبر', 'november', 'nov'], ['ديسمبر', 'december', 'dec']];
  const QUARTERS = { 'اول': 1, 'ثاني': 2, 'تاني': 2, 'ثالث': 3, 'تالت': 3, 'رابع': 4, 1: 1, 2: 2, 3: 3, 4: 4 };
  const one = (list) => { const u = [...new Set(list)]; return u.length === 1 ? u[0] : null; };

  /* { from, to } or null when the name does not say one clear period of that year. */
  function period(name, year) {
    const s = ` ${fold(name).replace(/\.[a-z0-9]{2,5}$/, '')} `;
    const years = [...s.matchAll(/(?<!\d)(20\d{2})(?!\d)/g)].map((m) => Number(m[1]));
    if (years.length && !years.includes(year)) return null;
    const q = one([...s.matchAll(/ربع[ _-]*(?:ال)?(اول|ثاني|تاني|ثالث|تالت|رابع|[1-4](?!\d))/g), ...s.matchAll(/(?<![a-z0-9])q([1-4])(?!\d)/g)].map((m) => QUARTERS[m[1]]));
    if (q) return { from: q * 3 - 2, to: q * 3 };
    const words = s.split(/[^a-z\u0600-\u06FF]+/);
    const named = [];
    MONTHS.forEach((list, i) => { if (words.some((w) => list.includes(w.replace(/^(?:ال|ل|ب|و)(?=.{4})/, '')) || list.includes(w))) named.push(i + 1); });
    if (named.length) return named.length === 1 ? { from: named[0], to: named[0] } : null;
    const m = (n) => (n >= 1 && n <= 12 ? { from: Number(n), to: Number(n) } : null);
    if (/(?<!\d)(?:\d{1,2}[-_/. ]\d{1,2}[-_/. ]20\d{2}|20\d{2}[-_/. ]\d{1,2}[-_/. ]\d{1,2})(?!\d)/.test(s)) return null; // a full date is when it was scanned or sent
    const num = s.match(/(?:شهر|month)[ _-]*(\d{1,2})(?!\d)/) || s.match(/(?<!\d)(\d{1,2}) ?[-_/. ] ?20\d{2}(?!\d)/) || s.match(/(?<!\d)20\d{2} ?[-_/. ] ?(\d{1,2})(?!\d)/) || s.match(/^\s*(\d{1,2})\s*$/);
    if (num) return m(num[1]);
    return /سنوي|annual/.test(s) && !/ربع/.test(s) ? { from: 1, to: 12 } : null;
  }

  /* A guess for a file in a returns folder: { kind, from, to } or null. */
  function guess(name, folder) {
    const p = folder && period(name, folder.year);
    if (!p) return null;
    let kind = folder.kinds.length === 1 ? folder.kinds[0] : null;
    if (!kind) {
      const n = fold(name), ins = /تامين|insurance/.test(n), pay = /مرتبات|payroll|كسب العمل/.test(n);
      if (ins !== pay) kind = ins ? 'ins' : 'payroll';
    }
    return kind ? { kind, ...p } : null;
  }

  /* A period that came from outside, checked against its folder. { kind: 'none' } = not a return. */
  function clean(v, folder) {
    if (!v || !folder) return null;
    if (v.kind === 'none') return { kind: 'none', from: null, to: null };
    const from = Number(v.from), to = Number(v.to);
    if (!folder.kinds.includes(v.kind) || !Number.isInteger(from) || !Number.isInteger(to) || from < 1 || to > 12) return null;
    const span = to - from + 1;
    return span === 1 || (span === 3 && from % 3 === 1) || span === 12 ? { kind: v.kind, from, to } : null;
  }

  /* --------------------------------- what is owed --------------------------------- */
  const freqOf = (p) => (/^\d{4}-Q\d$/.test(p || '') ? 'quarterly' : /^\d{4}-\d{2}$/.test(p || '') ? 'monthly' : /^\d{4}$/.test(p || '') ? 'annual' : '');

  // How often this return is due in a given month: what is written in the tax data, else the
  // facilitation law from the day it was joined, else the last return task. '' = not known.
  function freqAt(info, kind, month) {
    if (kind === 'ins') return 'monthly';
    const own = info[`${kind}_freq`] || '';
    if (info.law !== '6') return own || freqOf(info[`${kind}_last`]);
    if (info.law_date && month < info.law_date.slice(0, 7)) return freqOf(info[`${kind}_prev`]);
    return own || (kind === 'vat' ? 'quarterly' : 'annual');
  }

  /* One taxpayer, one return, one year.
     info: the tax data (lib/tax-data.js) (null = none yet); has: Set of months covered by files;
     opts: { today, firstYear (oldest year folder), caseOff (the portal's own case says not registered) }.
     state: off | before | unknown | ok; cells: { from, to, s } with s = y there | n missing | d due now | f later | u unknown | x not owed */
  function plan(info, kind, year, has, opts) {
    const i = info || {}, today = opts.today, out = { state: 'ok', freq: '', cells: [], missing: 0 };
    if (kind === 'ins' ? !i.ins : i[`${kind}_off`]) return { ...out, state: info ? 'off' : 'unknown' };
    if (opts.firstYear && year < opts.firstYear) return { ...out, state: 'before' };
    const known = kind === 'ins' || !!(freqAt(i, kind, ym(year, 12)) || freqAt(i, kind, ym(year, 1)));
    if (!known && !i[`${kind}_start`] && opts.caseOff) return { ...out, state: 'off' };
    const start = (kind === 'ins' ? '' : kind === 'vat' ? i.vat_start : i.payroll_start || i.activity_start) || '';
    const first = start.slice(0, 7), end = (i.end_date || '').slice(0, 7);
    const owed = (m) => (!first || ym(year, m) >= first) && (!end || ym(year, m) <= end);
    for (let m = 1; m <= 12;) {
      if (!owed(m)) { out.cells.push({ from: m, to: m, s: 'x' }); m++; continue; }
      const f = freqAt(i, kind, ym(year, m));
      let to = f === 'annual' ? 12 : f === 'quarterly' ? Math.ceil(m / 3) * 3 : m;
      while (!owed(to)) to--;
      const months = []; for (let x = m; x <= to; x++) months.push(x);
      const [dy, dm] = to === 12 ? [year + 1, 1] : [year, to + 1];
      const due = `${ym(dy, dm)}-${pad(Math.min(kind === 'ins' ? i.ins_day || 15 : 31, lastDay(dy, dm)))}`;
      const c = { from: m, to, due, f };
      if (months.every((x) => has.has(x))) c.s = 'y';
      else if (kind === 'ins' && i.ins_since && due < i.ins_since) { c.s = 'x'; }
      else if (!f) c.s = 'u';
      else c.s = today > due ? 'n' : today.slice(0, 7) === due.slice(0, 7) ? 'd' : 'f';
      if (c.s === 'n') out.missing++;
      out.cells.push(c);
      m = to + 1;
    }
    const real = out.cells.filter((c) => c.s !== 'x');
    if (!real.length) out.state = 'before';
    else if (real.every((c) => !c.f)) out.state = 'unknown';
    out.freq = (real.filter((c) => c.f).pop() || {}).f || '';
    out.since = first && first.slice(0, 4) === String(year) && first.slice(5) !== '01' ? Number(first.slice(5)) : null;
    out.law = kind !== 'ins' && i.law === '6';
    return out;
  }

  /* The last tax inspection (آخر فحص ضريبي), per tax: income | vat | payroll. info.exams comes from the tax data:
     last = the last inspected year | none (never) | na (not subject) | '' (not recorded); skip = years lapsed by law. */
  const TAXES = ['income', 'vat', 'payroll'];
  const examOf = (info, tax) => { const e = (info && info.exams && info.exams[tax]) || {}; return { last: String(e.last || ''), skip: e.skip || [] }; };
  const startYear = (info, tax) => { const i = info || {}; return Number(((tax === 'vat' ? i.vat_start : tax === 'payroll' ? i.payroll_start || i.activity_start : i.activity_start) || '').slice(0, 4)) || null; };

  // The first year that must be complete: the one after the last inspection, or the start of activity when never inspected. null = not known.
  function owedFrom(info, tax) {
    const { last } = examOf(info, tax), start = startYear(info, tax);
    if (last === 'none') return start;
    return /^\d{4}$/.test(last) ? Math.max(Number(last) + 1, start || 0) : null;
  }
  /* What one year is for one tax: owed | seen (inspected) | lapsed | na (outside the activity) | off (not subject) | unknown (no inspection recorded) */
  function yearState(info, tax, year) {
    const { last, skip } = examOf(info, tax), from = owedFrom(info, tax), end = Number(((info && info.end_date) || '').slice(0, 4)) || null;
    if (last === 'na') return 'off';
    if (/^\d{4}$/.test(last) && year <= Number(last)) return 'seen';
    if (skip.map(Number).includes(year)) return 'lapsed';
    if (end && year > end) return 'na';
    if (from === null) return 'unknown';
    return year < from ? 'na' : 'owed';
  }

  /* The same plan as one cell of the missing and client file reports. got: { has, n: files of this return, untagged: files with no month }.
     A number = files there, counted the old way (0 = missing); case = not registered; na = before the start of the file; unk = frequency not set;
     later = nothing due yet; { s: 'tag', n } = months cannot be told until the files get theirs; { s: 'ok' | 'gap', have, due, gaps }, where a gap also has
     f (how often), late (its oldest missed deadline) and cells (the plan's months) */
  function cell(info, kind, year, got, opts) {
    const p = plan(info, kind, year, got.has, opts), n = got.n + got.untagged;
    if (p.state === 'off') return n || 'case';
    if (p.state === 'before') return n || 'na';
    // No tax data yet: a past year with no file at all still counts as missing, as it did before.
    if (p.state === 'unknown') return n || (!info && kind !== 'ins' && year < Number(opts.today.slice(0, 4)) ? 0 : 'unk');
    const have = p.cells.filter((c) => c.s === 'y').length, gaps = p.cells.filter((c) => c.s === 'n').map((c) => [c.from, c.to]);
    if (got.untagged && (gaps.length || !have)) return { s: 'tag', n };
    if (!have && !gaps.length) return 'later';
    const out = { s: gaps.length ? 'gap' : 'ok', have, due: have + gaps.length, gaps };
    return gaps.length ? { ...out, f: p.freq, late: p.cells.find((c) => c.s === 'n').due, cells: p.cells.map(({ from, to, s }) => ({ from, to, s })) } : out;
  }

  return { KINDS, TAXES, examOf, owedFrom, yearState, fold, folderOf, period, guess, clean, freqAt, plan, cell };
});
