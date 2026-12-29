/* The taxpayer's case (حالة الملف) decides which standard folders apply to them.
   Shared by the server and the "standard folders" window, so both always agree.
   A case is { form: 'one'|'co', act: 'biz'|'doc'|'pro', vat, imp, exp, tay, man: { foldedName: true|false } };
   null means nobody chose one yet: the folders every taxpayer always had. */
(function (root, make) {
  if (typeof module === 'object' && module.exports) module.exports = make();
  else root.FolderCase = make();
})(typeof self !== 'undefined' ? self : this, function () {
  const EXTRAS = ['vat', 'imp', 'exp', 'tay'];

  // Same folding as foldText in server.js for plain names.
  const fold = (s) => String(s || '').trim().replace(/\s+/g, ' ').toLowerCase()
    .replace(/[أإآ]/g, 'ا').replace(/ة/g, 'ه').replace(/ى/g, 'ي').replace(/^\d{1,2}\s*[.)]\s*/, '');

  const company = (c) => c.form === 'co';
  const trade = (c) => c.act === 'biz';
  const byName = (o) => new Map(Object.entries(o).map(([k, v]) => [fold(k), v]));
  const LEGAL = byName({
    'السجل التجاري': trade,
    'شهادة القيمة المضافة': (c) => trade(c) && c.vat,
    'عقد التأسيس': company,
    'عقود التعديل': company,
    'بطاقات الشركاء': company,
    'البطاقة الاستيرادية': (c) => trade(c) && c.imp,
    'البطاقة التصديرية': (c) => trade(c) && c.exp,
    'شهادة التيسيرات': (c) => c.tay,
  });
  // Documents that belong to some cases only, so a taxpayer without a case never gets them.
  const SPECIAL = byName({
    'بطاقة صاحب الشأن': (c) => !company(c),
    'كارنيه النقابة': (c) => !trade(c),
    'ترخيص مزاولة المهنة': (c) => !trade(c),
    'شهادة التخرج': (c) => !trade(c),
    'شهادات تسجيل وإلغاء العيادات': (c) => c.act === 'doc',
  });
  // Yearly folders follow the legal document they depend on.
  const YEARLY = byName({ 'إقرارات القيمة المضافة': 'شهادة القيمة المضافة', 'الرسائل الاستيرادية': 'البطاقة الاستيرادية' });

  function legalOn(kase, name) {
    const k = fold(name);
    if (!kase) return !SPECIAL.has(k);
    if (kase.man && Object.prototype.hasOwnProperty.call(kase.man, k)) return !!kase.man[k];
    const rule = SPECIAL.get(k) || LEGAL.get(k);
    return rule ? !!rule(kase) : true;
  }
  function yearlyOn(kase, name) {
    const needs = YEARLY.get(fold(name));
    return !kase || !needs || legalOn(kase, needs);
  }

  const isLegal = (section) => !section.yearly && fold(section.name) === fold('المستندات القانونية');

  // The office's layout without the folders this case does not need.
  function layoutFor(layout, kase) {
    const prune = (nodes) => nodes.filter((n) => yearlyOn(kase, n.name)).map((n) => ({ ...n, items: prune(n.items || []) }));
    return layout.map((s) => {
      if (isLegal(s)) return { ...s, items: (s.items || []).filter((n) => legalOn(kase, n.name)) };
      return s.yearly ? { ...s, items: prune(s.items || []) } : s;
    });
  }

  // A clean case; null clears it, undefined means the input is not valid.
  function clean(v) {
    if (v === null) return null;
    if (!v || typeof v !== 'object' || !['one', 'co'].includes(v.form) || !['biz', 'doc', 'pro'].includes(v.act)) return undefined;
    const out = { form: v.form, act: v.act, man: {} };
    for (const k of EXTRAS) out[k] = v[k] === true && (k === 'tay' || v.act === 'biz');
    const man = Object.entries(v.man && typeof v.man === 'object' ? v.man : {});
    if (man.length > 40) return undefined;
    for (const [name, on] of man) { const k = fold(name).slice(0, 80); if (k && k !== '__proto__' && typeof on === 'boolean') out.man[k] = on; }
    return out;
  }

  return { EXTRAS, fold, legalOn, isLegal, isSpecial: (name) => SPECIAL.has(fold(name)), layoutFor, clean };
});
