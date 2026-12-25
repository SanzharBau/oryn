// node tests/telegram-bot.test.cjs
const assert = require('node:assert/strict');
const fs = require('fs'), os = require('os'), path = require('path');
const { answer, newState } = require('../bot/telegram-bot.js');
(async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bot-')), 'b.json');
  const s = newState(file);
  const say = (text, id = 1, type = 'private') => answer({ chat: { id, type }, text }, s);
  const line = 'Д5, 19:00, 4 чел, Айгерим 87071234567, согласен';
  assert.match(await say(line), /код доступа/);
  assert.ok(!fs.existsSync(file), 'без кода бронь не пишется');
  assert.match(await say(s.code), /Доступ открыт/);
  assert.match(await say(line), /Готово, бронь/);
  assert.match(await say(line), /занят/);
  assert.equal(await say(line, 1, 'group'), null);
  for (let i = 0; i < 5; i++) await say('000000', 2);
  assert.equal(await say(s.code, 2), null, 'после 5 ошибок чат заблокирован');
  console.log('telegram-bot: ok');
})().catch(e => { console.error(e.message); process.exit(1); });
