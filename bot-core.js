/* ============================================================================
   BOT-CORE.JS — логика бота для администраторов (демо)
   ----------------------------------------------------------------------------
   Администратор пишет боту одну строку, например:
     «Д5, 19:00, 4 чел, Айгерим 87071234567, согласен»
   Бот разбирает строку, проверяет стол и время, ставит бронь через
   OrynStore.create и отвечает номером брони. Телефон в ответе скрыт.

   Этот файл не знает ни о Telegram, ни о браузере: только разбор текста
   и решение. Подключение к Telegram (token, webhook) — отдельный шаг и
   в этом файле не нужен. Сохранение брони передаётся снаружи (store).

   Правила взяты из схемы базы (supabase/schema.sql, раздел 9):
     • у стола не может быть двух броней ближе чем 105 минут;
     • гость должен дать согласие (в тексте есть слово «согласен»);
     • бронь не ставится на места, которых нет за столом.
   ============================================================================ */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.OrynBot = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var GAP_MIN = 105;                       // минут между бронями одного стола
  var ACTIVE = ['new', 'confirmed', 'seated'];
  var LAT_TO_CYR = { A: 'А', B: 'Б', D: 'Д', K: 'К', O: 'О' };
  // +7 701 404 88 12 или 8 701 404 88 12 (без + тоже): после префикса ровно 10 цифр
  var PHONE_RE = /(?:\+\s*7|\b[78])[\s\-()]*(?:\d[\s\-()]*){10}/;
  var STOP_WORDS =['стол', 'чел', 'человек', 'гост', 'персон', 'завтра', 'сегодня', 'согласен', 'согласие', 'соглас', 'на', 'в', 'для'];

  function normTable(raw) {
    var s = String(raw || '').trim().toUpperCase().replace(/\s+/g, '');
    s = s.replace(/^([A-Z])(?=\d)/, function (m) { return LAT_TO_CYR[m] || m; });
    return s;
  }

  function fmtTime(h, m) {
    return String(h).padStart(2, '0') + ':' + String(m).padStart(2, '0');
  }

  function toMin(hhmm) {
    var p = String(hhmm).split(':');
    return Number(p[0]) * 60 + Number(p[1]);
  }

  /* Телефон → +7XXXXXXXXXX или null */
  function parsePhone(text) {
    var m = PHONE_RE.exec(text);
    if (!m) return null;
    var d = m[0].replace(/\D/g, '');
    if (d.length === 11 && (d[0] === '8' || d[0] === '7')) return '+7' + d.slice(1);
    return null;
  }

  /* Разбор строки администратора. Возвращает { data, problems }.
     Ничего не проверяет по залу — только текст. */
  function parse(text, opts) {
    var src = String(text || '').trim();
    var low = src.toLowerCase().replace(/ё/g, 'е');
    var data = { table: null, date: null, time: null, guests: null, name: null, phone: null, consent: false };
    var problems = [];

    // Телефон вырезаем первым, чтобы его цифры не приняли за стол или гостей
    data.phone = parsePhone(src);
    var rest = src;
    if (data.phone) rest = rest.replace(PHONE_RE, ' ');

    data.consent = /соглас/i.test(src);

    if (/завтра/i.test(low)) {
      var t = new Date(); t.setDate(t.getDate() + 1);
      data.date = t.getFullYear() + '-' + String(t.getMonth() + 1).padStart(2, '0') + '-' + String(t.getDate()).padStart(2, '0');
    }

    var tm = /(\d{1,2})[:.](\d{2})/.exec(rest) || /в\s*(\d{1,2})(?!\d)/.exec(rest);
    if (tm) {
      var hh = Number(tm[1]), mm = tm[2] !== undefined && /[:.]/.test(tm[0]) ? Number(tm[2]) : 0;
      if (hh <= 23 && mm <= 59) data.time = fmtTime(hh, mm);
      rest = rest.replace(tm[0], ' ');
    }

    var gm = /(\d{1,2})\s*(чел|человек|гост|персон|перс)/i.exec(rest) || /на\s+(\d{1,2})(?!\d)/i.exec(rest);
    if (gm) { data.guests = Number(gm[1]); rest = rest.replace(gm[0], ' '); }

    var tbm = /(?:стол\s*)?([A-Za-zА-Яа-яЁё]{1,2}\s?\d{1,2}|\d{1,2})(?![\d:.])/i.exec(rest);
    if (tbm && !(tm && tbm[0] === tm[0])) {
      data.table = normTable(tbm[1]);
      rest = rest.replace(tbm[0], ' ');
    }

    var words = rest.replace(/[,;.!?«»"()]/g, ' ').split(/\s+/).filter(function (w) {
      if (!w) return false;
      var lw = w.toLowerCase();
      return !STOP_WORDS.some(function (s) { return lw === s || lw.indexOf(s) === 0 && lw.length <= s.length + 1; }) && /[A-Za-zА-Яа-яЁё]/.test(w);
    });
    if (words.length) data.name = words.slice(0, 2).join(' ');

    if (!data.time) problems.push('не вижу время, например 19:00');
    if (!data.table) problems.push('не вижу стол, например Д5');
    if (!data.guests) problems.push('не вижу число гостей, например 4 чел');
    if (!data.name) problems.push('не вижу имя гостя');
    if (!data.phone) problems.push('не вижу телефон гостя');
    if (!data.consent) problems.push('нет согласия гостя: добавьте слово «согласен»');

    return { data: data, problems: problems };
  }

  /* Свободен ли стол в это время (брони того же стола в окне GAP_MIN) */
  function tableFree(busy, tableId, time) {
    var t = toMin(time);
    return !busy.some(function (b) {
      return b.tableId === tableId && ACTIVE.indexOf(b.status) !== -1 && Math.abs(toMin(b.time) - t) < GAP_MIN;
    });
  }

  /* Первый свободный стол, подходящий по местам, — для подсказки */
  function suggest(tables, busy, time, guests) {
    var fit = tables.filter(function (t) {
      return t.seats >= guests && (!t.min || guests >= t.min);
    }).sort(function (a, b) { return a.seats - b.seats; });
    for (var i = 0; i < fit.length; i++) {
      if (tableFree(busy, fit[i].id, time)) return fit[i].id;
    }
    return null;
  }

  function maskPhone(p) {
    var d = String(p || '').replace(/\D/g, '');
    return '+7 ••• ••• •• ' + d.slice(-2);
  }

  function bookingNumber(id) {
    var hex = String(id || '').replace(/[^0-9a-f]/gi, '').slice(-4) || '0000';
    return 1000 + (parseInt(hex, 16) % 9000);
  }

  /* Главная функция.
     ctx = { venueName, tables: [{id, seats, min}], date (YYYY-MM-DD), busy: [...], store, venueId }
     Возвращает Promise<{ ok, reply, booking? }>. */
  function handle(text, ctx) {
    var parsed = parse(text);
    var d = parsed.data;
    var date = d.date || ctx.date;

    if (parsed.problems.length) {
      return Promise.resolve({ ok: false, reply: 'Не могу поставить бронь. ' + parsed.problems.map(function (p) { return '• ' + p; }).join('\n') });
    }

    var table = ctx.tables.filter(function (t) { return t.id === d.table; })[0];
    if (!table) {
      var same = ctx.tables.filter(function (t) { return t.id.replace(/\D/g, '') === d.table.replace(/\D/g, ''); }).map(function (t) { return t.id; });
      var hint = same.length > 1 ? 'Подойдёт несколько: ' + same.join(', ') + '. Уточните букву.' : 'Есть столы: ' + ctx.tables.map(function (t) { return t.id; }).join(', ') + '.';
      return Promise.resolve({ ok: false, reply: 'Стола «' + d.table + '» нет в зале. ' + hint });
    }
    if (table.seats < d.guests || (table.min && d.guests < table.min)) {
      var lim = table.min ? table.min + '–' + table.seats : table.seats;
      return Promise.resolve({ ok: false, reply: 'За столом ' + table.id + ' мест: ' + lim + ', а гостей ' + d.guests + '. Выберите другой стол.' });
    }

    return ctx.store.busy(ctx.venueId, date).then(function (busy) {
      if (!tableFree(busy, table.id, d.time)) {
        var alt = suggest(ctx.tables, busy, d.time, d.guests);
        return { ok: false, reply: 'Стол ' + table.id + ' занят около ' + d.time + ' (окно 105 минут). ' +
          (alt ? 'Свободен ' + alt + ' на ' + d.guests + ' гостей. Поставить туда?' : 'Свободных столов на это время нет.') };
      }
      var booking = {
        venueId: ctx.venueId, date: date, time: d.time, tableId: table.id, guests: d.guests,
        name: d.name, phone: d.phone, status: 'confirmed', source: 'bot', kind: 'table', consent: true
      };
      return ctx.store.create(booking).then(function (saved) {
        var num = bookingNumber(saved && saved.id);
        return {
          ok: true, booking: saved,
          reply: 'Готово, бронь №' + num + '.\n' +
            'Стол ' + table.id + ', ' + date.slice(8) + '.' + date.slice(5, 7) + ' в ' + d.time + ', ' + d.guests + ' гост., ' + d.name + '.\n' +
            'Телефон: ' + maskPhone(d.phone) + ' (полностью — в карточке гостя у хостес).'
        };
      });
    });
  }

  return { parse: parse, handle: handle, tableFree: tableFree, suggest: suggest, maskPhone: maskPhone, bookingNumber: bookingNumber, GAP_MIN: GAP_MIN };
});
