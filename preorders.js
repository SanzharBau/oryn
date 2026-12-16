/* ============================================================================
   PREORDERS.JS — ОБЩАЯ ОЧЕРЕДЬ ПРЕДЗАКАЗОВ «КО ВРЕМЕНИ»
   ----------------------------------------------------------------------------
   Главная идея для фастфуда: гость в пути, кухня не должна готовить
   «сразу после оплаты» — иначе донер остынет, пока человек стоит в пробке.
   Гость говорит, КОГДА приедет, а кухня стартует ровно за время
   приготовления до этого момента:

       старт готовки = время прихода − время приготовления − запас на упаковку

   Здесь живёт то, что нужно и гостю (order.js), и кафе (preorders.html):
   • список заказов и их статусы;
   • расчёт времени старта;
   • настройки кафе: пауза приёма, «завал на кухне» (+ минуты), сколько
     держим готовый заказ горячим.

   Пока без сервера: всё лежит в localStorage этого браузера. Если открыть
   меню и экран кафе в двух вкладках одного браузера — заказ из меню
   появится на экране кафе сразу (событие storage). В рабочей версии
   save()/list() заменяются на запросы к серверу, остальное не меняется.

   Оплата (этап 1, без интеграций): деньги идут напрямую кафе через его
   Kaspi Pay. Кассир выставляет гостю счёт («Удалённая оплата») и жмёт
   «Оплачено» — только после этого заказ встаёт в очередь кухни. Orын
   деньги гостей не принимает и не хранит. Когда подключим автосчёт
   Kaspi по API, меняется только то, кто вызывает markPaid().

   Статусы заказа:
       awaiting  — оформлен, ждёт оплаты счёта Kaspi
       scheduled — оплачен, ждёт своего времени старта
       cooking   — кухня готовит
       ready     — упакован, ждёт гостя
       picked    — выдан
       cancelled — отменён (гостем до старта готовки, кафе или не оплачен)
                   refund: 'due' — кафе должно вернуть деньги, 'done' — вернуло
   ============================================================================ */

var Preorders = (function () {

  var PACK_MIN = 2;        // упаковка и выдача на полку
  var STATUS = ['scheduled', 'cooking', 'ready', 'picked'];
  var TITLES = {
    awaiting:  'Ждёт оплаты',
    cancelled: 'Отменён',
    scheduled: 'В очереди',
    cooking:   'Готовится',
    ready:     'Готов, ждёт гостя',
    picked:    'Выдан'
  };

  function storeKey(venueId) { return 'oryn-preorders-' + venueId; }
  function settingsKey(venueId) { return 'oryn-preorder-settings-' + venueId; }

  /* ---------- РАБОЧИЙ РЕЖИМ: общая база (Supabase) ----------------------------
     Если в config.js заполнены адрес и ключ, localStorage остаётся быстрым
     кэшем, а заказы синхронизируются с базой: изменения уходят туда сразу,
     раз в 4 секунды подтягиваются свежие. Остальной код не меняется.
       • сотрудник (вошёл на экране кафе) видит и ведёт все заказы заведения;
       • гость создаёт заказ, может опоздать, отметить «на месте», отменить
         до старта готовки; оплату и статусы кухни сервер у гостя не принимает. */
  var LIVE = !!(typeof OrynStore !== 'undefined' && OrynStore.live);
  var pushed = {};        // id -> JSON, который уже совпадает с сервером
  var inflight = {};      // id -> true, пока идёт отправка
  var listeners = [];
  var online = true;
  function isStaff() { return LIVE && OrynStore.signedIn() && !!localStorage.getItem('oryn.auth.v1'); }

  function pushOrder(venueId, o) {
    if (o.demo || o.rejected) return;        // демо-заказы и отклонённые сервером в базу не уходят
    var json = JSON.stringify(o);
    if (pushed[o.id] === json || inflight[o.id]) return;
    inflight[o.id] = true;
    var body = Object.assign({}, o, { venueId: venueId });
    var call = isStaff() ? OrynStore.rpcUser('preorder_staff_put', { p: body })
                         : OrynStore.rpcAnon('preorder_guest_put', { p: body });
    call.then(function (srv) {
      online = true;
      if (srv && srv.id) { pushed[o.id] = JSON.stringify(srv); mergeOne(venueId, srv); }
    }).catch(function (e) {
      /* Сервер отказал по правилам (бот, заведение не подключено, блюда нет в меню):
         повторять бесполезно. Помечаем заказ, чтобы экран гостя показал причину. */
      var m = /oryn_(\w+)|too many|bad items/.exec(String(e && e.message || ''));
      if (m && !isStaff()) {
        var all = read(storeKey(venueId), []);
        all.forEach(function (x) { if (x.id === o.id) { x.rejected = m[1] || 'limit_phone'; delete x.humanToken; } });
        write(storeKey(venueId), all);
        pushed[o.id] = JSON.stringify(o);   // больше не отправляем
        listeners.forEach(function (fn) { fn(); });
      } else online = false;
    }).then(function () {
      delete inflight[o.id];
      // если пока отправляли, заказ снова менялся, отправим ещё раз при следующем сохранении
    });
  }
  function pushChanged(venueId, orders) { orders.forEach(function (o) { pushOrder(venueId, o); }); }

  function mergeOne(venueId, srv) {
    var all = read(storeKey(venueId), []), found = false, changed = false;
    all = all.map(function (o) {
      if (o.id !== srv.id) return o;
      found = true;
      if (JSON.stringify(o) !== JSON.stringify(srv)) changed = true;
      return srv;
    });
    if (!found) { all.push(srv); changed = true; }
    write(storeKey(venueId), all);
    if (changed) listeners.forEach(function (fn) { fn(); });
  }

  /* Подтянуть свежее с сервера. Сотрудник: все заказы заведения (это же и есть
     «кафе увидело заказ»). Гость: только свои. */
  function sync(venueId) {
    if (!LIVE) return Promise.resolve();
    var jobs = [];
    if (isStaff()) {
      pushChanged(venueId, read(storeKey(venueId), []).filter(function (o) { return pushed[o.id] !== undefined; })); // повтор неотправленного
      jobs.push(OrynStore.rpcUser('preorder_staff_list', { p_venue: venueId }).then(function (rows) {
        online = true;
        (rows || []).forEach(function (srv) {
          var local = read(storeKey(venueId), []).filter(function (o) { return o.id === srv.id; })[0];
          // свои неотправленные правки главнее, пока не уйдут
          if (local && !inflight[srv.id] && pushed[srv.id] !== JSON.stringify(local) && pushed[srv.id] !== undefined) return;
          pushed[srv.id] = JSON.stringify(srv);
          mergeOne(venueId, srv);
        });
      }));
      jobs.push(OrynStore.rpcAnon('preorder_settings_get', { p_venue: venueId }).then(function (st) {
        if (st && JSON.stringify(st) !== JSON.stringify(read(settingsKey(venueId), {})) && Object.keys(st).length) {
          write(settingsKey(venueId), st); listeners.forEach(function (fn) { fn(); });
        }
      }));
    } else {
      pushChanged(venueId, read(storeKey(venueId), []));
      read(storeKey(venueId), []).forEach(function (o) {
        if (inflight[o.id] || o.status === 'picked' || o.status === 'cancelled') return;
        jobs.push(OrynStore.rpcAnon('preorder_guest_get', { p_venue: venueId, p_id: o.id }).then(function (srv) {
          online = true;
          if (srv && srv.id) { pushed[srv.id] = JSON.stringify(srv); mergeOne(venueId, srv); }
        }));
      });
      jobs.push(OrynStore.rpcAnon('preorder_settings_get', { p_venue: venueId }).then(function (st) {
        if (st && Object.keys(st).length && JSON.stringify(st) !== JSON.stringify(read(settingsKey(venueId), {}))) {
          write(settingsKey(venueId), st); listeners.forEach(function (fn) { fn(); });
        }
      }));
      jobs.push(OrynStore.rpcAnon('preorder_slots', { p_venue: venueId }).then(function (times) {
        if (JSON.stringify(times) !== JSON.stringify(slotTimes[venueId])) { slotTimes[venueId] = times || []; listeners.forEach(function (fn) { fn(); }); }
      }));
    }
    return Promise.all(jobs.map(function (j) { return j.catch(function () { online = false; }); }));
  }
  var syncTimer = null;
  function startSync(venueId) {
    if (!LIVE || syncTimer) return;
    sync(venueId);
    syncTimer = setInterval(function () { sync(venueId); }, 4000);
  }

  function read(k, fallback) {
    try { var v = localStorage.getItem(k); return v ? JSON.parse(v) : fallback; } catch (e) { return fallback; }
  }
  function write(k, value) {
    try { localStorage.setItem(k, JSON.stringify(value)); } catch (e) { /* приватный режим */ }
  }

  /* Заказы старше суток не храним */
  function list(venueId) {
    var day = Date.now() - 24 * 3600000;
    return read(storeKey(venueId), []).filter(function (o) { return o.createdAt > day && !(LIVE && o.demo); });
  }
  function saveAll(venueId, orders) {
    write(storeKey(venueId), orders);
    if (LIVE) pushChanged(venueId, orders);
  }

  function get(venueId, id) { return list(venueId).filter(function (o) { return o.id === id; })[0] || null; }

  function upsert(venueId, order) {
    var all = list(venueId).filter(function (o) { return o.id !== order.id; });
    all.push(order);
    saveAll(venueId, all);
    return order;
  }

  /* Изменить заказ и записать историю: кто и когда поменял статус */
  function update(venueId, id, patch) {
    var all = list(venueId), found = null;
    all.forEach(function (o) {
      if (o.id !== id) return;
      if (patch.status && patch.status !== o.status) {
        o.log = o.log || [];
        o.log.push({ status: patch.status, at: Date.now() });
        if (patch.status === 'cooking') o.startedAt = Date.now();
        if (patch.status === 'ready')   o.doneAt = Date.now();
        if (patch.status === 'picked')  o.pickedAt = Date.now();
      }
      Object.keys(patch).forEach(function (k) { o[k] = patch[k]; });
      found = o;
    });
    saveAll(venueId, all);
    return found;
  }

  /* Кассир подтвердил оплату счёта Kaspi. Если гость платил долго и кухня
     уже не успевает к назначенному времени — честно сдвигаем готовность. */
  function markPaid(venueId, id) {
    var o = get(venueId, id);
    if (!o || o.status !== 'awaiting') return o;
    var now = Date.now();
    var earliest = now + (o.prep + PACK_MIN) * 60000;
    return update(venueId, id, {
      status: 'scheduled', paid: true, paidAt: now,
      readyAt: Math.max(o.readyAt, earliest), shifted: o.readyAt < earliest
    });
  }

  /* Отмена. by: 'guest' | 'cafe' | 'timeout'. Если заказ был оплачен —
     за кафе остаётся возврат в Kaspi Pay (refund: 'due'). */
  function cancel(venueId, id, by) {
    var o = get(venueId, id);
    if (!o || o.status === 'cancelled' || o.status === 'picked') return o;
    return update(venueId, id, {
      status: 'cancelled', cancelledBy: by, cancelledAt: Date.now(),
      refund: o.paid ? 'due' : 'none'
    });
  }

  /* Гость может отменить, пока кухня не начала готовить */
  function canCancel(order, now) {
    var st = effectiveStatus(order, now);
    return st === 'awaiting' || st === 'scheduled';
  }

  /* Настройки кафе. Меняются на экране предзаказов, читаются в меню гостя. */
  function settings(venueId) {
    return Object.assign({ paused: false, busyMin: 0, holdMin: 15, sound: true, slotCap: 0, stop: [] }, read(settingsKey(venueId), {}));
  }
  /* Блюдо на стопе по настройке кафе (кроме того, что помечено в меню) */
  function isStopped(venueId, name) {
    return (settings(venueId).stop || []).indexOf(name) !== -1;
  }

  /* ---------- СЛОТЫ: сколько заказов приходится на каждые 10 минут ----------
     Кафе задаёт лимит (slotCap). Пока слот полон, гость выбирает другое время.
     Гость чужие заказы не видит, поэтому сервер отдаёт ему только времена
     прихода (preorder_slots); сам лимит сервер проверяет и при оформлении. */
  var SLOT_MS = 10 * 60000;
  var slotTimes = {};      // venueId -> [readyAt…] с сервера
  function slotKey(ts) { return Math.floor(ts / SLOT_MS); }
  function activeTimes(venueId) {
    var local = read(storeKey(venueId), []).filter(function (o) {
      if (LIVE && o.demo) return false;
      return o.status === 'awaiting' || o.status === 'scheduled' || o.status === 'cooking';
    }).map(function (o) { return o.readyAt; });
    if (!LIVE || isStaff()) return local;
    return (slotTimes[venueId] || []).concat(local.filter(function (t) { return (slotTimes[venueId] || []).indexOf(t) === -1; }));
  }
  function slotLoad(venueId, ts) {
    var k = slotKey(ts);
    return activeTimes(venueId).filter(function (t) { return slotKey(t) === k; }).length;
  }
  function slotFull(venueId, ts) {
    var cap = Number(settings(venueId).slotCap) || 0;
    return cap > 0 && slotLoad(venueId, ts) >= cap;
  }
  /* Ближайшее время не раньше ts, где в слоте есть место (ищем до 2 часов) */
  function nextFree(venueId, ts) {
    for (var i = 0; i < 12; i++) {
      var t = ts + i * SLOT_MS;
      if (!slotFull(venueId, t)) return t;
    }
    return ts;
  }

  function setSettings(venueId, patch) {
    var s = Object.assign(settings(venueId), patch);
    write(settingsKey(venueId), s);
    if (LIVE && isStaff()) OrynStore.rpcUser('preorder_settings_put', { p_venue: venueId, p: s }).catch(function () { online = false; });
    return s;
  }

  /* Когда кухне начинать: за (готовка + упаковка) до прихода гостя.
     Если гость приедет раньше, чем успеем, — стартуем сразу. */
  function startAt(order) {
    return Math.max(order.createdAt, order.readyAt - (order.prep + PACK_MIN) * 60000);
  }

  /* Статус, который видит гость. Пока экран кафе не открыт (демо на одном
     телефоне), статусы двигаются сами по времени. Отметки кухни главнее. */
  function effectiveStatus(order, now) {
    now = now || Date.now();
    if (order.status === 'awaiting' || order.status === 'cancelled') return order.status;
    var byKitchen = STATUS.indexOf(order.status || 'scheduled');
    var byTime = 0;
    if (now >= startAt(order)) byTime = 1;
    if (now >= order.readyAt - PACK_MIN * 60000) byTime = 2;
    if (order.kitchenLive) byTime = 0;               // кафе ведёт заказ вручную — не угадываем
    return STATUS[Math.max(byKitchen, byTime)];
  }

  /* Подписка на изменения из другой вкладки (экран кафе ↔ телефон гостя) */
  function onChange(venueId, fn) {
    listeners.push(fn);
    window.addEventListener('storage', function (e) {
      if (e.key === storeKey(venueId) || e.key === settingsKey(venueId)) fn();
    });
  }

  function clock(ts) {
    var d = new Date(ts);
    return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
  }

  /* Короткий звуковой сигнал без файлов: WebAudio */
  var audio = null;
  function beep(times, freq) {
    try {
      audio = audio || new (window.AudioContext || window.webkitAudioContext)();
      for (var i = 0; i < (times || 1); i++) {
        var o = audio.createOscillator(), g = audio.createGain(), t = audio.currentTime + i * 0.28;
        o.frequency.value = freq || 880;
        o.connect(g); g.connect(audio.destination);
        g.gain.setValueAtTime(0.0001, t);
        g.gain.exponentialRampToValueAtTime(0.25, t + 0.02);
        g.gain.exponentialRampToValueAtTime(0.0001, t + 0.22);
        o.start(t); o.stop(t + 0.24);
      }
    } catch (e) { /* без звука */ }
  }

  /* Уведомление в браузере (если гость разрешил) + вибрация */
  function notify(title, text) {
    if (navigator.vibrate) navigator.vibrate([200, 100, 200]);
    if (!('Notification' in window) || Notification.permission !== 'granted') return;
    try { new Notification(title, { body: text }); } catch (e) { /* iOS без PWA */ }
  }
  function askNotify() {
    if ('Notification' in window && Notification.permission === 'default') {
      try { Notification.requestPermission(); } catch (e) { /* старые браузеры */ }
    }
  }

  /* Номер заказа для ссылок и базы: длинный случайный, угадать нельзя
     (по нему гость читает свой заказ без входа). */
  function newId(prefix) {
    var b = new Uint8Array(16);
    (window.crypto || window.msCrypto).getRandomValues(b);
    return (prefix || 'o') + Array.prototype.map.call(b, function (x) { return ('0' + x.toString(16)).slice(-2); }).join('');
  }

  return {
    newId: newId,
    PACK_MIN: PACK_MIN, STATUS: STATUS, TITLES: TITLES,
    list: list, get: get, upsert: upsert, update: update, saveAll: saveAll,
    markPaid: markPaid, cancel: cancel, canCancel: canCancel,
    settings: settings, setSettings: setSettings, isStopped: isStopped,
    slotFull: slotFull, slotLoad: slotLoad, nextFree: nextFree, SLOT_MS: SLOT_MS,
    startAt: startAt, effectiveStatus: effectiveStatus,
    live: LIVE, isStaff: isStaff, sync: sync, startSync: startSync, isOnline: function () { return online; },
    onChange: onChange, clock: clock, beep: beep, notify: notify, askNotify: askNotify
  };
})();
