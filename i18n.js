/* ============================================================================
   I18N.JS — русский, казахский и английский на страницах гостя
   ----------------------------------------------------------------------------
   Как работает: страница рисуется по-русски. Если гость выбрал «ҚАЗ» или
   «EN», переводчик проходит по тексту страницы и меняет ЦЕЛЫЕ фразы по
   словарю из файла i18n-kz.js или i18n-en.js (словарь подгружается только
   для выбранного языка). Новые блоки (форма брони, панель стола,
   уведомления) переводятся сами, как только появляются: за этим следит
   MutationObserver.

   Правила перевода:
   1. Фраза переводится целиком. Отдельные слова внутри русского
      предложения не подменяются, чтобы не получалась каша из двух языков.
   2. В ключе можно писать {}: «Открыто до {}» → «Open until {}».
   3. Не нашли фразу — остаётся по-русски (лучше русский, чем ошибка).
   4. Числа, даты и склонения («2 гостя», «10 декабря») — правила ниже.
   Тексты заведения из venues.js (меню, история, отзывы) тоже берутся
   из этих словарей: новое блюдо = новая пара «русская фраза: перевод».

   Проверка полноты: tests/i18n-audit.mjs открывает страницы на каждом
   языке и показывает фразы, оставшиеся по-русски.

   Перевод сделан без носителя языка — перед запуском стоит показать
   его казахскоязычному и англоязычному сотруднику.

   Подключение: <script src="i18n.js"></script> ПЕРЕД app.js. Словарь выбранного
   языка файл подгружает сам.
   ============================================================================ */

var ORYN_LANG = (function () {
  try {
    var q = new URLSearchParams(location.search).get('lang');
    if (q === 'kz' || q === 'ru' || q === 'en') { localStorage.setItem('oryn.lang', q); return q; }
    return localStorage.getItem('oryn.lang') || 'ru';
  } catch (e) { return 'ru'; }
})();

/* Тексты по ключу — для мест, где удобнее ключ, чем фраза */
var I18N_KEYS = {
  ru: {
    'wl.title': 'Лист ожидания',
    'wl.text': 'На это время свободных столов нет. Оставьте номер — если кто-то отменит бронь, мы сразу напишем вам в WhatsApp.',
    'wl.btn': 'Встать в лист ожидания',
    'wl.doneTitle': 'Вы в листе ожидания',
    'wl.doneText': 'Как только стол освободится, администратор напишет вам в WhatsApp.',
    'bk.doneTitle': 'Заявка принята',
    'bk.doneText': 'Администратор свяжется с вами для подтверждения.'
  },
  en: {
    'wl.title': 'Waitlist',
    'wl.text': 'No tables are free at this time. Leave your number: if someone cancels, we will message you on WhatsApp right away.',
    'wl.btn': 'Join the waitlist',
    'wl.doneTitle': 'You are on the waitlist',
    'wl.doneText': 'As soon as a table frees up, the host will message you on WhatsApp.',
    'bk.doneTitle': 'Request received',
    'bk.doneText': 'The host will contact you to confirm.'
  },
  kz: {
    'wl.title': 'Күту тізімі',
    'wl.text': 'Бұл уақытқа бос үстел жоқ. Нөміріңізді қалдырыңыз — біреу брондан бас тартса, бірден WhatsApp-қа жазамыз.',
    'wl.btn': 'Күту тізіміне жазылу',
    'wl.doneTitle': 'Сіз күту тізіміндесіз',
    'wl.doneText': 'Үстел босай салысымен әкімші сізге WhatsApp-қа жазады.',
    'bk.doneTitle': 'Өтінім қабылданды',
    'bk.doneText': 'Растау үшін әкімші сізбен байланысады.'
  }
};

var I18N_PRODUCED = {};   // уже переведённые тексты: движок повторно не трогает
function t(key) {
  var d = I18N_KEYS[ORYN_LANG] || I18N_KEYS.ru;
  var v = d[key] || I18N_KEYS.ru[key] || key;
  if (d !== I18N_KEYS.ru) I18N_PRODUCED[v] = 1;
  return v;
}


/* Словарь выбранного языка подгружается сразу (синхронно), до разбора остальных скриптов */
if (ORYN_LANG !== 'ru') document.write('<script src="i18n-' + ORYN_LANG + '.js"><\/script>');

var I18N = (function () {
  var RU_LETTER = /[А-Яа-яЁё]/;
  var D = null, TEMPLATES = null, RULES = null, cache = {};

  /* Правила для чисел, дат и склонений. Каждое работает по части строки. */
  var MONTHS = ['января', 'февраля', 'марта', 'апреля', 'мая', 'июня', 'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря'];
  var MON_EN = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  var MON_KZ = ['қаңтар', 'ақпан', 'наурыз', 'сәуір', 'мамыр', 'маусым', 'шілде', 'тамыз', 'қыркүйек', 'қазан', 'қараша', 'желтоқсан'];
  var MON_SHORT = ['янв', 'фев', 'мар', 'апр', 'май', 'июн', 'июл', 'авг', 'сен', 'окт', 'ноя', 'дек'];
  var MON_SHORT_EN = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  var MON_SHORT_KZ = ['қаң', 'ақп', 'нау', 'сәу', 'мам', 'мау', 'шіл', 'там', 'қыр', 'қаз', 'қар', 'жел'];
  var WD = ['пн', 'вт', 'ср', 'чт', 'пт', 'сб', 'вс'];
  var WD_EN = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
  var WD_KZ = ['дс', 'сс', 'ср', 'бс', 'жм', 'сб', 'жс'];
  var WD_FULL = ['понедельник', 'вторник', 'среда', 'четверг', 'пятница', 'суббота', 'воскресенье'];

  function buildRules(lang) {
    var en = lang === 'en';
    var r = [];
    function unit(re, one, many) {
      r.push([re, function (m, n) { return n + ' ' + (en ? (n === '1' ? one : many) : many); }]);
    }
    unit(/(\d+)\s*(?:гость|гостя|гостей)(?![А-Яа-яЁё])/g, 'guest', en ? 'guests' : 'қонақ');
    unit(/(\d+)\s*(?:стол|стола|столов)(?![А-Яа-яЁё])/g, 'table', en ? 'tables' : 'үстел');
    unit(/(\d+)\s*(?:визит|визита|визитов)(?![А-Яа-яЁё])/g, 'visit', en ? 'visits' : 'келу');
    unit(/(\d+)\s*(?:блюдо|блюда|блюд)(?![А-Яа-яЁё])/g, 'dish', en ? 'dishes' : 'тағам');
    unit(/(\d+)\s*(?:место|места|мест)(?![А-Яа-яЁё])/g, 'seat', en ? 'seats' : 'орын');
    unit(/(\d+)\s*(?:человек|человека)(?![А-Яа-яЁё])/g, 'person', en ? 'people' : 'адам');
    unit(/(\d+)\s*(?:день|дня|дней)(?![А-Яа-яЁё])/g, 'day', en ? 'days' : 'күн');
    unit(/(\d+)\s*(?:заказ|заказа|заказов)(?![А-Яа-яЁё])/g, 'order', en ? 'orders' : 'тапсырыс');
    unit(/(\d+)\s*(?:акция|акции|акций)(?![А-Яа-яЁё])/g, 'offer', en ? 'offers' : 'акция');
    unit(/(\d+)\s*(?:раздел|раздела|разделов)(?![А-Яа-яЁё])/g, 'section', en ? 'sections' : 'бөлім');
    r.push([/(\d+)\s*мин(?:ут[ауы]?)?(?![А-Яа-яЁё])/g, function (m, n) { return n + (en ? ' min' : ' мин'); }]);
    r.push([/(\d+)\s*ч(?![А-Яа-яЁё])/g, function (m, n) { return n + (en ? ' h' : ' сағ'); }]);
    var mn = en ? MON_EN : MON_KZ;
    MONTHS.forEach(function (name, i) {
      r.push([new RegExp('(\\d+)\\s+' + name + '(?![А-Яа-яЁё])', 'g'), function (m, d) { return en ? d + ' ' + mn[i] : d + ' ' + mn[i]; }]);
    });
    MON_SHORT.forEach(function (name, i) {
      r.push([new RegExp('(^|[^А-Яа-яЁё])' + name + '(?![А-Яа-яЁё])', 'g'), function (m, pre) { return pre + (en ? MON_SHORT_EN[i] : MON_SHORT_KZ[i]); }]);
    });
    WD.forEach(function (name, i) {
      r.push([new RegExp('(^|[^А-Яа-яЁё])' + name + '(?![А-Яа-яЁё])', 'g'), function (m, pre) { return pre + (en ? WD_EN[i] : WD_KZ[i]); }]);
    });
    return r;
  }

  function init() {
    if (D) return;
    D = (typeof window.I18N_DICT_DATA === 'object' && window.I18N_DICT_DATA) || {};
    TEMPLATES = Object.keys(D).filter(function (k) { return k.indexOf('{}') !== -1; })
      .sort(function (a, b) { return b.length - a.length; })
      .map(function (k) {
        var parts = k.split('{}').map(function (p) { return p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); });
        return { re: new RegExp('^' + parts.join('(.+?)') + '$'), out: D[k] };
      });
    RULES = buildRules(ORYN_LANG);
  }

  function swapCase(s, upper) { return s ? (upper ? s[0].toUpperCase() : s[0].toLowerCase()) + s.slice(1) : s; }

  function lookup(core) {
    if (Object.prototype.hasOwnProperty.call(D, core)) { hadHit = true; return D[core]; }
    /* то же с другой первой буквой: «Сегодня» / «сегодня» */
    var f = core[0], alt = f === f.toUpperCase() ? swapCase(core, false) : swapCase(core, true);
    if (alt !== core && Object.prototype.hasOwnProperty.call(D, alt)) { hadHit = true; return swapCase(D[alt], f === f.toUpperCase()); }
    /* ЗАГЛАВНЫЕ подписи (план зала) */
    if (core.length > 1 && core === core.toUpperCase() && core !== core.toLowerCase()) {
      var low = core.charAt(0) + core.slice(1).toLowerCase();
      if (Object.prototype.hasOwnProperty.call(D, low)) { hadHit = true; return D[low].toUpperCase(); }
    }
    for (var i = 0; i < TEMPLATES.length; i++) {
      var m = core.match(TEMPLATES[i].re);
      if (m) { hadHit = true; var k = 1; return TEMPLATES[i].out.replace(/\{\}/g, function () { return m[k++] || ''; }); }
    }
    return null;
  }

  function applyRules(core) {
    var out = core;
    RULES.forEach(function (r) { out = out.replace(r[0], function () { hadHit = true; return typeof r[1] === 'function' ? r[1].apply(null, arguments) : r[1]; }); });
    return out;
  }

  function translateCore(core, depth) {
    if (!core || !RU_LETTER.test(core)) return core;
    var r = lookup(core);
    if (r != null) return r;
    /* знаки по краям: «Готово!», «Подробнее →», ««Ночь»» */
    var m = core.match(/^([\s«"(•+−\-]*)([\s\S]*?)([\s:.,;!?…»")→←↗]*)$/);
    if (m && m[2] && (m[1] || m[3]) && m[2] !== core) {
      r = translateCore(m[2], (depth || 0) + 1);
      if (r !== m[2] || !RU_LETTER.test(r)) return m[1] + r + m[3];
    }
    /* составные подписи: «Европейская · Паста · Гриль» */
    var seps = [' · ', ' • ', ' | ', ' / '];
    for (var i = 0; i < seps.length; i++) {
      if (core.indexOf(seps[i]) !== -1) return core.split(seps[i]).map(function (p) { return translateCore(p, (depth || 0) + 1); }).join(seps[i]);
    }
    /* короткие списки через запятую: «Keruen City, Астана» */
    if (core.length < 90 && core.indexOf(', ') !== -1 && !/[.!?]/.test(core) && !(depth > 2)) {
      var parts = core.split(', ').map(function (p) { return translateCore(p, (depth || 0) + 1); });
      var joined = parts.join(', ');
      if (joined !== core) return joined;
    }
    /* числа, даты, склонения */
    var ruled = applyRules(core);
    if (ruled !== core) {
      var again = lookup(ruled);
      return again != null ? again : ruled;
    }
    return core;
  }

  var produced = I18N_PRODUCED;     // то, что уже переведено: повторно не трогаем
  var hadHit = false;                // нашлась ли подходящая запись или правило (слово может совпадать в двух языках)
  var missed = {};       // фразы, для которых перевода нет (их показывает tests/i18n-audit.mjs)
  function translate(text) {
    if (ORYN_LANG === 'ru' || !text || !RU_LETTER.test(text.replace(/Orын/g, 'Orin'))) return text;
    init();
    var core = text.replace(/\s+/g, ' ').trim();
    if (core.length < 2 || produced[core]) return text;
    var hit = cache[core], same = cache['\u0000' + core];
    if (hit === undefined) {
      hadHit = false;
      hit = translateCore(core, 0);
      if (Object.keys(cache).length < 5000) { cache[core] = hit; cache['\u0000' + core] = hadHit; }
      same = hadHit;
    }
    if (hit === core && same) return text;     // слово одинаково на двух языках («Бар», «Фото»)
    if (hit === core) {
      /* коды столов (Д5) и бренд — не перевод, а обозначения */
      if (!/^[А-ЯA-Z]\d+$/.test(core) && RU_LETTER.test(core.replace(/Orын/g, 'Orin'))) missed[core] = 1;
      return text;
    }
    produced[hit] = 1;
    var lead = text.match(/^\s*/)[0], trail = text.match(/\s*$/)[0];
    return lead + hit + trail;
  }

  var SKIP = { SCRIPT: 1, STYLE: 1, TEXTAREA: 1, CODE: 1 };
  function walk(root) {
    if (!root) return;
    if (root.nodeType === 3) {
      var tx = translate(root.nodeValue);
      if (tx !== root.nodeValue) root.nodeValue = tx;
      return;
    }
    if (root.nodeType !== 1 || SKIP[root.tagName] || (root.closest && root.closest('[data-no-i18n]'))) return;
    ['placeholder', 'aria-label', 'title', 'alt'].forEach(function (a) {
      var v = root.getAttribute && root.getAttribute(a);
      if (v) { var tv = translate(v); if (tv !== v) root.setAttribute(a, tv); }
    });
    for (var c = root.firstChild; c; c = c.nextSibling) walk(c);
  }

  var busy = false;
  function apply(root) {
    if (ORYN_LANG === 'ru' || busy) return;
    busy = true;
    try {
      walk(root || document.body);
      var tt = document.title; if (tt) { var nt = translate(tt); if (nt !== tt) document.title = nt; }
    } finally { busy = false; }
  }

  if (ORYN_LANG !== 'ru') {
    document.documentElement.lang = ORYN_LANG === 'en' ? 'en' : 'kk';
    document.addEventListener('DOMContentLoaded', function () {
      apply();
      new MutationObserver(function (list) {
        if (busy) return;
        busy = true;
        try {
          list.forEach(function (m) {
            if (m.type === 'characterData') walk(m.target);
            if (m.type === 'attributes') walk(m.target);
            m.addedNodes.forEach(function (n) { walk(n); });
          });
          var tt = document.title; if (tt) { var nt = translate(tt); if (nt !== tt) document.title = nt; }
        } finally { busy = false; }
      }).observe(document.body, { childList: true, subtree: true, characterData: true });
    });
  }
  return { apply: apply, translate: translate, missed: function () { return Object.keys(missed).filter(function (k) { return !produced[k]; }); } };
})();

/* Переводит строку из кода (для текстов, которые страница режет на части, например заголовок по буквам) */
function tx(text) { return I18N.translate(String(text == null ? '' : text)); }

/* Переключатель языка: RU · ҚАЗ · EN */
function langSwitchHtml() {
  return '<span class="lang-switch" data-no-i18n>' +
    '<button type="button" data-lang="ru"' + (ORYN_LANG === 'ru' ? ' class="on"' : '') + '>RU</button>' +
    '<button type="button" data-lang="kz"' + (ORYN_LANG === 'kz' ? ' class="on"' : '') + '>ҚАЗ</button>' +
    '<button type="button" data-lang="en"' + (ORYN_LANG === 'en' ? ' class="on"' : '') + '>EN</button>' +
  '</span>';
}
document.addEventListener('click', function (e) {
  var b = e.target.closest && e.target.closest('[data-lang]');
  if (!b) return;
  try { localStorage.setItem('oryn.lang', b.getAttribute('data-lang')); } catch (err) {}
  var url = new URL(location.href);
  url.searchParams.delete('lang');
  location.href = url.toString();
});
