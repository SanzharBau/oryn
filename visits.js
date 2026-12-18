/* ============================================================================
   СТАТИСТИКА ПОСЕЩЕНИЙ (visits.js)
   ----------------------------------------------------------------------------
   Считает, сколько раз открыли страницу заведения, меню, банкеты и форму брони.
   Только счётчики «день + страница»: без имён, телефонов, cookie и отпечатков.
   Один гость за сеанс считается один раз на страницу. Если в браузере включено
   «Не отслеживать» или вошёл сотрудник кафе, посещение не считается.

   OrynVisits.track(venueId, page)   — записать посещение
   OrynVisits.stats(venueId, days)   — Promise со списком { day, page, n }
   Рабочий режим: счётчики в базе (supabase/site-stats.sql). Демо: в этом браузере,
   плюс придуманная история, чтобы экран отчёта не был пустым.
   ============================================================================ */
var OrynVisits = (function () {
  var PAGES = ['hall', 'menu', 'banquet', 'form'];   // hall = страница заведения
  function backend() {
    var c = typeof ORYN_BACKEND !== 'undefined' ? ORYN_BACKEND : null;
    return c && c.supabaseUrl && c.anonKey ? c : null;
  }
  function iso(d) { return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); }
  function key(id) { return 'oryn.visits.' + id; }
  function readLocal(id) { try { return JSON.parse(localStorage.getItem(key(id))) || {}; } catch (e) { return {}; } }

  function skip() {
    if (navigator.doNotTrack === '1' || window.doNotTrack === '1') return true;
    try { if (window.OrynStore && OrynStore.live && OrynStore.signedIn && OrynStore.signedIn()) return true; } catch (e) {}
    return false;
  }

  function track(venueId, page) {
    if (!venueId || PAGES.indexOf(page) === -1 || skip()) return;
    try {
      var mark = 'oryn.v.' + venueId + '.' + page;
      if (sessionStorage.getItem(mark)) return;
      sessionStorage.setItem(mark, '1');
    } catch (e) {}
    var c = backend();
    if (c) {
      try {
        fetch(c.supabaseUrl.replace(/\/+$/, '') + '/rest/v1/rpc/track_visit', {
          method: 'POST', keepalive: true,
          headers: { 'apikey': c.anonKey, 'Authorization': 'Bearer ' + c.anonKey, 'Content-Type': 'application/json' },
          body: JSON.stringify({ p_venue: venueId, p_page: page })
        }).catch(function () {});
      } catch (e) {}
      return;
    }
    var d = readLocal(venueId), day = iso(new Date());
    d[day] = d[day] || {}; d[day][page] = (d[day][page] || 0) + 1;
    try { localStorage.setItem(key(venueId), JSON.stringify(d)); } catch (e) {}
  }

  /* Придуманная история для демо: устойчивые числа, чтобы отчёт выглядел одинаково при перезагрузке */
  function demoRows(venueId, days) {
    var rows = [], seed = 0, i;
    for (i = 0; i < venueId.length; i++) seed = (seed * 31 + venueId.charCodeAt(i)) % 9973;
    for (i = 0; i < days; i++) {
      var d = new Date(); d.setDate(d.getDate() - i);
      var dow = d.getDay(), wk = (dow === 5 || dow === 6) ? 1.5 : (dow === 0 ? 1.2 : 0.9);
      var r = ((seed + i * 37) % 17) / 17;
      var hall = Math.round((6 + r * 5) * wk);
      rows.push({ day: iso(d), page: 'hall', n: hall });
      rows.push({ day: iso(d), page: 'menu', n: Math.round(hall * (0.55 + r * 0.1)) });
      rows.push({ day: iso(d), page: 'form', n: Math.round(hall * (0.3 + r * 0.06)) });
      if (i % 9 === 0) rows.push({ day: iso(d), page: 'banquet', n: 1 + Math.round(r * 2) });
    }
    return rows;
  }

  function stats(venueId, days) {
    var from = new Date(); from.setDate(from.getDate() - (days - 1));
    var f = iso(from);
    if (backend() && window.OrynStore && OrynStore.live) {
      return OrynStore.rpcUser('visit_stats', { p_venue: venueId, p_from: f }).then(function (rows) {
        return (rows || []).map(function (x) { return { day: String(x.day).slice(0, 10), page: x.page, n: Number(x.n) || 0 }; });
      });
    }
    var out = demoRows(venueId, days), local = readLocal(venueId);
    Object.keys(local).forEach(function (day) {
      if (day < f) return;
      Object.keys(local[day]).forEach(function (p) { out.push({ day: day, page: p, n: local[day][p] }); });
    });
    return Promise.resolve(out);
  }

  return { track: track, stats: stats, PAGES: PAGES };
})();
