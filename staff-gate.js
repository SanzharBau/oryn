/* ============================================================================
   STAFF-GATE.JS — замок для служебных экранов (кабинет владельца, кухня)
   ----------------------------------------------------------------------------
   Подключается ПОСЛЕ config.js и bookings-store.js. Правило простое:
   - демо-режим (база не подключена): ничего не меняется, экран открыт;
   - база подключена: пока сотрудник не вошёл, содержимое страницы скрыто и
     виден только вход. Для кабинета владельца нужна роль owner или manager
     (data-staff-gate="owner"), для кухни достаточно любой роли ("any").
   Настоящая защита данных стоит на сервере (RLS в supabase/schema.sql);
   замок не даёт посторонним увидеть сами экраны.
   ============================================================================ */
(function () {
  var need = (document.currentScript && document.currentScript.getAttribute('data-staff-gate')) || 'any';
  if (typeof OrynStore === 'undefined' || !OrynStore.live) return;

  var style = document.createElement('style');
  style.textContent = 'body.sg-locked > *:not(#sgLogin):not(script){display:none!important}';
  document.head.appendChild(style);
  document.body.classList.add('sg-locked');

  var box = document.createElement('div');
  box.className = 'overlay open';
  box.id = 'sgLogin';
  box.innerHTML =
    '<div class="modal"><div class="modal-body">' +
      '<h2>Вход для сотрудников</h2>' +
      '<div class="modal-sub" id="sgSub">Почта и пароль, которые выдал владелец</div>' +
      '<div class="field"><label for="sgEmail">Почта</label><input type="email" id="sgEmail" autocomplete="username"></div>' +
      '<div class="field"><label for="sgPass">Пароль</label><input type="password" id="sgPass" autocomplete="current-password"></div>' +
      '<div class="form-error" id="sgErr"></div>' +
      '<button class="btn" type="button" id="sgBtn">Войти</button>' +
    '</div></div>';
  document.body.appendChild(box);

  var fails = 0, lockedUntil = 0;
  function err(t) { document.getElementById('sgErr').textContent = t; }
  function unlock() {
    document.body.classList.remove('sg-locked');
    box.remove();
    style.remove();
  }
  function check() {
    var venueId = (typeof getVenue === 'function' && getVenue().id) || '';
    return OrynStore.myRole(venueId).catch(function () { return ''; }).then(function (role) {
      if (need === 'owner' && role !== 'owner' && role !== 'manager') {
        OrynStore.signOut();
        err('Этот экран для владельца и управляющего.');
        return;
      }
      unlock();
    });
  }

  document.getElementById('sgBtn').addEventListener('click', function () {
    err('');
    if (Date.now() < lockedUntil) { err('Слишком много попыток. Подождите ' + Math.ceil((lockedUntil - Date.now()) / 1000) + ' сек.'); return; }
    OrynStore.signIn(document.getElementById('sgEmail').value.trim(), document.getElementById('sgPass').value)
      .then(function () { fails = 0; document.getElementById('sgPass').value = ''; return check(); })
      .catch(function (e) {
        fails++;
        if (fails >= 5) { fails = 0; lockedUntil = Date.now() + 60000; }
        err(e.message);
      });
  });
  document.getElementById('sgPass').addEventListener('keydown', function (e) { if (e.key === 'Enter') document.getElementById('sgBtn').click(); });

  if (OrynStore.signedIn()) check();
})();
