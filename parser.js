/* Разбор PDF-листков выплат в браузере (порт zp_parser.py v2.7.0 на pdf.js).
   Колонки: ID объекта | Расход | Сдача | Статья | Адрес объекта.
   pdf.js отдаёт текст кусками (items) с координатами; куски группируются в строки по Y,
   колонки определяются по X заголовка — так же, как pdfplumber-версия по символам. */
(function (root) {
  'use strict';
  const ID_RE = /^\d{6,}(?:-\d+)?$/;
  const SP = /[\s\u00a0\u2009\u202f]+/g;

  function parseAmount(s) {
    s = String(s || '').replace(SP, '').replace(/,/g, '.').replace(/[−–—]/g, '-');
    s = s.replace(/[^\d.\-]/g, '');
    if (!s || /^[.\-]+$/.test(s)) return null;
    const v = parseFloat(s);
    return isNaN(v) ? null : v;
  }

  function categorize(article) {
    const a = String(article || '').toLowerCase().replace(/ё/g, 'е');
    if (a.includes('предоплат')) return 'Предоплата';
    if (a.includes('общестро')) return 'Общестрой';
    if (a.includes('спецмо') || a.includes('спец монт') || a.includes('спецмт')) return 'Спецмонтаж';
    if (a.includes('выезд')) return 'Выезд';
    if (a.includes('прем')) return 'Премия';
    return 'Другое';
  }

  function splitSdArticle(text) {
    const t = String(text || '').replace(/\s+/g, ' ').trim();
    let m = /^((?:[А-ЯЁ][а-яё\-]+\s?){1,3}?)\s*([А-ЯЁ]{3})(?![а-яё])\s*(.*)$/s.exec(t);
    if (m) return [m[1].trim(), m[2], m[3].trim()];
    m = /^([А-ЯЁ][а-яё\-]+\s[А-ЯЁ][а-яё\-]+)\s*(.*)$/s.exec(t);
    if (m) return [m[1].trim(), '', m[2].trim()];
    return [t, '', ''];
  }

  const norm = s => String(s || '').replace(SP, ' ').trim();

  /* items: [{str, x, x1, y}] одной страницы; pn — номер страницы */
  function pageLines(items) {
    const lines = [];
    for (const it of items) {
      if (!it.str) continue;
      let L = lines.find(l => Math.abs(l.y - it.y) <= 2.0);
      if (!L) { L = { y: it.y, items: [] }; lines.push(L); }
      L.items.push(it);
    }
    lines.sort((a, b) => b.y - a.y); // сверху вниз (в PDF Y растёт вверх)
    for (const L of lines) L.items.sort((a, b) => a.x - b.x);
    return lines;
  }

  function columns(items) {
    const hdr = {};
    for (const it of items) {
      const t = norm(it.str);
      // pdf.js иногда склеивает «ID объекта» в один кусок; заголовки колонок — отдельные слова
      const parts = t.split(' ');
      if (parts.includes('Расход') && hdr.amount == null) hdr.amount = it.x;
      if (parts.includes('Сдача') && hdr.sd == null) hdr.sd = it.x;
      if (parts.includes('Статья') && hdr.art == null) hdr.art = it.x;
      if (parts[0] === 'Адрес' && hdr.addr == null) hdr.addr = it.x;
    }
    return hdr;
  }

  /* Разбор набора страниц. opts.negatives=true — распознавать отрицательные суммы (удержания),
     которые оригинальный zp_parser не читал (минус не входил в набор символов суммы). */
  function parsePages(pages, opts) {
    opts = opts || {};
    const negatives = opts.negatives !== false;
    const rows = [], warnings = [];
    let total = null, totalWho = '';
    for (const pg of pages) {
      const items = pg.items.filter(it => it.str && it.str.trim() !== '');
      const hdr = columns(items);
      const idMax = (hdr.amount != null ? hdr.amount : 103) - 8;
      const sdMin = (hdr.sd != null ? hdr.sd : 179) - 28;
      const artX = hdr.art != null ? hdr.art : 274;
      const addrX = hdr.addr != null ? hdr.addr : 427;
      const lines = pageLines(items.filter(it => it.str));
      for (const L of lines) {
        const its = L.items;
        const idIt = its.filter(c => c.x < idMax);
        const other = its.filter(c => c.x >= idMax);
        const first = norm(idIt.map(c => c.str).join(''));
        if (first.startsWith('ID') || norm(other.map(c => c.str).join(' ')).slice(0, 40).includes('Расход')) continue;
        // сумма: куски сразу после ID, левее колонки «Сдача», только цифры/пробелы/разделители (+ минус)
        const amtRe = negatives ? /^[\d\s\u00a0\u2009\u202f.,\-−–]+$/ : /^[\d\s\u00a0\u2009\u202f.,]+$/;
        let k = 0;
        while (k < other.length && other[k].x < sdMin && amtRe.test(other[k].str)) k++;
        const amount = k ? parseAmount(other.slice(0, k).map(c => c.str).join(' ')) : null;
        const rest = other.slice(k);
        // адрес: куски, начинающиеся в зоне колонки «Адрес» (данные адреса начинаются ~347, заголовок 427)
        const addrMin = Math.min(addrX - 40, artX + 60);
        let ai = rest.length;
        for (let i = 0; i < rest.length; i++) {
          if (rest[i].x >= addrMin) { ai = i; break; }
        }
        // запасной вариант как в оригинале: большой разрыв правее колонки «Статья»
        if (ai === rest.length) {
          for (let i = 1; i < rest.length; i++) {
            const p = rest[i - 1], c = rest[i];
            if (c.x >= artX && c.x - p.x1 > 5.5 && c.x > p.x) { ai = i; break; }
          }
        }
        const midItems = rest.slice(0, ai), addrItems = rest.slice(ai);
        const mid = norm(midItems.map(c => c.str).join(' '));
        const addr = norm(addrItems.map(c => c.str).join(' '));
        if (first.startsWith('Итого')) {
          total = (total || 0) + (amount || 0);
          totalWho = (mid + ' ' + addr).trim();
          continue;
        }
        const oid = first.replace(/\s+/g, '');
        if (ID_RE.test(oid)) {
          let name, code, art;
          // pdf.js часто отдаёт «Сдача» и «Статья» отдельными кусками
          const artItems = midItems.filter(c => c.x >= artX - 40);
          const sdItems = midItems.filter(c => c.x < artX - 40);
          if (artItems.length && sdItems.length) {
            const sd = norm(sdItems.map(c => c.str).join(' '));
            [name, code] = splitSdArticle(sd);
            if (!code) { const mm = /\s([А-ЯЁ]{3})$/.exec(sd); if (mm) code = mm[1]; }
            if (!name) name = sd;
            art = norm(artItems.map(c => c.str).join(' '));
          } else {
            [name, code, art] = splitSdArticle(mid);
          }
          rows.push({ object_id: oid, amount, estimator_name: name, estimator_code: code, article_raw: art,
                      category: categorize(art), address: addr, page: pg.page });
        } else if (rows.length && !first) {
          const r = rows[rows.length - 1]; // перенос строки
          if (addr) r.address = (r.address + ' ' + addr).trim();
          if (mid) {
            if (/^[А-ЯЁ]{3}$/.test(mid) && !r.estimator_code) r.estimator_code = mid;
            else { r.article_raw = (r.article_raw + ' ' + mid).trim(); r.category = categorize(r.article_raw); }
          }
        }
      }
    }
    rows.forEach((r, i) => {
      r.row_no = i + 1;
      if (r.amount == null) warnings.push('Строка ' + (i + 1) + ' (ID ' + r.object_id + '): не распознана сумма');
    });
    const s = Math.round(rows.reduce((a, r) => a + (r.amount || 0), 0) * 100) / 100;
    if (total == null) warnings.push('В листке не найдена строка «Итого»');
    else if (Math.abs(s - total) > 0.5) warnings.push('Сумма строк ' + fmtN(s) + ' не совпадает с «Итого» ' + fmtN(total));
    let est = totalWho.replace(/\s+/g, ' ').trim();
    if (!est && rows.length) est = (rows[0].estimator_name + ' ' + rows[0].estimator_code).trim();
    return { rows, total_pdf: total, total_rows: s, estimator: est, warnings };
  }
  function fmtN(v) { return Math.round(v).toLocaleString('ru-RU').replace(/[\u00a0\u202f,]/g, ' '); }

  /* items из pdf.js TextContent */
  function itemsFromTextContent(tc) {
    return tc.items.filter(it => typeof it.str === 'string').map(it => ({
      str: it.str, x: it.transform[4], x1: it.transform[4] + (it.width || 0), y: it.transform[5]
    }));
  }

  async function extractPages(pdfjsLib, data) {
    const doc = await pdfjsLib.getDocument({ data, isEvalSupported: false }).promise;
    const pages = [];
    try {
      for (let p = 1; p <= doc.numPages; p++) {
        const page = await doc.getPage(p);
        const tc = await page.getTextContent();
        pages.push({ page: p, items: itemsFromTextContent(tc) });
      }
    } finally { try { await doc.destroy(); } catch (e) {} }
    return pages;
  }

  /* ---- сметчик: САН ---- */
  const LAT2CYR = { A: 'А', B: 'В', C: 'С', E: 'Е', H: 'Н', K: 'К', M: 'М', O: 'О', P: 'Р', T: 'Т', X: 'Х', Y: 'У', S: 'С', N: 'Н' };
  function normCode(code) {
    return String(code || '').toUpperCase().split('').map(ch => LAT2CYR[ch] || ch).join('');
  }
  /* Принадлежит ли строка/листок сметчику owner = {code:'САН', surname:'Староверов'} */
  function isOwnerEstimator(text, owner) {
    const t = String(text || '');
    if (!t.trim()) return false;
    const code = normCode(owner.code || '');
    const words = normCode(t).split(/[^А-ЯЁA-Z]+/).filter(Boolean);
    if (code && words.includes(code)) return true;
    const sur = String(owner.surname || '').toLowerCase().replace(/ё/g, 'е');
    if (sur && t.toLowerCase().replace(/ё/g, 'е').includes(sur)) return true;
    return false;
  }

  const api = { parseAmount, categorize, splitSdArticle, parsePages, extractPages, itemsFromTextContent, pageLines,
                normCode, isOwnerEstimator };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.ZPParser = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
