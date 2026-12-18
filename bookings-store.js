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
     waitlist   — лист ожидания: свободного стола не было, ждёт звонка
     new        — заявка с сайта, ещё не подтвердили
     confirmed  — администратор подтвердил
     seated     — гости пришли и сидят
     done       — ушли, стол свободен
     no_show    — не пришли
     cancelled  — отменили
   ============================================================================ */

var OrynStore = (function () {

  var cfg = (typeof ORYN_BACKEND !== 'undefined' && ORYN_BACKEND) || {};
  /* Демо-режим при заполненном config.js. Без него после подключения базы
     экраны хостес/кафе/гостей сразу просят вход, и показать продукт на
     встрече нечем. Демо включается, если:
       • в адресе ?demo=1 (запоминается до закрытия вкладки, ?demo=0 — выйти);
       • открыто заведение из cfg.demoVenues (по умолчанию список пуст, чтобы
         circus/doner можно было проверять с настоящей базой по docs/backend-setup.md).
     В демо всё хранится в localStorage этого браузера, в базу ничего не уходит. */
  var DEMO_VENUES = cfg.demoVenues || [];
  var FORCE_DEMO = (function () {
    try {
      var q = new URLSearchParams(location.search);
      if (q.get('demo') === '0') sessionStorage.removeItem('oryn.demo');
      if (q.get('demo') === '1') sessionStorage.setItem('oryn.demo', '1');
      if (sessionStorage.getItem('oryn.demo') === '1') return true;
      return !!(q.get('id') && DEMO_VENUES.indexOf(q.get('id')) >= 0);
    } catch (e) { return false; }
  })();
  var LIVE = !!(cfg.supabaseUrl && cfg.anonKey) && !FORCE_DEMO;

  /* На экранах входа — ссылка «Показать демо без входа». */
  if (cfg.supabaseUrl && cfg.anonKey && !FORCE_DEMO && typeof document !== 'undefined') {
    document.addEventListener('DOMContentLoaded', function () {
      var btns = document.querySelectorAll('[id$="LoginBtn"]');
      Array.prototype.forEach.call(btns, function (b) {
        var a = document.createElement('a');
        var q = new URLSearchParams(location.search); q.set('demo', '1');
        a.href = location.pathname + '?' + q.toString();
        a.textContent = 'Показать демо без входа';
        a.style.cssText = 'display:block;margin-top:10px;font-size:14px;text-align:center';
        b.insertAdjacentElement('afterend', a);
      });
    });
  }
  var BASE = LIVE ? cfg.supabaseUrl.replace(/\/+$/, '') : '';

  var DEMO_KEY = 'oryn.bookings.v1';
  var FEEDBACK_KEY = 'oryn.feedback.v1';
  var GUESTS_KEY = 'oryn.guests.v1';
  var AUTH_KEY = 'oryn.auth.v1';
  var AUDIT_KEY = 'oryn.audit.v1';
  var SEEN_KEY = 'oryn.auth.seen';
  /* Через сколько часов без действий сотрудника просим войти заново */
  var IDLE_HOURS = Number(cfg.idleHours) || 12;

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
      banquet: b.banquet || null, birthday: b.birthday || null,
      channel: cleanChannel(b.channel), offer: b.offer ? String(b.offer).slice(0, 120) : null,
      consent_at: b.consentAt || null
    };
  }

  /* Источник брони: только латиница, цифры, - и _ (то же правило в базе) */
  function cleanChannel(c) {
    c = String(c || '').toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 24);
    return c || null;
  }

  /* Детали банкета приходят из формы на сайте — значит, их мог прислать кто
     угодно. Берём только известные поля и приводим к ожидаемому типу, чтобы
     «кривая» заявка не сломала экран хостес. */
  function cleanBanquet(x) {
    if (!x || typeof x !== 'object' || Array.isArray(x)) return null;
    function str(v) { return v == null ? '' : String(v).slice(0, 120); }
    function num(v) { v = Number(v); return isFinite(v) && v >= 0 ? Math.round(v) : 0; }
    return {
      format: str(x.format), company: str(x.company), hall: str(x.hall), packageName: str(x.packageName),
      pricePerGuest: num(x.pricePerGuest), total: num(x.total), prepay: num(x.prepay),
      extras: Array.isArray(x.extras) ? x.extras.slice(0, 12).map(str) : []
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
      depositDue: r.deposit_due, depositPaidAt: r.deposit_paid_at, banquet: cleanBanquet(r.banquet),
      birthday: r.birthday, channel: r.channel || null, offer: r.offer || null, consentAt: r.consent_at
    };
  }


  /* ------------------------------------------------------------------------
     DEMO: localStorage
     ------------------------------------------------------------------------ */
  function demoAll() {
    try {
      var list = JSON.parse(localStorage.getItem(DEMO_KEY)) || [];
      list.forEach(function (b) { if (b.banquet) b.banquet = cleanBanquet(b.banquet); });
      return list;
    } catch (e) { return []; }
  }

  /* Журнал действий в демо-режиме: последние 300 записей в этом браузере */
  function demoAudit(venueId, action, bookingId, details) {
    try {
      var log = JSON.parse(localStorage.getItem(AUDIT_KEY)) || [];
      log.unshift({ at: new Date().toISOString(), venueId: venueId, actorEmail: 'демо-сотрудник',
                    action: action, bookingId: bookingId || null, details: details || null });
      localStorage.setItem(AUDIT_KEY, JSON.stringify(log.slice(0, 300)));
    } catch (e) {}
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
    if (a) { localStorage.setItem(AUTH_KEY, JSON.stringify(a)); localStorage.setItem(SEEN_KEY, String(Date.now())); }
    else { localStorage.removeItem(AUTH_KEY); localStorage.removeItem(SEEN_KEY); roleCache = {}; }
  }

  /* Планшет забыли открытым: если сотрудник IDLE_HOURS часов ничего не нажимал,
     сессия закрывается и экран снова просит пароль. */
  function idleExpired() {
    var seen = Number(localStorage.getItem(SEEN_KEY)) || 0;
    return !!seen && Date.now() - seen > IDLE_HOURS * 3600000;
  }
  var lastTouch = 0;
  function touch() {
    if (!LIVE || Date.now() - lastTouch < 60000 || !localStorage.getItem(AUTH_KEY)) return;
    lastTouch = Date.now();
    localStorage.setItem(SEEN_KEY, String(lastTouch));
  }
  if (LIVE && typeof document !== 'undefined') {
    ['pointerdown', 'keydown'].forEach(function (ev) { document.addEventListener(ev, touch, true); });
  }
  var roleCache = {};

  function headers(useUser, extra) {
    var a = useUser ? auth() : null;
    var h = {
      'apikey': cfg.anonKey,
      'Content-Type': 'application/json'
    };
    // Новые ключи sb_publishable_… не JWT: их нельзя класть в Authorization.
    // Старый anon-ключ (eyJ…) кладём как раньше.
    if (a && a.access_token) h['Authorization'] = 'Bearer ' + a.access_token;
    else if (cfg.anonKey.indexOf('sb_') !== 0) h['Authorization'] = 'Bearer ' + cfg.anonKey;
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
    if (a && idleExpired()) { signOut(); return Promise.reject(new Error('Нужно войти')); }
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
     ПРОВЕРКА «НЕ РОБОТ» (Cloudflare Turnstile)
     Включается, когда в config.js заполнен turnstileSiteKey, а в базе —
     секретный ключ (supabase/hardening.sql). Обычный гость ничего не видит:
     окошко появляется, только если Cloudflare засомневался.
     ------------------------------------------------------------------------ */
  var HUMAN_KEY = cfg.turnstileSiteKey || '';
  var human = { ready: null, widget: null, token: null, waiters: [] };
  function humanFlush(t) {
    var w = human.waiters; human.waiters = [];
    w.forEach(function (fn) { fn(t); });
  }
  function humanLoad() {
    if (human.ready) return human.ready;
    human.ready = new Promise(function (resolve, reject) {
      window.__orynHumanLoaded = resolve;
      var s = document.createElement('script');
      s.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?onload=__orynHumanLoaded&render=explicit';
      s.async = true;
      s.onerror = function () { human.ready = null; reject(new Error('oryn_not_human')); };
      document.head.appendChild(s);
    }).then(function () {
      var box = document.createElement('div');
      box.className = 'oryn-human';
      box.style.cssText = 'position:fixed;left:50%;bottom:16px;transform:translateX(-50%);z-index:9999';
      document.body.appendChild(box);
      human.widget = window.turnstile.render(box, {
        sitekey: HUMAN_KEY, appearance: 'interaction-only', 'refresh-expired': 'auto',
        callback: function (t) { human.token = t; if (human.waiters.length) humanFlush(t); },
        'error-callback': function () { humanFlush(null); }
      });
    });
    return human.ready;
  }
  /* Одноразовый токен для одной заявки. Без ключа — null (проверка выключена). */
  function humanToken() {
    if (!HUMAN_KEY || !LIVE) return Promise.resolve(null);
    return humanLoad().then(function () {
      return new Promise(function (resolve) {
        function take(t) {
          human.token = null;
          try { window.turnstile.reset(human.widget); } catch (e) {}   // следующий токен — для следующей заявки
          resolve(t);
        }
        if (human.token) return take(human.token);
        human.waiters.push(take);
        setTimeout(function () { resolve(null); }, 60000);
      });
    }).catch(function () { return null; });
  }
  /* Гость открыл страницу — готовим токен заранее, чтобы кнопка не ждала */
  if (HUMAN_KEY && LIVE && typeof document !== 'undefined') {
    var startHuman = function () { if (!auth()) humanLoad().catch(function () {}); };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', startHuman); else startHuman();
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
      if (booking.source === 'site' && booking.status === 'new' && booking.kind !== 'banquet') {   // банкет согласует менеджер
        var pc = paceDemoAll()[booking.venueId] || {};
        var stp = pc.step === 30 ? 30 : 15;
        var same = list.filter(function (x) { return x.venueId === booking.venueId && x.date === booking.date; });
        if (!paceFits({ max: Number(pc.max) || 0, step: stp, used: paceUsed(same, stp) }, booking.time, booking.guests)) {
          var full = new Error('oryn_pace_full'); full.code = 'pace_full';
          return Promise.reject(full);
        }
      }
      list.push(booking);
      demoSave(list);
      demoAudit(booking.venueId, 'booking.create', booking.id,
        { status: booking.status, source: booking.source, date: booking.date, time: booking.time,
          table: booking.tableId || null, guests: booking.guests, actor: booking.source === 'site' ? 'guest' : 'staff' });
      if (booking.birthday && booking.phone) {   // день рождения из формы — в карточку гостя
        var prof = profilesDemo(), key = booking.venueId + ':' + phoneKey(booking.phone);
        prof[key] = Object.assign({ name: booking.name }, prof[key], { birthday: booking.birthday });
        localStorage.setItem(GUESTS_KEY, JSON.stringify(prof));
      }
      return Promise.resolve(booking);
    }
    /* Гость не вошёл в систему: anon может только добавить строку, не читать.
       Поэтому return=minimal, а id мы сгенерировали сами. */
    var useUser = !!auth();   // хостес добавляет бронь по телефону — от своего имени
    var send = useUser
      ? userFetch('/rest/v1/bookings', { method: 'POST', headers: { Prefer: 'return=minimal' }, body: toRow(booking) })
      : humanToken().then(function (token) {
          var row = toRow(booking);
          if (token) row.human_token = token;   // база проверит его у Cloudflare и сотрёт
          return fetch(BASE + '/rest/v1/bookings', {
            method: 'POST', headers: headers(false, { Prefer: 'return=minimal' }),
            body: JSON.stringify(row)
          });
        }).then(function (res) {
          if (!res.ok) return res.text().then(function (t) { throw guardError(t, res.status); });
        });
    return send.then(function () { return booking; });
  }

  /* База отказала в заявке — превращаем ответ в понятный код причины:
     limit_phone, limit_venue, table_taken, no_consent (см. schema.sql, раздел 9), pace_full (booking-pacing.sql),
     venue_closed, not_human (см. hardening.sql) */
  function guardError(text, status) {
    var m = /oryn_(limit_phone|limit_venue|table_taken|no_consent|venue_closed|not_human|pace_full)/.exec(String(text || ''));
    var err = new Error(text || ('Ошибка ' + status));
    if (m) err.code = m[1];
    return err;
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
      all.forEach(function (b) {
        if (b.id !== id) return;
        var d = {};
        if ('status' in patch && patch.status !== b.status) d.status = [b.status, patch.status];
        if ('tableId' in patch && patch.tableId !== b.tableId) d.table = [b.tableId || null, patch.tableId || null];
        if ('depositStatus' in patch && patch.depositStatus !== b.depositStatus) d.deposit = [b.depositStatus || 'none', patch.depositStatus];
        if ('deposit' in patch && patch.deposit !== b.deposit) d.deposit_sum = [b.deposit || 0, patch.deposit];
        if (Object.keys(d).length) demoAudit(b.venueId, 'booking.update', b.id, d);
        Object.assign(b, patch);
      });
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
  /* Выход: сначала просим сервер отозвать сессию (чтобы украденный токен
     обновления перестал работать), потом забываем её в браузере. */
  function signOut() {
    var a = auth();
    if (LIVE && a && a.access_token) {
      try {
        fetch(BASE + '/auth/v1/logout', { method: 'POST', headers: headers(true) }).catch(function () {});
      } catch (e) {}
    }
    setAuth(null);
  }
  function signedIn() {
    if (!LIVE) return true;
    if (auth() && idleExpired()) signOut();
    return !!auth();
  }
  function userEmail() { var a = auth(); return a && a.email; }

  /* Подписка на изменения. DEMO: другая вкладка поменяла localStorage.
     LIVE: опрашиваем базу раз в 15 секунд — для планшета хостес достаточно. */
  function onChange(cb) {
    if (!LIVE) {
      window.addEventListener('storage', function (e) { if (e.key === DEMO_KEY || e.key === FEEDBACK_KEY || e.key === GUESTS_KEY) cb(); });
      return;
    }
    setInterval(function () { if (!document.hidden) cb(); }, 15000);
  }

  /* Демо-брони на сегодня, чтобы экран хостес на встрече не был пустым.
     Добавляются один раз на дату; имена выдуманные и помечены demo. */
  function seedDemo(venue, date) {
    if (LIVE || !venue.hall) return;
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
        channel: i % 3 === 0 ? null : ['instagram', '2gis', 'qr-table', 'direct'][i % 4],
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
        if (b.id !== id || ['new', 'confirmed', 'waitlist'].indexOf(b.status) === -1) return;
        if (b.status === 'waitlist' && answer !== 'cancel') return;
        b.guestReply = answer === 'cancel' ? 'cancelled' : 'confirmed';
        b.guestReplyAt = new Date().toISOString();
        demoAudit(b.venueId, 'booking.update', b.id,
          { status: [b.status, answer === 'cancel' ? 'cancelled' : 'confirmed'], actor: 'guest' });
        b.status = answer === 'cancel' ? 'cancelled' : 'confirmed';
      });
      demoSave(all);
      return Promise.resolve();
    }
    return rpc('guest_respond', { p_id: id, p_answer: answer });
  }

  /* ------------------------------------------------------------------------
     ЛИМИТ ГОСТЕЙ НА 15 МИНУТ (темп посадки, как «pacing» у OpenTable/SevenRooms)
     Хостес задаёт, сколько гостей кухня и зал примут с одним временем начала
     (окно 15 или 30 минут). Когда окно заполнено, гость на сайте видит это время
     как «нет мест», а база не примет заявку (supabase/booking-pacing.sql).
     Сотрудник может посадить сверх лимита — лимит только для заявок с сайта.
     Банкеты не считаются (их согласует менеджер). Компания больше лимита
     проходит в пустое окно — иначе ей не забронировать вовсе.
     paceInfo → { max, step, used: { '19:00': 12, … } } — без имён и телефонов.
     ------------------------------------------------------------------------ */
  var PACE_KEY = 'oryn.pace';
  function paceDemoAll() { try { return JSON.parse(localStorage.getItem(PACE_KEY)) || {}; } catch (e) { return {}; } }
  function paceBucket(time, step) {
    var m = Number(String(time).slice(0, 2)) * 60 + Number(String(time).slice(3, 5));
    var b = Math.floor(m / step) * step;
    return String(Math.floor(b / 60)).padStart(2, '0') + ':' + String(b % 60).padStart(2, '0');
  }
  function paceUsed(list, step, exceptId) {
    var used = {};
    list.forEach(function (b) {
      if (b.id === exceptId || ACTIVE.indexOf(b.status) === -1 || !/^\d\d:\d\d$/.test(b.time || '')) return;
      var k = paceBucket(b.time, step);
      used[k] = (used[k] || 0) + (Number(b.guests) || 0);
    });
    return used;
  }
  function paceInfo(venueId, date, exceptId) {
    if (!LIVE) {
      var cfg = paceDemoAll()[venueId] || {};
      var step = cfg.step === 30 ? 30 : 15;
      var list = demoAll().filter(function (b) { return b.venueId === venueId && b.date === date; });
      return Promise.resolve({ max: Number(cfg.max) || 0, step: step, used: paceUsed(list, step, exceptId) });
    }
    return rpc('booking_pace_get', { p_venue: venueId, p_date: date, p_except: exceptId || null })
      .then(function (r) { return { max: Number(r && r.max) || 0, step: r && r.step === 30 ? 30 : 15, used: (r && r.used) || {} }; })
      .catch(function () { return { max: 0, step: 15, used: {} }; });   // нет связи — не мешаем, проверит база
  }
  function paceSet(venueId, max, step) {
    max = Math.max(0, Math.min(500, Math.round(Number(max) || 0)));
    step = step === 30 ? 30 : 15;
    if (!LIVE) {
      var all = paceDemoAll(); all[venueId] = { max: max, step: step };
      localStorage.setItem(PACE_KEY, JSON.stringify(all));
      demoAudit(venueId, 'pace.set', null, { max: max, step: step });
      return Promise.resolve({ max: max, step: step });
    }
    return userRpc('booking_pace_put', { p_venue: venueId, p_max: max, p_step: step });
  }
  /* Поместятся ли guests гостей на time: true, если лимита нет или хватает мест */
  function paceFits(info, time, guests) {
    if (!info || !info.max || !time || time === 'now') return true;
    var used = info.used[paceBucket(time, info.step)] || 0;
    if (!used) return true;   // большая компания больше лимита: в пустое окно пускаем, иначе ей не забронировать вовсе
    return used + (Number(guests) || 0) <= info.max;
  }

  /* Перенос брони гостем: новая дата, время, число гостей.
     Ответ: 'ok' | 'not_found' | 'bad' | 'too_many' | 'table_taken' | 'pace_full'.
     Правила те же, что в supabase/guest-reschedule.sql. */
  function guestReschedule(id, date, time, guests) {
    if (!LIVE) {
      var all = demoAll(), mine = all.filter(function (b) { return b.id === id && ['new', 'confirmed'].indexOf(b.status) !== -1; })[0];
      if (!mine) return Promise.resolve('not_found');
      if (!date || date < todayISO() || !/^([01][0-9]|2[0-3]):[0-5][0-9]$/.test(time || '') || !(guests >= 1 && guests <= 50)) return Promise.resolve('bad');
      if ((mine.reschedules || 0) >= 3) return Promise.resolve('too_many');
      var m = Number(time.slice(0, 2)) * 60 + Number(time.slice(3));
      var taken = mine.tableId && all.some(function (o) {
        return o.id !== mine.id && o.venueId === mine.venueId && o.date === date && o.tableId === mine.tableId &&
               ['new', 'confirmed', 'seated'].indexOf(o.status) !== -1 &&
               Math.abs(Number(o.time.slice(0, 2)) * 60 + Number(o.time.slice(3)) - m) < 105;
      });
      if (taken) return Promise.resolve('table_taken');
      var pc2 = paceDemoAll()[mine.venueId] || {}, st2 = pc2.step === 30 ? 30 : 15;
      var day = all.filter(function (o) { return o.venueId === mine.venueId && o.date === date; });
      if (!paceFits({ max: Number(pc2.max) || 0, step: st2, used: paceUsed(day, st2, mine.id) }, time, guests)) return Promise.resolve('pace_full');
      demoAudit(mine.venueId, 'booking.update', mine.id, { when: [mine.date + ' ' + mine.time, date + ' ' + time], actor: 'guest' });
      mine.date = date; mine.time = time; mine.guests = guests; mine.status = 'new';
      mine.guestReply = null; mine.remindedAt = null; mine.reschedules = (mine.reschedules || 0) + 1;
      demoSave(all);
      return Promise.resolve('ok');
    }
    return rpc('guest_reschedule', { p_id: id, p_date: date, p_time: time, p_guests: guests })
      .catch(function (e) { if (/oryn_pace_full/.test(String(e && e.message))) return 'pace_full'; throw e; });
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

  /* ------------------------------------------------------------------------
     БАЗА ГОСТЕЙ
     ------------------------------------------------------------------------
     Гость = телефон. Карточку собираем из всех его броней в заведении:
     визиты, неявки, отмены, средняя компания, оценки. Поверх — то, что
     вписал персонал: теги (VIP, аллергия…), день рождения, заметки.
     Ключ гостя — последние 10 цифр телефона: «8 701…» и «+7 701…» — один человек.
     ------------------------------------------------------------------------ */
  function phoneKey(phone) {
    var d = String(phone || '').replace(/\D/g, '');
    return d.length >= 10 ? d.slice(-10) : d;
  }
  function profilesDemo() {
    try { return JSON.parse(localStorage.getItem(GUESTS_KEY)) || {}; } catch (e) { return {}; }
  }

  /* Свести брони, карточки и оценки в список гостей */
  function buildGuests(bookings, profiles, feedback) {
    var map = {}, today = new Date().toISOString().slice(0, 10);
    var fbBy = {};
    (feedback || []).forEach(function (f) { fbBy[f.bookingId] = f; });
    bookings.forEach(function (b) {
      var k = phoneKey(b.phone);
      if (!k || b.source === 'walkin') return;
      var g = map[k] || (map[k] = { key: k, name: b.name, phone: b.phone, visits: 0, noShows: 0, cancels: 0,
        upcoming: 0, guestsSum: 0, firstVisit: null, lastVisit: null, scores: [], bookings: [], spentDeposits: 0 });
      g.bookings.push(b);
      if (b.date >= (g.lastSeen || '')) { g.name = b.name; g.phone = b.phone; g.lastSeen = b.date; }
      if (b.status === 'done' || b.status === 'seated') {
        g.visits++; g.guestsSum += b.guests;
        if (!g.firstVisit || b.date < g.firstVisit) g.firstVisit = b.date;
        if (!g.lastVisit || b.date > g.lastVisit) g.lastVisit = b.date;
      }
      if (b.status === 'no_show') g.noShows++;
      if (b.status === 'cancelled') g.cancels++;
      if ((b.status === 'new' || b.status === 'confirmed' || b.status === 'waitlist') && b.date >= today) g.upcoming++;
      if (fbBy[b.id]) g.scores.push(fbBy[b.id].score);
    });
    Object.keys(profiles || {}).forEach(function (k) {
      var p = profiles[k];
      var g = map[k] || (map[k] = { key: k, name: p.name || '', phone: p.phone || '', visits: 0, noShows: 0, cancels: 0,
        upcoming: 0, guestsSum: 0, firstVisit: null, lastVisit: null, scores: [], bookings: [] });
      g.tags = p.tags || []; g.birthday = p.birthday || null; g.notes = p.notes || '';
      if (p.name) g.name = p.name;
    });
    return Object.keys(map).map(function (k) {
      var g = map[k];
      g.tags = g.tags || []; g.birthday = g.birthday || null; g.notes = g.notes || '';
      g.avgGuests = g.visits ? Math.round(g.guestsSum / g.visits * 10) / 10 : 0;
      g.avgScore = g.scores.length ? Math.round(g.scores.reduce(function (a, b) { return a + b; }, 0) / g.scores.length * 10) / 10 : null;
      g.bookings.sort(function (a, b) { return (a.date + a.time) < (b.date + b.time) ? 1 : -1; });
      return g;
    });
  }

  function guestBook(venueId) {
    if (!LIVE) {
      var prof = profilesDemo(), mine = {};
      Object.keys(prof).forEach(function (k) {
        if (k.indexOf(venueId + ':') === 0) mine[k.slice(venueId.length + 1)] = prof[k];
      });
      return Promise.resolve(buildGuests(
        demoAll().filter(function (b) { return b.venueId === venueId; }), mine,
        feedbackDemoAll().filter(function (f) { return f.venueId === venueId; })));
    }
    var since = new Date(Date.now() - 400 * 86400000).toISOString().slice(0, 10);
    return Promise.all([
      userFetch('/rest/v1/bookings?venue_id=eq.' + encodeURIComponent(venueId) + '&date=gte.' + since +
                '&select=id,venue_id,table_id,date,time,guests,name,phone,note,status,source,kind,deposit,deposit_status&order=date.desc&limit=5000'),
      userFetch('/rest/v1/guests?venue_id=eq.' + encodeURIComponent(venueId)),
      feedbackFor(venueId, null)
    ]).then(function (r) {
      var prof = {};
      r[1].forEach(function (p) { prof[p.phone_key] = { name: p.name, phone: p.phone, birthday: p.birthday, tags: p.tags, notes: p.notes }; });
      return buildGuests(r[0].map(fromRow), prof, r[2]);
    });
  }

  /* Сохранить то, что вписал персонал: теги, ДР, заметки */
  function saveGuest(venueId, g) {
    var k = phoneKey(g.phone || g.key);
    var data = { name: g.name, phone: g.phone, birthday: g.birthday || null, tags: g.tags || [], notes: g.notes || '' };
    if (!LIVE) {
      var prof = profilesDemo();
      prof[venueId + ':' + k] = data;
      localStorage.setItem(GUESTS_KEY, JSON.stringify(prof));
      demoAudit(venueId, 'guest.save', null, { phone_tail: k.slice(-4) });
      return Promise.resolve();
    }
    return userFetch('/rest/v1/guests?on_conflict=venue_id,phone_key', {
      method: 'POST', headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
      body: { venue_id: venueId, phone_key: k, name: data.name, phone: data.phone,
              birthday: data.birthday, tags: data.tags, notes: data.notes }
    });
  }

  /* Демо: история визитов за два месяца и карточки — чтобы база гостей
     на встрече выглядела живой. Один раз на браузер. */
  function seedHistory(venue) {
    if (LIVE || !venue.hall || localStorage.getItem('oryn.history.v1')) return;
    var all = demoAll(), fb = feedbackDemoAll(), prof = profilesDemo();
    var tables = venue.hall.tables.filter(function (t) { return t.shape !== 'stool'; });
    function iso(d) { return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); }
    function daysAgo(n) { var d = new Date(); d.setDate(d.getDate() - n); return iso(d); }
    function md(n) { var d = new Date(); d.setDate(d.getDate() + n); return '1990-' + iso(d).slice(5); }
    var people = [
      // имя, телефон, визитов, неявок, гостей, теги, ДР через N дней (null — нет), заметка
      ['Айгерим', '+7 701 555 12 40', 7, 0, 2, ['VIP', 'Годовщины'], 3, 'Любит стол Д1, всегда десерт «Павлова»'],
      ['Данияр',  '+7 707 318 44 02', 4, 1, 4, [], 12, ''],
      ['Тимур',   '+7 701 118 90 03', 3, 0, 4, ['Аллергия: орехи'], null, 'Предупреждать кухню про орехи'],
      ['Ерлан',   '+7 702 640 77 19', 5, 0, 6, ['Большие компании'], 1, ''],
      ['Мадина',  '+7 775 902 11 87', 2, 2, 3, ['Опаздывает'], null, 'Дважды не пришла — брать депозит'],
      ['Жанна',   '+7 708 431 52 28', 1, 0, 5, [], 0, ''],
      ['Гульнара','+7 701 733 20 14', 9, 0, 2, ['VIP', 'Постоянный гость'], 25, 'Пьёт только зелёный чай'],
      ['Асель',   '+7 701 404 88 12', 2, 0, 20, ['Корпоратив'], 40, 'Компания «Астана Логистик» (демо)']
    ];
    people.forEach(function (p, i) {
      for (var v = 0; v < p[2] + p[3]; v++) {
        var t = tables[(i * 3 + v) % tables.length];
        all.push({ id: uuid(), venueId: venue.id, tableId: t.id, date: daysAgo(4 + v * 7 + i), time: ['13:00', '19:00', '20:00', '19:30'][v % 4],
          guests: p[4], name: p[0], phone: p[1], note: '', source: v % 2 ? 'phone' : 'site',
          channel: v % 2 ? null : ['instagram', '2gis', 'direct', 'qr-table', 'google'][(i + v) % 5],
          status: v < p[3] ? 'no_show' : 'done', createdAt: new Date().toISOString(), demo: true });
        if (v === p[3] && i !== 4) fb.push({ id: uuid(), bookingId: all[all.length - 1].id, venueId: venue.id,
          score: i === 1 ? 4 : 5, text: '', createdAt: new Date().toISOString(), demo: true });
      }
      prof[venue.id + ':' + phoneKey(p[1])] = { name: p[0], phone: p[1], tags: p[5],
        birthday: p[6] === null ? null : md(p[6]), notes: p[7] };
    });
    /* Разовые гости за два месяца — чтобы в отчёте были видны каналы,
       загрузка по дням и часам, неявки и лист ожидания. Имена выдуманные. */
    var names = ['Алишер', 'Динара', 'Нурлан', 'Сауле', 'Бекзат', 'Камила', 'Олжас', 'Зарина', 'Мирас', 'Айжан',
                 'Тимофей', 'Лаура', 'Санжар', 'Меруерт', 'Диас', 'Томирис', 'Ильяс', 'Аружан', 'Марат', 'Венера'];
    var chans = ['instagram', 'instagram', 'instagram', '2gis', '2gis', 'google', 'qr-table', 'direct', 'whatsapp', 'qr-door'];
    var eve = ['19:00', '19:30', '20:00', '20:00', '20:30', '21:00', '18:30', '13:00', '14:00', '21:30'];
    for (var n = 0; n < 46; n++) {
      var ago = 2 + (n * 13) % 58, when = new Date();
      when.setDate(when.getDate() - ago);
      var wd = when.getDay(), busyDay = wd === 5 || wd === 6;
      if (!busyDay && n % 3 === 0) { when.setDate(when.getDate() + ((5 - wd + 7) % 7) - 7); }   // часть переносим на пятницу
      var site = n % 4 !== 0, ch = chans[n % chans.length];
      var st = (n % 11 === 3 || (ch === 'instagram' && n % 7 === 2)) ? 'no_show' : n % 13 === 5 ? 'cancelled' : 'done';
      all.push({ id: uuid(), venueId: venue.id, tableId: tables[(n * 5) % tables.length].id, date: iso(when), time: eve[(n * 3) % eve.length],
        guests: 2 + (n * 7) % 5, name: names[n % names.length], phone: '+7 70' + (5 + n % 4) + ' 2' + String(10 + (n % names.length)) + ' ' + String(30 + n % names.length) + ' ' + String(10 + (n * 3) % 80),
        note: '', source: site ? 'site' : 'phone', channel: site ? ch : null, status: st,
        offer: site && n % 9 === 1 ? '−15% на кухню' : null,
        deposit: st === 'done' && n % 6 === 0 ? 15000 : 0, depositStatus: st === 'done' && n % 6 === 0 ? 'paid' : 'none',
        createdAt: new Date().toISOString(), demo: true });
    }
    /* Пятница и суббота в 20:00 — мест не хватило, гости вставали в лист ожидания */
    [3, 4, 10, 11, 17].forEach(function (back, j) {
      var d = new Date(); d.setDate(d.getDate() - back);
      while (d.getDay() !== 5 && d.getDay() !== 6) d.setDate(d.getDate() - 1);
      all.push({ id: uuid(), venueId: venue.id, tableId: null, date: iso(d), time: j % 2 ? '20:30' : '20:00', guests: 2 + j % 3,
        name: names[(j * 3 + 1) % names.length], phone: '+7 707 9' + (10 + j) + ' 44 0' + j, note: '', source: 'site',
        channel: 'instagram', status: 'waitlist', createdAt: new Date().toISOString(), demo: true });
    });

    /* Лист ожидания на сегодня */
    all.push({ id: uuid(), venueId: venue.id, tableId: null, date: iso(new Date()), time: '21:30', guests: 4,
      name: 'Самат', phone: '+7 747 310 22 41', note: 'Можно и в 22:00', source: 'site', status: 'waitlist',
      createdAt: new Date().toISOString(), demo: true });
    demoSave(all);
    localStorage.setItem(FEEDBACK_KEY, JSON.stringify(fb));
    localStorage.setItem(GUESTS_KEY, JSON.stringify(prof));
    localStorage.setItem('oryn.history.v1', '1');
  }

  /* ------------------------------------------------------------------------
     ЗАЩИТА ДАННЫХ: роль сотрудника, журнал действий, удаление гостя
     ------------------------------------------------------------------------ */

  /* Роль вошедшего сотрудника в заведении: owner / manager / hostess.
     В демо-режиме — owner, чтобы на показе были видны все кнопки. */
  function myRole(venueId) {
    if (!LIVE) return Promise.resolve('owner');
    if (roleCache[venueId]) return Promise.resolve(roleCache[venueId]);
    return userFetch('/rest/v1/staff?venue_id=eq.' + encodeURIComponent(venueId) + '&select=role')
      .then(function (rows) {
        roleCache[venueId] = (rows[0] && rows[0].role) || 'hostess';
        return roleCache[venueId];
      });
  }

  /* Вызов функции базы от имени сотрудника */
  function userRpc(name, args) {
    return userFetch('/rest/v1/rpc/' + name, { method: 'POST', body: args });
  }

  /* Отметить в журнале действие, которое база сама не видит (выгрузка в файл) */
  function logAction(venueId, action, details) {
    if (!LIVE) { demoAudit(venueId, action, null, details); return Promise.resolve(); }
    return userRpc('log_action', { p_venue: venueId, p_action: action, p_details: details || null })
      .catch(function () {});
  }

  /* Журнал действий — последние 200 записей. Видят владелец и управляющий. */
  function auditList(venueId) {
    if (!LIVE) {
      var log = [];
      try { log = JSON.parse(localStorage.getItem(AUDIT_KEY)) || []; } catch (e) {}
      return Promise.resolve(log.filter(function (x) { return x.venueId === venueId; }).slice(0, 200));
    }
    return userFetch('/rest/v1/audit_log?venue_id=eq.' + encodeURIComponent(venueId) + '&order=at.desc&limit=200')
      .then(function (rows) {
        return rows.map(function (r) {
          return { at: r.at, venueId: r.venue_id, actorEmail: r.actor_email, action: r.action,
                   bookingId: r.booking_id, details: r.details };
        });
      });
  }

  /* Гость попросил удалить его данные. Имя, телефон, пожелания, день рождения
     и карточка стираются, будущие брони отменяются; прошлые визиты остаются
     обезличенными. Возвращает число затронутых броней. */
  function eraseGuest(venueId, key) {
    key = phoneKey(key);
    if (!LIVE) {
      var all = demoAll(), n = 0, ids = {};
      all.forEach(function (b) {
        if (b.venueId !== venueId || phoneKey(b.phone) !== key) return;
        n++; ids[b.id] = true;
        b.name = 'Данные удалены'; b.phone = null; b.note = ''; b.birthday = null; b.banquet = null;
        if (['new', 'confirmed', 'waitlist'].indexOf(b.status) !== -1) b.status = 'cancelled';
      });
      demoSave(all);
      var fb = feedbackDemoAll();
      fb.forEach(function (f) { if (ids[f.bookingId]) f.text = ''; });
      localStorage.setItem(FEEDBACK_KEY, JSON.stringify(fb));
      var prof = profilesDemo();
      delete prof[venueId + ':' + key];
      localStorage.setItem(GUESTS_KEY, JSON.stringify(prof));
      demoAudit(venueId, 'guest.erase', null, { bookings: n, phone_tail: key.slice(-4) });
      return Promise.resolve(n);
    }
    return userRpc('erase_guest', { p_venue: venueId, p_phone_key: key });
  }

  /* Брони за период — для отчёта */
  function listRange(venueId, from, to) {
    if (!LIVE) {
      return Promise.resolve(demoAll().filter(function (b) {
        return b.venueId === venueId && b.date >= from && b.date <= to;
      }));
    }
    return userFetch('/rest/v1/bookings?venue_id=eq.' + encodeURIComponent(venueId) +
                     '&date=gte.' + from + '&date=lte.' + to + '&order=date.asc&limit=5000')
      .then(function (rows) { return rows.map(fromRow); });
  }

  return {
    rpcUser: function (n, a) { return userRpc(n, a); },
    rpcAnon: function (n, a) {
      return fetch(BASE + '/rest/v1/rpc/' + n, { method: 'POST', headers: headers(false), body: JSON.stringify(a || {}) })
        .then(function (r) {
          // текст ответа нужен: в нём код отказа сервера (oryn_not_human, oryn_venue_closed…)
          if (!r.ok) return r.text().then(function (t) { throw new Error('rpc ' + n + ' ' + r.status + ' ' + (t || '')); });
          return r.json();
        });
    },
    myRole: myRole, logAction: logAction, auditList: auditList, eraseGuest: eraseGuest, listRange: listRange,
    cleanChannel: cleanChannel, idleHours: IDLE_HOURS,
    live: LIVE, ACTIVE: ACTIVE,
    humanToken: humanToken,
    create: create, busy: busy, list: list, update: update,
    signIn: signIn, signOut: signOut, signedIn: signedIn, userEmail: userEmail,
    onChange: onChange, seedDemo: seedDemo,
    paceInfo: paceInfo, paceSet: paceSet, paceFits: paceFits, paceBucket: paceBucket,
    guestGet: guestGet, guestRespond: guestRespond, guestReschedule: guestReschedule, sendFeedback: sendFeedback, feedbackFor: feedbackFor,
    phoneKey: phoneKey, guestBook: guestBook, saveGuest: saveGuest, seedHistory: seedHistory
  };
})();
