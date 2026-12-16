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

  function read(k, fallback) {
    try { var v = localStorage.getItem(k); return v ? JSON.parse(v) : fallback; } catch (e) { return fallback; }
  }
  function write(k, value) {
    try { localStorage.setItem(k, JSON.stringify(value)); } catch (e) { /* приватный режим */ }
  }

  /* Заказы старше суток не храним */
  function list(venueId) {
    var day = Date.now() - 24 * 3600000;
    return read(storeKey(venueId), []).filter(function (o) { return o.createdAt > day; });
  }
  function saveAll(venueId, orders) { write(storeKey(venueId), orders); }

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
    return Object.assign({ paused: false, busyMin: 0, holdMin: 15, sound: true }, read(settingsKey(venueId), {}));
  }
  function setSettings(venueId, patch) {
    var s = Object.assign(settings(venueId), patch);
    write(settingsKey(venueId), s);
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

  return {
    PACK_MIN: PACK_MIN, STATUS: STATUS, TITLES: TITLES,
    list: list, get: get, upsert: upsert, update: update, saveAll: saveAll,
    markPaid: markPaid, cancel: cancel, canCancel: canCancel,
    settings: settings, setSettings: setSettings,
    startAt: startAt, effectiveStatus: effectiveStatus,
    onChange: onChange, clock: clock, beep: beep, notify: notify, askNotify: askNotify
  };
})();
