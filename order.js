/* ============================================================================
   ORDER.JS — ПРЕДЗАКАЗ НАВЫНОС С ОПЛАТОЙ ОНЛАЙН
   ----------------------------------------------------------------------------
   Сценарий: человек выехал с работы, открыл меню, собрал заказ, выбрал
   «заберу через 20 минут» и оплатил. Кухня начинает готовить сразу после
   оплаты, гость подъезжает — заказ уже упакован. Без очереди и ожидания.

   Включается в venues.js у заведения:
       order: { takeaway: true, prepMin: 15, payments: ['kaspi', 'card'] }

   Пока без сервера и без настоящей оплаты: корзина и последний заказ
   хранятся в браузере (localStorage), «оплата» — демонстрация.
   Когда подключим Kaspi Pay, менять нужно только функцию pay().

   Подключение: <script src="order.js"></script> после venues.js и app.js.
   ============================================================================ */

var Order = (function () {

  var venue = null, cfg = null;
  var cart = [];            // [{ name, price, qty }]
  var listeners = [];
  var pickup = 'asap';      // 'asap' или число минут
  var payment = null;

  var PAYMENTS = {
    kaspi:  { title: 'Kaspi Pay',        note: 'Подтвердите оплату в приложении Kaspi' },
    card:   { title: 'Картой онлайн',    note: 'Visa, Mastercard, Apple Pay' },
    pickup: { title: 'При получении',    note: 'Кухня начнёт готовить после звонка администратора' }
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
  function clock(date) { return String(date.getHours()).padStart(2, '0') + ':' + String(date.getMinutes()).padStart(2, '0'); }

  function findDish(name) {
    var found = null;
    venue.menu.forEach(function (s) { s.items.forEach(function (d) { if (d.name === name) found = d; }); });
    return found;
  }

  function count() { return cart.reduce(function (s, i) { return s + i.qty; }, 0); }
  function total() { return cart.reduce(function (s, i) { return s + i.qty * priceNum(i.price); }, 0); }
  function qtyOf(name) { var i = cart.filter(function (x) { return x.name === name; })[0]; return i ? i.qty : 0; }

  /* Сколько готовить: самое долгое блюдо в заказе, но не меньше prepMin */
  function prepTime() {
    var longest = cart.reduce(function (m, i) { var d = findDish(i.name); return Math.max(m, minutes(d && d.cookTime)); }, 0);
    return Math.max(cfg.prepMin || 15, longest);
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
     1. ПЛАШКА КОРЗИНЫ ВНИЗУ ЭКРАНА
     ------------------------------------------------------------------------ */
  var bar;
  function renderBar() {
    if (!bar) return;
    var n = count();
    bar.classList.toggle('open', n > 0);
    document.body.classList.toggle('has-cart', n > 0);
    bar.innerHTML = n
      ? '<span class="ord-bar-info"><b>Навынос</b> · ' + n + ' ' + plural(n, 'позиция', 'позиции', 'позиций') +
        ' · готово через ~' + prepTime() + ' мин</span>' +
        '<span class="ord-bar-sum">' + money(total()) + '</span>' +
        '<span class="ord-bar-go">Оформить</span>'
      : '';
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
     2. ОКНО ЗАКАЗА: корзина → время → контакты → оплата → статус
     ------------------------------------------------------------------------ */
  var overlay, body;

  function open() {
    var last = load('last', null);
    if (!cart.length && last) { renderStatus(last); show(); return; }
    if (!cart.length) return;
    renderCheckout();
    show();
  }
  function show() { overlay.classList.add('open'); document.body.classList.add('no-scroll'); }
  function close() { overlay.classList.remove('open'); document.body.classList.remove('no-scroll'); }

  function pickupOptions() {
    var prep = prepTime();
    var list = [{ v: 'asap', t: 'Как можно скорее', s: '~' + prep + ' мин' }];
    [20, 30, 45, 60].forEach(function (m) { if (m > prep) list.push({ v: m, t: 'Через ' + m + ' мин', s: '' }); });
    var now = new Date();
    return list.map(function (o) {
      var mins = o.v === 'asap' ? prep : o.v;
      o.s = 'к ' + clock(new Date(now.getTime() + mins * 60000));
      return o;
    });
  }

  function renderCheckout(error) {
    if (pickup !== 'asap' && pickup <= prepTime()) pickup = 'asap';
    var pays = cfg.payments || ['kaspi', 'card'];
    if (!payment || pays.indexOf(payment) === -1) payment = pays[0];
    var saved = load('guest', {});

    body.innerHTML =
      '<h2>Заказ навынос</h2>' +
      '<div class="modal-sub">' + esc(venue.name) + ' · ' + esc((venue.contacts || {}).address || venue.location) + '</div>' +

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

      '<div class="ord-label">Когда заберёте</div>' +
      '<div class="ord-options">' + pickupOptions().map(function (o) {
        return '<button type="button" class="ord-opt' + (String(o.v) === String(pickup) ? ' on' : '') + '" data-pickup="' + o.v + '">' +
          o.t + '<small>' + o.s + '</small></button>';
      }).join('') + '</div>' +
      '<div class="ord-hint">Кухня начнёт готовить сразу после оплаты — к вашему приезду всё будет упаковано.</div>' +

      '<div class="row2">' +
        '<div class="field"><label for="ordName">Имя</label><input id="ordName" type="text" autocomplete="name" placeholder="Как к вам обращаться" value="' + esc(saved.name || '') + '"></div>' +
        '<div class="field"><label for="ordPhone">Телефон</label><input id="ordPhone" type="tel" autocomplete="tel" placeholder="+7 701 234 56 78" value="' + esc(saved.phone || '') + '"></div>' +
      '</div>' +
      '<div class="field"><label for="ordNote">Комментарий <span class="field-opt">— необязательно</span></label>' +
        '<input id="ordNote" type="text" maxlength="200" placeholder="Без лука, острее, приборы не нужны…"></div>' +

      '<div class="ord-label">Оплата</div>' +
      '<div class="ord-options ord-pay">' + pays.map(function (p) {
        return '<button type="button" class="ord-opt' + (p === payment ? ' on' : '') + '" data-pay="' + p + '">' +
          PAYMENTS[p].title + '<small>' + PAYMENTS[p].note + '</small></button>';
      }).join('') + '</div>' +

      '<div class="form-error" id="ordError">' + (error ? esc(error) : '') + '</div>' +
      '<button class="btn ord-submit" type="button" id="ordSubmit">' +
        (payment === 'pickup' ? 'Отправить заказ · ' : 'Оплатить ') + money(total()) + '</button>' +
      '<div class="ord-demo">Демо: деньги не списываются.</div>';

    body.querySelectorAll('[data-minus]').forEach(function (b) {
      b.addEventListener('click', function () {
        var n = b.getAttribute('data-minus'); setQty(n, qtyOf(n) - 1);
        if (cart.length) renderCheckout(); else close();
      });
    });
    body.querySelectorAll('[data-plus]').forEach(function (b) {
      b.addEventListener('click', function () { var n = b.getAttribute('data-plus'); setQty(n, qtyOf(n) + 1); renderCheckout(); });
    });
    body.querySelectorAll('[data-pickup]').forEach(function (b) {
      b.addEventListener('click', function () { var v = b.getAttribute('data-pickup'); pickup = v === 'asap' ? 'asap' : Number(v); keepFields(); renderCheckout(); });
    });
    body.querySelectorAll('[data-pay]').forEach(function (b) {
      b.addEventListener('click', function () { payment = b.getAttribute('data-pay'); keepFields(); renderCheckout(); });
    });
    document.getElementById('ordSubmit').addEventListener('click', submit);
  }

  /* При перерисовке не теряем то, что гость уже ввёл */
  function keepFields() {
    var n = document.getElementById('ordName'), p = document.getElementById('ordPhone');
    if (n && p) save('guest', { name: n.value.trim(), phone: p.value.trim() });
  }

  function submit() {
    var name = document.getElementById('ordName').value.trim();
    var phone = document.getElementById('ordPhone').value.trim();
    var note = document.getElementById('ordNote').value.trim();
    var err = document.getElementById('ordError');
    if (name.length < 2) { err.textContent = 'Введите имя'; return; }
    if (String(phone).replace(/\D/g, '').length < 10) { err.textContent = 'Введите телефон полностью'; return; }
    save('guest', { name: name, phone: phone });

    var btn = document.getElementById('ordSubmit');
    btn.disabled = true;
    btn.textContent = payment === 'kaspi' ? 'Ждём подтверждения в Kaspi…' : payment === 'card' ? 'Проводим оплату…' : 'Отправляем…';

    pay(function () {
      var now = Date.now();
      var mins = pickup === 'asap' ? prepTime() : pickup;
      var order = {
        number: String(Math.floor(100 + Math.random() * 900)),
        items: cart.slice(), total: total(), name: name, phone: phone, note: note,
        payment: payment, paid: payment !== 'pickup',
        createdAt: now, readyAt: now + mins * 60000, prep: prepTime()
      };
      save('last', order);
      cart = [];
      changed();
      /* Сюда позже встанет отправка на сервер и на экран кухни:
         fetch('/api/orders', { method: 'POST', body: JSON.stringify(order) }) */
      console.log('Новый заказ навынос:', order);
      renderStatus(order);
    });
  }

  /* Демонстрация оплаты. Настоящий Kaspi Pay / эквайринг подключается здесь. */
  function pay(done) { setTimeout(done, 1300); }


  /* ------------------------------------------------------------------------
     3. СТАТУС ЗАКАЗА: оплачен → готовится → готов к выдаче
     ------------------------------------------------------------------------ */
  var timer = null;
  function renderStatus(order) {
    clearInterval(timer);
    function draw() {
      var now = Date.now();
      var left = Math.max(0, Math.ceil((order.readyAt - now) / 60000));
      var ready = now >= order.readyAt;
      var cooking = order.paid || now >= order.createdAt + 5 * 60000 || ready;   // оплачен — кухня сразу берёт в работу
      var picked = !!order.picked;
      var progress = Math.min(1, (now - order.createdAt) / Math.max(1, order.readyAt - order.createdAt));

      body.innerHTML =
        '<div class="ord-status">' +
          '<div class="ord-num-label">Номер заказа</div>' +
          '<div class="ord-num">' + esc(order.number) + '</div>' +
          '<div class="ord-ready">' + (picked ? 'Заказ выдан. Приятного аппетита!'
            : ready ? 'Готов! Покажите номер на выдаче'
            : 'Будет готов к <b>' + clock(new Date(order.readyAt)) + '</b> · ещё ~' + left + ' мин') + '</div>' +
          '<div class="ord-progress"><span style="width:' + Math.round((picked ? 1 : progress) * 100) + '%"></span></div>' +
          '<ol class="ord-steps">' +
            step(true, order.paid ? 'Оплачен · ' + money(order.total) : 'Принят · оплата при получении') +
            step(cooking, 'Готовится') +
            step(ready, 'Упакован и ждёт вас') +
            step(picked, 'Выдан') +
          '</ol>' +
          '<div class="done-box">' + order.items.map(function (i) {
            return '<div>' + esc(i.name) + ' × ' + i.qty + '</div>';
          }).join('') + (order.note ? '<div><b>Комментарий:</b> ' + esc(order.note) + '</div>' : '') + '</div>' +
          (picked ? '' : '<button class="btn" type="button" id="ordHere">' + (order.here ? 'Заведение знает, что вы на месте' : 'Я подъехал') + '</button>') +
          ((venue.contacts || {}).map2gis ? '<a class="btn btn-ghost" target="_blank" rel="noopener" href="' + esc(venue.contacts.map2gis) + '">Маршрут в 2ГИС</a>' : '') +
          '<button class="btn btn-ghost" type="button" id="ordNew">' + (picked ? 'Новый заказ' : 'Закрыть') + '</button>' +
          '<div class="ord-demo">Демо: статусы меняются по времени. В рабочей версии их ставит кухня.</div>' +
        '</div>';

      var here = document.getElementById('ordHere');
      if (here) here.addEventListener('click', function () {
        if (ready || order.here) { order.picked = true; } else { order.here = true; }
        save('last', order); draw();
      });
      document.getElementById('ordNew').addEventListener('click', function () {
        if (order.picked) save('last', null);
        close();
      });
    }
    function step(done, text) { return '<li class="' + (done ? 'ok' : '') + '">' + text + '</li>'; }
    draw();
    timer = setInterval(function () { if (overlay.classList.contains('open')) draw(); }, 15000);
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
    /* Есть незабранный заказ — напоминаем о нём */
    var last = load('last', null);
    if (last && !last.picked && !cart.length && Date.now() - last.readyAt < 3 * 3600000) {
      bar.classList.add('open', 'status');
      bar.innerHTML = '<span class="ord-bar-info"><b>Заказ №' + esc(last.number) + '</b> · ' +
        (Date.now() >= last.readyAt ? 'готов к выдаче' : 'будет готов к ' + clock(new Date(last.readyAt))) + '</span>' +
        '<span class="ord-bar-go">Статус</span>';
    }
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
