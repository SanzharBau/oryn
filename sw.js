/* ============================================================================
   Orын как приложение (PWA): работа при плохой связи.
   - Страницы и скрипты: сначала сеть, при обрыве — последняя сохранённая
     копия, иначе страница «Нет интернета». Так новая версия сайта всегда
     приходит сразу, а старая копия нужна только без связи.
   - Шрифты, картинки, значки: сразу из копии, а в фоне копия обновляется
     (новое фото под тем же именем появится со следующего открытия).
   - Чужие сервера (база, карты, защита от ботов) не трогаем вообще:
     брони и заказы никогда не берутся из копии.
   - Личные ссылки гостя (booking.html, review.html) не сохраняем.
   При изменении списка SHELL поднимите номер версии.
   ============================================================================ */
var VERSION = 'oryn-v2';
var SHELL = ['./', 'index.html', 'my.html', 'offline.html', 'styles.css', 'app.js', 'venues.js', 'i18n.js',
  'fonts/fonts.css', 'icons/icon-192.png', 'icons/favicon.svg'];
var NO_STORE = /\/(booking|review|gift|table|hostess|guests|reports|owner|kitchen|waiter|preorders)\.html$/;

self.addEventListener('install', function (e) {
  e.waitUntil(caches.open(VERSION).then(function (c) { return c.addAll(SHELL); }).then(function () { return self.skipWaiting(); }));
});

self.addEventListener('activate', function (e) {
  e.waitUntil(caches.keys().then(function (keys) {
    return Promise.all(keys.filter(function (k) { return k !== VERSION; }).map(function (k) { return caches.delete(k); }));
  }).then(function () { return self.clients.claim(); }));
});

function put(req, res) {
  if (res && res.ok && res.type === 'basic') {
    var copy = res.clone();
    caches.open(VERSION).then(function (c) { c.put(req, copy); });
  }
  return res;
}

self.addEventListener('fetch', function (e) {
  var req = e.request;
  if (req.method !== 'GET') return;
  var url = new URL(req.url);
  if (url.origin !== self.location.origin) return;        // база, карты, Turnstile — мимо
  if (/\.mp4$/.test(url.pathname) || req.headers.has('range')) return; // видео отдаёт браузер сам

  var isStatic = /\.(woff2|png|jpg|jpeg|svg|webp)$/.test(url.pathname);
  if (isStatic) {
    e.respondWith(caches.match(req).then(function (hit) {
      var fresh = fetch(req).then(function (res) { return put(req, res); });
      if (hit) { e.waitUntil(fresh.catch(function () {})); return hit; }
      return fresh;
    }));
    return;
  }

  var personal = NO_STORE.test(url.pathname);
  e.respondWith(fetch(req).then(function (res) {
    return personal ? res : put(req, res);
  }).catch(function () {
    return caches.match(req).then(function (hit) {
      if (hit) return hit;
      return caches.match(req, { ignoreSearch: true }).then(function (loose) {
        if (loose && !personal) return loose;
        if (req.mode === 'navigate') return caches.match('offline.html');
        return Response.error();
      });
    });
  }));
});
