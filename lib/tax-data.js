'use strict';
// The taxpayer's tax data (البيانات الضريبية), entered by the office on the taxpayer's page: what they are
// registered for, since when, how often they file, and the last inspected year of each tax.
// public/js/returns-rules.js works out from it which returns and documents are missing.
const SCHEMA = `
  ALTER TABLE users ADD COLUMN IF NOT EXISTS returns_info JSONB;
  -- The return a file holds: vat | payroll | ins, and its months in the year of its folder. none = not a return, NULL = not chosen yet.
  ALTER TABLE files ADD COLUMN IF NOT EXISTS ret_kind TEXT;
  ALTER TABLE files ADD COLUMN IF NOT EXISTS ret_from SMALLINT;
  ALTER TABLE files ADD COLUMN IF NOT EXISTS ret_to SMALLINT;
`;

const FREQS = ['', 'monthly', 'quarterly', 'annual'];

/** A clean copy of what the page sent, or null when any part of it is not valid. */
function clean(v) {
  if (!v || typeof v !== 'object') return null;
  const year = new Date().getUTCFullYear() + 1;
  let ok = true;
  const day = (x) => {
    const d = String(x || '');
    if (!d) return '';
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || Number.isNaN(Date.parse(d)) || !new Date(d).toISOString().startsWith(d) || Number(d.slice(0, 4)) < 1950 || Number(d.slice(0, 4)) > year) { ok = false; return ''; }
    return d;
  };
  const freq = (x) => { const f = String(x || ''); if (!FREQS.includes(f)) ok = false; return f; };
  // last: the last inspected year | none (never inspected) | '' (not recorded). A tax they are not registered for is na.
  const exam = (x, off) => {
    if (off) return { last: 'na', skip: [] };
    const last = String((x && x.last) || '');
    if (!['', 'none'].includes(last) && !(/^\d{4}$/.test(last) && Number(last) >= 1980 && Number(last) <= year)) ok = false;
    return { last, skip: [] };
  };
  const ex = v.exams || {}, vatOff = v.vat_off === true, payOff = v.payroll_off === true, ins = v.ins === true;
  const out = {
    activity_start: day(v.activity_start), end_date: day(v.end_date),
    vat_off: vatOff, vat_start: vatOff ? '' : day(v.vat_start), vat_freq: vatOff ? '' : freq(v.vat_freq),
    payroll_off: payOff, payroll_start: payOff ? '' : day(v.payroll_start), payroll_freq: payOff ? '' : freq(v.payroll_freq),
    ins, ins_since: ins ? day(v.ins_since) : '', ins_day: 15,
    exams: { income: exam(ex.income), vat: exam(ex.vat, vatOff), payroll: exam(ex.payroll, payOff) },
  };
  if (out.end_date && out.activity_start && out.end_date < out.activity_start) ok = false;
  return ok ? out : null;
}

module.exports = { SCHEMA, clean };
