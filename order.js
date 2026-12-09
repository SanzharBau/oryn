/* ============================================================================
   ORDER.JS — ПРЕДЗАКАЗ НАВЫНОС «КО ВРЕМЕНИ ПРИХОДА»
   ----------------------------------------------------------------------------
   Сценарий: человек выехал с работы, по дороге открыл меню, собрал донер,
   выбрал «буду через 25 минут» (или точное время, например 19:10) и оплатил.
   Кухня НЕ начинает сразу: она стартует за время приготовления до его
   приезда, поэтому донер горячий ровно к моменту, когда гость заходит.
   Опаздывает — жмёт «Задерживаюсь +10», и кухня сдвигает старт.

   Включается в venues.js у заведения:
       order: { takeaway: true, prepMin: 10, holdMin: 15, payments: ['kaspi', 'card'] }

   Очередь заказов и статусы — в preorders.js (общая с экраном кафе
   preorders.html). Пока без сервера и без настоящей оплаты: всё в браузере,
   «оплата» — демонстрация. Kaspi Pay подключается в функции pay().

   Подключение: <script src="preorders.js"></script><script src="order.js"></script>
   после venues.js и app.js.
   ============================================================================ */

var Order = (function () {

  var venue = null, cfg = null;
  var cart = [];            // [{ name, price, qty }]
  var listeners = [];
  var pickup = 'asap';      // 'asap', число минут или 'at:19:10'
  var payment = null;

  var PAYMENTS = {
    kaspi:  { title: 'Kaspi Pay',        note: 'Подтвердите оплату в приложении Kaspi' },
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
    if (p === 'asap') return soonest();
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
        (st === 'ready' ? 'готов, ждёт вас' : st === 'cooking' ? 'готовится, будет к ' + clock(o.readyAt)
          : 'старт готовки в ' + clock(Preorders.startAt(o)) + ', к ' + clock(o.readyAt)) + '</span>' +
        '<span class="ord-bar-go">Статус</span>';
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

  function open() {
    if (!cart.length) { var o = activeOrder(); if (o) { renderStatus(o.id); show(); } return; }
    renderCheckout();
    show();
  }
  function show() { overlay.classList.add('open'); document.body.classList.add('no-scroll'); }
  function close() { overlay.classList.remove('open'); document.body.classList.remove('no-scroll'); }

  function pickupOptions() {
    var first = soonest();
    var list = [{ v: 'asap', t: 'Как можно скорее' }];
    [15, 20, 30, 45].forEach(function (m) { if (m > first + 2) list.push({ v: m, t: 'Буду через ' + m + ' мин' }); });
    return list.map(function (o) {
      o.s = 'к ' + clock(Date.now() + pickupMinutes(o.v) * 60000);
      return o;
    });
  }

  /* Ближайшее «красивое» время для поля «К точному времени» */
  function defaultAt() {
    var d = new Date(Date.now() + (soonest() + 10) * 60000);
    d.setMinutes(Math.ceil(d.getMinutes() / 5) * 5);
    return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
  }

  function renderCheckout(error) {
    var s = shop();
    var pays = cfg.payments || ['kaspi', 'card'];
    if (!payment || pays.indexOf(payment) === -1) payment = pays[0];
    var saved = load('guest', {});
    var isAt = typeof pickup === 'string' && pickup.indexOf('at:') === 0;
    var mins = pickupMinutes(pickup);
    var arrive = Date.now() + mins * 60000;
    var start = arrive - (prepTime() + Preorders.PACK_MIN) * 60000;
    var startsNow = start - Date.now() < 60000;
    var hold = s.holdMin || cfg.holdMin || 15;

    body.innerHTML =
      '<h2>Заказ навынос</h2>' +
      '<div class="modal-sub">' + esc(venue.name) + ' · ' + esc((venue.contacts || {}).address || venue.location) + '</div>' +

      (s.paused ? '<div class="ord-paused">Сейчас кафе не принимает предзаказы — большая очередь на месте. Попробуйте через 10–15 минут.</div>' : '') +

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

      '<div class="ord-label">Когда будете в кафе</div>' +
      '<div class="ord-options">' + pickupOptions().map(function (o) {
        return '<button type="button" class="ord-opt' + (String(o.v) === String(pickup) ? ' on' : '') + '" data-pickup="' + o.v + '">' +
          o.t + '<small>' + o.s + '</small></button>';
      }).join('') +
        '<label class="ord-opt ord-at' + (isAt ? ' on' : '') + '">К точному времени' +
          '<input type="time" id="ordAt" value="' + (isAt ? pickup.slice(3) : defaultAt()) + '" step="300"></label>' +
      '</div>' +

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
      '<div class="field"><label for="ordNote">Комментарий <span class="field-opt">— необязательно</span></label>' +
        '<input id="ordNote" type="text" maxlength="200" placeholder="Без лука, острее, приборы не нужны…" value="' + esc(load('note', '')) + '"></div>' +

      '<div class="ord-label">Оплата</div>' +
      '<div class="ord-options ord-pay">' + pays.map(function (p) {
        return '<button type="button" class="ord-opt' + (p === payment ? ' on' : '') + '" data-pay="' + p + '">' +
          PAYMENTS[p].title + '<small>' + PAYMENTS[p].note + '</small></button>';
      }).join('') + '</div>' +

      '<div class="form-error" id="ordError">' + (error ? esc(error) : '') + '</div>' +
      '<button class="btn ord-submit" type="button" id="ordSubmit"' + (s.paused ? ' disabled' : '') + '>' +
        (payment === 'pickup' ? 'Отправить заказ · ' : 'Оплатить ') + money(total()) + '</button>' +
      '<div class="ord-demo">Демо: деньги не списываются.</div>';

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
    body.querySelectorAll('[data-pay]').forEach(function (b) {
      b.addEventListener('click', function () { payment = b.getAttribute('data-pay'); keepFields(); renderCheckout(); });
    });
    document.getElementById('ordSubmit').addEventListener('click', submit);
  }

  /* При перерисовке не теряем то, что гость уже ввёл */
  function keepFields() {
    var n = document.getElementById('ordName'), p = document.getElementById('ordPhone'), c = document.getElementById('ordNote');
    if (n && p) save('guest', { name: n.value.trim(), phone: p.value.trim() });
    if (c) save('note', c.value.trim());
  }

  function submit() {
    var name = document.getElementById('ordName').value.trim();
    var phone = document.getElementById('ordPhone').value.trim();
    var note = document.getElementById('ordNote').value.trim();
    var err = document.getElementById('ordError');
    if (name.length < 2) { err.textContent = 'Введите имя'; return; }
    if (String(phone).replace(/\D/g, '').length < 10) { err.textContent = 'Введите телефон полностью'; return; }
    save('guest', { name: name, phone: phone });
    Preorders.askNotify();   // спросим разрешение сейчас, пока гость нажал кнопку

    var btn = document.getElementById('ordSubmit');
    btn.disabled = true;
    btn.textContent = payment === 'kaspi' ? 'Ждём подтверждения в Kaspi…' : payment === 'card' ? 'Проводим оплату…' : 'Отправляем…';

    pay(function () {
      var now = Date.now();
      var mins = pickupMinutes(pickup);
      var order = {
        id: 'o' + now.toString(36),
        number: String(Math.floor(100 + Math.random() * 900)),
        items: cart.slice(), total: total(), name: name, phone: phone, note: note,
        payment: payment, paid: payment !== 'pickup',
        createdAt: now, readyAt: now + mins * 60000, prep: prepTime(),
        wish: pickup === 'asap' ? 'asap' : 'eta',
        status: 'scheduled', log: [{ status: 'scheduled', at: now }]
      };
      Preorders.upsert(venue.id, order);
      save('last', order.id);
      save('note', '');
      cart = [];
      pickup = 'asap';
      changed();
      /* В рабочей версии: POST /api/orders → экран кафе + SMS/WhatsApp гостю */
      renderStatus(order.id);
    });
  }

  /* Демонстрация оплаты. Настоящий Kaspi Pay / эквайринг подключается здесь. */
  function pay(done) { setTimeout(done, 1300); }


  /* ------------------------------------------------------------------------
     3. СТАТУС ЗАКАЗА: в очереди → готовится → готов → выдан
     ------------------------------------------------------------------------
     Статус берём из общей очереди: его меняет кафе на своём экране.
     Гость может сдвинуть время («Задерживаюсь») и сообщить «Я на месте».
     ------------------------------------------------------------------------ */
  var timer = null, shownId = null;

  function renderStatus(id) {
    shownId = id;
    clearInterval(timer);
    draw();
    timer = setInterval(function () { if (overlay.classList.contains('open')) draw(); }, 5000);
  }

  function draw() {
    var order = Preorders.get(venue.id, shownId);
    if (!order) { close(); return; }
    var now = Date.now();
    var st = Preorders.effectiveStatus(order, now);
    var start = Preorders.startAt(order);
    var left = Math.max(0, Math.ceil((order.readyAt - now) / 60000));
    var hold = shop().holdMin || cfg.holdMin || 15;
    var progress = st === 'picked' || st === 'ready' ? 1 : Math.min(1, (now - order.createdAt) / Math.max(1, order.readyAt - order.createdAt));

    var headline = {
      scheduled: 'Будет готов к <b>' + clock(order.readyAt) + '</b>' +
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
        '<div class="ord-progress"><span style="width:' + Math.round(progress * 100) + '%"></span></div>' +
        '<ol class="ord-steps">' +
          step(true, order.paid ? 'Оплачен' : 'Принят') +
          step(st !== 'scheduled', st === 'scheduled' ? 'Старт в ' + clock(start) : 'Готовится') +
          step(st === 'ready' || st === 'picked', 'Упакован') +
          step(st === 'picked', 'Выдан') +
        '</ol>' +
        (order.arrived && st !== 'picked' ? '<div class="ord-arrived">Кафе знает, что вы на месте — заказ вынесут на выдачу.</div>' : '') +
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
          (order.arrived ? (st === 'ready' ? 'Я забрал заказ' : 'Жду у выдачи') : 'Я на месте') + '</button>') +
        ((venue.contacts || {}).map2gis ? '<a class="btn btn-ghost" target="_blank" rel="noopener" href="' + esc(venue.contacts.map2gis) + '">Маршрут в 2ГИС</a>' : '') +
        '<button class="btn btn-ghost" type="button" id="ordNew">' + (st === 'picked' ? 'Новый заказ' : 'Свернуть') + '</button>' +
        '<div class="ord-demo">Демо: если экран кафе не открыт, статусы меняются сами по времени.</div>' +
      '</div>';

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

  /* Уведомления гостю, даже если окно свёрнуто: «начали готовить», «готово» */
  var lastSeen = {};
  function watch() {
    var o = activeOrder();
    renderBar();
    if (!o) return;
    var st = Preorders.effectiveStatus(o);
    var prev = lastSeen[o.id];
    lastSeen[o.id] = st;
    if (!prev || prev === st) return;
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
    setQty: setQty,
    onChange: function (fn) { listeners.push(fn); },
    enabled: function () { return !!(cfg && cfg.takeaway); }
  };
})();
