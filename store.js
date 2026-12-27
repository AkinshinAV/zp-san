/* Клиентское хранилище и логика ЗП-базы v2.7.0 (порт zp_db.py / zp_app.py / zp_io.py).
   Все данные хранятся только в браузере (IndexedDB, запасной вариант — localStorage). */
(function (root) {
  'use strict';
  const P = root.ZPParser;
  const CATS = ['Предоплата', 'Общестрой', 'Спецмонтаж', 'Выезд', 'Премия', 'Другое'];
  const OWNER = { code: 'САН', surname: 'Староверов', label: 'Староверов Александр САН' };
  const VERSION = '2.7.0-web (САН)';

  const pad = n => String(n).padStart(2, '0');
  function now() { const d = new Date(); return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds()); }
  function curMonth() { const d = new Date(); return d.getFullYear() + '-' + pad(d.getMonth() + 1); }
  const fmtRub = v => Math.round(v).toLocaleString('ru-RU').replace(/[\u00a0\u202f,]/g, ' ') + ' ₽';
  function secondRate(discount) { const d = discount || 0; if (d <= 5) return 3.0; if (d <= 10) return 2.5; if (d <= 15) return 2.0; return 1.5; }
  const r2 = v => Math.round(v * 100) / 100;

  // ---------- SHA-1 (подпись причин «Требует проверки», как hashlib.sha1 в оригинале) ----------
  function sha1hex(str) {
    const bytes = new TextEncoder().encode(str);
    const ml = bytes.length;
    const withOne = ml + 1;
    const total = Math.ceil((withOne + 8) / 64) * 64;
    const buf = new Uint8Array(total);
    buf.set(bytes); buf[ml] = 0x80;
    const dv = new DataView(buf.buffer);
    dv.setUint32(total - 4, (ml * 8) >>> 0, false);
    dv.setUint32(total - 8, Math.floor(ml / 0x20000000), false);
    let h0 = 0x67452301, h1 = 0xEFCDAB89, h2 = 0x98BADCFE, h3 = 0x10325476, h4 = 0xC3D2E1F0;
    const w = new Uint32Array(80);
    for (let off = 0; off < total; off += 64) {
      for (let i = 0; i < 16; i++) w[i] = dv.getUint32(off + i * 4, false);
      for (let i = 16; i < 80; i++) { const n = w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16]; w[i] = (n << 1) | (n >>> 31); }
      let a = h0, b = h1, c = h2, d = h3, e = h4;
      for (let i = 0; i < 80; i++) {
        let f, k;
        if (i < 20) { f = (b & c) | (~b & d); k = 0x5A827999; }
        else if (i < 40) { f = b ^ c ^ d; k = 0x6ED9EBA1; }
        else if (i < 60) { f = (b & c) | (b & d) | (c & d); k = 0x8F1BBCDC; }
        else { f = b ^ c ^ d; k = 0xCA62C1D6; }
        const t = (((a << 5) | (a >>> 27)) + f + e + k + w[i]) >>> 0;
        e = d; d = c; c = ((b << 30) | (b >>> 2)) >>> 0; b = a; a = t;
      }
      h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0; h4 = (h4 + e) >>> 0;
    }
    return [h0, h1, h2, h3, h4].map(x => x.toString(16).padStart(8, '0')).join('');
  }
  async function sha256hex(buf) {
    const h = await crypto.subtle.digest('SHA-256', buf);
    return [...new Uint8Array(h)].map(x => x.toString(16).padStart(2, '0')).join('');
  }

  // ---------- хранилище ----------
  const DB_NAME = 'zp_san_db', STORE = 'kv', KEY = 'state';
  function emptyState() {
    return { v: 1, sheets: [], payments: [], objects: {}, amo: [], meta: {}, custom_cols: [], custom_vals: [],
             sarafan_pay: [], review_ok: [], seq: { sheet: 0, pay: 0, col: 0, sar: 0, amo: 0 },
             cfg: { default_estimator: OWNER.label }, amo_file: '', preload_sig: null, log: [] };
  }
  let S = null;
  function idb() {
    return new Promise((res, rej) => {
      if (!root.indexedDB) return rej(new Error('no idb'));
      const rq = indexedDB.open(DB_NAME, 1);
      rq.onupgradeneeded = () => { rq.result.createObjectStore(STORE); };
      rq.onsuccess = () => res(rq.result);
      rq.onerror = () => rej(rq.error);
    });
  }
  async function loadState() {
    try {
      const db = await idb();
      const v = await new Promise((res, rej) => { const tx = db.transaction(STORE, 'readonly'); const r = tx.objectStore(STORE).get(KEY); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
      if (v) return v;
    } catch (e) {
      try { const t = localStorage.getItem(DB_NAME); if (t) return JSON.parse(t); } catch (e2) {}
    }
    return emptyState();
  }
  let saveChain = Promise.resolve();
  function save() {
    const snap = JSON.parse(JSON.stringify(S));
    saveChain = saveChain.then(async () => {
      try {
        const db = await idb();
        await new Promise((res, rej) => { const tx = db.transaction(STORE, 'readwrite'); tx.objectStore(STORE).put(snap, KEY); tx.oncomplete = res; tx.onerror = () => rej(tx.error); });
      } catch (e) {
        localStorage.setItem(DB_NAME, JSON.stringify(snap));
      }
    });
    return saveChain;
  }

  // ---------- причины проверки ----------
  const GLUED = /[А-Яа-яЁё]{2}\d|\d[А-Яа-яЁё]{2}/;
  function payReasons(p, me) {
    const r = [];
    if (p.dup_status === 'suspect') r.push(['dup', 'Возможный дубль: такая же строка есть в другом листке']);
    if ((p.category || '') === 'Другое') r.push(['article', 'Статья не распознана: «' + (p.article_raw || '') + '»']);
    const ad = (p.address || '').trim();
    if (!ad) r.push(['addr', 'Адрес в листке пустой или не прочитался']);
    else if (ad.length < 12) r.push(['addr', 'Адрес похож на обрезанный: «' + p.address + '»']);
    if (GLUED.test(p.article_raw || '')) r.push(['glued', 'Текст статьи склеен с цифрами: «' + p.article_raw + '»']);
    if ((p.check_status || '').startsWith('РАСХОЖДЕНИЕ')) r.push(['sheet', 'Сумма листка не сходится с «Итого»: ' + p.check_status]);
    if (p._not_amo && (!me || p.estimator === me)) r.push(['not_amo', 'Объекта нет в выгрузке Амо']);
    return r;
  }
  const sigOf = reasons => sha1hex(reasons.map(r => r[1]).join('\n')).slice(0, 16);
  const DATE_RX = /\d{2}\.\d{2}\.\d{4}/g;
  function eventPhrase(src, date) {
    const ev = (src || '').split(';')[0].trim();
    const m = /^этап\s*→\s*(.+)/.exec(ev);
    if (m) return 'в Амо этап «' + m[1].trim() + '» стоит с ' + date;
    if (ev.startsWith('внесение сумм')) return 'дата взята по внесению суммы общестроя в Амо (' + date + ')';
    return 'в Амо дата ' + date + (ev ? ' (' + ev + ')' : '');
  }
  const plural = (n, a, b, c) => { const m = n % 10, h = n % 100; return n + ' ' + (m === 1 && h !== 11 ? a : m >= 2 && m <= 4 && (h < 12 || h > 14) ? b : c); };
  function humanObj(code, short, o) {
    if (code === 'dup') {
      const n = o.n_dup || 0;
      return 'Возможный дубль: ' + plural(n, 'строка', 'строки', 'строк') + ' по этому объекту совпадают со строками другого листка (тот же объект, статья и сумма). Решите во «Выплатах»: «Это не дубль» или «Исключить из расчёта».';
    }
    if (code === 'dev1') {
      const got = o['r_Предоплата'], plan = o.plan_prepay;
      return 'Предоплата пришла ' + fmtRub(got) + ', а по формуле (2% от общестроя ' + fmtRub(o.obshchestroy || 0) + ') должна быть ' + fmtRub(plan) + ' — разница ' + (got > plan ? '+' : '−') + fmtRub(Math.abs(got - plan)) + '. Проверьте общестрой в Амо или уточните у бухгалтерии.';
    }
    if (code === 'dev2') {
      const got = o['r_Общестрой'], plan = o.plan_second;
      const rate = o.rate2 != null ? (String(o.rate2).replace('.', ',') + '%') : 'ставке по скидке';
      return '2-я выплата пришла ' + fmtRub(got) + ', а по формуле (' + rate + ' от общестроя) должна быть ' + fmtRub(plan) + ' — разница ' + (got > plan ? '+' : '−') + fmtRub(Math.abs(got - plan)) + '. Возможно, другая скидка или выплата пришла частями.';
    }
    if (code === 'over') return 'Пришло на ' + fmtRub(-(o.remaining || 0)) + ' больше плана (переплата). Возможно, строка учтена дважды или в Амо устаревший общестрой.';
    if (code === 'not_amo') return 'Этого ID нет в выгрузке Амо, поэтому план не посчитать. Если это ваш объект — проверьте ID в Амо или впишите общестрой в карточке; если это только выезд — отметьте «Проверено».';
    if (code === 'sign') {
      const src = o.signing_source || '';
      if (!o.signing_iso) {
        const why = src ? src[0].toUpperCase() + src.slice(1) : 'В истории сделки нет нужного события';
        return 'Нет даты подписания. ' + why + '. Если знаете дату — впишите её в карточке в «Ваши данные».';
      }
      const dates = (src.match(DATE_RX) || []).filter(x => x !== o.signing_date);
      const q = /«([^»]+)»/.exec(src);
      const tail = dates.length && q ? ', но ' + dates[0] + ' в истории есть «' + q[1] + '»' : dates.length ? ', но ' + dates[0] + ' в истории есть другое событие' : '';
      const ep = eventPhrase(src, o.signing_date);
      return 'Дата подписания под вопросом. ' + ep[0].toUpperCase() + ep.slice(1) + tail + ' — значит, договор могли подписать раньше. Проверьте в Амо, какая дата верная, и при необходимости впишите её в карточке.';
    }
    if (code === 'amo_empty') {
      if (short.includes('скидк')) return 'В Амо не заполнена скидка — 2-я выплата посчитана как при скидке 0% (ставка 3%). Если скидка была, впишите её в карточке.';
      return 'В Амо не заполнен бюджет сделки. На расчёт мотивации не влияет, но лучше заполнить его в Амо.';
    }
    if (code === 'ovr') return short.replace('вписан вручную', 'вписан вами вручную:').replace('вписана вручную', 'вписана вами вручную:').replace(', в Амо', ', а в Амо') + '. В расчёте используется ваше значение — проверьте, какое верное.';
    if (code === 'amo_chk') {
      let t = short; const low = t.toLowerCase(); const idx = low.indexOf('требует проверки:');
      if (idx >= 0) t = t.slice(idx + 'требует проверки:'.length).trim();
      if (t) t = t[0].toUpperCase() + t.slice(1);
      return 'В выгрузке Амо эта сделка отмечена как требующая проверки: ' + t + '. Значок снимется, когда отметите «Проверено».';
    }
    return humanPay(code, short, {});
  }
  function humanPay(code, short, p) {
    if (code === 'dup') { const other = p.dup_file ? ' «' + p.dup_file + '»' : ''; return 'Возможный дубль: такая же строка (объект, статья, сумма) есть в листке' + other + '. Нажмите «Это не дубль» или «Исключить из расчёта».'; }
    if (code === 'article') return short.replace('Статья не распознана:', 'Статья') + ' не распознана — строка учтена как «Другое». Проверьте по PDF.';
    if (code === 'addr') return short + '. Сверьте адрес с PDF-листком.';
    if (code === 'glued') return short.replace('Текст статьи склеен с цифрами:', 'Текст статьи') + ' прочитан со склейкой букв и цифр — сверьте сумму и статью с PDF.';
    if (code === 'sheet') return short.replace('Сумма листка не сходится с «Итого»:', 'Сумма строк листка не сходится с «Итого» —') + '. Возможно, какая-то строка прочиталась неверно.';
    if (code === 'not_amo') return 'Объекта с этим ID нет в выгрузке Амо — план по нему не посчитать. Если это выезд без договора, отметьте «Проверено».';
    return short;
  }
  function reviewMap(kind) { const m = {}; for (const r of S.review_ok) if (r.kind === kind && r.active === 1) m[r.row_key] = r; return m; }
  function applyReview(o, reasons, ok) {
    o.review_reasons = reasons.map(r => r.length > 2 ? r[2] : r[1]);
    o.review_codes = reasons.map(r => r[0]);
    o.review_sig = reasons.length ? sigOf(reasons) : '';
    o.review_ok_at = ok && reasons.length && ok.sig === o.review_sig ? ok.at : null;
    o.review = reasons.length && !o.review_ok_at ? 1 : 0;
  }
  function setReview(kind, key, sig, reasons, on) {
    let r = S.review_ok.find(x => x.kind === kind && x.row_key === key);
    if (on) {
      if (!r) { r = { kind, row_key: key }; S.review_ok.push(r); }
      Object.assign(r, { sig, reasons, at: now(), active: 1 });
    } else if (r) r.active = 0;
  }

  const sheetById = id => S.sheets.find(s => s.id === id);
  const activeSheet = s => s && !s.deleted_at;
  const deletedObjs = () => new Set(Object.values(S.objects).filter(o => o.deleted_at).map(o => o.object_id));

  // ---------- листки ----------
  function skipVisitOnly(parsed, fileName) {
    const by = {};
    for (const r of parsed.rows) (by[r.object_id] = by[r.object_id] || []).push(r);
    const drop = new Set(Object.keys(by).filter(oid => by[oid].every(r => r.category === 'Выезд' && Math.abs((r.amount || 0) - 500) < 0.5)));
    if (!drop.size) return { n: 0, ids: [] };
    let nRows = 0, total = 0;
    for (const o of drop) for (const r of by[o]) { nRows++; total += r.amount || 0; }
    S.log.push(now() + ' «' + fileName + '»: пропущены объекты только с выездом 500 ₽: ' + drop.size + ' объектов, ' + nRows + ' строк, ' + Math.round(total) + ' ₽ — ' + [...drop].sort().join(', '));
    parsed.rows = parsed.rows.filter(r => !drop.has(r.object_id));
    parsed.warnings = [...(parsed.warnings || []), 'Пропущено выездов по 500 ₽ (объекты без других выплат): ' + drop.size + ' объектов, ' + Math.round(total).toLocaleString('ru-RU').replace(/[\u00a0\u202f,]/g, ' ') + ' ₽ — в базу не загружены'];
    return { n: drop.size, ids: [...drop] };
  }

  function addSheet(fileName, h, month, parsed, source) {
    const rows = parsed.rows;
    const diff = (parsed.total_rows || 0) - (parsed.total_pdf || 0);
    const tol = rows.filter(r => (r.amount || 0) % 100).length * 1.0 + 0.5;
    let status;
    if (parsed.total_pdf == null) status = 'нет Итого';
    else if (Math.abs(diff) < 0.5) status = 'совпадает';
    else if (Math.abs(diff) <= tol) status = 'совпадает с округлением (' + (diff >= 0 ? '+' : '') + diff.toFixed(0) + ' ₽)';
    else status = 'РАСХОЖДЕНИЕ ' + (diff >= 0 ? '+' : '') + Math.round(diff).toLocaleString('ru-RU').replace(/[\u00a0\u202f,]/g, ' ') + ' ₽';
    const sid = ++S.seq.sheet;
    S.sheets.push({ id: sid, file_name: fileName, file_hash: h, imported_at: now(), month, estimator: parsed.estimator,
      total_pdf: parsed.total_pdf, total_rows: parsed.total_rows, rows_count: rows.length, check_status: status,
      warnings: (parsed.warnings || []).join('\n'), source, deleted_at: null });
    let ndup = 0;
    for (const r of rows) {
      const est = ((r.estimator_name || '') + ' ' + (r.estimator_code || '')).trim();
      const m = S.payments.filter(p => { const s = sheetById(p.sheet_id); return activeSheet(s) && p.sheet_id !== sid && p.object_id === r.object_id && p.category === r.category && Math.abs((p.amount || 0) - (r.amount || 0)) <= 1 && (p.dup_status || '') !== 'excluded'; }).sort((a, b) => a.id - b.id)[0];
      if (m) ndup++;
      S.payments.push({ id: ++S.seq.pay, sheet_id: sid, row_no: r.row_no, object_id: r.object_id, amount: r.amount,
        estimator_name: r.estimator_name, estimator_code: r.estimator_code, estimator: est, article_raw: r.article_raw,
        category: r.category, address: r.address, dup_status: m ? 'suspect' : null, dup_of: m ? m.id : null });
    }
    return { sid, status, ndup };
  }

  async function importPdf(fileName, buf, month) {
    const h = await sha256hex(buf);
    const dup = S.sheets.find(s => s.file_hash === h);
    if (dup && dup.deleted_at) {
      dup.deleted_at = null; await save();
      return { status: 'restored', file: fileName, sheet_id: dup.id, text: 'этот листок был в корзине — восстановлен со всеми строками (месяц ' + dup.month + ')' };
    }
    if (dup) return { status: 'duplicate', file: fileName, sheet_id: dup.id, as: dup.file_name, text: 'уже загружен ранее (как «' + dup.file_name + '», месяц ' + dup.month + ')' };
    let parsed;
    try {
      const pages = await P.extractPages(root.pdfjsLib, new Uint8Array(buf.slice(0)));
      parsed = P.parsePages(pages);
    } catch (e) {
      return { status: 'error', file: fileName, text: 'не удалось разобрать PDF: ' + (e && e.message || e) };
    }
    if (!parsed.rows.length) return { status: 'error', file: fileName, text: 'в PDF не найдено ни одной строки выплат' };
    const ownerText = [parsed.estimator, ...parsed.rows.map(r => (r.estimator_name || '') + ' ' + (r.estimator_code || ''))];
    const foreign = !ownerText.some(t => P.isOwnerEstimator(t, OWNER));
    const skipped = skipVisitOnly(parsed, fileName);
    if (!parsed.rows.length) return { status: 'error', file: fileName, text: 'в листке только выезды по 500 ₽ — такие объекты в базу не загружаются' };
    const { sid, status, ndup } = addSheet(fileName, h, month, parsed, 'вручную');
    await save();
    const warnings = [...parsed.warnings];
    if (foreign) warnings.push('В листке не найден сметчик ' + OWNER.label + ' — проверьте, ваш ли это листок');
    return { status: 'imported', file: fileName, sheet_id: sid, rows: parsed.rows.length, dups: ndup, skipped_visits: skipped.n,
      total_pdf: parsed.total_pdf, total_rows: parsed.total_rows, estimator: parsed.estimator, check: status, warnings, foreign };
  }

  // ---------- выплаты ----------
  function withCf(rows, tbl, keyf) {
    const cols = new Set(S.custom_cols.filter(c => c.tbl === tbl).map(c => c.id));
    const cv = {};
    for (const v of S.custom_vals) if (cols.has(v.col_id)) (cv[v.row_key] = cv[v.row_key] || {})['cf_' + v.col_id] = v.value;
    for (const r of rows) Object.assign(r, cv[String(keyf(r))] || {});
    return rows;
  }
  function payments(f) {
    const del = deletedObjs();
    let rows = S.payments.filter(p => activeSheet(sheetById(p.sheet_id)));
    if (f.estimator) rows = rows.filter(p => p.estimator === f.estimator);
    if (f.category) rows = rows.filter(p => p.category === f.category);
    if (f.month) rows = rows.filter(p => sheetById(p.sheet_id).month === f.month);
    if (f.sheet) rows = rows.filter(p => p.sheet_id === +f.sheet);
    if (f.object) rows = rows.filter(p => p.object_id === f.object);
    else rows = rows.filter(p => !del.has(p.object_id));
    if (f.q) { const q = f.q.toLowerCase(); rows = rows.filter(p => [p.object_id, p.address, p.article_raw, p.estimator].some(x => String(x || '').toLowerCase().includes(q))); }
    if (f.dup === '1') rows = rows.filter(p => p.dup_status != null);
    rows = rows.map(p => { const s = sheetById(p.sheet_id); const d = p.dup_of ? S.payments.find(x => x.id === p.dup_of) : null; const ds = d ? sheetById(d.sheet_id) : null;
      return { ...p, month: s.month, file_name: s.file_name, check_status: s.check_status, dup_sheet_id: d ? d.sheet_id : null, dup_file: ds ? ds.file_name : null, dup_month: ds ? ds.month : null, dup_row: d ? d.row_no : null }; });
    rows.sort((a, b) => String(b.month).localeCompare(String(a.month)) || b.sheet_id - a.sheet_id || a.row_no - b.row_no);
    withCf(rows, 'payments', r => r.id);
    const amoIds = new Set(S.amo.map(r => r.object_id));
    const manual = new Set(Object.values(S.objects).filter(o => o.manual === 1).map(o => o.object_id));
    const ok = reviewMap('pay');
    const me = f.me || '';
    for (const p of rows) {
      p._not_amo = !amoIds.has(p.object_id) && !manual.has(p.object_id);
      applyReview(p, payReasons(p, me).map(([c, t]) => [c, t, humanPay(c, t, p)]), ok[String(p.id)]);
      delete p._not_amo;
    }
    return rows;
  }

  function sheetCopies() {
    const sh = S.sheets.filter(activeSheet).sort((a, b) => a.id - b.id);
    const sig = {};
    for (const p of S.payments) if (activeSheet(sheetById(p.sheet_id))) (sig[p.sheet_id] = sig[p.sheet_id] || []).push([p.object_id, p.category, Math.round(p.amount || 0)]);
    const seen = new Map(), out = [];
    for (const s of sh) {
      const key = JSON.stringify([s.estimator, Math.round(s.total_pdf || 0), s.rows_count, (sig[s.id] || []).map(x => JSON.stringify(x)).sort()]);
      if (seen.has(key) && s.rows_count) { const o = seen.get(key); out.push({ id: s.id, copy_of: o.id, copy_of_name: o.file_name }); }
      else if (!seen.has(key)) seen.set(key, s);
    }
    return out;
  }

  function dupCounts(est) {
    const del = deletedObjs();
    let rows = S.payments.filter(p => activeSheet(sheetById(p.sheet_id)) && !del.has(p.object_id));
    if (est) rows = rows.filter(p => p.estimator === est);
    const sus = rows.filter(p => p.dup_status === 'suspect'), exc = rows.filter(p => p.dup_status === 'excluded');
    const out = { suspect: sus.length, excluded: exc.length, excluded_sum: exc.reduce((a, p) => a + (p.amount || 0), 0), suspect_sum: sus.reduce((a, p) => a + (p.amount || 0), 0) };
    out.objects = new Set(sus.map(p => p.object_id)).size;
    const byS = {};
    for (const p of sus) { const s = sheetById(p.sheet_id); byS[s.id] = byS[s.id] || { id: s.id, file_name: s.file_name, n: 0 }; byS[s.id].n++; }
    out.sheets = Object.values(byS).sort((a, b) => b.n - a.n);
    const copies = {}; for (const c of sheetCopies()) copies[c.id] = c;
    for (const s of out.sheets) s.copy_of = copies[s.id] ? copies[s.id].copy_of_name : null;
    return out;
  }

  // ---------- объекты ----------
  function objects(f) {
    const est = f.estimator || '';
    let pays = S.payments.filter(p => activeSheet(sheetById(p.sheet_id)) && (p.dup_status || '') !== 'excluded');
    if (est) pays = pays.filter(p => p.estimator === est);
    const me = f.me || '';
    const amo = {};
    for (const r of [...S.amo].sort((a, b) => a.id - b.id)) (amo[r.object_id] = amo[r.object_id] || []).push(r);
    const meta = S.objects;
    const objs = {};
    const get = oid => objs[oid] || (objs[oid] = { object_id: oid, address: '', months: new Set(), ...Object.fromEntries(CATS.map(c => ['r_' + c, 0])), n_pay: 0 });
    for (const p of pays) {
      const o = get(p.object_id);
      o['r_' + (CATS.includes(p.category) ? p.category : 'Другое')] += p.amount || 0;
      o.n_pay++;
      if (p.dup_status === 'suspect') o.n_dup = (o.n_dup || 0) + 1;
      const s = sheetById(p.sheet_id);
      const pr = payReasons({ ...p, check_status: s.check_status }).filter(x => ['article', 'addr', 'glued', 'sheet'].includes(x[0]));
      if (pr.length) { o._pr = o._pr || {}; for (const [c, t] of pr) o._pr[t] = c; }
      if (me && p.estimator === me) o._mine = true;
      if (p.address && p.address.length > o.address.length) o.address = p.address;
      if (s.month) o.months.add(s.month);
    }
    if ((f.with_amo == null ? '1' : f.with_amo) === '1') for (const oid of Object.keys(amo)) get(oid);
    for (const [oid, m] of Object.entries(meta)) if (m.manual) get(oid);
    const sarmap = {};
    for (const r of S.sarafan_pay) if (!r.deleted_at) { const x = sarmap[r.object_id] = sarmap[r.object_id] || { s: 0, n: 0 }; x.s += r.amount || 0; x.n++; get(r.object_id); }
    const cvals = {};
    { const cols = new Set(S.custom_cols.filter(c => c.tbl === 'objects').map(c => c.id));
      for (const v of S.custom_vals) if (cols.has(v.col_id)) (cvals[v.row_key] = cvals[v.row_key] || {})['cf_' + v.col_id] = v.value; }
    const showArch = f.archived === '1';
    const okmap = reviewMap('obj');
    let out = [];
    for (const [oid, o] of Object.entries(objs)) {
      const deals = amo[oid] || [];
      const a = deals[0] || {};
      const m = meta[oid] || {};
      o.archived = m.archived ? 1 : 0;
      o.deleted = m.deleted_at ? 1 : 0;
      const dm = f.deleted || '';
      if (dm === '1') { if (!o.deleted) continue; }
      else if (dm !== 'all' && o.deleted) continue;
      if (o.archived && !showArch && dm !== '1' && dm !== 'all') continue;
      o.manual = m.manual ? 1 : 0;
      o.n_dup = o.n_dup || 0;
      o.amo_inactive = deals.length > 0 && deals.every(x => x.inactive);
      const manualBase = m.obshchestroy != null;
      const manualDisc = m.discount != null;
      const sar = m.sarafan != null ? m.sarafan : (deals.some(d => d.sarafan) ? 1 : null);
      o.in_amo = deals.length > 0; o.n_deals = deals.length;
      o.stage = [...new Set(deals.map(d => d.stage || ''))].sort().join(', ');
      o.deal_id = m.m_deal_id || deals.map(d => d.deal_id || '').join(', ');
      o.m_address = m.m_address || ''; o.m_deal_id = m.m_deal_id || '';
      o.m_signing_date = m.m_signing_date || ''; o.m_specmontazh = m.m_specmontazh != null ? m.m_specmontazh : null;
      o.amo_comment = deals.filter(d => d.comment).map(d => d.comment).join('; ');
      const amoAddr = (deals.find(d => d.address) || {}).address || '';
      o.address = m.m_address || amoAddr || o.address;
      o.status = m.status || 'expected';
      o.comment = m.comment || '';
      o.pre_ok = m.pre_ok ? 1 : 0; o.p2_ok = m.p2_ok ? 1 : 0; o.status_auto = m.status_auto ? 1 : 0;
      o.sarafan = sar ? 1 : 0;
      o.obshchestroy_manual = manualBase; o.discount_manual = manualDisc;
      const first = k => { const v = deals.map(x => x[k]).filter(Boolean).sort(); return v.length ? v[0] : null; };
      o.measure_date = deals.filter(x => x.date).map(x => x.date).join('; ');
      o.distribution_date = deals.filter(x => x.distribution_date).map(x => x.distribution_date).join('; ');
      o.signing_date = m.m_signing_date || deals.filter(x => x.signing_date).map(x => x.signing_date).join('; ');
      o.signing_manual = !!m.m_signing_date;
      const ss = deals.map(x => x.signing_source || '').join(' ').toLowerCase();
      o.signing_doubt = o.signing_manual ? 0 : (ss.includes('сомнит') || ss.includes('перепровер')) ? 2 : (ss.includes('не найден') || ss.includes('могла не подгруз') || ss.includes('может быть раньше')) ? 1 : 0;
      o.signing_source = deals.filter(x => x.signing_source).map(x => x.signing_source).join('; ');
      o.measure_iso = first('measure_iso'); o.distribution_iso = first('distribution_iso'); o.signing_iso = m.m_signing_iso || first('signing_iso');
      const specSum = deals.reduce((s, d) => s + (d.specmontazh || 0), 0);
      o.specmontazh_amo = m.m_specmontazh != null ? m.m_specmontazh : (specSum || null);
      let parts = [];
      if (manualBase) {
        const disc = manualDisc ? m.discount : (a.discount != null ? a.discount : null);
        parts = [[m.obshchestroy, disc]];
      } else {
        parts = deals.filter(d => d.obshchestroy).map(d => [d.obshchestroy, manualDisc ? m.discount : (d.discount != null ? d.discount : null)]);
      }
      const base = parts.length ? parts.reduce((s, [b]) => s + b, 0) : null;
      o.obshchestroy = base;
      o.discount = parts.length ? parts[0][1] : (manualDisc ? m.discount : null);
      if (base) {
        o.plan_prepay = r2(parts.reduce((s, [b]) => s + b * 0.02, 0));
        o.plan_second = r2(parts.reduce((s, [b, d]) => s + b * secondRate(d) / 100, 0));
        o.rate2 = new Set(parts.map(([, d]) => secondRate(d))).size === 1 ? secondRate(parts[0][1]) : null;
        o.plan_total = r2(o.plan_prepay + o.plan_second);
      } else { o.rate2 = null; o.plan_prepay = o.plan_second = o.plan_total = null; }
      o.received_plan = o['r_Предоплата'] + o['r_Общестрой'];
      o.pre_suggest = (o.plan_prepay && !o.pre_ok && o['r_Предоплата'] >= o.plan_prepay - 1) ? 1 : 0;
      o.p2_suggest = (o.plan_second && !o.p2_ok && o['r_Общестрой'] >= o.plan_second - 1) ? 1 : 0;
      o.received_all = CATS.reduce((s, c) => s + o['r_' + c], 0);
      o.remaining_plan = o.plan_total == null ? null : r2(o.plan_total - o.received_plan);
      o.closed_pre = (o.pre_ok && o.plan_prepay) ? r2(Math.max(0, o.plan_prepay - o['r_Предоплата'])) : 0;
      o.closed_p2 = (o.p2_ok && o.plan_second) ? r2(Math.max(0, o.plan_second - o['r_Общестрой'])) : 0;
      o.closed_manual = r2(o.closed_pre + o.closed_p2);
      o.pre_short = o.closed_pre > 1 ? 1 : 0; o.p2_short = o.closed_p2 > 1 ? 1 : 0;
      if (o.remaining_plan != null && o.closed_manual) o.remaining_plan = r2(o.remaining_plan - o.closed_manual);
      o.sarafan_received = r2((sarmap[oid] || {}).s || 0);
      o.sarafan_n = (sarmap[oid] || {}).n || 0;
      o.sarafan_expected = m.sarafan_expected != null ? m.sarafan_expected : null;
      o.sarafan_remaining = o.sarafan_expected == null ? null : r2(o.sarafan_expected - o.sarafan_received);
      o.received_all += o.sarafan_received;
      if (o.sarafan_remaining == null) o.remaining = o.remaining_plan;
      else { o.remaining = r2((o.remaining_plan || 0) + o.sarafan_remaining); o.plan_total_all = (o.plan_total || 0) + o.sarafan_expected; }
      o.plan_all = (o.plan_total != null || o.sarafan_expected != null) ? (o.plan_total || 0) + (o.sarafan_expected || 0) : null;
      o.received_all_plan = o.received_plan + (o.sarafan_expected != null ? o.sarafan_received : 0);
      if (o.remaining != null && Math.abs(o.remaining) < 1) o.remaining = 0.0;
      Object.assign(o, cvals[oid] || {});
      o.months = [...o.months].sort().join(', ');
      const dv = [];
      if (o.plan_total != null) {
        if (o['r_Предоплата'] && Math.abs(o['r_Предоплата'] - o.plan_prepay) > 1) dv.push('предоплата');
        if (o['r_Общестрой'] && Math.abs(o['r_Общестрой'] - o.plan_second) > 1) dv.push('2-я выплата');
        if (o.remaining_plan != null && o.remaining_plan < -0.5 && !dv.length) dv.push('переплата');
      }
      o.deviation = dv.join(', ');
      const rs = [];
      if (o.n_dup) rs.push(['dup', 'Возможный дубль в выплатах: ' + o.n_dup + ' стр.']);
      if (o.plan_total != null) {
        if (o['r_Предоплата'] && Math.abs(o['r_Предоплата'] - o.plan_prepay) > 1) rs.push(['dev1', 'Предоплата ' + fmtRub(o['r_Предоплата']) + ' ≠ план ' + fmtRub(o.plan_prepay)]);
        if (o['r_Общестрой'] && Math.abs(o['r_Общестрой'] - o.plan_second) > 1) rs.push(['dev2', '2-я выплата ' + fmtRub(o['r_Общестрой']) + ' ≠ план ' + fmtRub(o.plan_second)]);
      }
      if (o.remaining != null && o.remaining < -0.5) rs.push(['over', 'Переплата ' + fmtRub(-o.remaining)]);
      if (o.n_pay && !deals.length && !o.manual && (!me || o._mine)) rs.push(['not_amo', 'ID из листка не найден в выгрузке Амо']);
      if (deals.length) {
        if (!o.signing_iso) rs.push(['sign', 'Нет даты подписания' + (o.signing_source ? ' (' + o.signing_source + ')' : '')]);
        else if (o.signing_doubt === 2) rs.push(['sign', 'Сомнительная дата подписания ' + o.signing_date + ': ' + o.signing_source]);
        if (deals.some(x => x.budget == null)) rs.push(['amo_empty', 'В Амо пустой бюджет']);
        if (deals.some(x => x.discount == null) && !o.discount_manual) rs.push(['amo_empty', 'В Амо пустая скидка']);
        const amoBase = deals.reduce((s, x) => s + (x.obshchestroy || 0), 0);
        if (o.obshchestroy_manual && amoBase && Math.abs((m.obshchestroy || 0) - amoBase) > 1) rs.push(['ovr', 'Общестрой вписан вручную ' + fmtRub(m.obshchestroy) + ', в Амо ' + fmtRub(amoBase)]);
        const amoDisc = a.discount != null ? a.discount : null;
        if (o.discount_manual && amoDisc != null && Math.abs((m.discount || 0) - amoDisc) > 0.001) rs.push(['ovr', 'Скидка вписана вручную ' + m.discount + '%, в Амо ' + amoDisc + '%']);
        if (m.m_signing_iso && first('signing_iso') && m.m_signing_iso !== first('signing_iso')) rs.push(['ovr', 'Дата подписания вписана вручную ' + m.m_signing_date + ', в Амо другая']);
        if (m.m_address && amoAddr && m.m_address.trim() !== amoAddr.trim()) rs.push(['ovr', 'Адрес вписан вручную и отличается от Амо']);
        const seenChk = new Set();
        for (const d of deals) {
          const cmt = d.comment || ''; const idx = cmt.toLowerCase().indexOf('требует проверки:');
          if (idx < 0) continue;
          const note = cmt.slice(idx).trim();
          if (note && !seenChk.has(note)) { seenChk.add(note); rs.push(['amo_chk', note]); }
        }
      }
      for (const t of Object.keys(o._pr || {}).sort()) rs.push([o._pr[t], t]);
      delete o._pr; delete o._mine;
      applyReview(o, rs.map(([c, t]) => [c, t, humanObj(c, t, o)]), okmap[oid]);
      out.push(o);
    }
    const q = (f.q || '').toLowerCase();
    if (q) out = out.filter(o => o.object_id.toLowerCase().includes(q) || (o.address || '').toLowerCase().includes(q) || o.comment.toLowerCase().includes(q));
    if (f.status === 'expected' || f.status === 'done') out = out.filter(o => o.status === f.status);
    if (f.only_amo === '1') out = out.filter(o => o.in_amo);
    if (f.not_amo === '1') out = out.filter(o => !o.in_amo);
    if (f.deviates === '1') out = out.filter(o => o.deviation);
    if (f.dups === '1') out = out.filter(o => o.n_dup);
    if (f.manual === '1') out = out.filter(o => o.manual);
    if (f.review === '1') out = out.filter(o => o.review);
    for (const [key, iso] of [['sign', 'signing_iso'], ['dist', 'distribution_iso'], ['meas', 'measure_iso']]) {
      const lo = f[key + '_from'], hi = f[key + '_to'];
      if (f[key + '_none'] === '1') out = out.filter(o => o.in_amo && !o[iso]);
      if (lo) out = out.filter(o => o[iso] && o[iso] >= lo);
      if (hi) out = out.filter(o => o[iso] && o[iso] <= hi);
    }
    out.sort((a, b) => b.object_id < a.object_id ? -1 : b.object_id > a.object_id ? 1 : 0);
    return out;
  }

  const OBJ_FIELDS = ['status', 'comment', 'sarafan', 'discount', 'obshchestroy', 'manual', 'archived', 'm_address', 'm_deal_id', 'm_specmontazh', 'm_signing_date', 'm_signing_iso', 'created_at', 'sarafan_expected', 'pre_ok', 'p2_ok', 'status_auto', 'deleted_at'];
  function hasSarafan(oid, r) {
    if (r.sarafan_expected) return true;
    if (r.sarafan != null) return !!r.sarafan;
    return S.amo.some(a => a.object_id === oid && a.sarafan && !(a.inactive || 0));
  }
  function updateObject(oid, d) {
    const r = S.objects[oid] || (S.objects[oid] = { object_id: oid, status: 'expected', comment: '', manual: 0, archived: 0 });
    for (const k of OBJ_FIELDS) if (k in d) r[k] = d[k];
    const res = {};
    if ('status' in d) r.status_auto = 0;
    if ('pre_ok' in d || 'p2_ok' in d) {
      const both = !!r.pre_ok && !!r.p2_ok;
      const st = r.status || 'expected';
      if (both && st !== 'done') {
        if (hasSarafan(oid, r)) res.held = 'sarafan';
        else { r.status = 'done'; r.status_auto = 1; res.auto = 'done'; }
      } else if (!both && st === 'done' && r.status_auto) { r.status = 'expected'; r.status_auto = 0; res.auto = 'expected'; }
    }
    res.status = r.status || 'expected';
    r.updated_at = now();
    return res;
  }
  function objectExists(oid) {
    return S.payments.some(p => p.object_id === oid) || S.amo.some(a => a.object_id === oid) || !!(S.objects[oid] && S.objects[oid].manual === 1);
  }

  function months(f) {
    const del = deletedObjs();
    let rows = S.payments.filter(p => activeSheet(sheetById(p.sheet_id)) && (p.dup_status || '') !== 'excluded' && !del.has(p.object_id));
    if (f.estimator) rows = rows.filter(p => p.estimator === f.estimator);
    const res = {};
    const getm = m => res[m] || (res[m] = { month: m, total: 0, n: 0, ...Object.fromEntries(CATS.map(c => [c, 0])) });
    for (const p of rows) {
      const m = getm(sheetById(p.sheet_id).month || '—');
      m[CATS.includes(p.category) ? p.category : 'Другое'] += p.amount || 0;
      m.total += p.amount || 0; m.n++;
    }
    for (const r of S.sarafan_pay) if (!r.deleted_at && !del.has(r.object_id)) { const m = getm(r.month || '—'); m['Сарафан'] = (m['Сарафан'] || 0) + (r.amount || 0); m.total += r.amount || 0; m.n++; }
    for (const m of Object.values(res)) if (m['Сарафан'] == null) m['Сарафан'] = 0;
    return Object.values(res).sort((a, b) => b.month < a.month ? -1 : b.month > a.month ? 1 : 0);
  }

  // ---------- Амо: импорт CSV / XLSX ----------
  const AMO_COLS = [['deal_id', ['id сделки', 'сделка', 'номер сделки', 'id']], ['object_id', ['id объекта', 'id обьекта', 'объект']],
    ['stage', ['этап', 'статус']], ['address', ['адрес']], ['signing_source', ['событие для даты']], ['distribution_date', ['распредел']],
    ['signing_date', ['подписан', 'подписания', 'дата договора', 'договор подписан']], ['date', ['замер', 'дата']],
    ['obshchestroy', ['общестрой']], ['specmontazh', ['спецмонтаж', 'спец']], ['discount', ['скидка']], ['budget', ['бюджет']],
    ['sarafan', ['сарафан']], ['comment', ['комментар', 'примеч', 'проверк']]];
  const TEMPLATE_HEADER = ['ID сделки', 'ID объекта', 'Этап', 'Адрес', 'Дата замера', 'Дата распределения', 'Дата подписания', 'Источник даты подписания', 'Общестрой', 'Спецмонтаж', 'Скидка', 'Бюджет', 'Сарафан', 'Комментарий'];
  const DATE_RE = /(\d{1,2})[./](\d{1,2})[./](\d{2,4})|(\d{4})-(\d{2})-(\d{2})/;
  function isoDate(v) {
    if (v == null) return null;
    if (v instanceof Date) return v.getFullYear() + '-' + pad(v.getMonth() + 1) + '-' + pad(v.getDate());
    const m = DATE_RE.exec(String(v));
    if (!m) return null;
    if (m[4]) return m[4] + '-' + m[5] + '-' + m[6];
    let dd = +m[1], mm = +m[2], yy = +m[3];
    if (yy < 100) yy += 2000;
    if (!(mm >= 1 && mm <= 12 && dd >= 1 && dd <= 31)) return null;
    return yy.toString().padStart(4, '0') + '-' + pad(mm) + '-' + pad(dd);
  }
  function dtext(v) {
    if (v == null) return '';
    if (v instanceof Date) return pad(v.getDate()) + '.' + pad(v.getMonth() + 1) + '.' + v.getFullYear();
    return String(v).trim();
  }
  function num(v) {
    if (v == null) return null;
    if (typeof v === 'number') return v;
    let t = String(v).replace(/[^\d,.\-]/g, '').replace(/,/g, '.');
    if ((t.match(/\./g) || []).length > 1) { const i = t.lastIndexOf('.'); t = t.slice(0, i).replace(/\./g, '') + '.' + t.slice(i + 1); }
    t = t.replace(/\.+$/, '');
    if (t === '' || t === '-') return null;
    const n = parseFloat(t);
    return isNaN(n) ? null : n;
  }
  const EMPTY = ['', 'пусто', '-', '—', 'none', 'null'];
  function yes(v) {
    const s = String(v == null ? '' : v).trim().toLowerCase();
    if (EMPTY.includes(s)) return null;
    if (s.startsWith('да') || ['1', 'yes', 'true', '+', 'x', 'х', 'сарафан', 'истина'].includes(s)) return 1;
    return 0;
  }
  function mapHeader(hdr) {
    const m = {};
    hdr.forEach((h, i) => {
      const hl = String(h == null ? '' : h).trim().toLowerCase().replace(/ё/g, 'е');
      for (const [key, names] of AMO_COLS) {
        if (key in m) continue;
        if (key === 'signing_source') {
          if ((hl.includes('источник') || hl.includes('откуда') || hl.includes('примечан') || hl.includes('событие для даты')) && (hl.includes('подпис') || hl.includes('дат'))) { m[key] = i; break; }
          continue;
        }
        if (key === 'sarafan' && hl.includes('дат')) continue;
            if (key === 'date' && hl.includes('создан')) continue;
        if (names.some(n => n === 'id' ? hl === 'id' : hl.includes(n))) {
          if (key === 'object_id' && hl.includes('адрес')) continue;
          m[key] = i; break;
        }
      }
    });
    return m;
  }
  function decodeText(buf) {
    const u8 = new Uint8Array(buf);
    try { return new TextDecoder('utf-8', { fatal: true }).decode(u8); } catch (e) { return new TextDecoder('windows-1251').decode(u8); }
  }
  function parseCsv(text, delim) {
    const rows = []; let row = [], cur = '', q = false;
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (q) {
        if (c === '"') { if (text[i + 1] === '"') { cur += '"'; i++; } else q = false; }
        else cur += c;
      } else if (c === '"') q = true;
      else if (c === delim) { row.push(cur); cur = ''; }
      else if (c === '\n' || c === '\r') { if (c === '\r' && text[i + 1] === '\n') i++; row.push(cur); rows.push(row); row = []; cur = ''; }
      else cur += c;
    }
    if (cur !== '' || row.length) { row.push(cur); rows.push(row); }
    return rows;
  }
  // --- минимальный читатель XLSX (zip + XML) ---
  async function inflateRaw(u8) {
    const ds = new DecompressionStream('deflate-raw');
    const st = new Blob([u8]).stream().pipeThrough(ds);
    return new Uint8Array(await new Response(st).arrayBuffer());
  }
  async function unzip(buf) {
    const u8 = new Uint8Array(buf), dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    let eocd = -1;
    for (let i = u8.length - 22; i >= Math.max(0, u8.length - 66000); i--) if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
    if (eocd < 0) throw new Error('Файл не похож на XLSX');
    const n = dv.getUint16(eocd + 10, true); let off = dv.getUint32(eocd + 16, true);
    const files = {};
    for (let k = 0; k < n; k++) {
      if (dv.getUint32(off, true) !== 0x02014b50) break;
      const method = dv.getUint16(off + 10, true), csize = dv.getUint32(off + 20, true);
      const nl = dv.getUint16(off + 28, true), xl = dv.getUint16(off + 30, true), cl = dv.getUint16(off + 32, true);
      const lho = dv.getUint32(off + 42, true);
      const name = new TextDecoder().decode(u8.subarray(off + 46, off + 46 + nl));
      const lnl = dv.getUint16(lho + 26, true), lxl = dv.getUint16(lho + 28, true);
      const start = lho + 30 + lnl + lxl;
      const data = u8.subarray(start, start + csize);
      files[name] = method === 8 ? await inflateRaw(data) : data;
      off += 46 + nl + xl + cl;
    }
    return files;
  }
  const unxml = s => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(+d)).replace(/&#x([0-9a-f]+);/gi, (_, d) => String.fromCodePoint(parseInt(d, 16))).replace(/&amp;/g, '&');
  function colIndex(ref) { let n = 0; for (const ch of ref.replace(/\d+/g, '')) n = n * 26 + (ch.charCodeAt(0) - 64); return n - 1; }
  function excelDate(n) { const ms = Math.round((n - 25569) * 86400 * 1000); const d = new Date(ms); return new Date(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()); }
  async function readXlsx(buf) {
    const files = await unzip(buf);
    const txt = f => files[f] ? new TextDecoder().decode(files[f]) : '';
    const ss = [];
    const ssXml = txt('xl/sharedStrings.xml');
    for (const m of ssXml.matchAll(/<si>([\s\S]*?)<\/si>/g)) {
      let t = '';
      for (const x of m[1].matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)) t += unxml(x[1]);
      ss.push(t);
    }
    const styles = txt('xl/styles.xml');
    const dateFmt = new Set([14, 15, 16, 17, 22, 27, 30, 36, 50, 57]);
    for (const m of styles.matchAll(/<numFmt [^>]*numFmtId="(\d+)"[^>]*formatCode="([^"]*)"/g)) { const code = unxml(m[2]).replace(/"[^"]*"/g, ''); if (/[dmy]/i.test(code) && !/[#0]/.test(code.replace(/[dmyhs]/gi, ''))) dateFmt.add(+m[1]); }
    const xf = [];
    const cx = /<cellXfs[^>]*>([\s\S]*?)<\/cellXfs>/.exec(styles);
    if (cx) for (const m of cx[1].matchAll(/<xf [^>]*numFmtId="(\d+)"/g)) xf.push(+m[1]);
    const wb = txt('xl/workbook.xml');
    const rels = txt('xl/_rels/workbook.xml.rels');
    const first = /<sheet [^>]*>/.exec(wb);
    let target = 'xl/worksheets/sheet1.xml';
    if (first) {
      const rid = /r:id="([^"]+)"/.exec(first[0]);
      if (rid) { const re = new RegExp('<Relationship [^>]*Id="' + rid[1] + '"[^>]*>'); const rr = re.exec(rels); if (rr) { const t = /Target="([^"]+)"/.exec(rr[0]); if (t) target = t[1].startsWith('/') ? t[1].slice(1) : 'xl/' + t[1].replace(/^\.\//, ''); } }
    }
    const sheet = txt(target);
    const rows = [];
    for (const rm of sheet.matchAll(/<row[^>]*>([\s\S]*?)<\/row>|<row[^>]*\/>/g)) {
      const row = [];
      const body = rm[1] || '';
      for (const cm of body.matchAll(/<c ([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        const attrs = cm[1], inner = cm[2] || '';
        const ref = /r="([A-Z]+\d+)"/.exec(attrs); const t = (/t="([^"]+)"/.exec(attrs) || [])[1]; const s = (/s="(\d+)"/.exec(attrs) || [])[1];
        const idx = ref ? colIndex(ref[1]) : row.length;
        let v = null;
        if (t === 'inlineStr') { v = [...inner.matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map(x => unxml(x[1])).join(''); }
        else {
          const vm = /<v>([\s\S]*?)<\/v>/.exec(inner);
          if (vm) {
            v = unxml(vm[1]);
            if (t === 's') v = ss[+v];
            else if (t === 'b') v = v === '1' ? 'TRUE' : 'FALSE';
            else if (t == null || t === 'n') { const n = parseFloat(v); v = isNaN(n) ? v : (s != null && dateFmt.has(xf[+s]) ? excelDate(n) : n); }
          }
        }
        row[idx] = v;
      }
      rows.push(row);
    }
    return rows;
  }
  async function readTable(name, buf) {
    if (/\.(xlsx|xlsm)$/i.test(name)) return readXlsx(buf);
    const text = decodeText(buf);
    const lines = text.split(/\r?\n/).filter(l => l.trim()).slice(0, 40);
    const cnt = {}; for (const d of ['|', ';', '\t', ',']) cnt[d] = lines.reduce((a, l) => a + l.split(d).length - 1, 0);
    const hdrLine = lines[0] || '';
    const ncol = d => parseCsv(hdrLine, d)[0].length;
    const delim = [';', ',', '\t', '|'].reduce((best, d) => ncol(d) > ncol(best) ? d : best, ';');
    return parseCsv(text, delim);
  }
  function amoComment(r, m, g) {
    let base = String(g('comment') || '').trim();
    const hdr = m._hdr || [];
    hdr.forEach((h, i) => {
      const hl = String(h == null ? '' : h).trim().toLowerCase();
      if (hl.includes('проверк') && i !== m.comment && i < r.length) {
        const v = String(r[i] == null ? '' : r[i]).trim();
        if (!v || EMPTY.includes(v.toLowerCase())) return;
        if (!v.includes(':') && /^(нет|0)/.test(v.toLowerCase())) return;
        const note = v.includes(':') ? v.split(':').slice(1).join(':').trim() : v;
        const add = 'требует проверки: ' + note;
        base = base ? base + ' | ' + add : add;
      }
    });
    return base;
  }
  async function parseAmo(name, buf) {
    const rows = await readTable(name, buf);
    let hi = null;
    for (let i = 0; i < Math.min(40, rows.length); i++) { const m = mapHeader(rows[i] || []); if ('object_id' in m && Object.keys(m).length >= 3) { hi = i; break; } }
    if (hi == null) throw new Error('Не нашёл колонку «ID объекта» в заголовке');
    const m = mapHeader(rows[hi]); m._hdr = [...rows[hi]]; const out = [];
    const empty = v => v == null || EMPTY.includes(String(v).trim().toLowerCase()) || String(v).trim().toLowerCase().startsWith('пусто');
    for (const r of rows.slice(hi + 1)) {
      if (r.filter(c => String(c == null ? '' : c).trim()).length < 2) continue;
      const g = k => { const v = k in m && m[k] < r.length ? r[m[k]] : null; return empty(v) ? null : v; };
      let oid = String(g('object_id') == null ? '' : g('object_id')).trim();
      if (oid.endsWith('.0')) oid = oid.slice(0, -2);
      if (!oid || oid.toUpperCase().startsWith('ИТОГ')) continue;
      let disc = num(g('discount'));
      if (disc != null && disc > 0 && disc < 1) disc = Math.round(disc * 10000) / 100;
      let deal = String(g('deal_id') == null ? '' : g('deal_id')).trim(); if (deal.endsWith('.0')) deal = deal.slice(0, -2);
      out.push({ object_id: oid, deal_id: deal, stage: String(g('stage') || '').trim(), address: String(g('address') || '').trim(),
        date: dtext(g('date')), measure_iso: isoDate(g('date')), distribution_date: dtext(g('distribution_date')), distribution_iso: isoDate(g('distribution_date')),
        signing_date: dtext(g('signing_date')), signing_iso: isoDate(g('signing_date')), signing_source: String(g('signing_source') || '').trim(),
        obshchestroy: num(g('obshchestroy')), specmontazh: num(g('specmontazh')), discount: disc, budget: num(g('budget')),
        sarafan: 'sarafan' in m ? yes(g('sarafan')) : null, comment: amoComment(r, m, g),
        raw: r.map(c => c == null ? '' : dtext(c)).join(' | ') });
      if ('signing_date' in m && !out[out.length - 1].signing_source) {
        const rawSd = m.signing_date < r.length ? r[m.signing_date] : null;
        const t = String(rawSd == null ? '' : rawSd).trim();
        const mm = /^(.*?)\s*\(([\s\S]+)\)\s*$/.exec(t);
        if (mm) {
          out[out.length - 1].signing_source = mm[2].trim();
          const d0 = mm[1].trim();
          if (d0.toLowerCase().startsWith('пусто') || !d0) { out[out.length - 1].signing_date = ''; out[out.length - 1].signing_iso = null; }
          else { out[out.length - 1].signing_date = d0; out[out.length - 1].signing_iso = isoDate(d0); }
        }
      }
    }
    const keys = new Set(Object.keys(m));
    if (keys.has('signing_date')) keys.add('signing_source');
    return [out, [...keys].sort()];
  }
  const AMO_FIELDS = ['deal_id', 'stage', 'address', 'date', 'obshchestroy', 'specmontazh', 'discount', 'budget', 'sarafan', 'comment', 'raw', 'distribution_date', 'signing_date', 'signing_source', 'measure_iso', 'distribution_iso', 'signing_iso'];
  function amoUpsert(rows, present) {
    const keys = new Set(rows.map(r => r.object_id + '\u0000' + (r.deal_id || '')));
    for (const a of S.amo) a.inactive = keys.has(a.object_id + '\u0000' + (a.deal_id || '')) ? 0 : 1;
    for (const r0 of rows) {
      const r = { ...r0, deal_id: r0.deal_id || '' };
      let a = S.amo.find(x => x.object_id === r.object_id && (x.deal_id || '') === r.deal_id);
      if (!a) { a = { id: ++S.seq.amo, object_id: r.object_id, deal_id: r.deal_id }; for (const f of AMO_FIELDS) if (a[f] === undefined) a[f] = null; S.amo.push(a); }
      const upd = AMO_FIELDS.filter(f => f !== 'deal_id' && (!present || present.has(f)));
      for (const f of upd) a[f] = r[f] === undefined ? null : r[f];
      a.imported_at = now(); a.inactive = 0;
    }
  }

  function estimators() {
    const cnt = {};
    for (const p of S.payments) if (activeSheet(sheetById(p.sheet_id))) cnt[p.estimator] = (cnt[p.estimator] || 0) + 1;
    return Object.keys(cnt).sort((a, b) => cnt[b] - cnt[a]);
  }
  function meta() {
    const ests = estimators();
    if (!ests.includes(S.cfg.default_estimator)) ests.unshift(S.cfg.default_estimator);
    const monthsL = [...new Set(S.sheets.filter(activeSheet).map(s => s.month))].sort().reverse();
    const amoInfo = { n: new Set(S.amo.map(a => a.object_id)).size, deals: S.amo.length, t: S.amo.map(a => a.imported_at || '').sort().pop() || null, inactive: S.amo.filter(a => a.inactive === 1).length };
    return { estimators: ests, months: monthsL, cats: CATS, cfg: { ...S.cfg, watch_folder: '', db_path: 'браузер' }, version: VERSION,
      app_dir: '', db_file: 'в браузере (IndexedDB)', watch_dir: '', cur_month: curMonth(), amo: amoInfo,
      n_sheets: S.sheets.filter(activeSheet).length, amo_file: S.amo_file || '' };
  }

  // ---------- экспорт CSV (открывается в Excel) ----------
  function csvCell(v) { if (v == null) return ''; let s = String(v); if (/[;"\n\r]/.test(s)) s = '"' + s.replace(/"/g, '""') + '"'; return s; }
  function toCsv(columns, rows) {
    const lines = [columns.map(c => csvCell(c[1])).join(';')];
    for (const r of rows) lines.push(columns.map(c => { let v = r[c[0]]; if (typeof v === 'number') v = String(Math.round(v * 100) / 100).replace('.', ','); return csvCell(v); }).join(';'));
    return '\ufeff' + lines.join('\r\n');
  }
  const OBJ_COLS = [['status_txt', 'Статус'], ['source_txt', 'Источник'], ['deviation', 'Расходится с планом'], ['remaining_txt', 'Ожидается / переплата'], ['object_id', 'ID объекта'], ['address', 'Адрес'],
    ['sarafan_txt', 'Сарафан'], ['stage', 'Этап Амо'], ['deal_id', 'Сделка'], ['measure_date', 'Дата замера'], ['distribution_date', 'Дата распределения'],
    ['signing_date', 'Дата подписания'], ['signing_source', 'Источник даты подписания'], ['obshchestroy', 'Общестрой'], ['discount', 'Скидка, %'], ['rate2', 'Ставка 2-й, %'],
    ['plan_prepay', 'План предоплата'], ['r_Предоплата', 'Получено предоплата'], ['plan_second', 'План 2-я выплата'], ['r_Общестрой', 'Получено общестрой'],
    ['plan_total', 'План всего'], ['received_plan', 'Получено (по плану)'], ['remaining', 'Ожидается (минус = переплата)'], ['r_Спецмонтаж', 'Спецмонтаж'], ['r_Выезд', 'Выезды'],
    ['r_Премия', 'Премия'], ['r_Другое', 'Другое'], ['received_all', 'Получено всего'], ['months', 'Месяцы'], ['comment', 'Комментарий'], ['amo_comment', 'Комментарий Амо'],
    ['sarafan_expected', 'Ожидается по сарафану'], ['sarafan_received', 'Сарафан получено']];
  const PAY_COLS = [['dup_txt', 'Дубль?'], ['month', 'Месяц'], ['object_id', 'ID объекта'], ['amount', 'Сумма'], ['estimator', 'Сдача'], ['category', 'Категория'], ['article_raw', 'Статья (как в листке)'], ['address', 'Адрес объекта'], ['file_name', 'Файл']];
  const MON_COLS = [['month', 'Месяц'], ['total', 'Всего'], ...CATS.map(c => [c, c]), ['Сарафан', 'Сарафан (вручную)'], ['n', 'Строк']];
  function cfCols(tbl) { return S.custom_cols.filter(c => c.tbl === tbl && !c.archived).map(c => ['cf_' + c.id, c.name, c.type]); }
  function cfPrepare(rows, cols) {
    for (const r of rows) for (const [k, , typ] of cols) {
      let v = r[k]; if (v == null || v === '') { r[k] = null; continue; }
      if (typ === 'money' || typ === 'number') { const n = parseFloat(String(v).replace(/ /g, '').replace(',', '.')); if (!isNaN(n)) r[k] = n; }
      else if (typ === 'checkbox') r[k] = (v === '1' || v === 'true' || v === 1) ? 'да' : '';
      else if (typ === 'date' && String(v).length === 10 && String(v)[4] === '-') r[k] = String(v).split('-').reverse().join('.');
    }
    return cols.map(([k, h]) => [k, h]);
  }
  const today = () => { const d = new Date(); return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); };
  function exportCsv(f) {
    const view = f.view || 'payments';
    f = { ...f, me: S.cfg.default_estimator };
    if (view === 'objects') {
      const rows = objects(f);
      for (const o of rows) {
        o.status_txt = o.status === 'done' ? 'Всё получено' : 'Ещё ожидается';
        o.sarafan_txt = o.sarafan ? 'да' : '';
        o.source_txt = (o.manual ? 'вручную' : '') + (o.manual && o.in_amo ? ' + Амо' : o.in_amo ? 'Амо' : o.manual ? '' : 'только листки');
        const rm = o.remaining;
        o.remaining_txt = rm == null ? '' : rm < 0 ? 'переплата ' + Math.round(-rm).toLocaleString('ru-RU').replace(/[\u00a0\u202f,]/g, ' ') : Math.round(rm).toLocaleString('ru-RU').replace(/[\u00a0\u202f,]/g, ' ');
      }
      return { name: 'Объекты_' + today() + '.csv', text: toCsv([...OBJ_COLS, ...cfPrepare(rows, cfCols('objects'))], rows) };
    }
    if (view === 'months') return { name: 'По_месяцам_' + today() + '.csv', text: toCsv(MON_COLS, months(f)) };
    const rows = payments(f);
    for (const r of rows) r.dup_txt = { suspect: 'возможный дубль', excluded: 'исключено из расчёта', not_dup: 'не дубль' }[r.dup_status || ''] || '';
    return { name: 'Выплаты_' + today() + '.csv', text: toCsv([...PAY_COLS, ...cfPrepare(rows, cfCols('payments'))], rows) };
  }
  function templateCsv() {
    const row = ['41572945', '4110826216945', 'В работе', 'г. Москва, Южнопортовая ул., 52', '20.10.2026', '21.10.2026', '01.11.2026', 'история изменений Амо', '1326142', '0', '0', '1326142', 'нет', ''];
    return '\ufeff' + [TEMPLATE_HEADER, row].map(r => r.map(csvCell).join(';')).join('\r\n');
  }

  // ---------- маршрутизация запросов интерфейса ----------
  class ApiError extends Error { constructor(msg, extra) { super(msg); this.extra = extra || {}; } }
  const truthy = v => v === 1 || v === true || v === '1' || v === 'true';
  async function handle(u, o) {
    o = o || {};
    const url = new URL(u, 'http://local/');
    const p = url.pathname.replace(/^\/+/, '/');
    const f = {}; for (const [k, v] of url.searchParams) f[k] = v;
    const method = (o.method || 'GET').toUpperCase();
    const jb = () => o.body ? JSON.parse(typeof o.body === 'string' ? o.body : '{}') : {};
    f.me = S.cfg.default_estimator || '';
    if (p === '/api/meta') { const m = meta(); m.dups = dupCounts(f.estimator || ''); return m; }
    if (p === '/api/events') return [];
    if (p === '/api/import' && method === 'POST') {
      const name = decodeURIComponent((o.headers || {})['X-File-Name'] || 'file.pdf');
      return importPdf(name, await o.body.arrayBuffer(), f.month || curMonth());
    }
    if (p === '/api/payments') {
      const rows = payments({ ...f, review: '' }); const n_review = rows.reduce((a, r) => a + r.review, 0);
      const shown = f.review === '1' ? rows.filter(r => r.review) : rows;
      return { rows: shown, total: shown.filter(r => r.dup_status !== 'excluded').reduce((a, r) => a + (r.amount || 0), 0),
        excluded: shown.filter(r => r.dup_status === 'excluded').reduce((a, r) => a + (r.amount || 0), 0), n_review };
    }
    if (p === '/api/sheets') {
      const rows = S.sheets.map(s => ({ ...s })).sort((a, b) => ((a.deleted_at ? 1 : 0) - (b.deleted_at ? 1 : 0)) || String(b.month).localeCompare(String(a.month)) || b.id - a.id);
      const cp = {}; for (const c of sheetCopies()) cp[c.id] = c;
      for (const r of rows) { const c = cp[r.id]; r.copy_of = c ? c.copy_of : null; r.copy_of_name = c ? c.copy_of_name : null; }
      return rows;
    }
    if (p === '/api/sheet/update' && method === 'POST') { const d = jb(); const s = sheetById(+d.id); if (s) s.month = d.month; await save(); return { ok: true }; }
    if (p === '/api/sheet/delete' && method === 'POST') { const s = sheetById(+jb().id); if (s) s.deleted_at = now(); await save(); return { ok: true }; }
    if (p === '/api/sheet/restore' && method === 'POST') { const s = sheetById(+jb().id); if (s) s.deleted_at = null; await save(); return { ok: true }; }
    if (p === '/api/objects') {
      const rows = objects(f);
      const tot = {};
      for (const k of ['plan_total', 'received_plan', 'remaining', 'received_all', 'r_Выезд', 'r_Спецмонтаж', 'plan_all', 'received_all_plan', 'sarafan_received', 'sarafan_expected']) tot[k] = rows.reduce((a, x) => a + (x[k] || 0), 0);
      tot.remaining = rows.filter(x => x.status !== 'done').reduce((a, x) => a + Math.max(0, x.remaining || 0), 0);
      tot.overpaid = rows.reduce((a, x) => a + ((x.remaining || 0) < 0 ? -x.remaining : 0), 0);
      tot.closed_manual = r2(rows.filter(x => x.status !== 'done').reduce((a, x) => a + (x.closed_manual || 0), 0));
      tot.n_amo = rows.filter(x => x.in_amo).length; tot.n_noplan = rows.filter(x => x.plan_total == null).length;
      tot.n = rows.length; tot.n_done = rows.filter(x => x.status === 'done').length;
      return { rows, totals: tot };
    }
    if (p === '/api/objects/bulk' && method === 'POST') {
      const d = jb(); const ids = (d.object_ids || []).map(x => String(x).trim().replace(/ /g, '')).filter(Boolean);
      if (!ids.length) throw new ApiError('Не выбрано ни одной сделки');
      const on = truthy(d.deleted);
      for (const oid of ids) updateObject(oid, { deleted_at: on ? now() : null });
      await save(); return { ok: true, n: ids.length };
    }
    if ((p === '/api/object/update' || p === '/api/object/create') && method === 'POST') {
      const d = jb(); const oid = String(d.object_id == null ? '' : d.object_id).trim().replace(/ /g, ''); delete d.object_id;
      if (!oid) throw new ApiError('Укажите ID объекта');
      if (p.endsWith('create')) {
        if (!/^\d{5,}(-\d+)?$/.test(oid)) throw new ApiError('ID объекта — только цифры, можно с хвостом через дефис, например 4211026216429 или 4260626210245-2');
        if (objectExists(oid)) throw new ApiError('Объект ' + oid + ' уже есть в базе — откройте его карточку через поиск', { exists: oid });
        Object.assign(d, { manual: 1, archived: 0, status: 'expected', created_at: now() });
      }
      for (const k of ['discount', 'obshchestroy', 'm_specmontazh', 'sarafan_expected']) if (k in d) d[k] = (d[k] === '' || d[k] == null) ? null : num(d[k]);
      if ('m_signing_date' in d) {
        d.m_signing_date = (d.m_signing_date || '').trim();
        const iso = d.m_signing_date ? isoDate(d.m_signing_date) : null;
        if (d.m_signing_date && !iso) throw new ApiError('Дата подписания: формат ДД.ММ.ГГГГ');
        if (iso && d.m_signing_date.includes('-') && d.m_signing_date.length === 10) d.m_signing_date = d.m_signing_date.split('-').reverse().join('.');
        d.m_signing_iso = iso;
      }
      for (const k of ['m_address', 'm_deal_id', 'comment']) if (k in d) d[k] = (d[k] || '').trim();
      for (const k of ['pre_ok', 'p2_ok']) if (k in d) d[k] = truthy(d[k]) ? 1 : 0;
      delete d.status_auto;
      if ('deleted' in d) d.deleted_at = truthy(d.deleted) ? now() : null;
      delete d.deleted;
      const res = updateObject(oid, d) || {};
      await save();
      return { ok: true, object_id: oid, ...res };
    }
    if (p === '/api/payment/dup' && method === 'POST') {
      const d = jb(); const st = { not_dup: 'not_dup', exclude: 'excluded', restore: 'suspect' }[d.action];
      for (const pid of (d.ids || [d.id])) { const x = S.payments.find(q => q.id === +pid); if (x && x.dup_status != null) x.dup_status = st; }
      await save(); return { ok: true };
    }
    if (p === '/api/months') return months(f);
    if (p === '/api/review' && method === 'POST') {
      const d = jb(); setReview(d.kind === 'obj' ? 'obj' : 'pay', String(d.key), d.sig || '', JSON.stringify(d.reasons || []), !!d.ok);
      await save(); return { ok: true };
    }
    if (p === '/api/cols') {
      const tbl = f.table || 'objects';
      return { custom: S.custom_cols.filter(c => c.tbl === tbl).sort((a, b) => (a.position - b.position) || (a.id - b.id)).map(c => ({ ...c })), layout: S.meta['layout_' + tbl] ? JSON.parse(S.meta['layout_' + tbl]) : null };
    }
    if (p === '/api/cols/layout' && method === 'POST') { const d = jb(); S.meta['layout_' + d.table] = JSON.stringify({ order: d.order || [], hidden: d.hidden || [] }); await save(); return { ok: true }; }
    if (p === '/api/cols/create' && method === 'POST') {
      const d = jb(); const name = (d.name || '').trim();
      if (!name) throw new ApiError('Введите название столбца');
      if (!['text', 'number', 'money', 'date', 'checkbox', 'choice'].includes(d.type)) throw new ApiError('Неизвестный тип столбца');
      if (S.custom_cols.some(c => c.tbl === d.table && !c.archived && c.name.toLowerCase() === name.toLowerCase())) throw new ApiError('Столбец «' + name + '» уже есть');
      const opts = (d.options || []).map(x => x.trim()).filter(Boolean);
      if (d.type === 'choice' && !opts.length) throw new ApiError('Для списка укажите хотя бы один вариант');
      const pos = Math.max(0, ...S.custom_cols.map(c => c.position || 0)) + 1;
      const cid = ++S.seq.col;
      S.custom_cols.push({ id: cid, tbl: d.table, name, type: d.type, options: JSON.stringify(opts), position: pos, archived: 0, created_at: now() });
      await save(); return { ok: true, id: cid, key: 'cf_' + cid };
    }
    if (p === '/api/cols/update' && method === 'POST') {
      const d = jb(); const c = S.custom_cols.find(x => x.id === +d.id);
      if (c) {
        if ('name' in d) { if (!String(d.name).trim()) throw new ApiError('Введите название столбца'); c.name = String(d.name).trim(); }
        if ('options' in d) c.options = JSON.stringify((d.options || []).map(x => x.trim()).filter(Boolean));
        if ('archived' in d) c.archived = d.archived ? 1 : 0;
      }
      await save(); return { ok: true };
    }
    if (p === '/api/cf/set' && method === 'POST') {
      const d = jb(); const v = (d.value == null || d.value === '') ? null : String(d.value);
      let x = S.custom_vals.find(q => q.col_id === +d.col_id && q.row_key === String(d.row_key));
      if (!x) { x = { col_id: +d.col_id, row_key: String(d.row_key) }; S.custom_vals.push(x); }
      x.value = v; x.updated_at = now();
      await save(); return { ok: true };
    }
    if (p === '/api/sarafan') return S.sarafan_pay.filter(x => x.object_id === (f.object_id || '')).sort((a, b) => ((a.deleted_at ? 1 : 0) - (b.deleted_at ? 1 : 0)) || String(b.month).localeCompare(String(a.month)) || b.id - a.id).map(x => ({ ...x }));
    if ((p === '/api/sarafan/add' || p === '/api/sarafan/update') && method === 'POST') {
      const d = jb(); const amt = num(d.amount);
      if (!amt) throw new ApiError('Укажите сумму сарафана');
      const mon = (d.month || '').trim();
      if (!/^\d{4}-\d{2}$/.test(mon)) throw new ApiError('Укажите месяц выплаты');
      if (p.endsWith('add')) S.sarafan_pay.push({ id: ++S.seq.sar, object_id: d.object_id, amount: amt, month: mon, comment: (d.comment || '').trim(), created_at: now(), updated_at: now(), deleted_at: null });
      else { const x = S.sarafan_pay.find(q => q.id === +d.id); if (x) Object.assign(x, { amount: amt, month: mon, comment: (d.comment || '').trim(), updated_at: now() }); }
      await save(); return { ok: true };
    }
    if (p === '/api/sarafan/delete' && method === 'POST') { const x = S.sarafan_pay.find(q => q.id === +jb().id); if (x) x.deleted_at = now(); await save(); return { ok: true }; }
    if (p === '/api/sarafan/restore' && method === 'POST') { const x = S.sarafan_pay.find(q => q.id === +jb().id); if (x) x.deleted_at = null; await save(); return { ok: true }; }
    if (p === '/api/amo/import' && method === 'POST') {
      const name = decodeURIComponent((o.headers || {})['X-File-Name'] || 'amo.csv');
      const [rows, cols] = await parseAmo(name, await o.body.arrayBuffer());
      const present = new Set([...cols, 'raw']);
      for (const [k, iso] of [['date', 'measure_iso'], ['distribution_date', 'distribution_iso'], ['signing_date', 'signing_iso']]) if (present.has(k)) present.add(iso);
      amoUpsert(rows, present);
      S.amo_file = name; S.amo_manual = true;
      await save();
      return { ok: true, n: rows.length, cols, inactive: S.amo.filter(a => a.inactive === 1).length };
    }
    if (p === '/api/settings' && method === 'POST') {
      const d = jb();
      if (d.default_estimator && String(d.default_estimator).trim()) S.cfg.default_estimator = String(d.default_estimator).trim();
      await save(); return { ok: true, note: '' };
    }
    throw new ApiError('not found: ' + p);
  }

  // ---------- бэкап ----------
  function exportBackup() {
    return JSON.stringify({ format: 'zp-san-backup', version: 1, exported_at: now(), state: S }, null, 1);
  }
  async function importBackup(text) {
    const j = JSON.parse(text);
    const st = j && j.format === 'zp-san-backup' ? j.state : j;
    if (!st || !Array.isArray(st.sheets) || !Array.isArray(st.payments) || typeof st.objects !== 'object') throw new Error('Это не файл резервной копии ЗП-базы');
    const base = emptyState();
    S = { ...base, ...st, seq: { ...base.seq, ...(st.seq || {}) }, cfg: { ...base.cfg, ...(st.cfg || {}) } };
    for (const k of ['amo', 'custom_cols', 'custom_vals', 'sarafan_pay', 'review_ok', 'log']) if (!Array.isArray(S[k])) S[k] = [];
    if (!S.meta || typeof S.meta !== 'object') S.meta = {};
    await save();
  }

  // ---------- предзагруженные сделки (deals.enc.json) ----------
  const b64ToBytes = s => { const b = atob(s); const u = new Uint8Array(b.length); for (let i = 0; i < b.length; i++) u[i] = b.charCodeAt(i); return u; };
  function b64urlToBytes(s) { s = s.replace(/-/g, '+').replace(/_/g, '/'); while (s.length % 4) s += '='; return b64ToBytes(s); }
  async function decryptDeals(enc, keyStr) {
    const raw = b64urlToBytes(keyStr.trim());
    if (raw.length !== 32) throw new Error('Ключ должен быть 32 байта');
    const key = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['decrypt']);
    const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b64ToBytes(enc.iv) }, key, b64ToBytes(enc.ct));
    return JSON.parse(new TextDecoder().decode(pt));
  }
  async function applyPreload(payload, sig) {
    const rows = Array.isArray(payload) ? payload : (payload.deals || []);
    const sheets = (!Array.isArray(payload) && Array.isArray(payload.sheets)) ? payload.sheets : [];
    let changed = false;
    if (S.preload_sig !== sig && rows.length) {
      const present = new Set(['raw', ...Object.keys(rows[0] || {})]);
      amoUpsert(rows, present);
      if (!S.amo_manual) S.amo_file = (payload && payload.source) || 'выгрузка Амо (предзагружена)';
      changed = true;
    }
    // предзагруженные листки: добавляются один раз для данной версии deals.enc.json;
    // если пользователь потом убрал листок в корзину, при перезагрузке он не возвращается
    if (sheets.length && S.preload_sheets_sig !== sig) {
      for (const sh of sheets) {
        if (!sh || !sh.file_hash || !sh.parsed || !Array.isArray(sh.parsed.rows) || !sh.parsed.rows.length) continue;
        if (S.sheets.some(s => s.file_hash === sh.file_hash)) continue; // уже есть (в т.ч. в корзине) — не дублируем
        const parsed = JSON.parse(JSON.stringify(sh.parsed));
        parsed.warnings = Array.isArray(parsed.warnings) ? parsed.warnings : [];
        const codes = parsed.rows.map(r => ((r.estimator_name || '') + ' ' + (r.estimator_code || '')).trim()).filter(Boolean);
        if (codes.length && codes.some(t => !P.isOwnerEstimator(t, OWNER)) && codes.some(t => P.isOwnerEstimator(t, OWNER))) {
          const before = parsed.rows.length;
          parsed.rows = parsed.rows.filter(r => { const t = ((r.estimator_name || '') + ' ' + (r.estimator_code || '')).trim(); return !t || P.isOwnerEstimator(t, OWNER); });
          S.log.push(now() + ' «' + sh.file_name + '»: предзагрузка — оставлены только строки ' + OWNER.code + ', пропущено строк других сметчиков: ' + (before - parsed.rows.length));
        }
        skipVisitOnly(parsed, sh.file_name);
        if (!parsed.rows.length) continue;
        addSheet(sh.file_name, sh.file_hash, sh.month || curMonth(), parsed, 'предзагружен');
      }
      S.preload_sheets_sig = sig;
      changed = true;
    }
    if (S.preload_sig !== sig && (rows.length || sheets.length)) { S.preload_sig = sig; changed = true; }
    if (changed) await save();
    return rows.length;
  }

  async function init() { S = await loadState(); const base = emptyState(); S = { ...base, ...S, seq: { ...base.seq, ...(S.seq || {}) } }; return S; }

  root.ZPStore = { init, handle, ApiError, exportBackup, importBackup, exportCsv, templateCsv, decryptDeals, applyPreload, parseAmo, sha1hex, OWNER, VERSION,
    get state() { return S; }, set state(v) { S = v; }, save, emptyState, secondRate };
})(typeof globalThis !== 'undefined' ? globalThis : this);
