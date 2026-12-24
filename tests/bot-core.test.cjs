// Проверки разбора и логики бота: node tests/bot-core.test.cjs
const assert = require('node:assert/strict');
const Bot = require('../bot-core.js');

let fails = 0, passes = 0;
function t(name, fn) {
  return Promise.resolve().then(fn).then(() => { passes++; console.log('ok   ' + name); })
    .catch(e => { fails++; console.log('FAIL ' + name + '\n     ' + e.message.split('\n')[0]); });
}

const tables = [
  { id: 'Д5', seats: 4 }, { id: 'Д9', seats: 6 }, { id: 'К1', seats: 8, min: 5 },
  { id: 'О4', seats: 2 }, { id: 'О5', seats: 4 }, { id: 'Б5', seats: 4 }
];

function memStore(initial) {
  const list = initial.slice();
  return {
    list,
    busy: (venueId, date) => Promise.resolve(list.filter(b => b.venueId === venueId && b.date === date)),
    create: (b) => { const s = Object.assign({ id: 'a' + (list.length + 1).toString(16).padStart(4, '0') }, b); list.push(s); return Promise.resolve(s); }
  };
}
const ctx = (store, extra) => Object.assign({ venueName: 'Circus', venueId: 'circus', date: '2026-12-26', tables, store }, extra || {});

(async () => {
  await t('разбор полной строки', () => {
    const { data, problems } = Bot.parse('Д5, 19:00, 4 чел, Айгерим 87071234567, согласен');
    assert.equal(data.table, 'Д5');
    assert.equal(data.time, '19:00');
    assert.equal(data.guests, 4);
    assert.equal(data.name, 'Айгерим');
    assert.equal(data.phone, '+77071234567');
    assert.equal(data.consent, true);
    assert.deepEqual(problems, []);
  });

  await t('латиница в номере стола переводится в кириллицу', () => {
    assert.equal(Bot.parse('D5 19:00 4 чел Айгерим 87071234567 согласен').data.table, 'Д5');
  });

  await t('телефон с +7 и пробелами', () => {
    assert.equal(Bot.parse('стол О4 18.30 2 чел Саят +7 701 404 88 12 согласен').data.phone, '+77014048812');
  });

  await t('без согласия и без телефона — понятные причины', () => {
    const { problems } = Bot.parse('Д5 19:00 4 чел Айгерим');
    assert.ok(problems.some(p => p.includes('согласия')));
    assert.ok(problems.some(p => p.includes('телефон')));
  });

  await t('успешная бронь: номер, стол, телефон скрыт', async () => {
    const store = memStore([]);
    const r = await Bot.handle('Д5, 19:00, 4 чел, Айгерим 87071234567, согласен', ctx(store));
    assert.equal(r.ok, true);
    assert.equal(store.list.length, 1);
    assert.equal(store.list[0].source, 'bot');
    assert.equal(store.list[0].status, 'confirmed');
    assert.match(r.reply, /Готово, бронь №\d{4}/);
    assert.match(r.reply, /Стол Д5/);
    assert.ok(!r.reply.includes('7071234567'), 'полный телефон не должен быть в ответе');
    assert.ok(!r.reply.includes('87071234567'));
  });

  await t('занятый стол в окне 105 минут — отказ и подсказка', async () => {
    const store = memStore([{ venueId: 'circus', date: '2026-12-26', tableId: 'Д5', time: '18:30', status: 'confirmed' }]);
    const r = await Bot.handle('Д5, 19:00, 4 чел, Айгерим 87071234567, согласен', ctx(store));
    assert.equal(r.ok, false);
    assert.match(r.reply, /занят/);
    assert.match(r.reply, /Свободен О5/, 'подсказка — самый маленький свободный стол под 4 гостей');
    assert.equal(store.list.length, 1, 'вторую бронь не создаём');
  });

  await t('стол в 21:00 после брони в 18:30 — свободен (больше 105 минут)', async () => {
    const store = memStore([{ venueId: 'circus', date: '2026-12-26', tableId: 'Д5', time: '18:30', status: 'confirmed' }]);
    const r = await Bot.handle('Д5, 21:00, 4 чел, Айгерим 87071234567, согласен', ctx(store));
    assert.equal(r.ok, true);
  });

  await t('отменённая бронь не мешает', async () => {
    const store = memStore([{ venueId: 'circus', date: '2026-12-26', tableId: 'Д5', time: '19:00', status: 'cancelled' }]);
    const r = await Bot.handle('Д5, 19:00, 4 чел, Айгерим 87071234567, согласен', ctx(store));
    assert.equal(r.ok, true);
  });

  await t('гостей больше мест — отказ', async () => {
    const store = memStore([]);
    const r = await Bot.handle('О4, 19:00, 5 чел, Айгерим 87071234567, согласен', ctx(store));
    assert.equal(r.ok, false);
    assert.match(r.reply, /мест: 2/);
    assert.equal(store.list.length, 0);
  });

  await t('неизвестный стол — список столов', async () => {
    const r = await Bot.handle('Д77, 19:00, 2 чел, Айгерим 87071234567, согласен', ctx(memStore([])));
    assert.equal(r.ok, false);
    assert.match(r.reply, /Стола «Д77» нет/);
  });

  await t('номер без буквы, который есть у нескольких столов — просим уточнить', async () => {
    const r = await Bot.handle('5, 19:00, 4 чел, Айгерим 87071234567, согласен', ctx(memStore([])));
    assert.equal(r.ok, false);
    assert.match(r.reply, /Уточните букву/);
  });

  await t('маска телефона оставляет две последние цифры', () => {
    assert.equal(Bot.maskPhone('+77071234567'), '+7 ••• ••• •• 67');
  });

  console.log(`\n${passes} ok, ${fails} failed`);
  process.exit(fails ? 1 : 0);
})();
