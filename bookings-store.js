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

   Депозит (depositStatus): none — не нужен, required — ждём оплату,
   invoiced — счёт в Kaspi выставлен, paid — оплачен, refunded — вернули.
   kind: 'table' — обычная бронь, 'banquet' — банкет (детали в banquet).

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
  var FEEDBACK_KEY = 'oryn.feedback.v1';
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
      source: b.source || 'site', status: b.status || 'new',
      kind: b.kind || 'table', deposit: b.deposit || 0,
      deposit_status: b.depositStatus || 'none', deposit_due: b.depositDue || null,
      banquet: b.banquet || null
    };
  }
  function fromRow(r) {
    return {
      id: r.id, venueId: r.venue_id, tableId: r.table_id,
      date: r.date, time: String(r.time || '').slice(0, 5), guests: r.guests,
      name: r.name, phone: r.phone, note: r.note, event: r.event,
      source: r.source, status: r.status,
      createdAt: r.created_at, seatedAt: r.seated_at, updatedAt: r.updated_at,
      remindedAt: r.reminded_at, reviewAskedAt: r.review_asked_at,
      guestReply: r.guest_reply, guestReplyAt: r.guest_reply_at,
      kind: r.kind || 'table', deposit: r.deposit || 0, depositStatus: r.deposit_status || 'none',
      depositDue: r.deposit_due, depositPaidAt: r.deposit_paid_at, banquet: r.banquet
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
    if ('remindedAt' in patch) row.reminded_at = patch.remindedAt;
    if ('reviewAskedAt' in patch) row.review_asked_at = patch.reviewAskedAt;
    if ('depositStatus' in patch) row.deposit_status = patch.depositStatus;
    if ('depositPaidAt' in patch) row.deposit_paid_at = patch.depositPaidAt;
    if ('deposit' in patch) row.deposit = patch.deposit;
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
      window.addEventListener('storage', function (e) { if (e.key === DEMO_KEY || e.key === FEEDBACK_KEY) cb(); });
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
      ['Арман',   '+7 776 007 61 45', 2, 200, 'confirmed', ''],
      ['Гульнара','+7 701 733 20 14', 2, -240, 'done', ''],
      ['Руслан',  '+7 705 288 61 90', 4, -200, 'done', '']
    ];
    /* Пример того, как выглядят напоминания и оценки */
    var replies = { 'Ерлан': 'confirmed' }, reminded = { 'Ерлан': -90, 'Тимур': -30 };
    var scores = { 'Гульнара': [5, ''], 'Руслан': [2, 'Горячее ждали 40 минут, официант не подходил'] };
    var fb = feedbackDemoAll();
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
        createdAt: now.toISOString(), demo: true,
        guestReply: replies[p[0]] || null,
        remindedAt: reminded[p[0]] ? new Date(now.getTime() + reminded[p[0]] * 60000).toISOString() : null
      });
      if (p[4] === 'done') all[all.length - 1].time = hhmm(nowMin + p[3]);
      if (scores[p[0]]) fb.push({ id: uuid(), bookingId: all[all.length - 1].id, venueId: venue.id,
        score: scores[p[0]][0], text: scores[p[0]][1], createdAt: now.toISOString(), demo: true });
    });
    /* Депозит у большой компании и банкет — чтобы было видно, как это выглядит */
    all.forEach(function (b) {
      if (b.demo && b.date === date && b.name === 'Ерлан') { b.deposit = 30000; b.depositStatus = 'paid'; b.depositPaidAt = now.toISOString(); }
      if (b.demo && b.date === date && b.name === 'Жанна') {
        b.deposit = 25000; b.depositStatus = 'required';
        b.depositDue = new Date(now.getTime() + 35 * 60000).toISOString();
      }
    });
    all.push({
      id: uuid(), venueId: venue.id, tableId: null, date: date, time: slot(nowMin + 180), guests: 24,
      name: 'Асель', phone: '+7 701 404 88 12', note: 'Нужен проектор для презентации', source: 'site',
      status: 'confirmed', kind: 'banquet', event: 'Банкет: Корпоратив',
      deposit: 130000, depositStatus: 'invoiced', createdAt: now.toISOString(), demo: true,
      banquet: { format: 'Корпоратив', company: 'Астана Логистик (демо)', hall: 'Диванная зона',
                 packageName: 'Банкет', pricePerGuest: 18000, extras: ['Торт на заказ'], total: 457000, prepay: 137000 }
    });
    demoSave(all);
    localStorage.setItem(FEEDBACK_KEY, JSON.stringify(fb));
  }

  /* ------------------------------------------------------------------------
     ГОСТЬ ПО ССЫЛКЕ (booking.html, review.html)
     ------------------------------------------------------------------------
     Гость не входит в систему. Ссылка содержит id брони — длинный случайный
     uuid, угадать его нельзя. По нему гость видит только свою бронь
     и может ответить «Приду» / «Отменить» и оставить оценку.
     ------------------------------------------------------------------------ */
  function rpc(name, args) {
    return fetch(BASE + '/rest/v1/rpc/' + name, {
      method: 'POST', headers: headers(false), body: JSON.stringify(args)
    }).then(function (res) {
      if (!res.ok) return res.text().then(function (t) { throw new Error(t || ('Ошибка ' + res.status)); });
      return res.status === 204 ? null : res.json();
    });
  }

  /* Бронь для гостя: без телефона и пожеланий */
  function guestGet(id) {
    if (!LIVE) {
      var b = demoAll().filter(function (x) { return x.id === id; })[0];
      return Promise.resolve(b ? {
        id: b.id, venueId: b.venueId, tableId: b.tableId, date: b.date, time: b.time,
        guests: b.guests, name: b.name, status: b.status, guestReply: b.guestReply,
        kind: b.kind || 'table', deposit: b.deposit || 0, depositStatus: b.depositStatus || 'none',
        depositDue: b.depositDue, banquet: b.banquet
      } : null);
    }
    return rpc('guest_booking', { p_id: id }).then(function (rows) {
      var r = rows && rows[0];
      return r ? fromRow(r) : null;
    });
  }

  /* Ответ гостя на напоминание: 'confirm' или 'cancel' */
  function guestRespond(id, answer) {
    if (!LIVE) {
      var all = demoAll();
      all.forEach(function (b) {
        if (b.id !== id || ['new', 'confirmed'].indexOf(b.status) === -1) return;
        b.guestReply = answer === 'cancel' ? 'cancelled' : 'confirmed';
        b.guestReplyAt = new Date().toISOString();
        b.status = answer === 'cancel' ? 'cancelled' : 'confirmed';
      });
      demoSave(all);
      return Promise.resolve();
    }
    return rpc('guest_respond', { p_id: id, p_answer: answer });
  }

  /* Оценка после визита */
  function feedbackDemoAll() {
    try { return JSON.parse(localStorage.getItem(FEEDBACK_KEY)) || []; } catch (e) { return []; }
  }
  function sendFeedback(f) {
    var item = { id: uuid(), bookingId: f.bookingId, venueId: f.venueId, score: f.score,
                 text: f.text || '', createdAt: new Date().toISOString() };
    if (!LIVE) {
      var all = feedbackDemoAll().filter(function (x) { return x.bookingId !== f.bookingId; });
      all.push(item);
      localStorage.setItem(FEEDBACK_KEY, JSON.stringify(all));
      return Promise.resolve(item);
    }
    return rpc('guest_feedback', { p_booking: f.bookingId, p_score: f.score, p_text: f.text || null })
      .then(function () { return item; });
  }

  /* Оценки за день — для хостес и кабинета */
  function feedbackFor(venueId, bookingIds) {
    if (!LIVE) {
      return Promise.resolve(feedbackDemoAll().filter(function (x) {
        return x.venueId === venueId && (!bookingIds || bookingIds.indexOf(x.bookingId) !== -1);
      }));
    }
    var q = '/rest/v1/feedback?venue_id=eq.' + encodeURIComponent(venueId);
    if (bookingIds) q += '&booking_id=in.(' + bookingIds.join(',') + ')';
    return userFetch(q).then(function (rows) {
      return rows.map(function (r) {
        return { id: r.id, bookingId: r.booking_id, venueId: r.venue_id, score: r.score, text: r.text, createdAt: r.created_at };
      });
    });
  }

  return {
    live: LIVE, ACTIVE: ACTIVE,
    create: create, busy: busy, list: list, update: update,
    signIn: signIn, signOut: signOut, signedIn: signedIn, userEmail: userEmail,
    onChange: onChange, seedDemo: seedDemo,
    guestGet: guestGet, guestRespond: guestRespond, sendFeedback: sendFeedback, feedbackFor: feedbackFor
  };
})();
