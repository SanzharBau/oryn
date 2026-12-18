/* ============================================================================
   TABLE-STORE.JS — ЗАКАЗ СО СТОЛА ПО QR, ВЫЗОВ ОФИЦИАНТА, СЧЁТ,
                    ПОДАРОЧНЫЕ СЕРТИФИКАТЫ И КАРТА ГОСТЯ (ШТАМПЫ)
   ----------------------------------------------------------------------------
   Подсмотрено у конкурентов: Kaspi Рестораны и Яндекс Чек (QR на столе,
   оплата и чаевые), Starter и Saby Presto (вызов официанта, предзаказ к
   брони, сертификаты), Quandoo и TheFork (программа лояльности).

   Пока ДЕМО: всё хранится в браузере (localStorage). Экран официанта
   waiter.html видит заказы гостя, только если они открыты в одном браузере
   (в соседних вкладках — событие storage обновляет экран сразу).
   Для настоящих столов нужен сервер, как у броней (supabase/), это следующий шаг.

   Что лежит в хранилище заведения (ключ oryn.table.<id заведения>):
     orders — заказы со стола: { id, table, items:[{name,price,qty}], note,
              status: pre | new | cooking | served, ts, booking:{id,date,time} }
              pre — предзаказ к брони: на кухню уходит, когда гость пришёл.
     calls  — вызовы: { id, table, kind: waiter | bill, pay, tip, split, ts, done }
     closed — { стол: время закрытия } — всё, что раньше, в счёт не входит.
   Сертификаты — ключ oryn.gifts.<id>, штампы гостя — oryn.stamps (на телефоне гостя).
   ============================================================================ */

var TableService = (function () {

  var listeners = [];

  function read(key, fallback) {
    try { var v = localStorage.getItem(key); return v ? JSON.parse(v) : fallback; } catch (e) { return fallback; }
  }
  function write(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); } catch (e) { /* приватный режим */ }
    listeners.forEach(function (fn) { fn(); });
  }
  function storeKey(venueId) { return 'oryn.table.' + venueId; }
  function load(venueId) {
    var s = read(storeKey(venueId), null) || {};
    return { orders: s.orders || [], calls: s.calls || [], closed: s.closed || {} };
  }
  function save(venueId, s) { write(storeKey(venueId), s); }

  /* Случайный id: номер нельзя угадать перебором (как у предзаказов) */
  function rid(len, alphabet) {
    alphabet = alphabet || 'abcdefghijkmnpqrstuvwxyz23456789';
    var out = '', buf = new Uint32Array(len);
    (window.crypto || window.msCrypto).getRandomValues(buf);
    for (var i = 0; i < len; i++) out += alphabet[buf[i] % alphabet.length];
    return out;
  }

  function priceNum(p) { return typeof p === 'number' ? p : (Number(String(p).replace(/[^\d]/g, '')) || 0); }
  function money(n) { return String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ' ') + ' ₸'; }
  function clock(ts) { var d = new Date(ts); return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0'); }
  function sumItems(items) { return items.reduce(function (s, i) { return s + priceNum(i.price) * i.qty; }, 0); }

  /* ---------------- Заказы ---------------- */
  function addOrder(venueId, table, items, note, booking) {
    var s = load(venueId);
    var o = { id: rid(8), table: String(table), items: items.map(function (i) { return { name: i.name, price: priceNum(i.price), qty: i.qty }; }),
              note: note || '', status: booking ? 'pre' : 'new', ts: Date.now() };
    if (booking) o.booking = { id: booking.id || '', date: booking.date || '', time: booking.time || '' };
    s.orders.push(o);
    save(venueId, s);
    if (booking && booking.id) ledgerAdd(venueId, { kind: 'dishes', bookingId: booking.id, amount: sumItems(o.items), ref: o.id,
      text: 'Блюда к брони: ' + o.items.map(function (i) { return i.name + ' × ' + i.qty; }).join(', ') });
    return o;
  }
  function setOrder(venueId, id, status) {
    var s = load(venueId);
    s.orders.forEach(function (o) { if (o.id === id) { o.status = status; o['at_' + status] = Date.now(); if (status === 'new') o.ts = Date.now(); } });
    save(venueId, s);
  }

  /* Счёт стола: заказы после последнего закрытия, без предзаказов (они ещё не на столе) */
  function bill(venueId, table) {
    var s = load(venueId), since = s.closed[String(table)] || 0;
    var orders = s.orders.filter(function (o) { return o.table === String(table) && o.ts > since && o.status !== 'pre'; });
    var lines = {};
    orders.forEach(function (o) {
      o.items.forEach(function (i) {
        var k = i.name;
        if (!lines[k]) lines[k] = { name: i.name, price: i.price, qty: 0 };
        lines[k].qty += i.qty;
      });
    });
    var items = Object.keys(lines).map(function (k) { return lines[k]; });
    return { orders: orders, items: items, total: sumItems(items), closedAt: since };
  }
  function openTables(venueId) {
    var s = load(venueId), set = {};
    s.orders.forEach(function (o) { if (o.status !== 'pre' && o.ts > (s.closed[o.table] || 0)) set[o.table] = true; });
    return Object.keys(set).map(function (t) { return { table: t, bill: bill(venueId, t) }; });
  }
  function closeTable(venueId, table) {
    var s = load(venueId);
    s.closed[String(table)] = Date.now();
    s.calls.forEach(function (c) { if (c.table === String(table)) c.done = true; });
    save(venueId, s);
  }

  /* ---------------- Вызовы ---------------- */
  function addCall(venueId, table, kind, extra) {
    var s = load(venueId);
    /* Один открытый вызов одного вида на стол: повторное нажатие его обновляет */
    /* «Каждый за своё»: у каждого гостя свой счёт, поэтому не склеиваем (multi) */
    var open = extra && extra.multi ? null
      : s.calls.filter(function (c) { return c.table === String(table) && c.kind === kind && !c.done && !c.multi; })[0];
    var c = open || { id: rid(8), table: String(table), kind: kind, ts: Date.now(), done: false };
    Object.assign(c, extra || {});
    c.ts = open ? open.ts : c.ts;
    if (!open) s.calls.push(c);
    save(venueId, s);
    return c;
  }
  function setCall(venueId, id, patch) {
    var s = load(venueId);
    s.calls.forEach(function (c) { if (c.id === id) Object.assign(c, patch); });
    save(venueId, s);
  }
  function tableCalls(venueId, table) {
    var s = load(venueId), since = s.closed[String(table)] || 0;
    return s.calls.filter(function (c) { return c.table === String(table) && c.ts > since; });
  }

  /* ---------------- Подарочные сертификаты ---------------- */
  function giftKey(venueId) { return 'oryn.gifts.' + venueId; }
  function giftCode() { return 'OR-' + rid(4, 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789') + '-' + rid(4, 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'); }
  function normCode(code) { return String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '').replace(/^OR?(?=[A-Z0-9]{8}$)/, '').replace(/^(.{4})(.{4})$/, 'OR-$1-$2'); }
  function createGift(venueId, g) {
    var all = read(giftKey(venueId), []);
    var months = g.validMonths || 6, until = new Date();
    until.setMonth(until.getMonth() + months);
    var gift = { code: giftCode(), amount: g.amount, balance: g.amount, design: g.design || 'classic',
                 to: g.to || '', from: g.from || '', message: g.message || '', buyerPhone: g.buyerPhone || '',
                 status: 'unpaid', createdAt: Date.now(), validUntil: until.toISOString().slice(0, 10), history: [] };
    all.push(gift);
    write(giftKey(venueId), all);
    if (gift.buyerPhone) ledgerAdd(venueId, { kind: 'gift', phone: gift.buyerPhone, amount: gift.amount, ref: gift.code, text: 'Сертификат ' + gift.code });
    return gift;
  }
  function getGift(venueId, code) {
    var c = normCode(code);
    return read(giftKey(venueId), []).filter(function (g) { return g.code === c; })[0] || null;
  }
  function updateGift(venueId, code, fn) {
    var all = read(giftKey(venueId), []), c = normCode(code), hit = null;
    all.forEach(function (g) { if (g.code === c) { fn(g); hit = g; } });
    write(giftKey(venueId), all);
    return hit;
  }
  function giftPaid(venueId, code) { return updateGift(venueId, code, function (g) { g.status = 'active'; g.paidAt = Date.now(); }); }
  /* Списать сумму: остаток переносится на следующий визит. Ответ: 'ok' | 'not_found' | 'unpaid' | 'expired' | 'no_balance' */
  function redeemGift(venueId, code, amount) {
    var g = getGift(venueId, code);
    if (!g) return 'not_found';
    if (g.status === 'unpaid') return 'unpaid';
    if (g.validUntil < new Date().toISOString().slice(0, 10)) return 'expired';
    amount = Math.min(Math.max(0, Math.round(amount)), g.balance);
    if (!amount) return 'no_balance';
    updateGift(venueId, code, function (x) {
      x.balance -= amount;
      x.history.push({ at: Date.now(), amount: amount });
      if (!x.balance) x.status = 'used';
    });
    return 'ok';
  }
  function gifts(venueId) { return read(giftKey(venueId), []); }

  /* ---------------- Карта гостя: штампы ----------------
     Хранится на телефоне гостя. Штамп ставится, когда официант закрыл стол
     (гость видит это на странице стола). Каждый N-й визит — подарок. */
  function stamps(venueId) {
    var all = read('oryn.stamps', {});
    return all[venueId] || { count: 0, visits: [], rewards: 0 };
  }
  function addStamp(venueId, visitKey, every) {
    var all = read('oryn.stamps', {}), s = all[venueId] || { count: 0, visits: [], rewards: 0 };
    if (s.visits.indexOf(visitKey) !== -1) return { stamp: s, added: false, reward: false };
    s.visits.push(visitKey);
    s.count += 1;
    var reward = !!every && s.count % every === 0;
    if (reward) s.rewards += 1;
    all[venueId] = s;
    write('oryn.stamps', all);
    return { stamp: s, added: true, reward: reward };
  }
  function useReward(venueId) {
    var all = read('oryn.stamps', {}), s = all[venueId];
    if (!s || !s.rewards) return false;
    s.rewards -= 1; s.used = (s.used || 0) + 1;
    write('oryn.stamps', all);
    return true;
  }

  /* ---------------- Журнал гостя (для единой карточки гостя) ----------------
     Заказы навынос живут в хранилище сутки, поэтому в журнал пишем короткую
     запись при оформлении: кто (телефон), что, на какую сумму. Карточка гостя
     на экране хостес собирает из журнала всё, что гость делал у заведения. */
  function ledgerKey(venueId) { return 'oryn.ledger.' + venueId; }
  function ledgerAdd(venueId, e) {
    var all = read(ledgerKey(venueId), []);
    if (e.ref && all.some(function (x) { return x.ref === e.ref && x.kind === e.kind; })) return;
    all.push(Object.assign({ ts: Date.now() }, e));
    write(ledgerKey(venueId), all.slice(-500));
  }
  function ledger(venueId) { return read(ledgerKey(venueId), []); }

  /* Обновление экранов: своя вкладка — сразу, соседние — через storage */
  function onChange(fn) { listeners.push(fn); }
  window.addEventListener('storage', function (e) {
    if (!e.key || /^oryn\.(table|gifts|stamps)/.test(e.key)) listeners.forEach(function (fn) { fn(); });
  });

  return {
    load: load, addOrder: addOrder, setOrder: setOrder, bill: bill, openTables: openTables, closeTable: closeTable,
    addCall: addCall, setCall: setCall, tableCalls: tableCalls,
    createGift: createGift, getGift: getGift, giftPaid: giftPaid, redeemGift: redeemGift, gifts: gifts, normCode: normCode,
    stamps: stamps, addStamp: addStamp, useReward: useReward, ledgerAdd: ledgerAdd, ledger: ledger,
    onChange: onChange, money: money, priceNum: priceNum, clock: clock, sumItems: sumItems
  };
})();
