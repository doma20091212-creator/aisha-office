/* صفحة رابط التقرير اللي بيتبعت واتساب: التقرير بيتعرض بنفس شكل الطباعة، وزرار يحفظه PDF */
(function () {
  // قواعد الطباعة بتتطبق على الشاشة كمان، عشان اللي بيفتح الرابط يشوف التقرير زي الورقة بالظبط
  const rules = [];
  const walk = (list, print) => {
    for (const r of list) {
      if (r.type === CSSRule.MEDIA_RULE) walk(r.cssRules, print || /\bprint\b/.test(r.media.mediaText));
      else if (print && r.type === CSSRule.STYLE_RULE && !r.selectorText.includes('report-view')) rules.push(r.cssText);
    }
  };
  const apply = () => {
    for (const sh of document.styleSheets) { try { walk(sh.cssRules, false); } catch (e) { /* the fonts sheet is on another site */ } }
    const st = document.createElement('style'); st.media = 'screen'; st.textContent = rules.join('\n'); document.head.appendChild(st);
  };
  if (document.readyState === 'complete') apply(); else window.addEventListener('load', apply);
  document.getElementById('rvPdf').onclick = () => window.print();
})();
