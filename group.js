/* ============================================================================
   group.js — «КУДА ПОЙДЁМ?» ГРУППОВОЙ ВЫБОР ЗАВЕДЕНИЯ
   ----------------------------------------------------------------------------
   Компания не может решить, куда пойти. Организатор создаёт встречу и
   кидает ссылку в общий чат. Каждый открывает её, отмечает, что хочет
   есть, какая нужна атмосфера и какой бюджет. Сайт считает, какое
   заведение подходит ВСЕЙ компании, а не только большинству, и ведёт
   к брони стола сразу на всех.

   ГДЕ ХРАНЯТСЯ ГОЛОСА (бэкенда пока нет):
   - Всё состояние встречи лежит в самой ссылке, после знака # .
     Проголосовал — получил новую ссылку, в которой есть и твой голос,
     и все предыдущие. Её и отправляешь в чат: актуальна последняя.
   - Плюс копия в localStorage браузера. Если два друга проголосовали
     параллельно от одной старой ссылки, у каждого будет своя ветка.
     Достаточно открыть обе ссылки в одном браузере — голоса сольются.
   Когда появится база (P0 в дорожной карте), ссылка станет короткой
   (group.html?g=abc123), а голоса будут видны всем сразу.

   ЧТОБЫ ЗАВЕДЕНИЕ УЧАСТВОВАЛО В ПОДБОРЕ: добавь ему в venues.js блок
   match: { ... } (см. circus). Без него заведение в подборе не появится.
   ============================================================================ */


/* --- Справочники: что можно отметить ------------------------------------- */
var GP_CUISINES = [
  { id: 'kz', title: 'Казахская',     emoji: '🥘' },
  { id: 'eu', title: 'Европейская',   emoji: '🍽️' },
  { id: 'it', title: 'Паста и пицца', emoji: '🍝' },
  { id: 'ge', title: 'Грузинская',    emoji: '🫓' },
  { id: 'as', title: 'Азиатская',     emoji: '🍣' },
  { id: 'st', title: 'Мясо и гриль',  emoji: '🥩' },
  { id: 'sf', title: 'Рыба',          emoji: '🐟' },
  { id: 'bg', title: 'Бургеры',       emoji: '🍔' }
];

var GP_VIBES = [
  { id: 'quiet', title: 'Тихо поговорить' },
  { id: 'cozy',  title: 'Уютно, диваны' },
  { id: 'music', title: 'Живая музыка' },
  { id: 'party', title: 'Шумно и весело' },
  { id: 'show',  title: 'Шоу, необычно' },
  { id: 'view',  title: 'Красивый вид' },
  { id: 'kids',  title: 'Можно с детьми' },
  { id: 'fast',  title: 'Быстро и просто' }
];

/* Бюджет на человека. max — потолок в тенге, 0 — неважно */
var GP_BUDGETS = [
  { id: 1, title: 'до 5 000 ₸',      max: 5000 },
  { id: 2, title: 'до 10 000 ₸',     max: 10000 },
  { id: 3, title: 'до 20 000 ₸',     max: 20000 },
  { id: 0, title: 'Неважно',         max: 0 }
];

var GP_DIETS = [
  { id: 'halal', title: 'Только халяль' },
  { id: 'veg',   title: 'Вегетарианец' }
];


/* --- Демо-заведения для подбора -----------------------------------------
   ПРИДУМАНЫ для показа, на сайте они подписаны «демо» и не бронируются.
   Пока на платформе одно настоящее заведение, подбирать не из чего.
   Как только подключатся новые заведения с блоком match — этот список
   можно удалить.
   ------------------------------------------------------------------------ */
var GP_DEMO = [
  { id: 'demo-ge', name: 'Тбилисский дворик', emoji: '🫓', kitchen: 'Грузинская · Гриль',
    match: { cuisines: ['ge', 'st'], vibes: ['cozy', 'music', 'kids'], avg: 7500, halal: false, veg: true, maxGroup: 20 } },
  { id: 'demo-kz', name: 'Юрта на крыше', emoji: '🥘', kitchen: 'Казахская · Мясо',
    match: { cuisines: ['kz', 'st'], vibes: ['view', 'cozy', 'kids', 'music'], avg: 8500, halal: true, veg: false, maxGroup: 30 } },
  { id: 'demo-as', name: 'Сакура Бокс', emoji: '🍣', kitchen: 'Японская · Вок',
    match: { cuisines: ['as', 'sf'], vibes: ['quiet', 'fast'], avg: 5500, halal: true, veg: true, maxGroup: 8 } },
  { id: 'demo-bg', name: 'Burger Lab', emoji: '🍔', kitchen: 'Бургеры · Стритфуд',
    match: { cuisines: ['bg', 'st'], vibes: ['fast', 'party'], avg: 3800, halal: true, veg: true, maxGroup: 10 } },
  { id: 'demo-eu', name: 'Терраса 360', emoji: '🥂', kitchen: 'Европейская · Рыба',
    match: { cuisines: ['eu', 'it', 'sf'], vibes: ['view', 'quiet', 'cozy'], avg: 14000, halal: false, veg: true, maxGroup: 12 } },
  { id: 'demo-veg', name: 'Зелёная тарелка', emoji: '🥗', kitchen: 'Боулы · Вегетарианское',
    match: { cuisines: ['eu', 'as'], vibes: ['quiet', 'fast', 'kids'], avg: 4200, halal: true, veg: true, maxGroup: 8 } }
];


/* ============================================================================
   1. СОСТОЯНИЕ ВСТРЕЧИ: ссылка ⇄ объект
   ----------------------------------------------------------------------------
   Объект встречи:
     { id, title, date, time, size, pick, pickTs,
       votes: [{ pid, name, likes:[], nos:[], vibes:[], budget, diet:[], ts }] }
   В ссылку кладём его компактно — массивами, без имён полей.
   ============================================================================ */

function gpEncode(g) {
  var packed = [1, g.id, g.title, g.date, g.time, g.size, g.pick || '', g.pickTs || 0,
    g.votes.map(function (v) {
      return [v.pid, v.name, v.likes.join('.'), v.nos.join('.'), v.vibes.join('.'), v.budget, v.diet.join('.'), v.ts];
    })];
  var b64 = btoa(unescape(encodeURIComponent(JSON.stringify(packed))));
  return b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function gpDecode(text) {
  try {
    var b64 = text.replace(/-/g, '+').replace(/_/g, '/');
    var a = JSON.parse(decodeURIComponent(escape(atob(b64))));
    if (a[0] !== 1) return null;
    var split = function (s) { return s ? String(s).split('.') : []; };
    return {
      id: String(a[1]), title: String(a[2] || ''), date: a[3] || '', time: a[4] || '',
      size: Number(a[5]) || 0, pick: a[6] || '', pickTs: Number(a[7]) || 0,
      votes: (a[8] || []).map(function (v) {
        return { pid: String(v[0]), name: String(v[1] || '').slice(0, 24), likes: split(v[2]), nos: split(v[3]),
                 vibes: split(v[4]), budget: Number(v[5]) || 0, diet: split(v[6]), ts: Number(v[7]) || 0 };
      })
    };
  } catch (e) { return null; }
}

function gpRandomId(len) {
  var abc = 'abcdefghijkmnpqrstuvwxyz23456789', out = '';
  for (var i = 0; i < len; i++) out += abc[Math.floor(Math.random() * abc.length)];
  return out;
}

/* Сливаем две версии одной встречи: голос каждого берём самый свежий */
function gpMerge(a, b) {
  if (!a) return b;
  if (!b) return a;
  var byPid = {};
  a.votes.concat(b.votes).forEach(function (v) {
    if (!byPid[v.pid] || byPid[v.pid].ts < v.ts) byPid[v.pid] = v;
  });
  var out = Object.assign({}, a);
  out.votes = Object.keys(byPid).map(function (k) { return byPid[k]; })
                    .sort(function (x, y) { return x.ts - y.ts; });
  if (b.pickTs > a.pickTs) { out.pick = b.pick; out.pickTs = b.pickTs; }
  return out;
}

function gpStoreKey(id) { return 'oryn-group:' + id; }
function gpLoadLocal(id) {
  try { return JSON.parse(localStorage.getItem(gpStoreKey(id))); } catch (e) { return null; }
}
function gpSaveLocal(g) {
  try { localStorage.setItem(gpStoreKey(g.id), JSON.stringify(g)); } catch (e) { /* приватный режим */ }
}
function gpMyPid(id) {
  try { return localStorage.getItem('oryn-group-me:' + id) || ''; } catch (e) { return ''; }
}
function gpSetMyPid(id, pid) {
  try { localStorage.setItem('oryn-group-me:' + id, pid); } catch (e) { /* ничего */ }
}

function gpShareUrl(g) {
  var base = location.href.split('#')[0].split('?')[0];
  return base + '#g=' + gpEncode(g);
}


/* ============================================================================
   2. ПОДБОР: насколько заведение подходит каждому и всей компании
   ----------------------------------------------------------------------------
   Для каждого человека — оценка 0…1:
     кухня 45%  — есть ли то, что он хочет; «не хочу» на всё меню = вето
     атмосфера 30% — сколько из отмеченных пунктов есть в заведении
     бюджет 25% — укладывается ли средний чек в его потолок
   Ограничения (халяль, вегетарианец) режут оценку сильно.

   Для компании — не просто среднее. Берём 60% среднего + 40% худшей
   оценки: место, где одному будет плохо, не должно побеждать.
   ============================================================================ */

function gpCandidates() {
  var list = [];
  Object.keys(venues).forEach(function (id) {
    var v = venues[id];
    if (v.match) list.push({ id: id, name: v.name, emoji: v.emoji, kitchen: v.kitchen, match: v.match, real: true });
  });
  return list.concat(GP_DEMO.map(function (d) { return Object.assign({ real: false }, d); }));
}

function gpTitle(list, id) {
  var x = list.filter(function (i) { return String(i.id) === String(id); })[0];
  return x ? x.title : id;
}

function gpBudgetMax(id) {
  var b = GP_BUDGETS.filter(function (x) { return x.id === id; })[0];
  return b ? b.max : 0;
}

function gpPersonScore(vote, m) {
  var notes = [];
  var cuisines = m.cuisines || [], vibes = m.vibes || [];

  /* Кухня */
  var liked = vote.likes.filter(function (c) { return cuisines.indexOf(c) !== -1; });
  var cuisine = vote.likes.length === 0 ? 0.7 : (liked.length ? 1 : 0.25);
  var vetoed = cuisines.length && cuisines.every(function (c) { return vote.nos.indexOf(c) !== -1; });
  if (vetoed) { cuisine = 0; notes.push({ bad: true, text: 'не хочет ' + cuisines.map(function (c) { return gpTitle(GP_CUISINES, c).toLowerCase(); }).join(' и ') }); }

  /* Атмосфера */
  var vibeHit = vote.vibes.filter(function (x) { return vibes.indexOf(x) !== -1; });
  var vibe = vote.vibes.length === 0 ? 0.7 : (0.2 + 0.8 * vibeHit.length / vote.vibes.length);

  /* Бюджет */
  var max = gpBudgetMax(vote.budget), budget = 1;
  if (max && m.avg > max) {
    budget = m.avg <= max * 1.3 ? 0.45 : 0.05;
    notes.push({ bad: budget < 0.1, text: 'дороговато, бюджет ' + gpTitle(GP_BUDGETS, vote.budget) });
  }

  var score = 0.45 * cuisine + 0.3 * vibe + 0.25 * budget;

  /* Ограничения в еде */
  if (vote.diet.indexOf('halal') !== -1 && m.halal !== true) {
    score *= m.halal === false ? 0.15 : 0.6;
    notes.push({ bad: m.halal === false, text: m.halal === false ? 'нужна халяль-кухня' : 'халяль нужно уточнить' });
  }
  if (vote.diet.indexOf('veg') !== -1 && m.veg !== true) {
    score *= m.veg === false ? 0.3 : 0.7;
    notes.push({ bad: m.veg === false, text: m.veg === false ? 'почти нет вегетарианских блюд' : 'вегетарианское меню уточнить' });
  }

  return { score: score, notes: notes, liked: liked, vibeHit: vibeHit };
}

function gpRank(g) {
  var votes = g.votes;
  if (!votes.length) return [];
  var size = Math.max(g.size || 0, votes.length);

  return gpCandidates()
    .filter(function (c) { return !c.match.maxGroup || c.match.maxGroup >= size; })
    .map(function (c) {
      var per = votes.map(function (v) { return { vote: v, r: gpPersonScore(v, c.match) }; });
      var scores = per.map(function (p) { return p.r.score; });
      var avg = scores.reduce(function (s, x) { return s + x; }, 0) / scores.length;
      var min = Math.min.apply(null, scores);
      var total = 0.6 * avg + 0.4 * min;

      /* Почему подходит: кухня и атмосфера, которые хотят несколько человек */
      var pros = [];
      (c.match.cuisines || []).forEach(function (cu) {
        var who = per.filter(function (p) { return p.r.liked.indexOf(cu) !== -1; }).map(function (p) { return p.vote.name; });
        if (who.length) pros.push(gpTitle(GP_CUISINES, cu) + ' — ' + gpWho(who, votes.length));
      });
      (c.match.vibes || []).forEach(function (vb) {
        var who = per.filter(function (p) { return p.r.vibeHit.indexOf(vb) !== -1; }).map(function (p) { return p.vote.name; });
        if (who.length) pros.push(gpTitle(GP_VIBES, vb) + ' — ' + gpWho(who, votes.length));
      });
      var budgetOk = per.filter(function (p) { var m = gpBudgetMax(p.vote.budget); return !m || c.match.avg <= m; }).length;
      if (budgetOk === votes.length) pros.push('Средний чек ~' + gpMoney(c.match.avg) + ' — по карману всем');

      var cons = [];
      per.forEach(function (p) { p.r.notes.forEach(function (n) { cons.push({ bad: n.bad, text: p.vote.name + ': ' + n.text }); }); });

      var happy = scores.filter(function (s) { return s >= 0.6; }).length;
      return { venue: c, total: total, min: min, happy: happy, pros: pros, cons: cons };
    })
    .sort(function (a, b) { return b.total - a.total || (b.venue.real - a.venue.real); });
}

function gpWho(names, total) {
  if (names.length === total && total > 1) return 'хотят все';
  if (names.length > 2) return names.length + ' из ' + total;
  return names.join(' и ');
}

function gpMoney(n) {
  return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, '\u00a0') + '\u00a0₸';
}


/* ============================================================================
   3. СТРАНИЦА
   ============================================================================ */

var gp = {
  group: null,     // текущая встреча
  editing: false   // открыта ли форма своего голоса
};

function gpEl(id) { return document.getElementById(id); }

function gpDateText(iso, time) {
  if (!iso) return '';
  var t = iso === todayISO() ? 'сегодня' : (iso === isoAfter(todayISO(), 1) ? 'завтра' : '');
  var d = isoToDate(iso);
  var wd = ['вс', 'пн', 'вт', 'ср', 'чт', 'пт', 'сб'][d.getDay()];
  return (t ? t + ', ' : wd + ', ') + prettyDate(iso) + (time ? ' · ' + time : '');
}

function gpInit() {
  var fromHash = location.hash.indexOf('#g=') === 0 ? gpDecode(location.hash.slice(3)) : null;
  if (fromHash) {
    gp.group = gpMerge(fromHash, gpLoadLocal(fromHash.id));
    gpSaveLocal(gp.group);
    history.replaceState(null, '', gpShareUrl(gp.group));
    gp.editing = !gpMyVote();
  }
  gpRender();
}

window.addEventListener('hashchange', function () { gpInit(); window.scrollTo(0, 0); });

function gpMyVote() {
  var pid = gpMyPid(gp.group.id);
  return gp.group.votes.filter(function (v) { return v.pid === pid; })[0] || null;
}

function gpRender() {
  var g = gp.group;
  gpEl('gpCreate').hidden = !!g;
  gpEl('gpMeet').hidden = !g;
  if (!g) { gpRenderCreate(); return; }
  gpRenderHead();
  gpEl('gpVote').hidden = !gp.editing;
  if (gp.editing) gpRenderVote();
  gpRenderShare();
  gpRenderResults();
}


/* --- 3.1 Создать встречу ------------------------------------------------ */
function gpRenderCreate() {
  var host = gpEl('gpCreate');
  if (host.dataset.ready) return;
  host.dataset.ready = '1';
  var dateInput = gpEl('gcDate');
  dateInput.value = isoAfter(todayISO(), (5 - new Date().getDay() + 7) % 7 || 0);  // ближайшая пятница
  dateInput.min = todayISO();

  host.querySelector('form').addEventListener('submit', function (e) {
    e.preventDefault();
    var name = gpEl('gcName').value.trim();
    if (!name) { gpEl('gcError').textContent = 'Напишите, как вас зовут — так друзья поймут, от кого ссылка.'; return; }
    var g = {
      id: gpRandomId(6),
      title: gpEl('gcTitle').value.trim() || 'Встреча с друзьями',
      date: dateInput.value, time: gpEl('gcTime').value,
      size: Number(gpEl('gcSize').value) || 4,
      pick: '', pickTs: 0, votes: []
    };
    gpSetMyPid(g.id, gpRandomId(5));
    gp.pendingName = name;
    gp.group = g;
    gp.editing = true;
    gpSaveLocal(g);
    history.replaceState(null, '', gpShareUrl(g));
    gpRender();
    window.scrollTo({ top: gpEl('gpMeet').offsetTop - 70, behavior: 'smooth' });
  });
}


/* --- 3.2 Шапка встречи: кто уже отметился ------------------------------ */
function gpRenderHead() {
  var g = gp.group, me = gpMyPid(g.id);
  var size = Math.max(g.size, g.votes.length);
  var pct = Math.round(100 * g.votes.length / size);
  var picked = g.pick ? gpCandidates().filter(function (c) { return c.id === g.pick; })[0] : null;

  gpEl('gpHead').innerHTML =
    '<div class="gp-eyebrow">Компания · ' + esc(gpDateText(g.date, g.time)) + '</div>' +
    '<h2 class="gp-title">' + esc(g.title) + '</h2>' +
    (picked ? '<div class="gp-picked">Идём в <b>' + esc(picked.name) + '</b>' +
                (picked.real ? ' · <a href="' + gpBookUrl(picked) + '">забронировать стол на ' + size + '</a>' : ' <span class="demo-badge">демо</span>') +
              '</div>' : '') +
    '<div class="gp-progress"><span style="width:' + pct + '%"></span></div>' +
    '<div class="gp-progress-text">Отметились ' + g.votes.length + ' из ' + size +
      (g.votes.length < size ? ' · ждём остальных' : ' · все на месте') + '</div>' +
    '<div class="gp-people">' +
      g.votes.map(function (v) {
        return '<span class="gp-person' + (v.pid === me ? ' me' : '') + '">' +
                 '<i>' + esc(v.name.slice(0, 1).toUpperCase()) + '</i>' + esc(v.name) + (v.pid === me ? ' (вы)' : '') +
               '</span>';
      }).join('') +
      Array(Math.max(0, size - g.votes.length) + 1).join('<span class="gp-person empty"><i>?</i>ждём</span>') +
    '</div>';
}


/* --- 3.3 Мои предпочтения ------------------------------------------------ */
function gpRenderVote() {
  var mine = gpMyVote() || { name: gp.pendingName || '', likes: [], nos: [], vibes: [], budget: 0, diet: [] };
  var draft = { likes: mine.likes.slice(), nos: mine.nos.slice(), vibes: mine.vibes.slice(), budget: mine.budget, diet: mine.diet.slice() };

  var host = gpEl('gpVote');
  host.innerHTML =
    '<h3 class="gp-step">Что хотите вы?</h3>' +
    '<label class="gp-field"><span>Ваше имя</span><input id="gvName" maxlength="24" autocomplete="given-name" placeholder="Например, Айгерим" value="' + esc(mine.name) + '"></label>' +

    '<div class="gp-q">Кухня <small>одно нажатие — хочу, второе — точно не хочу</small></div>' +
    '<div class="gp-chips" id="gvCuisine">' + GP_CUISINES.map(function (c) {
      return '<button type="button" class="gp-chip" data-id="' + c.id + '"><span class="gp-emo">' + c.emoji + '</span>' + esc(c.title) + '<b class="gp-mark"></b></button>';
    }).join('') + '</div>' +

    '<div class="gp-q">Атмосфера <small>можно несколько</small></div>' +
    '<div class="gp-chips" id="gvVibe">' + GP_VIBES.map(function (c) {
      return '<button type="button" class="gp-chip" data-id="' + c.id + '">' + esc(c.title) + '</button>';
    }).join('') + '</div>' +

    '<div class="gp-q">Бюджет на человека</div>' +
    '<div class="gp-chips" id="gvBudget">' + GP_BUDGETS.map(function (c) {
      return '<button type="button" class="gp-chip" data-id="' + c.id + '">' + esc(c.title) + '</button>';
    }).join('') + '</div>' +

    '<div class="gp-q">Ограничения <small>если есть</small></div>' +
    '<div class="gp-chips" id="gvDiet">' + GP_DIETS.map(function (c) {
      return '<button type="button" class="gp-chip" data-id="' + c.id + '">' + esc(c.title) + '</button>';
    }).join('') + '</div>' +

    '<div class="gp-error" id="gvError" role="alert"></div>' +
    '<button type="button" class="btn gp-submit" id="gvSave">' + (gpMyVote() ? 'Сохранить ответы' : 'Готово, показать подбор') + '</button>';

  function paint() {
    host.querySelectorAll('#gvCuisine .gp-chip').forEach(function (b) {
      var id = b.dataset.id;
      b.classList.toggle('on', draft.likes.indexOf(id) !== -1);
      b.classList.toggle('no', draft.nos.indexOf(id) !== -1);
      b.querySelector('.gp-mark').textContent = draft.likes.indexOf(id) !== -1 ? '♥' : (draft.nos.indexOf(id) !== -1 ? '✕' : '');
    });
    host.querySelectorAll('#gvVibe .gp-chip').forEach(function (b) { b.classList.toggle('on', draft.vibes.indexOf(b.dataset.id) !== -1); });
    host.querySelectorAll('#gvBudget .gp-chip').forEach(function (b) { b.classList.toggle('on', Number(b.dataset.id) === draft.budget); });
    host.querySelectorAll('#gvDiet .gp-chip').forEach(function (b) { b.classList.toggle('on', draft.diet.indexOf(b.dataset.id) !== -1); });
  }
  function toggle(list, id) { var i = list.indexOf(id); if (i === -1) list.push(id); else list.splice(i, 1); }

  host.querySelectorAll('#gvCuisine .gp-chip').forEach(function (b) {
    b.addEventListener('click', function () {
      var id = b.dataset.id;
      if (draft.likes.indexOf(id) !== -1) { toggle(draft.likes, id); draft.nos.push(id); }     // хочу → не хочу
      else if (draft.nos.indexOf(id) !== -1) toggle(draft.nos, id);                            // не хочу → всё равно
      else draft.likes.push(id);                                                               // всё равно → хочу
      paint();
    });
  });
  host.querySelectorAll('#gvVibe .gp-chip').forEach(function (b) { b.addEventListener('click', function () { toggle(draft.vibes, b.dataset.id); paint(); }); });
  host.querySelectorAll('#gvBudget .gp-chip').forEach(function (b) { b.addEventListener('click', function () { draft.budget = Number(b.dataset.id); paint(); }); });
  host.querySelectorAll('#gvDiet .gp-chip').forEach(function (b) { b.addEventListener('click', function () { toggle(draft.diet, b.dataset.id); paint(); }); });
  paint();

  gpEl('gvSave').addEventListener('click', function () {
    var name = gpEl('gvName').value.trim();
    if (!name) { gpEl('gvError').textContent = 'Напишите имя, чтобы друзья видели, кто уже отметился.'; return; }
    var g = gp.group;
    var pid = gpMyPid(g.id);
    if (!pid) { pid = gpRandomId(5); gpSetMyPid(g.id, pid); }
    var vote = { pid: pid, name: name, likes: draft.likes, nos: draft.nos, vibes: draft.vibes, budget: draft.budget, diet: draft.diet, ts: Date.now() };
    g.votes = g.votes.filter(function (v) { return v.pid !== pid; }).concat([vote]);
    gpSaveLocal(g);
    history.replaceState(null, '', gpShareUrl(g));
    gp.editing = false;
    gpRender();
    window.scrollTo({ top: gpEl('gpMeet').offsetTop - 70, behavior: 'smooth' });
  });
}


/* --- 3.4 Поделиться ссылкой ---------------------------------------------- */
function gpRenderShare() {
  var g = gp.group, mine = gpMyVote();
  var host = gpEl('gpShare');
  host.hidden = !mine;
  if (!mine) return;
  var url = gpShareUrl(g);
  var waText = (g.votes.length < Math.max(g.size, g.votes.length)
      ? 'Выбираем, куда пойти: «' + g.title + '». Отметь, что хочешь, займёт минуту 👉 '
      : 'Все отметились, вот что подходит всем: ') + url;

  host.innerHTML =
    '<div class="gp-share-text"><b>Отправьте эту ссылку в общий чат.</b> ' +
      'В ней уже есть ваш голос. Каждый, кто отметится, тоже отправит свою — актуальна последняя.</div>' +
    '<div class="gp-share-btns">' +
      '<a class="btn btn-wa btn-small" target="_blank" rel="noopener" href="https://wa.me/?text=' + encodeURIComponent(waText) + '">WhatsApp</a>' +
      '<a class="btn btn-ghost btn-small" target="_blank" rel="noopener" href="https://t.me/share/url?url=' + encodeURIComponent(url) + '&text=' + encodeURIComponent('Выбираем, куда пойти: «' + g.title + '»') + '">Telegram</a>' +
      '<button type="button" class="btn btn-ghost btn-small" id="gpCopy">Скопировать ссылку</button>' +
      '<button type="button" class="link-more" id="gpEdit">Изменить мои ответы</button>' +
    '</div>';

  gpEl('gpCopy').addEventListener('click', function () {
    var btn = this;
    var done = function () { btn.textContent = 'Скопировано ✓'; setTimeout(function () { btn.textContent = 'Скопировать ссылку'; }, 1800); };
    if (navigator.clipboard) navigator.clipboard.writeText(url).then(done, function () { prompt('Скопируйте ссылку', url); });
    else prompt('Скопируйте ссылку', url);
  });
  gpEl('gpEdit').addEventListener('click', function () { gp.editing = true; gpRender(); gpEl('gpVote').scrollIntoView({ behavior: 'smooth' }); });
}


/* --- 3.5 Подбор ---------------------------------------------------------- */
function gpBookUrl(c) {
  var g = gp.group;
  return 'venue.html?id=' + encodeURIComponent(c.id) +
         '&guests=' + Math.max(g.size, g.votes.length) +
         (g.date ? '&date=' + g.date : '') + (g.time ? '&time=' + g.time : '') + '#hallBand';
}

function gpRenderResults() {
  var g = gp.group, host = gpEl('gpResults');
  var ranked = gpRank(g);
  host.hidden = !gpMyVote() || !ranked.length;
  if (host.hidden) return;

  var everyone = g.votes.length >= g.size;
  var top = ranked.slice(0, 4);

  host.innerHTML =
    '<h3 class="gp-step">' + (everyone ? 'Подходит всем' : 'Пока лидирует') + '</h3>' +
    '<p class="gp-lead">' + (everyone
        ? 'Все отметились. Сверху — место, где хорошо будет каждому, а не только большинству.'
        : 'Подбор пересчитывается с каждым новым голосом. Отметились ' + g.votes.length + ' из ' + g.size + '.') + '</p>' +
    '<div class="gp-list">' + top.map(function (r, i) {
      var v = r.venue, pct = Math.round(r.total * 100);
      var allHappy = r.happy === g.votes.length;
      return '<article class="gp-card' + (i === 0 ? ' best' : '') + (g.pick === v.id ? ' picked' : '') + '">' +
          '<div class="gp-card-top">' +
            '<div class="gp-emoji">' + v.emoji + '</div>' +
            '<div class="gp-card-name">' +
              '<div class="gp-card-title">' + esc(v.name) + (v.real ? '' : ' <span class="demo-badge">демо</span>') + '</div>' +
              '<div class="gp-card-sub">' + esc(v.kitchen) + ' · ~' + gpMoney(v.match.avg) + '</div>' +
            '</div>' +
            '<div class="gp-score"><b>' + pct + '%</b><span>' + (allHappy ? 'подходит всем' : 'рады ' + r.happy + ' из ' + g.votes.length) + '</span></div>' +
          '</div>' +
          (r.pros.length ? '<ul class="gp-pros">' + r.pros.slice(0, 4).map(function (p) { return '<li>' + esc(p) + '</li>'; }).join('') + '</ul>' : '') +
          (r.cons.length ? '<ul class="gp-cons">' + r.cons.slice(0, 3).map(function (p) { return '<li class="' + (p.bad ? 'bad' : '') + '">' + esc(p.text) + '</li>'; }).join('') + '</ul>' : '') +
          '<div class="gp-card-actions">' +
            (v.real
              ? '<a class="btn btn-small' + (i === 0 ? ' btn-coral' : ' btn-ghost') + '" href="' + gpBookUrl(v) + '">Стол на ' + Math.max(g.size, g.votes.length) + ' · ' + esc(gpDateText(g.date, g.time)) + '</a>'
              : '<span class="gp-demo-note">Демо-заведение, бронь недоступна</span>') +
            (g.pick === v.id
              ? '<span class="gp-picked-tag">✓ Выбрано для всех</span>'
              : '<button type="button" class="link-more" data-pick="' + esc(v.id) + '">Идём сюда</button>') +
          '</div>' +
        '</article>';
    }).join('') + '</div>';

  host.querySelectorAll('[data-pick]').forEach(function (b) {
    b.addEventListener('click', function () {
      g.pick = b.dataset.pick; g.pickTs = Date.now();
      gpSaveLocal(g);
      history.replaceState(null, '', gpShareUrl(g));
      gpRender();
      gpEl('gpMeet').scrollIntoView({ behavior: 'smooth' });
    });
  });
}
