/* Pasting into the upload areas: files, images, and tables or text copied from inside a file,
   which are saved as Excel, Word or an image. Used by the admin pages and the client page. */
(function () {
  const t = window.__t, UI = window.UI, esc = UI.esc;
  const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
  const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  const ARABIC = /[\u0590-\u08FF]/;
  const MAC = /Mac|iPhone|iPad/.test(navigator.platform || '');
  const WORD_MAX_COLS = 63; // Word's own limit

  // Files are remembered by what identifies them, because a file input hands back new File objects.
  const key = (f) => `${f.name}|${f.size}|${f.lastModified}`;
  const pasted = new Set(), named = new Set();
  const isPasted = (f) => pasted.has(key(f));
  const keepsName = (f) => named.has(key(f)); // the user typed this name, so the office naming leaves it
  let busy = false; // one of the windows below is open
  let counter = 0;

  const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Cairo' }).format(new Date()).split('-').reverse().join('-');
  const autoName = (what) => `${t(what)} ${today()} (${++counter})`;
  const cleanName = (s) => String(s || '').replace(/[\\/:*?"<>|\u0000-\u001F]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 100).trim();
  const typing = (el) => !!el && (el.isContentEditable || (/^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName) && !/^(checkbox|radio|file|hidden|button)$/.test(el.type)));

  function make(data, name, type, byUser) {
    const f = new File([data], name, { type });
    pasted.add(key(f));
    if (byUser) named.add(key(f));
    return f;
  }

  /* ------------------------------ reading the clipboard ------------------------------ */
  const oneLine = (s) => String(s || '').replace(/\s+/g, ' ').trim();

  function tableRows(table) {
    const rows = [], held = []; // held: columns still covered by a cell above
    for (const tr of [...table.rows].slice(0, 100000)) {
      const row = [];
      let c = 0;
      const skip = () => { while (held[c] > 0) { held[c]--; row[c++] = ''; } };
      for (const cell of tr.cells) {
        skip();
        const across = Math.min(Math.max(cell.colSpan || 1, 1), 200), down = Math.min(Math.max(cell.rowSpan || 1, 1), 2000);
        for (let i = 0; i < across; i++) { row[c] = i ? '' : oneLine(cell.textContent); if (down > 1) held[c] = down - 1; c++; }
      }
      skip();
      rows.push(row);
    }
    return square(rows);
  }
  // Same number of cells in every row, without the empty rows and columns at the edges.
  function square(rows) {
    while (rows.length && rows[rows.length - 1].every((x) => !x)) rows.pop();
    const width = rows.reduce((n, r) => { let w = r.length; while (w && !r[w - 1]) w--; return Math.max(n, w); }, 0);
    return width ? rows.map((r) => Array.from({ length: width }, (_, i) => r[i] || '')) : [];
  }

  const BLOCK = /^(P|DIV|H[1-6]|LI|UL|OL|TR|SECTION|ARTICLE|BLOCKQUOTE|PRE|HEADER|FOOTER)$/;
  function htmlBlocks(root) {
    const out = [];
    let line = '';
    const flush = () => { const s = oneLine(line); if (s) out.push({ text: s }); line = ''; };
    (function walk(node) {
      for (const n of node.childNodes) {
        if (n.nodeType === 3) line += n.data;
        else if (n.nodeType !== 1 || /^(STYLE|SCRIPT|TITLE|META|LINK)$/.test(n.tagName)) continue;
        else if (n.tagName === 'BR') flush();
        else if (n.tagName === 'TABLE') { flush(); const rows = tableRows(n); if (rows.length) out.push({ rows }); }
        else if (BLOCK.test(n.tagName)) { flush(); walk(n); flush(); }
        else walk(n);
      }
    })(root);
    flush();
    return out;
  }

  // -> [{text} | {rows}] or null when there is nothing to save. DOMParser never runs or loads what it reads.
  function parse(html, text) {
    if (/<table/i.test(html)) {
      const blocks = htmlBlocks(new DOMParser().parseFromString(html, 'text/html').body);
      if (blocks.some((b) => b.rows)) return blocks;
    }
    const lines = String(text || '').replace(/\r\n?/g, '\n').replace(/\s+$/, '').split('\n');
    const full = lines.filter((l) => l.trim());
    if (!full.length) return null;
    if (full.every((l) => /\S.*\t/.test(l))) { const rows = square(lines.map((l) => l.split('\t').map(oneLine))); if (rows.length) return [{ rows }]; }
    return lines.map((l) => ({ text: l.replace(/\t/g, '    ').trimEnd() }));
  }

  // A Mac also puts a copied file's name (and sometimes its icon) on the clipboard. That is not text to save.
  const FILE_NAME = /^.+\.(pdf|docx?|xls[xm]?|csv|txt|rtf|od[ts]|pptx?|zip|rar|7z|jpe?g|png|webp|gif|heic|tiff?)$/i;
  const onlyFileNames = (html, text) => { const l = text.split(/[\r\n]+/).filter((x) => x.trim()); return !html && l.length > 0 && l.every((x) => FILE_NAME.test(x.trim()) && !/:\/\//.test(x)); };

  // The parts of a paste. `content` is set when it came from inside a file and is not a file itself.
  function sort({ files, dirs = [], unreadable = [], html, text }) {
    const image = files.length === 1 && /^image\.png$/i.test(files[0].name) ? files[0] : null;
    let content = null;
    if (image && text.trim() !== image.name && onlyFileNames(html, text)) return { files: [], dirs, unreadable, content, nameOnly: true };
    if (!dirs.length && !unreadable.length && (!files.length || image) && !(image && text.trim() === image.name)) {
      const blocks = text.trim() || !image ? parse(html, text) : null;
      if (blocks) content = { blocks, image, pictures: /<img|<v:imagedata/i.test(html) };
    }
    return { files: content ? [] : files, dirs, unreadable, content };
  }

  function read(dt) {
    const files = [], dirs = [], unreadable = [];
    for (const it of [...((dt && dt.items) || [])]) {
      if (it.kind !== 'file') continue;
      const entry = it.webkitGetAsEntry ? it.webkitGetAsEntry() : null;
      if (entry && entry.isDirectory) { dirs.push(entry); continue; }
      const f = it.getAsFile();
      if (!f) continue;
      if (!entry && !f.type && !f.size) unreadable.push(f); else files.push(f);
    }
    return sort({ files, dirs, unreadable, html: dt ? dt.getData('text/html') : '', text: dt ? dt.getData('text/plain') : '' });
  }

  // The browser passed a copied file's name without the file.
  const noFile = (got) => { if (got.nameOnly) UI.toast(t('ps_no_file'), 'err'); return !!got.nameOnly; };

  // What a paste gives as files ready for the list. Asks how to save it when it is a table or text.
  async function take(got) {
    if (got.content) { const f = await contentWindow(got.content); return f ? [f] : []; }
    return got.files.map((f) => {
      if (/^image\.(png|jpe?g|gif|webp|bmp|tiff?)$/i.test(f.name)) return make(f, `${autoName('ps_image')}${f.name.slice(5).toLowerCase()}`, f.type);
      pasted.add(key(f));
      return f;
    });
  }

  // The paste button. Browsers let a button read images, tables and text, but never files from the disk.
  // For those `say` asks for the keys, which do work.
  async function fromButton(say) {
    try {
      const files = [];
      let html = '', text = '';
      for (const item of await navigator.clipboard.read()) {
        for (const type of item.types) {
          const blob = await item.getType(type);
          if (type === 'text/html') html = await blob.text();
          else if (type === 'text/plain') text = await blob.text();
          else if (type === 'image/png') files.push(new File([blob], 'image.png', { type }));
        }
      }
      if (onlyFileNames(html, text)) { say(); return []; }
      const got = sort({ files, html, text });
      if (!got.files.length && !got.content) { say(); return []; }
      return await take(got);
    } catch (e) { say(); return []; }
  }

  /* ----------------------------------- windows ----------------------------------- */
  function ask(html, wire, opts) {
    return new Promise((resolve) => {
      busy = true;
      let answer = null;
      const { box } = UI.openModal(html, { ...opts, onClose: () => { busy = false; resolve(answer); } });
      box.querySelector('[data-x=no]').onclick = () => UI.closeModal();
      wire(box, (v) => { answer = v; UI.closeModal(); });
      const name = box.querySelector('[data-x=name]');
      setTimeout(() => { name.focus(); name.select(); }, 60);
    });
  }

  function previewHtml(blocks) {
    let left = 60, hidden = 0;
    const out = blocks.map((b) => {
      const rows = b.rows || [b.text], show = rows.slice(0, left);
      left -= show.length; hidden += rows.length - show.length;
      if (!show.length) return '';
      return b.rows ? `<table dir="${isArabic([b]) ? 'rtl' : 'ltr'}">${show.map((r) => `<tr>${r.map((c) => `<td dir="auto">${esc(c)}</td>`).join('')}</tr>`).join('')}</table>` : `<p dir="auto">${esc(b.text) || '&nbsp;'}</p>`;
    }).join('');
    return out + (hidden ? `<p class="muted">${esc(t('ps_more').replace('{n}', hidden))}</p>` : '');
  }

  function contentWindow({ blocks, image, pictures }) {
    const table = blocks.some((b) => b.rows);
    const wide = blocks.some((b) => b.rows && b.rows[0].length > WORD_MAX_COLS);
    const start = autoName(table ? 'ps_table' : 'ps_text');
    const kinds = [['xlsx', 'ps_as_excel'], ['docx', 'ps_as_word'], ['png', 'ps_as_image']].filter(([k]) => !(k === 'docx' && wide));
    return ask(`<h2>${esc(t('ps_title'))}</h2><p class="muted">${esc(t(table ? 'ps_is_table' : 'ps_is_text'))}</p>
      <div class="ps-prev">${previewHtml(blocks)}</div>${pictures ? `<p class="inc-warn">${esc(t('ps_pictures'))}</p>` : ''}
      <form><label class="field"><span>${esc(t('ps_name'))}</span><input class="input" data-x="name" maxlength="100" required value="${esc(start)}"></label>
      <fieldset class="ps-as"><legend>${esc(t('ps_as'))}</legend>${kinds.map(([k, label]) => `<label><input type="radio" name="psAs" value="${k}" ${k === (table ? 'xlsx' : 'docx') ? 'checked' : ''}> ${esc(t(label))}</label>`).join('')}</fieldset>
      <div class="modal-foot"><button type="button" class="btn ghost" data-x="no">${esc(t('cancel'))}</button><button class="btn primary">${esc(t('ps_add'))}</button></div></form>`, (box, done) => {
      box.querySelector('form').onsubmit = async (e) => {
        e.preventDefault();
        const name = cleanName(box.querySelector('[data-x=name]').value), as = box.querySelector('[name=psAs]:checked').value;
        if (!name) return;
        const btn = box.querySelector('.btn.primary');
        btn.disabled = true;
        try {
          const file = as === 'xlsx' ? [xlsx(blocks), XLSX] : as === 'docx' ? [docx(blocks), DOCX] : [image || await picture(blocks), 'image/png'];
          done(make(file[0], `${name}.${as}`, file[1], name !== start));
        } catch (ex) { UI.toast(t('ps_too_long'), 'err'); btn.disabled = false; }
      };
    });
  }

  // -> the same file under the new name, or null
  function rename(file) {
    const [, base, ext] = file.name.match(/^(.*?)(\.[^.]*)?$/s);
    return ask(`<h2>${esc(t('ps_rename'))}</h2><form><label class="field"><span>${esc(t('ps_name'))}</span><input class="input" data-x="name" maxlength="100" required value="${esc(base)}"></label>
      <div class="modal-foot"><button type="button" class="btn ghost" data-x="no">${esc(t('cancel'))}</button><button class="btn primary">${esc(t('save'))}</button></div></form>`, (box, done) => {
      box.querySelector('form').onsubmit = (e) => {
        e.preventDefault();
        const name = cleanName(box.querySelector('[data-x=name]').value);
        if (name) done(name === base ? null : make(file, name + (ext || ''), file.type, true));
      };
    });
  }

  /* --------------------------------- making files --------------------------------- */
  const xml = (s) => String(s).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
  const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  const isArabic = (blocks) => blocks.some((b) => (b.rows ? b.rows.some((r) => r.some((c) => ARABIC.test(c))) : ARABIC.test(b.text)));

  const CRC = Array.from({ length: 256 }, (_, n) => { for (let k = 0; k < 8; k++) n = n & 1 ? 0xEDB88320 ^ (n >>> 1) : n >>> 1; return n >>> 0; });
  // Excel and Word files are ZIP archives; this one is stored without compression.
  function zip(parts) {
    const enc = new TextEncoder(), out = [], index = [];
    let at = 0;
    for (const [name, body] of parts) {
      const n = enc.encode(name), d = enc.encode(body);
      let crc = 0xFFFFFFFF;
      for (const b of d) crc = CRC[(crc ^ b) & 255] ^ (crc >>> 8);
      crc = (crc ^ 0xFFFFFFFF) >>> 0;
      const head = (central) => {
        const v = new DataView(new ArrayBuffer(central ? 46 : 30)), o = central ? 2 : 0;
        v.setUint32(0, central ? 0x02014b50 : 0x04034b50, true);
        if (central) { v.setUint16(4, 20, true); v.setUint32(42, at, true); }
        v.setUint16(4 + o, 20, true);
        v.setUint16(12 + o, 0x21, true); // 1980-01-01, the earliest date ZIP can hold
        v.setUint32(14 + o, crc, true); v.setUint32(18 + o, d.length, true); v.setUint32(22 + o, d.length, true);
        v.setUint16(26 + o, n.length, true);
        return new Uint8Array(v.buffer);
      };
      index.push(head(true), n);
      out.push(head(false), n, d);
      at += 30 + n.length + d.length;
    }
    const size = index.reduce((s, x) => s + x.length, 0), end = new DataView(new ArrayBuffer(22));
    end.setUint32(0, 0x06054b50, true); end.setUint16(8, parts.length, true); end.setUint16(10, parts.length, true);
    end.setUint32(12, size, true); end.setUint32(16, at, true);
    return new Blob([...out, ...index, new Uint8Array(end.buffer)]);
  }
  const types = (list) => `${HEAD}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>${list.map(([p, c]) => `<Override PartName="${p}" ContentType="${c}"/>`).join('')}</Types>`;
  const rels = (list) => `${HEAD}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${list.map(([type, target], i) => `<Relationship Id="rId${i + 1}" Type="${REL}/${type}" Target="${target}"/>`).join('')}</Relationships>`;

  // Amounts become numbers. Codes stay text: a leading zero, or more than 11 digits (national and registration numbers).
  function number(s) {
    const m = s.match(/^(\()?(-)?(\d{1,3}(?:,\d{3})+|0|[1-9]\d*)(?:\.(\d{1,8}))?(\))?$/);
    if (!m || !!m[1] !== !!m[5] || (m[1] && m[2])) return null;
    const whole = m[3].replace(/,/g, ''), dec = m[4] || '', grouped = m[3].includes(',');
    if (whole.length + dec.length > 15 || (!grouped && whole.length > 11)) return null;
    const f = (grouped ? '#,##0' : '0') + (dec ? '.' + '0'.repeat(dec.length) : '');
    return { value: `${m[1] || m[2] ? '-' : ''}${whole}${dec ? '.' + dec : ''}`, format: m[1] ? `${f};(${f})` : f };
  }

  function xlsx(blocks) {
    const rows = blocks.flatMap((b) => b.rows || [[b.text]]);
    if (rows.length > 1048576) throw new Error('too_long');
    const col = (i) => { let s = ''; for (i++; i; i = Math.floor((i - 1) / 26)) s = String.fromCharCode(65 + ((i - 1) % 26)) + s; return s; };
    const formats = [], widths = [];
    const data = rows.map((r, y) => `<row r="${y + 1}">${r.map((c, x) => {
      if (!c) return '';
      const n = number(c), ref = `${col(x)}${y + 1}`;
      widths[x] = Math.max(widths[x] || 0, Math.min(c.length, 60));
      if (!n) return `<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${xml(c.slice(0, 32000))}</t></is></c>`;
      let s = formats.indexOf(n.format);
      if (s < 0) s = formats.push(n.format) - 1;
      return `<c r="${ref}" s="${s + 1}"><v>${n.value}</v></c>`;
    }).join('')}</row>`).join('');
    const NS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
    const cols = Array.from(widths, (w, i) => `<col min="${i + 1}" max="${i + 1}" width="${(w || 6) + 4}" customWidth="1"/>`).join('');
    const xf = (id) => `<xf numFmtId="${id}" fontId="0" fillId="0" borderId="0"${id ? ' xfId="0" applyNumberFormat="1"' : ''}/>`;
    const main = 'application/vnd.openxmlformats-officedocument.spreadsheetml.';
    return zip([
      ['[Content_Types].xml', types([['/xl/workbook.xml', main + 'sheet.main+xml'], ['/xl/worksheets/sheet1.xml', main + 'worksheet+xml'], ['/xl/styles.xml', main + 'styles+xml']])],
      ['_rels/.rels', rels([['officeDocument', 'xl/workbook.xml']])],
      ['xl/workbook.xml', `${HEAD}<workbook xmlns="${NS}" xmlns:r="${REL}"><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>`],
      ['xl/_rels/workbook.xml.rels', rels([['worksheet', 'worksheets/sheet1.xml'], ['styles', 'styles.xml']])],
      ['xl/styles.xml', `${HEAD}<styleSheet xmlns="${NS}">${formats.length ? `<numFmts count="${formats.length}">${formats.map((f, i) => `<numFmt numFmtId="${164 + i}" formatCode="${xml(f)}"/>`).join('')}</numFmts>` : ''}<fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1">${xf(0)}</cellStyleXfs><cellXfs count="${formats.length + 1}">${xf(0)}${formats.map((_, i) => xf(164 + i)).join('')}</cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`],
      ['xl/worksheets/sheet1.xml', `${HEAD}<worksheet xmlns="${NS}"><sheetViews><sheetView workbookViewId="0"${isArabic(blocks) ? ' rightToLeft="1"' : ''}/></sheetViews>${cols ? `<cols>${cols}</cols>` : ''}<sheetData>${data}</sheetData></worksheet>`],
    ]);
  }

  function docx(blocks) {
    const para = (s) => { const ar = ARABIC.test(s); return `<w:p>${ar ? '<w:pPr><w:bidi/></w:pPr>' : ''}${s ? `<w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial" w:cs="Arial"/><w:sz w:val="24"/><w:szCs w:val="24"/>${ar ? '<w:rtl/>' : ''}</w:rPr><w:t xml:space="preserve">${xml(s)}</w:t></w:r>` : ''}</w:p>`; };
    const edge = ['top', 'left', 'bottom', 'right', 'insideH', 'insideV'].map((k) => `<w:${k} w:val="single" w:sz="4" w:space="0" w:color="808080"/>`).join('');
    const table = (rows) => {
      const n = rows[0].length, w = Math.floor(9600 / n);
      return `<w:tbl><w:tblPr>${isArabic([{ rows }]) ? '<w:bidiVisual/>' : ''}<w:tblW w:w="5000" w:type="pct"/><w:tblBorders>${edge}</w:tblBorders></w:tblPr><w:tblGrid>${`<w:gridCol w:w="${w}"/>`.repeat(n)}</w:tblGrid>${rows.map((r) => `<w:tr>${r.map((c) => `<w:tc><w:tcPr><w:tcW w:w="${w}" w:type="dxa"/></w:tcPr>${para(c)}</w:tc>`).join('')}</w:tr>`).join('')}</w:tbl><w:p/>`;
    };
    return zip([
      ['[Content_Types].xml', types([['/word/document.xml', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml']])],
      ['_rels/.rels', rels([['officeDocument', 'word/document.xml']])],
      ['word/document.xml', `${HEAD}<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${blocks.map((b) => (b.rows ? table(b.rows) : para(b.text))).join('')}<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1134" w:right="1134" w:bottom="1134" w:left="1134" w:header="567" w:footer="567" w:gutter="0"/></w:sectPr></w:body></w:document>`],
    ]);
  }

  async function picture(blocks) {
    const c = document.createElement('canvas'), g = c.getContext('2d');
    const font = `16px ${getComputedStyle(document.body).fontFamily}`, LINE = 26, PAD = 28, CELL = 12, MAX = 900;
    const rtl = isArabic(blocks);
    g.font = font;
    const wrap = (s, max) => {
      const lines = [''];
      for (const word of s.split(' ')) {
        const next = lines[lines.length - 1] ? `${lines[lines.length - 1]} ${word}` : word;
        if (g.measureText(next).width <= max || !lines[lines.length - 1]) lines[lines.length - 1] = next; else lines.push(word);
      }
      return lines;
    };
    let width = 0, height = PAD;
    const plan = blocks.map((b) => {
      let item;
      if (b.rows) {
        const w = b.rows[0].map((_, i) => b.rows.reduce((n, r) => Math.max(n, Math.min(g.measureText(r[i]).width, 320)), 24) + CELL * 2);
        const rows = b.rows.map((r) => { const cells = r.map((s, i) => wrap(s, w[i] - CELL * 2)); return { cells, h: Math.max(...cells.map((x) => x.length)) * LINE + 10 }; });
        item = { w, rows, y: height };
        width = Math.max(width, w.reduce((a, x) => a + x, 0));
        height += rows.reduce((a, r) => a + r.h, 0) + 16;
      } else {
        const lines = wrap(b.text, MAX);
        item = { lines, y: height, rtl: ARABIC.test(b.text) };
        width = Math.max(width, ...lines.map((l) => g.measureText(l).width));
        height += lines.length * LINE + 4;
      }
      return item;
    });
    width = Math.ceil(width) + PAD * 2; height = Math.ceil(height) + PAD;
    if (width > 12000 || height > 12000) throw new Error('too_long');
    const scale = Math.min(2, 12000 / Math.max(width, height));
    c.width = Math.round(width * scale); c.height = Math.round(height * scale);
    g.scale(scale, scale);
    g.fillStyle = '#fff'; g.fillRect(0, 0, width, height);
    g.font = font; g.fillStyle = '#111827'; g.strokeStyle = '#9CA3AF'; g.textBaseline = 'middle';
    const put = (s, left, right, y, ar) => { g.direction = ar ? 'rtl' : 'ltr'; g.textAlign = ar ? 'right' : 'left'; g.fillText(s, ar ? right : left, y); };
    for (const p of plan) {
      let y = p.y;
      if (p.lines) { for (const l of p.lines) { put(l, PAD, width - PAD, y + LINE / 2, p.rtl); y += LINE; } continue; }
      for (const r of p.rows) {
        let x = rtl ? width - PAD : PAD;
        r.cells.forEach((lines, i) => {
          const left = rtl ? x - p.w[i] : x;
          g.strokeRect(left, y, p.w[i], r.h);
          lines.forEach((l, k) => put(l, left + CELL, left + p.w[i] - CELL, y + 5 + LINE * (k + 0.5), rtl));
          x += rtl ? -p.w[i] : p.w[i];
        });
        y += r.h;
      }
    }
    return new Promise((ok, no) => c.toBlob((b) => (b ? ok(b) : no(new Error('too_long'))), 'image/png'));
  }

  /* ----------------------------------- on the page ----------------------------------- */
  const KEYS = `<kbd>${MAC ? '⌘ V' : 'Ctrl + V'}</kbd>`;
  // Adds the paste hint and the two buttons to an upload box wired by UI.wireDropzone.
  function zone(el, onFiles) {
    const hint = document.createElement('p');
    hint.className = 'muted ps-keys';
    hint.innerHTML = `<span data-i18n="ps_hint">${esc(t('ps_hint'))}</span> ${KEYS}`;
    el.querySelector('.dz-big').after(hint);
    const row = document.createElement('div');
    row.className = 'ps-btns';
    row.innerHTML = `<button type="button" class="btn ghost sm" data-i18n="ps_choose">${esc(t('ps_choose'))}</button><button type="button" class="btn ghost sm" data-x="paste" data-i18n="ps_paste">${esc(t('ps_paste'))}</button>`;
    hint.after(row);
    // The box itself asks for the keys and waits for them.
    const big = el.querySelector('.dz-big'), key = big.dataset.i18n;
    let timer;
    const calm = () => { clearTimeout(timer); el.classList.remove('ps-wait'); big.textContent = t(key || el.dataset.big); };
    if (!key) el.dataset.big = el.dataset.big || 'upload_here';
    button(row.querySelector('[data-x=paste]'), onFiles, () => {
      el.classList.add('ps-wait');
      big.textContent = keysText();
      el.focus();
      clearTimeout(timer);
      timer = setTimeout(calm, 20000);
    });
    el.addEventListener('paste', calm);
    el.addEventListener('drop', calm);
  }
  const keysText = () => t('ps_use_keys').replace('{keys}', MAC ? '⌘V' : 'Ctrl+V');
  function button(el, onFiles, say = () => UI.toast(keysText())) {
    el.onclick = async (e) => { e.preventDefault(); e.stopPropagation(); if (busy) return; const files = await fromButton(say); if (files.length) onFiles(files); };
  }

  // One waiting file: a small picture or its type, its name, and what the page adds before the remove button.
  function item(f, i, extra = '') {
    const thumb = /^image\/(png|jpe?g|gif|webp|bmp)$/.test(f.type) ? '<img class="ps-thumb" alt="">' : UI.fileType(f.name);
    return `<li data-file="${i}">${thumb}<span class="nm" title="${esc(f.name)}">${esc(f.name)}<small>${window.I18N.fmtSize(f.size)}</small></span>${extra}${isPasted(f) ? `<button type="button" class="btn ghost sm" data-name="${i}">${esc(t('ps_rename'))}</button>` : ''}<button type="button" class="rm" data-i="${i}" title="${esc(t('remove'))}" aria-label="${esc(t('remove'))}">${UI.icon('x')}</button></li>`;
  }
  function wireItems(ul, files, onRename) {
    ul.querySelectorAll('[data-file]').forEach((li) => {
      const img = li.querySelector('.ps-thumb');
      if (!img) return;
      const url = URL.createObjectURL(files[+li.dataset.file]);
      img.onload = img.onerror = () => URL.revokeObjectURL(url);
      img.src = url;
    });
    ul.querySelectorAll('[data-name]').forEach((b) => (b.onclick = async () => { const old = files[+b.dataset.name], f = await rename(old); if (f) onRename(old, f); }));
  }

  // Puts files into a file input next to the ones it has.
  function intoInput(input, files) {
    const dt = new DataTransfer();
    [...input.files, ...files].forEach((f) => dt.items.add(f));
    input.files = dt.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }

  window.PasteKit = { get busy() { return busy; }, read, noFile, take, typing, zone, button, item, wireItems, intoInput, keepsName };
})();
