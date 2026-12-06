/* ============================================================================
   FLOORPLAN.JS — реалистичная схема зала (SVG)
   ----------------------------------------------------------------------------
   Один рисовальщик на весь сайт: страница гостя (venue.html) рисует им живую
   карту для брони, кабинет владельца (owner.html) — тепловую карту выручки.

   Что рисует:
     • стены, окна (голубое стекло в стене), вход с дугой двери;
     • кухню, барную стойку с полкой бутылок, колонны, растения, люстру;
     • зоны зала — подкрашенные области с подписью;
     • столы настоящей формы: круглые, квадратные, прямоугольные, диваны-кабинки
       и барные стулья. Стулья вокруг стола расставляются сами по числу мест.

   Координаты в venues.js — в «единицах» плана (viewBox). SVG сам тянется
   под ширину экрана, пересчитывать ничего не надо.

   Подключение:  <script src="floorplan.js"></script>  после venues.js и app.js.
   ============================================================================ */

var Floorplan = (function () {

  var NS = 'http://www.w3.org/2000/svg';

  /* Создать SVG-элемент с атрибутами и сразу положить в родителя */
  function svg(tag, attrs, parent) {
    var node = document.createElementNS(NS, tag);
    Object.keys(attrs || {}).forEach(function (key) {
      if (attrs[key] !== undefined && attrs[key] !== null) node.setAttribute(key, attrs[key]);
    });
    if (parent) parent.appendChild(node);
    return node;
  }

  /* ------------------------------------------------------------------------
     1. ГЕОМЕТРИЯ СТОЛА
     ------------------------------------------------------------------------ */

  /* Размер стола по умолчанию — от формы и числа мест */
  function tableSize(t) {
    if (t.shape === 'stool') return { w: 22, h: 22 };
    if (t.shape === 'round') {
      var d = t.d || (t.seats <= 2 ? 42 : t.seats <= 4 ? 56 : t.seats <= 6 ? 74 : 92);
      return { w: d, h: d };
    }
    if (t.shape === 'square') return { w: t.w || 52, h: t.h || 52 };
    return { w: t.w || 68, h: t.h || 46 };   // rect и booth
  }

  /* Сколько стульев на какой стороне прямоугольного стола */
  function defaultSides(t) {
    if (t.sides) return t.sides;
    if (t.shape === 'booth') {
      var sofaSeats = t.sofaSeats || 2;
      var opposite = { top: 'bottom', bottom: 'top', left: 'right', right: 'left' }[t.sofa || 'top'];
      var s = { top: 0, bottom: 0, left: 0, right: 0 };
      s[opposite] = Math.max(0, t.seats - sofaSeats);
      return s;
    }
    var n = t.seats;
    if (n <= 1) return { top: 0, bottom: 1, left: 0, right: 0 };
    if (n === 2) return { top: 0, bottom: 0, left: 1, right: 1 };
    if (n === 3) return { top: 1, bottom: 1, left: 1, right: 0 };
    if (n === 4) return { top: 1, bottom: 1, left: 1, right: 1 };
    var ends = 2, long = n - ends;
    return { top: Math.ceil(long / 2), bottom: Math.floor(long / 2), left: 1, right: 1 };
  }

  /* Стулья: центр и угол «наружу» (в градусах), относительно центра стола */
  function chairsFor(t) {
    var size = tableSize(t), gap = 12, list = [];
    if (t.shape === 'stool') return list;

    if (t.shape === 'round') {
      var r = size.w / 2 + gap;
      var start = t.chairStart !== undefined ? t.chairStart : (t.seats === 2 ? 0 : -90);
      for (var i = 0; i < t.seats; i++) {
        var a = (start + i * 360 / t.seats) * Math.PI / 180;
        list.push({ x: Math.cos(a) * r, y: Math.sin(a) * r, a: start + i * 360 / t.seats });
      }
      return list;
    }

    var sides = defaultSides(t), hw = size.w / 2, hh = size.h / 2;
    function spread(count, length) {   // равномерно вдоль стороны
      var out = [];
      for (var k = 0; k < count; k++) out.push(-length / 2 + length * (k + 0.5) / count);
      return out;
    }
    spread(sides.top || 0, size.w).forEach(function (x) { list.push({ x: x, y: -hh - gap, a: -90 }); });
    spread(sides.bottom || 0, size.w).forEach(function (x) { list.push({ x: x, y: hh + gap, a: 90 }); });
    spread(sides.left || 0, size.h).forEach(function (y) { list.push({ x: -hw - gap, y: y, a: 180 }); });
    spread(sides.right || 0, size.h).forEach(function (y) { list.push({ x: hw + gap, y: y, a: 0 }); });
    return list;
  }

  /* Как сидят — для панели и подсказки */
  function seatingText(t) {
    if (t.shape === 'stool')  return 'Барный стул у стойки';
    if (t.shape === 'booth')  {
      var chairs = Math.max(0, t.seats - (t.sofaSeats || 2));
      return 'Диван' + (chairs ? ' и ' + chairs + ' ' + (chairs === 1 ? 'стул' : chairs < 5 ? 'стула' : 'стульев') : '');
    }
    if (t.shape === 'round')  return 'Круглый стол';
    if (t.shape === 'square') return 'Квадратный стол';
    return 'Прямоугольный стол';
  }


  /* ------------------------------------------------------------------------
     2. ОБЩИЕ УЗОРЫ: паркет, штриховка кухни, «не подходит»
     ------------------------------------------------------------------------ */
  function defs(root) {
    var d = svg('defs', {}, root);

    var floor = svg('pattern', { id: 'fpFloor', width: 120, height: 24, patternUnits: 'userSpaceOnUse' }, d);
    svg('rect', { width: 120, height: 24, style: 'fill:var(--fp-floor)' }, floor);
    svg('path', { d: 'M0 23.5H120 M40 0V12 M100 12V24 M70 0V12 M10 12V24', style: 'stroke:var(--fp-floor-line)', 'stroke-width': 1 }, floor);

    var hatch = svg('pattern', { id: 'fpHatch', width: 8, height: 8, patternUnits: 'userSpaceOnUse', patternTransform: 'rotate(45)' }, d);
    svg('rect', { width: 8, height: 8, style: 'fill:var(--fp-kitchen)' }, hatch);
    svg('line', { x1: 0, y1: 0, x2: 0, y2: 8, style: 'stroke:var(--fp-kitchen-line)', 'stroke-width': 2 }, hatch);

    var unfit = svg('pattern', { id: 'fpUnfit', width: 6, height: 6, patternUnits: 'userSpaceOnUse', patternTransform: 'rotate(45)' }, d);
    svg('rect', { width: 6, height: 6, style: 'fill:var(--fp-unfit)' }, unfit);
    svg('line', { x1: 0, y1: 0, x2: 0, y2: 6, style: 'stroke:var(--fp-unfit-line)', 'stroke-width': 1.5 }, unfit);

    var shadow = svg('filter', { id: 'fpShadow', x: '-30%', y: '-30%', width: '160%', height: '160%' }, d);
    svg('feDropShadow', { dx: 0, dy: 1.5, stdDeviation: 1.6, 'flood-color': '#000', 'flood-opacity': 0.18 }, shadow);
  }


  /* ------------------------------------------------------------------------
     3. СТЕНЫ, ОКНА, ДВЕРИ
     ------------------------------------------------------------------------
     Стены рисуем отрезками, вырезая в них проёмы окон и дверей — так окно
     действительно «в стене», а не нарисовано поверх.
     ------------------------------------------------------------------------ */
  function walls(root, hall) {
    var W = hall.width, H = hall.height, T = hall.wall || 12, h = T / 2;
    var openings = { top: [], bottom: [], left: [], right: [] };
    (hall.windows || []).forEach(function (w) { openings[w.side].push({ from: w.from, to: w.to, kind: 'window' }); });
    (hall.doors || []).forEach(function (dr) { openings[dr.side].push({ from: dr.from, to: dr.to, kind: 'door', label: dr.label, swing: dr.swing }); });

    var g = svg('g', { class: 'fp-walls' }, root);
    var sides = {
      top:    { len: W, pt: function (p) { return [p, h]; } },
      bottom: { len: W, pt: function (p) { return [p, H - h]; } },
      left:   { len: H, pt: function (p) { return [h, p]; } },
      right:  { len: H, pt: function (p) { return [W - h, p]; } }
    };

    Object.keys(sides).forEach(function (side) {
      var s = sides[side];
      var list = openings[side].slice().sort(function (a, b) { return a.from - b.from; });
      var cursor = 0;
      list.concat([{ from: s.len, to: s.len }]).forEach(function (op) {
        if (op.from > cursor) {
          var a = s.pt(cursor), b = s.pt(op.from);
          svg('line', { x1: a[0], y1: a[1], x2: b[0], y2: b[1], class: 'fp-wall', 'stroke-width': T }, g);
        }
        cursor = Math.max(cursor, op.to);
      });

      list.forEach(function (op) {
        var a = s.pt(op.from), b = s.pt(op.to);
        if (op.kind === 'window') {
          /* Окно: тонкая рама и голубое стекло */
          svg('line', { x1: a[0], y1: a[1], x2: b[0], y2: b[1], class: 'fp-window-frame', 'stroke-width': T }, g);
          svg('line', { x1: a[0], y1: a[1], x2: b[0], y2: b[1], class: 'fp-window-glass', 'stroke-width': T * 0.4 }, g);
        } else {
          /* Дверь: полотно и дуга открывания внутрь зала */
          var len = op.to - op.from;
          var inward = { top: [0, 1], bottom: [0, -1], left: [1, 0], right: [-1, 0] }[side];
          var leaf = [a[0] + inward[0] * len, a[1] + inward[1] * len];
          svg('line', { x1: a[0], y1: a[1], x2: leaf[0], y2: leaf[1], class: 'fp-door' }, g);
          var sweep = (side === 'left' || side === 'bottom') ? 1 : 0;
          svg('path', { d: 'M' + leaf[0] + ' ' + leaf[1] + ' A' + len + ' ' + len + ' 0 0 ' + sweep + ' ' + b[0] + ' ' + b[1], class: 'fp-door-arc' }, g);
          if (op.label) {
            var mid = [(a[0] + b[0]) / 2 + inward[0] * (len * 0.55), (a[1] + b[1]) / 2 + inward[1] * (len * 0.55)];
            label(g, op.label, mid[0] + (side === 'left' ? 4 : 0), mid[1], 'fp-door-label', side === 'left' ? 'start' : 'middle');
          }
        }
      });
    });
  }

  function label(parent, text, x, y, cls, anchor) {
    var node = svg('text', { x: x, y: y, class: cls, 'text-anchor': anchor || 'middle', 'dominant-baseline': 'middle' }, parent);
    node.textContent = text;
    return node;
  }


  /* ------------------------------------------------------------------------
     4. ЗОНЫ И ОБСТАНОВКА
     ------------------------------------------------------------------------ */
  function areas(root, hall, activeZone) {
    var g = svg('g', { class: 'fp-areas' }, root);
    (hall.areas || []).forEach(function (a) {
      var dim = activeZone && activeZone !== 'all' && a.zone !== activeZone;
      svg('rect', { x: a.x, y: a.y, width: a.w, height: a.h, rx: 10, class: 'fp-area' + (dim ? ' dim' : ''),
        style: a.tint ? 'fill:' + a.tint : null }, g);
      if (!a.hideLabel) label(g, a.name.toUpperCase(), a.x + 10, a.y + 14, 'fp-area-label' + (dim ? ' dim' : ''), 'start');
    });
  }

  function fixtures(root, hall) {
    var g = svg('g', { class: 'fp-fixtures' }, root);
    (hall.fixtures || []).forEach(function (f) {
      if (f.type === 'kitchen') {
        svg('rect', { x: f.x, y: f.y, width: f.w, height: f.h, fill: 'url(#fpHatch)', class: 'fp-kitchen' }, g);
        label(g, f.label || 'Кухня', f.x + f.w / 2, f.y + f.h / 2, 'fp-fixture-label');
      } else if (f.type === 'counter') {
        svg('rect', { x: f.x, y: f.y, width: f.w, height: f.h, rx: 4, class: 'fp-counter' }, g);
        if (f.label) label(g, f.label, f.x + f.w / 2, f.y + f.h / 2 + 1, 'fp-counter-label');
      } else if (f.type === 'bar') {
        /* Полка с бутылками у стены + сама стойка */
        svg('rect', { x: f.x, y: f.shelfY, width: f.w, height: 12, class: 'fp-shelf' }, g);
        for (var bx = f.x + 10; bx < f.x + f.w - 6; bx += 14) {
          svg('circle', { cx: bx, cy: f.shelfY + 6, r: 3.4, class: 'fp-bottle' }, g);
        }
        svg('rect', { x: f.x, y: f.y, width: f.w, height: f.h, rx: f.h / 2, class: 'fp-bar', filter: 'url(#fpShadow)' }, g);
        label(g, f.label || 'Бар', f.x + f.w / 2, f.y + f.h / 2 + 1, 'fp-counter-label');
      } else if (f.type === 'column') {
        svg('rect', { x: f.x - 10, y: f.y - 10, width: 20, height: 20, class: 'fp-column' }, g);
      } else if (f.type === 'plant') {
        var pg = svg('g', { transform: 'translate(' + f.x + ' ' + f.y + ')' }, g);
        svg('circle', { r: 13, class: 'fp-pot' }, pg);
        [[-6, -4], [6, -5], [0, 7], [-7, 5], [7, 5], [0, -8]].forEach(function (p) {
          svg('circle', { cx: p[0], cy: p[1], r: 6.5, class: 'fp-leaf' }, pg);
        });
      } else if (f.type === 'chandelier') {
        svg('circle', { cx: f.x, cy: f.y, r: f.r, class: 'fp-chandelier' }, g);
        label(g, '✦', f.x, f.y - f.r + 14, 'fp-chandelier-star');
      } else if (f.type === 'room') {
        svg('rect', { x: f.x, y: f.y, width: f.w, height: f.h, class: 'fp-room' }, g);
        label(g, f.label, f.x + f.w / 2, f.y + f.h / 2, 'fp-fixture-label');
      } else if (f.type === 'text') {
        label(g, f.label, f.x, f.y, 'fp-note', f.anchor || 'middle');
      }
    });
  }


  /* ------------------------------------------------------------------------
     5. СТОЛЫ
     ------------------------------------------------------------------------
     state(t) → { cls: 'free'|'busy'|'soon'|'reserved'|'unfit', badge: '42 мин',
                  fill: '#…', text: '#…' }   (fill/text — для тепловой карты)
     ------------------------------------------------------------------------ */
  function drawTable(parent, t, st, opts) {
    var size = tableSize(t);
    var interactive = !!opts.onSelect && st.cls !== 'heat';
    var g = svg('g', {
      class: 'fp-table st-' + st.cls + (st.dim ? ' dim' : '') + (opts.selectedId === t.id ? ' selected' : '') + (interactive ? ' clickable' : ''),
      transform: 'translate(' + t.x + ' ' + t.y + ')' + (t.rot ? ' rotate(' + t.rot + ')' : ''),
      'data-id': t.id,
      style: st.fill ? '--c:' + st.fill : null   // тепловая карта: свой цвет на каждый стол
    }, parent);

    /* Подсветка выбранного стола — мягкий круг под ним */
    if (opts.selectedId === t.id) {
      svg('circle', { r: Math.max(size.w, size.h) / 2 + 26, class: 'fp-halo' }, g);
    }

    /* Диван кабинки — за столом, со спинкой */
    if (t.shape === 'booth') {
      var side = t.sofa || 'top', depth = 22, gapS = 3;
      var len = (side === 'top' || side === 'bottom') ? size.w + 18 : size.h + 18;
      var r;
      if (side === 'top')    r = { x: -len / 2, y: -size.h / 2 - depth - gapS, w: len, h: depth };
      if (side === 'bottom') r = { x: -len / 2, y: size.h / 2 + gapS, w: len, h: depth };
      if (side === 'left')   r = { x: -size.w / 2 - depth - gapS, y: -len / 2, w: depth, h: len };
      if (side === 'right')  r = { x: size.w / 2 + gapS, y: -len / 2, w: depth, h: len };
      svg('rect', { x: r.x, y: r.y, width: r.w, height: r.h, rx: 6, class: 'fp-sofa' }, g);
      /* Спинка — полоса у дальнего края */
      var back = { top: [r.x, r.y, r.w, 7], bottom: [r.x, r.y + r.h - 7, r.w, 7],
                   left: [r.x, r.y, 7, r.h], right: [r.x + r.w - 7, r.y, 7, r.h] }[side];
      svg('rect', { x: back[0], y: back[1], width: back[2], height: back[3], rx: 3, class: 'fp-sofa-back' }, g);
    }

    /* Стулья */
    chairsFor(t).forEach(function (c) {
      var cg = svg('g', { transform: 'translate(' + c.x + ' ' + c.y + ') rotate(' + (c.a - 90) + ')' }, g);
      svg('rect', { x: -8, y: -7, width: 16, height: 14, rx: 4, class: 'fp-chair' }, cg);
      svg('rect', { x: -8, y: 5, width: 16, height: 4, rx: 2, class: 'fp-chair-back' }, cg);
    });

    /* Столешница */
    var top;
    if (t.shape === 'round' || t.shape === 'stool') {
      top = svg('circle', { r: size.w / 2, class: 'fp-top', filter: 'url(#fpShadow)' }, g);
    } else {
      top = svg('rect', { x: -size.w / 2, y: -size.h / 2, width: size.w, height: size.h, rx: 5, class: 'fp-top', filter: 'url(#fpShadow)' }, g);
    }

    /* Номер стола — всегда горизонтально, даже если стол повёрнут */
    var lg = svg('g', { transform: t.rot ? 'rotate(' + (-t.rot) + ')' : null }, g);
    var txt = label(lg, t.id, 0, 1, 'fp-id' + (t.shape === 'stool' ? ' small' : ''));
    if (st.text) txt.setAttribute('style', 'fill:' + st.text);

    /* Таймер под столом: «42 мин» / «~11 мин» */
    if (st.badge) {
      var by = (t.shape === 'stool' ? size.h / 2 : (t.shape === 'round' ? size.h / 2 + 12 : size.h / 2 + 12)) + 14;
      if (t.shape === 'booth' && t.sofa === 'bottom') by += 22;
      var bg = svg('g', { transform: 'translate(0 ' + by + ')' + (t.rot ? ' rotate(' + (-t.rot) + ')' : '') }, g);
      var bw = st.badge.length * 6 + 10;
      svg('rect', { x: -bw / 2, y: -8, width: bw, height: 15, rx: 7.5, class: 'fp-badge' }, bg);
      label(bg, st.badge, 0, 0, 'fp-badge-text');
    }

    if (interactive) {
      g.setAttribute('tabindex', '0');
      g.setAttribute('role', 'button');
      g.setAttribute('aria-label', opts.ariaLabel ? opts.ariaLabel(t, st) : 'Стол ' + t.id);
      g.addEventListener('click', function () { opts.onSelect(t); });
      g.addEventListener('keydown', function (e) {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); opts.onSelect(t); }
      });
      if (opts.tooltip) {
        g.addEventListener('mouseenter', function (e) { opts.tooltip.show(t, st, e); });
        g.addEventListener('mousemove', function (e) { opts.tooltip.move(e); });
        g.addEventListener('mouseleave', function () { opts.tooltip.hide(); });
      }
    } else if (opts.title) {
      var ttl = svg('title', {}, g);
      ttl.textContent = opts.title(t);
    }
    return g;
  }


  /* ------------------------------------------------------------------------
     6. ГЛАВНАЯ ФУНКЦИЯ
     ------------------------------------------------------------------------
     Floorplan.render(host, hall, {
       state(table)  → состояние стола (см. выше),
       onSelect(t)   → клик по столу (нет — схема только для просмотра),
       selectedId    → какой стол подсветить,
       zone          → активная зона фильтра ('all' — все),
       tooltip       → { show, move, hide },
       ariaLabel(t, st), title(t)
     })
     ------------------------------------------------------------------------ */
  function render(host, hall, opts) {
    opts = opts || {};
    host.innerHTML = '';
    var root = svg('svg', {
      viewBox: '0 0 ' + hall.width + ' ' + hall.height,
      class: 'fp-svg',
      role: 'img',
      'aria-label': 'План зала'
    }, host);

    defs(root);
    svg('rect', { x: 0, y: 0, width: hall.width, height: hall.height, fill: 'url(#fpFloor)' }, root);
    areas(root, hall, opts.zone);
    fixtures(root, hall);
    walls(root, hall);

    var tg = svg('g', { class: 'fp-tables' }, root);
    hall.tables.forEach(function (t) {
      var st = opts.state ? opts.state(t) : { cls: 'free' };
      drawTable(tg, t, st, opts);
    });
    return root;
  }

  return {
    render: render,
    seatingText: seatingText,
    tableSize: tableSize
  };
})();
