/* ============================================================================
   ORDER.JS — ПРЕДЗАКАЗ НАВЫНОС «КО ВРЕМЕНИ ПРИХОДА»
   ----------------------------------------------------------------------------
   Сценарий: человек выехал с работы, по дороге открыл меню, собрал донер,
   выбрал «буду через 25 минут» (или точное время, например 19:10) и оплатил.
   Кухня НЕ начинает сразу: она стартует за время приготовления до его
   приезда, поэтому донер горячий ровно к моменту, когда гость заходит.
   Опаздывает — жмёт «Задерживаюсь +10», и кухня сдвигает старт.

   Включается в venues.js у заведения:
       order: { takeaway: true, prepMin: 10, holdMin: 15, payMin: 5,
                payments: ['kaspi', 'pickup'], kaspiPayUrl: '' }

   Оплата: деньги идут напрямую кафе через его Kaspi Pay. Гость оформляет
   заказ → кассир выставляет счёт Kaspi на его номер → гость подтверждает
   в приложении → кассир жмёт «Оплачено» → заказ встаёт в очередь кухни.
   Счёт не оплачен за payMin минут — заказ снимается сам. До старта готовки
   гость может отменить заказ с полным возвратом; после — нет.

   Очередь заказов и статусы — в preorders.js (общая с экраном кафе
   preorders.html). Пока без сервера: всё в браузере.

   Подключение: <script src="preorders.js"></script><script src="order.js"></script>
   после venues.js и app.js.
   ============================================================================ */

var Order = (function () {

  var venue = null, cfg = null;
  var cart = [];            // [{ name, price, qty }]
  var listeners = [];
  var pickup = 'asap';      // 'asap', число минут или 'at:19:10'
  var payment = null;
  var toCar = false;        // «Вынести к машине» — только если кафе это делает

  var PAYMENTS = {
    kaspi:  { title: 'Kaspi',            note: 'Счёт придёт в приложение Kaspi.kz на ваш номер' },
    card:   { title: 'Картой онлайн',    note: 'Visa, Mastercard, Apple Pay' },
    pickup: { title: 'При получении',    note: 'Кухня начнёт после звонка администратора' }
  };

  function key(name) { return 'oryn-' + name + '-' + venue.id; }
  function load(name, fallback) {
    try { var v = localStorage.getItem(key(name)); return v ? JSON.parse(v) : fallback; } catch (e) { return fallback; }
  }
  function save(name, value) {
    try { localStorage.setItem(key(name), JSON.stringify(value)); } catch (e) { /* приватный режим */ }
  }

  /* '4590 ₸' → 4590 */
  function priceNum(p) { return Number(String(p).replace(/[^\d]/g, '')) || 0; }
  function money(n) { return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ' ') + ' ₸'; }
  /* '~25 мин' → 25 */
  function minutes(t) { var m = String(t || '').match(/\d+/); return m ? Number(m[0]) : 0; }
  var clock = function (ts) { return Preorders.clock(ts); };

  function findDish(name) {
    var found = null;
    venue.menu.forEach(function (s) { s.items.forEach(function (d) { if (d.name === name) found = d; }); });
    return found;
  }

  function count() { return cart.reduce(function (s, i) { return s + i.qty; }, 0); }
  function total() { return cart.reduce(function (s, i) { return s + i.qty * priceNum(i.price); }, 0); }
  function qtyOf(name) { var i = cart.filter(function (x) { return x.name === name; })[0]; return i ? i.qty : 0; }
  function shop() { return Preorders.settings(venue.id); }

  /* Стоп-лист: блюдо, которого нет сегодня — по меню или по кнопке на экране кафе */
  function isStopped(name) {
    var d = findDish(name);
    return !!(d && d._stop0) || Preorders.isStopped(venue.id, name);
  }
  function applyStop() {
    venue.menu.forEach(function (sec) {
      sec.items.forEach(function (d) {
        if (d._stop0 === undefined) d._stop0 = !!d.stop;
        d.stop = d._stop0 || Preorders.isStopped(venue.id, d.name);
      });
    });
  }

  /* Часы работы: order.hours = { from: '09:00', to: '02:00' } (может переходить за полночь) */
  function toMin(hm) { var p = String(hm).split(':'); return Number(p[0]) * 60 + Number(p[1] || 0); }
  function isOpenAt(ts) {
    if (!cfg.hours) return true;
    var d = new Date(ts), m = d.getHours() * 60 + d.getMinutes();
    var a = toMin(cfg.hours.from), b = toMin(cfg.hours.to);
    return a <= b ? (m >= a && m < b) : (m >= a || m < b);
  }
  function hoursText() { return cfg.hours ? 'с ' + cfg.hours.from + ' до ' + cfg.hours.to : ''; }

  /* Сколько готовить: самое долгое блюдо в заказе (но не меньше prepMin)
     плюс «завал на кухне», если кафе его включило на своём экране. */
  function prepTime() {
    var longest = cart.reduce(function (m, i) { var d = findDish(i.name); return Math.max(m, minutes(d && d.cookTime)); }, 0);
    return Math.max(cfg.prepMin || 15, longest) + (shop().busyMin || 0);
  }
  /* Раньше этого гость заказ не получит: готовка + упаковка */
  function soonest() { return prepTime() + Preorders.PACK_MIN; }

  /* Выбор гостя → минуты от «сейчас» до прихода */
  function pickupMinutes(p) {
    if (p === 'asap') {
      /* Ближайшее время, когда в слоте есть место: если «сейчас» занято, предложим чуть позже */
      var t0 = Date.now() + soonest() * 60000;
      return Math.round((Preorders.nextFree(venue.id, t0) - Date.now()) / 60000);
    }
    if (typeof p === 'string' && p.indexOf('at:') === 0) {
      var hm = p.slice(3).split(':'), d = new Date();
      d.setHours(Number(hm[0]), Number(hm[1]), 0, 0);
      if (d.getTime() < Date.now() - 60000) d.setDate(d.getDate() + 1);   // 00:30 после полуночи
      return Math.max(soonest(), Math.round((d.getTime() - Date.now()) / 60000));
    }
    return Math.max(soonest(), Number(p));
  }

  function changed() {
    save('cart', cart);
    renderBar();
    listeners.forEach(function (fn) { fn(); });
  }

  function add(dish) {
    if (dish.stop) return;
    var item = cart.filter(function (x) { return x.name === dish.name; })[0];
    if (item) item.qty += 1; else cart.push({ name: dish.name, price: dish.price, qty: 1 });
    changed();
    pulseBar();
  }
  function setQty(name, qty) {
    cart = cart.map(function (x) { if (x.name === name) x.qty = qty; return x; }).filter(function (x) { return x.qty > 0; });
    changed();
  }


  /* ------------------------------------------------------------------------
     1. ПЛАШКА ВНИЗУ ЭКРАНА: корзина или статус текущего заказа
     ------------------------------------------------------------------------ */
  var bar;
  function activeOrder() {
    var id = load('last', null);
    if (id && typeof id === 'object') id = id.id;          // старый формат
    var o = id ? Preorders.get(venue.id, id) : null;
    if (!o || o.status === 'picked' || Date.now() - o.readyAt > 3 * 3600000) return null;
    return settle(o);
  }

  /* Счёт не оплачен вовремя — заказ снимается сам, деньги не списаны.
     Демо на одном телефоне (экран кафе не открыт): оплату засчитываем сами. */
  function settle(o) {
    if (!o || o.status !== 'awaiting') return o;
    var now = Date.now();
    if (!Preorders.live && !o.kitchenLive && now - o.createdAt > 8000) return Preorders.markPaid(venue.id, o.id);
    if (o.payDue && now > o.payDue) return Preorders.cancel(venue.id, o.id, 'timeout');
    return o;
  }

  function renderBar() {
    if (!bar) return;
    var n = count();
    var o = n ? null : activeOrder();
    bar.classList.toggle('open', n > 0 || !!o);
    bar.classList.toggle('status', !n && !!o);
    document.body.classList.toggle('has-cart', n > 0 || !!o);
    if (n) {
      bar.innerHTML = '<span class="ord-bar-info"><b>Навынос</b> · ' + n + ' ' + plural(n, 'позиция', 'позиции', 'позиций') +
        ' · можно забрать через ~' + soonest() + ' мин</span>' +
        '<span class="ord-bar-sum">' + money(total()) + '</span>' +
        '<span class="ord-bar-go">Оформить</span>';
    } else if (o) {
      var st = Preorders.effectiveStatus(o);
      bar.innerHTML = '<span class="ord-bar-info"><b>Заказ №' + esc(o.number) + '</b> · ' +
        (st === 'awaiting' ? 'ждёт оплаты в Kaspi' : st === 'cancelled' ? 'отменён'
          : st === 'ready' ? 'готов, ждёт вас' : st === 'cooking' ? 'готовится, будет к ' + clock(o.readyAt)
          : 'старт готовки в ' + clock(Preorders.startAt(o)) + ', к ' + clock(o.readyAt)) + '</span>' +
        '<span class="ord-bar-go">Статус</span>';
    } else if (repeatable().length) {
      var rep = repeatable();
      bar.classList.add('open', 'status');
      document.body.classList.add('has-cart');
      bar.innerHTML = '<span class="ord-bar-info"><b>Повторить прошлый заказ</b> · ' + rep.map(function (i) { return i.qty + '× ' + esc(i.name); }).join(', ') + '</span>' +
        '<span class="ord-bar-sum">' + money(rep.reduce(function (sum, i) { return sum + i.qty * priceNum(i.price); }, 0)) + '</span>' +
        '<span class="ord-bar-go">Заказать</span>';
    } else {
      bar.innerHTML = '';
    }
  }
  function pulseBar() {
    if (!bar) return;
    bar.classList.remove('pulse'); void bar.offsetWidth; bar.classList.add('pulse');
  }
  function plural(n, one, few, many) {
    var l = n % 10, t = n % 100;
    if (t >= 11 && t <= 14) return many;
    if (l === 1) return one;
    if (l >= 2 && l <= 4) return few;
    return many;
  }


  /* ------------------------------------------------------------------------
     2. ОКНО ЗАКАЗА: корзина → когда приедете → контакты → оплата
     ------------------------------------------------------------------------ */
  var overlay, body;

  /* Прошлый заказ → корзина (по сегодняшнему меню и ценам, без блюд на стопе) */
  function repeatable() {
    return load('history', []).filter(function (i) { var d = findDish(i.name); return d && !d.stop; })
      .map(function (i) { var d = findDish(i.name); return { name: i.name, price: d.price, qty: i.qty }; });
  }
  function repeatLast() {
    cart = repeatable();
    changed();
    if (cart.length) { renderCheckout(); show(); }
  }

  function open() {
    if (!cart.length) {
      var o = activeOrder();
      if (o) { renderStatus(o.id); show(); } else repeatLast();
      return;
    }
    renderCheckout();
    show();
  }
  function show() { overlay.classList.add('open'); document.body.classList.add('no-scroll'); }
  function close() { view = ''; overlay.classList.remove('open'); document.body.classList.remove('no-scroll'); }

  function pickupOptions() {
    var first = soonest();
    var list = [{ v: 'asap', t: 'Как можно скорее' }];
    [15, 20, 30, 45].forEach(function (m) { if (m > first + 2) list.push({ v: m, t: 'Буду через ' + m + ' мин' }); });
    return list.map(function (o) {
      var at = Date.now() + pickupMinutes(o.v) * 60000;
      o.s = 'к ' + clock(at);
      o.full = Preorders.slotFull(venue.id, at);
      o.closed = !isOpenAt(at);
      if (o.full) o.s = 'занято';
      if (o.closed) o.s = 'закрыто';
      return o;
    }).filter(function (o) { return !o.closed || o.v === 'asap'; });
  }

  /* Ближайшее «красивое» время для поля «К точному времени» */
  function defaultAt() {
    var d = new Date(Date.now() + (soonest() + 10) * 60000);
    d.setMinutes(Math.ceil(d.getMinutes() / 5) * 5);
    return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
  }

  /* «Вынос к машине»: кафе включает при подключении (order.carPickup) и может
     выключить на смене кнопкой на экране кафе. Нет услуги — гость её не видит. */
  function carOn() { return !!cfg.carPickup && shop().car !== false; }

  var view = '';           // что сейчас в окне: 'checkout' | 'status' | ''
  function renderCheckout(error) {
    view = 'checkout';
    var s = shop();
    var pays = (cfg.payments || ['kaspi', 'card']).filter(function (p) { return !(Preorders.live && p === 'card'); }); // карта-демо в рабочем режиме не нужна
    if (!payment || pays.indexOf(payment) === -1) payment = pays[0];
    var saved = load('guest', {});
    var isAt = typeof pickup === 'string' && pickup.indexOf('at:') === 0;
    var mins = pickupMinutes(pickup);
    var arrive = Date.now() + mins * 60000;
    var start = arrive - (prepTime() + Preorders.PACK_MIN) * 60000;
    var startsNow = start - Date.now() < 60000;
    var hold = s.holdMin || cfg.holdMin || 15;

    /* Что мешает оформить: блюдо на стопе, слот занят, кафе закрыто */
    var stopped = cart.filter(function (i) { return isStopped(i.name); });
    var slotBusy = Preorders.slotFull(venue.id, arrive);
    var free = slotBusy ? Preorders.nextFree(venue.id, arrive) : arrive;
    var closed = !isOpenAt(arrive);
    var blocked = s.paused || stopped.length > 0 || slotBusy || closed;
    var upsell = (cfg.upsell || []).filter(function (n) { return !qtyOf(n) && findDish(n) && !isStopped(n); }).slice(0, 3);

    body.innerHTML =
      '<h2>Заказ навынос</h2>' +
      '<div class="modal-sub">' + esc(venue.name) + ' · ' + esc((venue.contacts || {}).address || venue.location) + '</div>' +

      (s.paused ? '<div class="ord-paused">Сейчас кафе не принимает предзаказы — большая очередь на месте. Попробуйте через 10–15 минут.</div>' : '') +
      (stopped.length ? '<div class="ord-paused">Сегодня этого нет: ' + stopped.map(function (i) { return esc(i.name); }).join(', ') + '. Уберите из заказа, чтобы продолжить.' +
        '<button type="button" class="ord-fix" data-dropstop="1">Убрать из заказа</button></div>' : '') +

      '<div class="ord-items">' + cart.map(function (i) {
        return '<div class="ord-item">' +
            '<div class="ord-item-name">' + esc(i.name) + '<small>' + esc(i.price) + '</small></div>' +
            '<div class="ord-qty">' +
              '<button type="button" data-minus="' + esc(i.name) + '" aria-label="Меньше">−</button>' +
              '<span>' + i.qty + '</span>' +
              '<button type="button" data-plus="' + esc(i.name) + '" aria-label="Больше">+</button>' +
            '</div>' +
            '<div class="ord-item-sum">' + money(i.qty * priceNum(i.price)) + '</div>' +
          '</div>';
      }).join('') + '</div>' +
      (upsell.length ? '<div class="ord-label">Добавить к заказу</div><div class="ord-upsell">' + upsell.map(function (n) {
        var d = findDish(n);
        return '<button type="button" class="ord-chip" data-add="' + esc(n) + '">+ ' + esc(n) + '<small>' + esc(d.price) + '</small></button>';
      }).join('') + '</div>' : '') +

      '<div class="ord-label">Когда будете в кафе</div>' +
      '<div class="ord-options">' + pickupOptions().map(function (o) {
        return '<button type="button" class="ord-opt' + (String(o.v) === String(pickup) ? ' on' : '') + (o.full || o.closed ? ' off' : '') + '" data-pickup="' + o.v + '"' + (o.full || o.closed ? ' disabled' : '') + '>' +
          o.t + '<small>' + o.s + '</small></button>';
      }).join('') +
        '<label class="ord-opt ord-at' + (isAt ? ' on' : '') + '">К точному времени' +
          '<input type="time" id="ordAt" value="' + (isAt ? pickup.slice(3) : defaultAt()) + '" step="300"></label>' +
      '</div>' +

      (slotBusy ? '<div class="ord-paused">На ' + clock(arrive) + ' все места заняты. Ближайшее свободное время — <b>' + clock(free) + '</b>.' +
        '<button type="button" class="ord-fix" data-useat="' + clock(free) + '">Выбрать ' + clock(free) + '</button></div>' : '') +
      (closed ? '<div class="ord-paused">К ' + clock(arrive) + ' кафе закрыто. Работаем ' + hoursText() + '. Выберите другое время.</div>' : '') +

      (carOn() ? (function () {
        var car = load('car', {});
        return '<div class="ord-label">Как заберёте</div>' +
          '<div class="ord-options ord-how">' +
            '<button type="button" class="ord-opt' + (toCar ? '' : ' on') + '" data-car="0">Зайду сам<small>на выдаче</small></button>' +
            '<button type="button" class="ord-opt' + (toCar ? ' on' : '') + '" data-car="1">Вынесите к машине<small>не выхожу из авто</small></button>' +
          '</div>' +
          (toCar ? '<div class="row2 ord-car">' +
            '<div class="field"><label for="ordPlate">Номер машины</label><input id="ordPlate" type="text" maxlength="12" autocomplete="off" placeholder="123 ABC 01" value="' + esc(car.plate || '') + '"></div>' +
            '<div class="field"><label for="ordCarNote">Цвет и марка</label><input id="ordCarNote" type="text" maxlength="40" placeholder="Белая Camry" value="' + esc(car.note || '') + '"></div>' +
          '</div>' + (cfg.carHint ? '<div class="ord-hint">' + esc(cfg.carHint) + '</div>' : '') : '');
      })() : '') +

      /* Главное объяснение: когда кухня начнёт и почему еда будет горячей */
      '<div class="ord-plan">' +
        '<div class="ord-plan-row"><span>Кухня начнёт</span><b>' + (startsNow ? 'сразу после оплаты' : 'в ' + clock(start)) + '</b></div>' +
        '<div class="ord-plan-row"><span>Будет готово и упаковано</span><b>к ' + clock(arrive) + '</b></div>' +
        '<div class="ord-plan-note">' + (startsNow
          ? 'Готовим ' + prepTime() + ' мин' + (s.busyMin ? ' (сейчас загрузка, +' + s.busyMin + ' мин)' : '') + '. '
          : 'Не начинаем раньше времени — донер не остынет, пока вы в пути. ') +
          'Готовый заказ держим горячим ' + hold + ' мин. Опаздываете — нажмёте «+10 мин», и кухня сдвинет старт.</div>' +
      '</div>' +

      '<div class="row2">' +
        '<div class="field"><label for="ordName">Имя</label><input id="ordName" type="text" autocomplete="name" placeholder="Как к вам обращаться" value="' + esc(saved.name || '') + '"></div>' +
        '<div class="field"><label for="ordPhone">Телефон</label><input id="ordPhone" type="tel" autocomplete="tel" placeholder="+7 701 234 56 78" value="' + esc(saved.phone || '') + '"></div>' +
      '</div>' +
      (payment === 'kaspi' ? '<div class="ord-hint ord-phone-hint">На этот номер придёт счёт Kaspi — укажите тот, к которому привязан ваш Kaspi.</div>' : '') +
      '<div class="field"><label for="ordNote">Комментарий <span class="field-opt">— необязательно</span></label>' +
        '<input id="ordNote" type="text" maxlength="200" placeholder="Без лука, острее, приборы не нужны…" value="' + esc(load('note', '')) + '"></div>' +

      '<div class="ord-label">Оплата</div>' +
      '<div class="ord-options ord-pay">' + pays.map(function (p) {
        return '<button type="button" class="ord-opt' + (p === payment ? ' on' : '') + '" data-pay="' + p + '">' +
          PAYMENTS[p].title + '<small>' + PAYMENTS[p].note + '</small></button>';
      }).join('') + '</div>' +

      /* Правила показываем до оплаты — потом не будет споров на выдаче */
      (payment === 'pickup' ? '' :
      '<div class="ord-rules"><b>Отмена и возврат</b><ul>' +
        '<li>До ' + (startsNow ? 'начала готовки' : clock(start) + ', пока кухня не начала,') + ' отмена бесплатная — вернём всю сумму.</li>' +
        '<li>Кухня начала готовить — заказ уже не отменяется.</li>' +
        '<li>Кафе не может приготовить — вернём деньги полностью.</li>' +
      '</ul></div>') +

      '<div class="form-error" id="ordError">' + (error ? esc(error) : '') + '</div>' +
      '<button class="btn ord-submit" type="button" id="ordSubmit"' + (blocked ? ' disabled' : '') + '>' +
        (payment === 'pickup' ? 'Отправить заказ · ' : payment === 'kaspi' ? 'Заказать · счёт Kaspi на ' : 'Оплатить ') + money(total()) + '</button>' +
      '<div class="ord-demo">' + (payment === 'kaspi'
        ? 'Оплата идёт напрямую кафе через Kaspi. Кухня начнёт только после оплаты.'
        : (Preorders.live ? 'Заказ уйдёт на кухню. Оплата на кассе при получении.' : 'Демо: деньги не списываются.')) + '</div>';

    body.querySelectorAll('[data-minus]').forEach(function (b) {
      b.addEventListener('click', function () {
        var n = b.getAttribute('data-minus'); keepFields(); setQty(n, qtyOf(n) - 1);
        if (cart.length) renderCheckout(); else close();
      });
    });
    body.querySelectorAll('[data-plus]').forEach(function (b) {
      b.addEventListener('click', function () { var n = b.getAttribute('data-plus'); keepFields(); setQty(n, qtyOf(n) + 1); renderCheckout(); });
    });
    body.querySelectorAll('[data-pickup]').forEach(function (b) {
      b.addEventListener('click', function () { var v = b.getAttribute('data-pickup'); pickup = v === 'asap' ? 'asap' : Number(v); keepFields(); renderCheckout(); });
    });
    var at = document.getElementById('ordAt');
    function useAt() { if (at.value) { pickup = 'at:' + at.value; keepFields(); renderCheckout(); } }
    at.addEventListener('change', useAt);
    at.addEventListener('click', function () { if (!isAt) useAt(); });
    body.querySelectorAll('[data-add]').forEach(function (b) {
      b.addEventListener('click', function () { keepFields(); add(findDish(b.getAttribute('data-add'))); renderCheckout(); });
    });
    body.querySelectorAll('[data-dropstop]').forEach(function (b) {
      b.addEventListener('click', function () {
        keepFields();
        cart = cart.filter(function (i) { return !isStopped(i.name); });
        changed();
        if (cart.length) renderCheckout(); else close();
      });
    });
    body.querySelectorAll('[data-useat]').forEach(function (b) {
      b.addEventListener('click', function () { pickup = 'at:' + b.getAttribute('data-useat'); keepFields(); renderCheckout(); });
    });
    body.querySelectorAll('[data-pay]').forEach(function (b) {
      b.addEventListener('click', function () { payment = b.getAttribute('data-pay'); keepFields(); renderCheckout(); });
    });
    body.querySelectorAll('[data-car]').forEach(function (b) {
      b.addEventListener('click', function () { toCar = b.getAttribute('data-car') === '1'; keepFields(); renderCheckout(); });
    });
    document.getElementById('ordSubmit').addEventListener('click', submit);
  }

  /* При перерисовке не теряем то, что гость уже ввёл */
  function keepFields() {
    var n = document.getElementById('ordName'), p = document.getElementById('ordPhone'), c = document.getElementById('ordNote');
    if (n && p) save('guest', { name: n.value.trim(), phone: p.value.trim() });
    if (c) save('note', c.value.trim());
    var pl = document.getElementById('ordPlate'), cn = document.getElementById('ordCarNote');
    if (pl && cn) save('car', { plate: pl.value.trim().toUpperCase(), note: cn.value.trim() });
  }

  function submit() {
    var name = document.getElementById('ordName').value.trim();
    var phone = document.getElementById('ordPhone').value.trim();
    var note = document.getElementById('ordNote').value.trim();
    var err = document.getElementById('ordError');
    if (name.length < 2) { err.textContent = 'Введите имя'; return; }
    if (String(phone).replace(/\D/g, '').length < 10) { err.textContent = 'Введите телефон полностью'; return; }
    var car = null;
    if (toCar && carOn()) {
      keepFields(); car = load('car', {});
      if (String(car.plate || '').replace(/\s/g, '').length < 3) { err.textContent = 'Введите номер машины — по нему вас найдут'; return; }
    }
    var at0 = Date.now() + pickupMinutes(pickup) * 60000;
    save('guest', { name: name, phone: phone });
    if (cart.some(function (i) { return isStopped(i.name); }) || Preorders.slotFull(venue.id, at0) || !isOpenAt(at0) || shop().paused) {
      save('note', note); renderCheckout(); return;     // что-то изменилось, пока гость вводил данные
    }
    Preorders.askNotify();   // спросим разрешение сейчас, пока гость нажал кнопку

    var btn = document.getElementById('ordSubmit');
    btn.disabled = true;
    btn.textContent = payment === 'card' ? 'Проводим оплату…' : 'Отправляем заказ…';

    /* Токен «не робот» берём до оплаты: без него сервер заказ не примет */
    var human = (typeof OrynStore !== 'undefined' && OrynStore.humanToken) ? OrynStore.humanToken() : Promise.resolve(null);
    human.then(function (token) { pay(function () {
      var now = Date.now();
      var mins = pickupMinutes(pickup);
      var order = {
        id: Preorders.newId('o'),
        number: String(Math.floor(100 + Math.random() * 900)),
        items: cart.slice(), total: total(), name: name, phone: phone, note: note,
        payment: payment, paid: payment === 'card',
        createdAt: now, readyAt: now + mins * 60000, prep: prepTime(),
        wish: pickup === 'asap' ? 'asap' : 'eta',
        code: pickupCode(),
        status: 'scheduled'
      };
      if (car) order.car = { plate: car.plate.slice(0, 12), note: String(car.note || '').slice(0, 40) };
      if (token) order.humanToken = token;   // сервер проверит у Cloudflare и не сохранит
      /* Kaspi: заказ ждёт, пока кассир выставит счёт и подтвердит оплату */
      if (payment === 'kaspi') { order.status = 'awaiting'; order.payDue = now + (cfg.payMin || 5) * 60000; }
      order.log = [{ status: order.status, at: now }];
      Preorders.upsert(venue.id, order);
      if (window.TableService) TableService.ledgerAdd(venue.id, { kind: 'takeaway', phone: phone, name: name, amount: order.total, ref: order.id,
        text: 'Навынос №' + order.number + ': ' + order.items.map(function (i) { return i.name + ' × ' + i.qty; }).join(', ') });
      save('last', order.id);
      save('history', cart.map(function (i) { return { name: i.name, qty: i.qty }; }));   // для «Повторить прошлый заказ»
      save('note', '');
      cart = [];
      pickup = 'asap';
      changed();
      lastSeen[order.id] = order.status;
      /* В рабочей версии: POST /api/orders → экран кафе + SMS/WhatsApp гостю */
      renderStatus(order.id);
    }); });
  }

  /* Код выдачи: 4 цифры. Гость называет его на кассе, кафе видит такой же у заказа. */
  function pickupCode() {
    try {
      var a = new Uint32Array(1); crypto.getRandomValues(a);
      return String(1000 + a[0] % 9000);
    } catch (e) { return String(1000 + Math.floor(Math.random() * 9000)); }
  }

  /* Kaspi: оплату подтверждает кафе (Preorders.markPaid), здесь только отправка.
     Карта — демонстрация; интернет-эквайринг подключается здесь. */
  function pay(done) { setTimeout(done, payment === 'card' ? 1300 : 500); }


  /* ------------------------------------------------------------------------
     3. СТАТУС ЗАКАЗА: в очереди → готовится → готов → выдан
     ------------------------------------------------------------------------
     Статус берём из общей очереди: его меняет кафе на своём экране.
     Гость может сдвинуть время («Задерживаюсь») и сообщить «Я на месте».
     ------------------------------------------------------------------------ */
  var timer = null, shownId = null;

  function renderStatus(id) {
    view = 'status';
    shownId = id;
    clearInterval(timer);
    draw();
    /* Раз в секунду обновляем только отсчёт оплаты; весь экран перерисовываем,
       лишь когда что-то изменилось, — иначе кнопка пропадала бы из-под пальца. */
    timer = setInterval(function () {
      if (!overlay.classList.contains('open')) return;
      var o = settle(Preorders.get(venue.id, shownId));
      var left = document.getElementById('ordPayLeft');
      if (o && left) left.textContent = payLeft(o);
      if (!o || stamp(o) !== drawn) draw();
    }, 1000);
  }
  var drawn = '', armed = 0;
  function stamp(o) {
    var now = Date.now();
    return [Preorders.effectiveStatus(o, now), o.readyAt, o.arrived, o.invoiced, o.refund, o.rejected, Math.floor(now / 60000)].join('|');
  }
  function payLeft(o) {
    var left = Math.max(0, o.payDue - Date.now());
    return Math.floor(left / 60000) + ':' + String(Math.floor(left / 1000) % 60).padStart(2, '0');
  }

  function draw() {
    var order = settle(Preorders.get(venue.id, shownId));
    if (!order) { close(); return; }
    var now = Date.now();
    var st = Preorders.effectiveStatus(order, now);
    drawn = stamp(order);
    if (order.rejected) { drawRejected(order); return; }
    if (st === 'awaiting' || st === 'cancelled') { drawPayment(order, st, now); return; }
    var start = Preorders.startAt(order);
    var left = Math.max(0, Math.ceil((order.readyAt - now) / 60000));
    var hold = shop().holdMin || cfg.holdMin || 15;
    var progress = st === 'picked' || st === 'ready' ? 1 : Math.min(1, (now - order.createdAt) / Math.max(1, order.readyAt - order.createdAt));

    var headline = {
      scheduled: 'Будет готов к <b>' + clock(order.readyAt) + '</b>' +
                 (order.shifted ? '<small>Оплата пришла позже, поэтому время сдвинулось.</small>' : '') +
                 '<small>Кухня начнёт в ' + clock(start) + ' — через ' + Math.max(1, Math.ceil((start - now) / 60000)) + ' мин</small>',
      cooking:   'Готовим · будет к <b>' + clock(order.readyAt) + '</b><small>ещё ~' + left + ' мин</small>',
      ready:     '<b>Готов!</b> Покажите номер на выдаче<small>Держим горячим до ' + clock(Math.max(order.readyAt, order.doneAt || 0) + hold * 60000) + '</small>',
      picked:    'Заказ выдан. Приятного аппетита!'
    }[st];

    var late = st === 'scheduled' || st === 'cooking';
    body.innerHTML =
      '<div class="ord-status">' +
        '<div class="ord-num-label">Номер заказа</div>' +
        '<div class="ord-num">' + esc(order.number) + '</div>' +
        '<div class="ord-ready">' + headline + '</div>' +
        (order.code && st !== 'picked' ? '<div class="ord-code"><span>Код выдачи</span><b>' + esc(order.code) + '</b></div>' : '') +
        '<div class="ord-progress"><span style="width:' + Math.round(progress * 100) + '%"></span></div>' +
        '<ol class="ord-steps">' +
          step(true, order.paid ? 'Оплачен' : 'Принят') +
          step(st !== 'scheduled', st === 'scheduled' ? 'Старт в ' + clock(start) : 'Готовится') +
          step(st === 'ready' || st === 'picked', 'Упакован') +
          step(st === 'picked', 'Выдан') +
        '</ol>' +
        (order.car && st !== 'picked' ? '<div class="ord-carline">Вынесем к машине: <b>' + esc(order.car.plate) + '</b>' + (order.car.note ? ' · ' + esc(order.car.note) : '') + '</div>' : '') +
        (order.arrived && st !== 'picked' ? '<div class="ord-arrived">' + (order.car
          ? 'Кафе знает, что вы подъехали — вынесут к машине, как только будет готово.'
          : 'Кафе знает, что вы на месте — заказ вынесут на выдачу.') + '</div>' : '') +
        (late && !order.arrived
          ? '<div class="ord-label">Задерживаетесь? Кухня сдвинет старт</div>' +
            '<div class="ord-late">' +
              [5, 10, 15].map(function (m) { return '<button type="button" class="ord-opt" data-late="' + m + '">+' + m + ' мин<small>опоздаю</small></button>'; }).join('') +
            '</div>' +
            (st === 'cooking' ? '<div class="ord-hint">Кухня уже готовит — сдвинем выдачу и подержим заказ горячим.</div>' : '')
          : '') +
        '<div class="done-box">' + order.items.map(function (i) {
          return '<div>' + esc(i.name) + ' × ' + i.qty + '</div>';
        }).join('') + (order.note ? '<div><b>Комментарий:</b> ' + esc(order.note) + '</div>' : '') + '</div>' +
        (st === 'picked' ? '' : '<button class="btn" type="button" id="ordHere">' +
          (order.arrived ? (st === 'ready' ? 'Я забрал заказ' : (order.car ? 'Жду в машине' : 'Жду у выдачи')) : (order.car ? 'Я подъехал' : 'Я на месте')) + '</button>') +
        ((venue.contacts || {}).map2gis ? '<a class="btn btn-ghost" target="_blank" rel="noopener" href="' + esc(venue.contacts.map2gis) + '">Маршрут в 2ГИС</a>' : '') +
        '<button class="btn btn-ghost" type="button" id="ordNew">' + (st === 'picked' ? 'Новый заказ' : 'Свернуть') + '</button>' +
        (st === 'scheduled' && order.paid
          ? '<button class="ord-cancel" type="button" id="ordCancel">Отменить заказ и вернуть ' + money(order.total) + '</button>' +
            '<div class="ord-demo">Отмена с возвратом возможна до ' + clock(start) + ', пока кухня не начала готовить.</div>'
          : st === 'scheduled' ? '<button class="ord-cancel" type="button" id="ordCancel">Отменить заказ</button>'
          : st === 'cooking' ? '<div class="ord-demo">Кухня уже готовит — заказ не отменяется.</div>' : '') +
        '<div class="ord-demo">Демо: если экран кафе не открыт, статусы меняются сами по времени.</div>' +
      '</div>';
    bindCancel(order);

    body.querySelectorAll('[data-late]').forEach(function (b) {
      b.addEventListener('click', function () {
        var m = Number(b.getAttribute('data-late'));
        Preorders.update(venue.id, order.id, { readyAt: order.readyAt + m * 60000, lateBy: (order.lateBy || 0) + m });
        draw(); renderBar();
      });
    });
    var here = document.getElementById('ordHere');
    if (here) here.addEventListener('click', function () {
      if (!order.arrived) Preorders.update(venue.id, order.id, { arrived: true, arrivedAt: Date.now() });
      else if (st === 'ready') Preorders.update(venue.id, order.id, { status: 'picked' });
      draw(); renderBar();
    });
    document.getElementById('ordNew').addEventListener('click', function () {
      if (st === 'picked') save('last', null);
      close(); renderBar();
    });
  }
  function step(done, text) { return '<li class="' + (done ? 'ok' : '') + '">' + text + '</li>'; }

  /* Отмена в два касания, без системных окон: первое — «Точно?», второе — отмена */
  function bindCancel(order) {
    var c = document.getElementById('ordCancel');
    if (!c) return;
    function arm() { c.classList.add('sure'); c.textContent = 'Точно отменить? Нажмите ещё раз'; }
    if (Date.now() - armed < 8000) arm();
    c.addEventListener('click', function () {
      if (!c.classList.contains('sure')) { armed = Date.now(); arm(); return; }
      armed = 0;
      var fresh = Preorders.get(venue.id, order.id);
      if (fresh && Preorders.canCancel(fresh)) Preorders.cancel(venue.id, order.id, 'guest');
      draw(); renderBar();
    });
  }

  /* Экран «ждём оплату» и экран отменённого заказа */
  /* Сервер не принял заказ: объясняем почему и что делать */
  function drawRejected(order) {
    var tel = venue.contacts && venue.contacts.phone;
    var why = {
      not_human:    'Не удалось проверить, что вы не робот. Обновите страницу и оформите заказ ещё раз.',
      venue_closed: 'Это заведение пока не принимает заказы через сайт.',
      unknown_item: 'Меню обновилось, одного из блюд больше нет. Соберите заказ заново.',
      menu_missing: 'Это заведение пока не принимает заказы через сайт.',
      bad_qty:      'Слишком большое количество одного блюда. Уменьшите и попробуйте снова.',
      limit_venue:  'Сейчас очень много заказов. Попробуйте через несколько минут.',
      paused:       'Кафе временно не принимает предзаказы — большая очередь на месте. Попробуйте через 10–15 минут.',
      item_stopped: 'Одно из блюд только что закончилось. Откройте меню и соберите заказ заново.',
      slot_full:    'На это время только что заняли последнее место. Выберите другое время.',
      bad_time:     'Это время слишком далеко. Выберите время в ближайшие сутки.',
      limit_phone:  'С этого номера уже несколько неоплаченных заказов. Подождите пару минут.'
    }[order.rejected] || 'Заказ не отправлен. Попробуйте ещё раз.';
    body.innerHTML = '<div class="ord-status">' +
      '<div class="ord-num-label">Заказ не принят</div>' +
      '<div class="ord-ready">' + esc(why) + (tel ? '<small>Можно заказать по телефону: ' + esc(tel) + '</small>' : '') + '</div>' +
      '</div>';
  }

  function drawPayment(order, st, now) {
    var html;
    if (st === 'awaiting') {
      html =
        '<div class="ord-num-label">Заказ №' + esc(order.number) + ' · ждём оплату</div>' +
        '<div class="ord-num ord-sum">' + money(order.total) + '</div>' +
        '<div class="ord-ready">' + (order.invoiced
          ? '<b>Счёт отправлен в Kaspi</b><small>Откройте приложение Kaspi.kz и подтвердите оплату. Счёт на номер ' + esc(order.phone) + '.</small>'
          : 'Кафе выставляет счёт в Kaspi<small>Он придёт в приложение Kaspi.kz на номер ' + esc(order.phone) + '. Обычно это меньше минуты.</small>') + '</div>' +
        '<ol class="ord-steps">' +
          step(true, 'Заказ принят') + step(!!order.invoiced, 'Счёт Kaspi') + step(false, 'Оплата') + step(false, 'Кухня к ' + clock(order.readyAt)) +
        '</ol>' +
        '<div class="ord-plan">' +
          '<div class="ord-plan-row"><span>Оплатить до</span><b>' + clock(order.payDue) + ' · осталось <span id="ordPayLeft">' + payLeft(order) + '</span></b></div>' +
          '<div class="ord-plan-note">Кухня начнёт только после оплаты. Не оплатите вовремя — заказ снимется сам, деньги не спишутся.</div>' +
        '</div>' +
        (cfg.kaspiPayUrl ? '<a class="btn" target="_blank" rel="noopener" href="' + esc(cfg.kaspiPayUrl) + '">Оплатить в Kaspi</a>' : '') +
        '<button class="btn btn-ghost" type="button" id="ordNew">Свернуть</button>' +
        '<button class="ord-cancel" type="button" id="ordCancel">Отменить заказ</button>' +
        '<div class="ord-demo">Демо: если экран кафе не открыт, оплата засчитывается сама через несколько секунд.</div>';
    } else {
      var why = { guest: 'Вы отменили заказ', cafe: 'Кафе не сможет приготовить заказ', timeout: 'Счёт не оплачен вовремя' }[order.cancelledBy] || 'Заказ отменён';
      var refund = order.refund === 'done' ? '<b>Возврат ' + money(order.total) + ' оформлен</b><small>Деньги вернутся на ваш Kaspi Gold. Обычно это занимает несколько минут.</small>'
                 : order.refund === 'due' ? 'Вернём <b>' + money(order.total) + '</b><small>Кафе оформит возврат в Kaspi на тот же счёт, с которого вы платили.</small>'
                 : '<small>Деньги не списывались.</small>';
      html =
        '<div class="ord-num-label">Заказ №' + esc(order.number) + ' отменён</div>' +
        '<div class="ord-ready ord-cancelled">' + why + '</div>' +
        '<div class="ord-ready">' + refund + '</div>' +
        '<button class="btn" type="button" id="ordNew">Новый заказ</button>';
    }
    body.innerHTML = '<div class="ord-status">' + html + '</div>';
    bindCancel(order);
    document.getElementById('ordNew').addEventListener('click', function () {
      if (st === 'cancelled') save('last', null);
      close(); renderBar();
    });
  }

  /* Уведомления гостю, даже если окно свёрнуто: «начали готовить», «готово» */
  var lastSeen = {};
  var rulesSig = '';
  function watch() {
    applyStop();
    listeners.forEach(function (fn) { fn(); });     // меню перерисует «Нет в наличии»
    /* Кафе поставило паузу, блюдо на стоп или заняли слот, пока гость собирает заказ */
    var sig = JSON.stringify([shop().paused, shop().stop, shop().slotCap, shop().busyMin, shop().car,
      Preorders.slotFull(venue.id, Date.now() + pickupMinutes(pickup) * 60000)]);
    if (toCar && !carOn()) toCar = false;
    if (sig !== rulesSig) {
      var first = rulesSig === '';
      rulesSig = sig;
      if (!first && view === 'checkout' && overlay.classList.contains('open') && cart.length) { keepFields(); renderCheckout(); }
    }
    var o = activeOrder();
    renderBar();
    if (!o) return;
    var st = Preorders.effectiveStatus(o);
    var prev = lastSeen[o.id];
    lastSeen[o.id] = st;
    if (!prev || prev === st) return;
    if (prev === 'awaiting' && st === 'scheduled') Preorders.notify(venue.name + ': оплата получена', 'Заказ №' + o.number + ' будет готов к ' + clock(o.readyAt));
    if (st === 'cancelled' && o.cancelledBy !== 'guest') Preorders.notify(venue.name + ': заказ отменён', o.cancelledBy === 'cafe' ? 'Кафе вернёт деньги полностью' : 'Счёт не оплачен вовремя');
    if (st === 'cooking') Preorders.notify(venue.name + ': начали готовить', 'Заказ №' + o.number + ' будет готов к ' + clock(o.readyAt));
    if (st === 'ready') { Preorders.notify(venue.name + ': заказ готов', 'Заказ №' + o.number + ' упакован и ждёт вас'); Preorders.beep(2, 990); }
    if (overlay.classList.contains('open') && shownId === o.id) draw();
  }


  /* ------------------------------------------------------------------------
     4. ЗАПУСК
     ------------------------------------------------------------------------ */
  function init(v) {
    venue = v;
    cfg = v.order || {};
    if (!cfg.takeaway) return false;
    applyStop();
    cart = load('cart', []).filter(function (i) { var d = findDish(i.name); return d && !d.stop; });

    bar = document.createElement('button');
    bar.type = 'button';
    bar.className = 'ord-bar';
    bar.setAttribute('aria-label', 'Открыть заказ навынос');
    bar.addEventListener('click', open);
    document.body.appendChild(bar);

    overlay = document.createElement('div');
    overlay.className = 'overlay';
    overlay.innerHTML = '<div class="modal ord-modal"><button class="close-btn" type="button" aria-label="Закрыть">&times;</button>' +
                        '<div class="modal-body" id="ordBody"></div></div>';
    document.body.appendChild(overlay);
    body = overlay.querySelector('#ordBody');
    overlay.querySelector('.close-btn').addEventListener('click', close);
    overlay.addEventListener('click', function (e) { if (e.target === overlay) close(); });
    document.addEventListener('keydown', function (e) { if (e.key === 'Escape' && overlay.classList.contains('open')) close(); });

    renderBar();
    Preorders.startSync(venue.id);
    var o = activeOrder();
    if (o) lastSeen[o.id] = Preorders.effectiveStatus(o);
    Preorders.onChange(venue.id, watch);      // кафе нажало «Начали» / «Готово» в другой вкладке
    setInterval(watch, 10000);                // статусы по времени
    return true;
  }

  return {
    init: init,
    add: add,
    open: open,
    qtyOf: qtyOf,
    isStopped: isStopped,
    setQty: setQty,
    onChange: function (fn) { listeners.push(fn); },
    enabled: function () { return !!(cfg && cfg.takeaway); }
  };
})();
