/* ============================================================================
   BOOKINGS-STORE.JS — где живут брони
   ----------------------------------------------------------------------------
   Одно место, через которое сайт сохраняет и читает брони:
     • страница заведения — создаёт бронь и узнаёт, какие столы заняты;
     • экран хостес (hostess.html) — видит все брони дня и меняет статус.

   Два режима:
     • LIVE — в config.js заполнены supabaseUrl и anonKey. Брони уходят
       в базу Supabase, хостес входит по почте и паролю и видит их
       с любого устройства. Менеджеру приходит сообщение в Telegram
       (это делает сама база, см. supabase/schema.sql).
     • DEMO — config.js пустой. Брони хранятся в localStorage этого
       браузера. Удобно для показа: открыли сайт и экран хостес в двух
       вкладках — бронь с сайта сразу появляется у хостес.

   Статусы брони:
     new        — заявка с сайта, ещё не подтвердили
     confirmed  — администратор подтвердил
     seated     — гости пришли и сидят
     done       — ушли, стол свободен
     no_show    — не пришли
     cancelled  — отменили
   ============================================================================ */

var OrynStore = (function () {

  var cfg = (typeof ORYN_BACKEND !== 'undefined' && ORYN_BACKEND) || {};
  var LIVE = !!(cfg.supabaseUrl && cfg.anonKey);
  var BASE = LIVE ? cfg.supabaseUrl.replace(/\/+$/, '') : '';

  var DEMO_KEY = 'oryn.bookings.v1';
  var AUTH_KEY = 'oryn.auth.v1';

  /* Брони, которые занимают стол (остальные стол не держат) */
  var ACTIVE = ['new', 'confirmed', 'seated'];

  function uuid() {
    if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (c) {
      var r = Math.random() * 16 | 0;
      return (c === 'x' ? r : (r & 3 | 8)).toString(16);
    });
  }

  /* Сайт пишет camelCase, база — snake_case. Переводим в одном месте. */
  function toRow(b) {
    return {
      id: b.id, venue_id: b.venueId, table_id: b.tableId || null,
      date: b.date, time: b.time, guests: b.guests,
      name: b.name, phone: b.phone, note: b.note || null, event: b.event || null,
      source: b.source || 'site', status: b.status || 'new'
    };
  }
  function fromRow(r) {
    return {
      id: r.id, venueId: r.venue_id, tableId: r.table_id,
      date: r.date, time: String(r.time || '').slice(0, 5), guests: r.guests,
      name: r.name, phone: r.phone, note: r.note, event: r.event,
      source: r.source, status: r.status,
      createdAt: r.created_at, seatedAt: r.seated_at, updatedAt: r.updated_at
    };
  }


  /* ------------------------------------------------------------------------
     DEMO: localStorage
     ------------------------------------------------------------------------ */
  function demoAll() {
    try { return JSON.parse(localStorage.getItem(DEMO_KEY)) || []; } catch (e) { return []; }
  }
  function demoSave(list) {
    localStorage.setItem(DEMO_KEY, JSON.stringify(list));
  }


  /* ------------------------------------------------------------------------
     LIVE: Supabase REST (без библиотек, обычный fetch)
     ------------------------------------------------------------------------ */
  function auth() {
    try { return JSON.parse(localStorage.getItem(AUTH_KEY)); } catch (e) { return null; }
  }
  function setAuth(a) {
    if (a) localStorage.setItem(AUTH_KEY, JSON.stringify(a));
    else localStorage.removeItem(AUTH_KEY);
  }

  function headers(useUser, extra) {
    var a = useUser ? auth() : null;
    var h = {
      'apikey': cfg.anonKey,
      'Authorization': 'Bearer ' + (a && a.access_token ? a.access_token : cfg.anonKey),
      'Content-Type': 'application/json'
    };
    Object.keys(extra || {}).forEach(function (k) { h[k] = extra[k]; });
    return h;
  }

  function saveToken(data) {
    setAuth({
      access_token: data.access_token,
      refresh_token: data.refresh_token,
      expires_at: Date.now() + (data.expires_in || 3600) * 1000,
      email: data.user && data.user.email
    });
  }

  function refresh() {
    var a = auth();
    if (!a || !a.refresh_token) return Promise.reject(new Error('Нужно войти'));
    return fetch(BASE + '/auth/v1/token?grant_type=refresh_token', {
      method: 'POST', headers: headers(false),
      body: JSON.stringify({ refresh_token: a.refresh_token })
    }).then(function (res) {
      if (!res.ok) { setAuth(null); throw new Error('Сессия истекла, войдите снова'); }
      return res.json();
    }).then(saveToken);
  }

  /* Запрос от имени сотрудника: токен обновляем заранее, за минуту до конца */
  function userFetch(path, opts) {
    var a = auth();
    var ready = (a && a.expires_at - Date.now() < 60000) ? refresh() : Promise.resolve();
    return ready.then(function () {
      opts = opts || {};
      return fetch(BASE + path, {
        method: opts.method || 'GET',
        headers: headers(true, opts.headers),
        body: opts.body ? JSON.stringify(opts.body) : undefined
      });
    }).then(function (res) {
      if (res.status === 401) { setAuth(null); throw new Error('Нужно войти'); }
      if (!res.ok) return res.text().then(function (t) { throw new Error(t || ('Ошибка ' + res.status)); });
      return res.status === 204 ? null : res.json();
    });
  }


  /* ------------------------------------------------------------------------
     ОБЩИЙ ИНТЕРФЕЙС
     ------------------------------------------------------------------------ */

  /* Новая бронь. Возвращает Promise с бронью (у неё появляется id). */
  function create(b) {
    var booking = Object.assign({ status: 'new', source: 'site' }, b, { id: uuid() });
    booking.createdAt = new Date().toISOString();

    if (!LIVE) {
      var list = demoAll();
      list.push(booking);
      demoSave(list);
      return Promise.resolve(booking);
    }
    /* Гость не вошёл в систему: anon может только добавить строку, не читать.
       Поэтому return=minimal, а id мы сгенерировали сами. */
    var useUser = !!auth();   // хостес добавляет бронь по телефону — от своего имени
    var send = useUser
      ? userFetch('/rest/v1/bookings', { method: 'POST', headers: { Prefer: 'return=minimal' }, body: toRow(booking) })
      : fetch(BASE + '/rest/v1/bookings', {
          method: 'POST', headers: headers(false, { Prefer: 'return=minimal' }),
          body: JSON.stringify(toRow(booking))
        }).then(function (res) {
          if (!res.ok) return res.text().then(function (t) { throw new Error(t || ('Ошибка ' + res.status)); });
        });
    return send.then(function () { return booking; });
  }

  /* Какие столы заняты в эту дату — для карты гостя.
     Без имён и телефонов: только стол, время, статус. */
  function busy(venueId, date) {
    if (!LIVE) {
      return Promise.resolve(demoAll().filter(function (b) {
        return b.venueId === venueId && b.date === date && ACTIVE.indexOf(b.status) !== -1;
      }).map(function (b) {
        return { tableId: b.tableId, time: b.time, status: b.status, seatedAt: b.seatedAt };
      }));
    }
    return fetch(BASE + '/rest/v1/rpc/busy_slots', {
      method: 'POST', headers: headers(false),
      body: JSON.stringify({ p_venue: venueId, p_date: date })
    }).then(function (res) { return res.ok ? res.json() : []; })
      .then(function (rows) {
        return (rows || []).map(function (r) {
          return { tableId: r.table_id, time: String(r.time).slice(0, 5), status: r.status, seatedAt: r.seated_at };
        });
      })
      .catch(function () { return []; });   // нет связи — карта покажет всё свободным, бронь проверит администратор
  }

  /* Все брони дня — для хостес */
  function list(venueId, date) {
    if (!LIVE) {
      return Promise.resolve(demoAll().filter(function (b) {
        return b.venueId === venueId && b.date === date;
      }));
    }
    return userFetch('/rest/v1/bookings?venue_id=eq.' + encodeURIComponent(venueId) +
                     '&date=eq.' + date + '&order=time.asc')
      .then(function (rows) { return rows.map(fromRow); });
  }

  /* Поменять бронь: статус, стол, гостей… */
  function update(id, patch) {
    if (patch.status === 'seated' && !patch.seatedAt) patch.seatedAt = new Date().toISOString();
    if (!LIVE) {
      var all = demoAll();
      all.forEach(function (b) { if (b.id === id) Object.assign(b, patch); });
      demoSave(all);
      return Promise.resolve();
    }
    var row = {};
    if ('status'  in patch) row.status = patch.status;
    if ('tableId' in patch) row.table_id = patch.tableId;
    if ('guests'  in patch) row.guests = patch.guests;
    if ('note'    in patch) row.note = patch.note;
    if ('seatedAt' in patch) row.seated_at = patch.seatedAt;
    return userFetch('/rest/v1/bookings?id=eq.' + id, {
      method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: row
    });
  }

  /* Вход сотрудника (только LIVE) */
  function signIn(email, password) {
    return fetch(BASE + '/auth/v1/token?grant_type=password', {
      method: 'POST', headers: headers(false),
      body: JSON.stringify({ email: email, password: password })
    }).then(function (res) {
      if (!res.ok) throw new Error('Неверная почта или пароль');
      return res.json();
    }).then(saveToken);
  }
  function signOut() { setAuth(null); }
  function signedIn() { return !LIVE || !!auth(); }
  function userEmail() { var a = auth(); return a && a.email; }

  /* Подписка на изменения. DEMO: другая вкладка поменяла localStorage.
     LIVE: опрашиваем базу раз в 15 секунд — для планшета хостес достаточно. */
  function onChange(cb) {
    if (!LIVE) {
      window.addEventListener('storage', function (e) { if (e.key === DEMO_KEY) cb(); });
      return;
    }
    setInterval(function () { if (!document.hidden) cb(); }, 15000);
  }

  /* Демо-брони на сегодня, чтобы экран хостес на встрече не был пустым.
     Добавляются один раз на дату; имена выдуманные и помечены demo. */
  function seedDemo(venue, date) {
    if (LIVE) return;
    var all = demoAll();
    if (all.some(function (b) { return b.venueId === venue.id && b.date === date && b.demo; })) return;
    var tables = venue.hall.tables.filter(function (t) { return t.shape !== 'stool'; });
    var now = new Date(), nowMin = now.getHours() * 60 + now.getMinutes();
    function hhmm(m) { m = Math.max(0, Math.min(23 * 60 + 30, m)); return String(Math.floor(m / 60)).padStart(2, '0') + ':' + String(m % 60).padStart(2, '0'); }
    function slot(m) { return hhmm(Math.round(m / 30) * 30); }
    var people = [
      ['Айгерим', '+7 701 555 12 40', 2, -50, 'seated', 'Годовщина, свеча в десерт'],
      ['Данияр',  '+7 707 318 44 02', 4, -20, 'seated', ''],
      ['Мадина',  '+7 775 902 11 87', 3, -15, 'confirmed', ''],   // опаздывает
      ['Ерлан',   '+7 702 640 77 19', 6,  40, 'confirmed', 'Детский стул'],
      ['Алия',    '+7 747 220 35 66', 2,  70, 'new', ''],
      ['Тимур',   '+7 701 118 90 03', 4, 110, 'confirmed', 'Аллергия на орехи'],
      ['Жанна',   '+7 708 431 52 28', 5, 160, 'new', 'День рождения'],
      ['Арман',   '+7 776 007 61 45', 2, 200, 'confirmed', '']
    ];
    var used = [];
    people.forEach(function (p, i) {
      /* Каждой брони свой стол, подходящий по числу мест */
      var t = tables.filter(function (x) { return x.seats >= p[2] && used.indexOf(x.id) === -1; })[0];
      if (t) used.push(t.id);
      var time = p[4] === 'seated' ? hhmm(nowMin + p[3]) : slot(nowMin + p[3]);
      all.push({
        id: uuid(), venueId: venue.id, tableId: t ? t.id : null, date: date, time: time,
        guests: p[2], name: p[0], phone: p[1], note: p[5], source: i % 3 === 0 ? 'phone' : 'site',
        status: p[4], seatedAt: p[4] === 'seated' ? new Date(now.getTime() + p[3] * 60000).toISOString() : null,
        createdAt: now.toISOString(), demo: true
      });
    });
    demoSave(all);
  }

  return {
    live: LIVE, ACTIVE: ACTIVE,
    create: create, busy: busy, list: list, update: update,
    signIn: signIn, signOut: signOut, signedIn: signedIn, userEmail: userEmail,
    onChange: onChange, seedDemo: seedDemo
  };
})();
