/* ============================================================================
   КНОПКА БРОНИ ДЛЯ САЙТА ЗАВЕДЕНИЯ (виджет Orын)
   Заведение вставляет одну строку на свой сайт (Tilda, Wix, WordPress, Taplink):

     <script src="https://…/widget.js" data-venue="circus" async></script>

   Появляется кнопка «Забронировать стол» в углу экрана. Нажатие открывает
   карту зала Orын в новой вкладке, с меткой src=widget: в отчёте видно,
   сколько гостей пришло с сайта заведения. Чужой сайт не встраивает
   страницы Orын в рамку (это запрещено заголовками безопасности) и не видит
   данных гостя.

   Необязательные атрибуты:
     data-text="Бронь стола"   — свой текст кнопки
     data-color="#8B1E2D"      — цвет кнопки (#RGB или #RRGGBB)
     data-position="left"      — в левом углу вместо правого
     data-inline="#bookBtn"    — вместо плавающей кнопки повесить бронь
                                 на свою кнопку или ссылку на странице
   ============================================================================ */
(function () {
  var me = document.currentScript || (function () {
    var s = document.querySelectorAll('script[src*="widget.js"][data-venue]');
    return s[s.length - 1];
  })();
  if (!me) return;
  var venue = String(me.getAttribute('data-venue') || '').replace(/[^a-z0-9_-]/gi, '');
  if (!venue) return;
  var base = me.src.replace(/widget\.js(\?.*)?$/, '');
  var url = base + 'venue.html?id=' + encodeURIComponent(venue) + '&src=widget#hallBand';
  var color = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.test(me.getAttribute('data-color') || '') ? me.getAttribute('data-color') : '#0C1E30';
  var text = String(me.getAttribute('data-text') || 'Забронировать стол').slice(0, 40);
  var left = me.getAttribute('data-position') === 'left';

  /* Для своей кнопки заведения (не ссылки): новая вкладка. С флагом noopener
     window.open всегда возвращает null, поэтому отвязываем вкладку вручную. */
  function open(e) {
    if (e) e.preventDefault();
    var w = window.open(url, '_blank');
    if (w) { try { w.opener = null; } catch (x) {} }
    else location.href = url;   // всплывающие окна запрещены — открываем здесь же
  }

  function mount() {
    var inline = me.getAttribute('data-inline');
    if (inline) {
      var targets = document.querySelectorAll(inline);
      for (var i = 0; i < targets.length; i++) {
        if (targets[i].tagName === 'A') { targets[i].href = url; targets[i].target = '_blank'; targets[i].rel = 'noopener'; }
        else targets[i].addEventListener('click', open);
      }
      return;
    }
    if (document.getElementById('oryn-book-btn')) return;
    var a = document.createElement('a');
    a.id = 'oryn-book-btn';
    a.href = url;
    a.target = '_blank';
    a.rel = 'noopener';
    a.textContent = text;
    a.setAttribute('style', [
      'position:fixed', 'z-index:2147483000', 'bottom:20px', (left ? 'left' : 'right') + ':20px',
      'padding:14px 22px', 'border-radius:999px', 'background:' + color, 'color:#fff',
      'font:500 15px/1.2 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif', 'letter-spacing:.02em',
      'text-decoration:none', 'box-shadow:0 8px 24px rgba(0,0,0,.22)', 'max-width:calc(100vw - 40px)',
      'white-space:nowrap', 'overflow:hidden', 'text-overflow:ellipsis'
    ].join(';'));
    document.body.appendChild(a);   // обычная ссылка target=_blank: открывается новая вкладка, сайт заведения остаётся
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount); else mount();
})();
