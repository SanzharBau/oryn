/* Telegram-бот администратора (демо). Нужен Node 18+.
   Запуск: bot\start.bat (Windows) или TELEGRAM_BOT_TOKEN=... node bot/telegram-bot.js
   Токен нигде не сохраняется и в репозиторий не попадает.
   Доступ: при запуске в консоли печатается код; администратор отправляет его боту.
   Брони пишутся в bot/bookings-demo.json — это демо, экран хостес их НЕ видит. */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const crypto = require('crypto');
const Bot = require('../bot-core.js');

const VENUE_ID = 'circus';
const HELP = 'Пишите бронь одной строкой: стол, время, гости, имя, телефон, «согласен».\n' +
  'Пример: Д5, 19:00, 4 чел, Айгерим 87071234567, согласен\nМожно добавить «завтра».';

function loadTables() {
  const code = fs.readFileSync(path.join(__dirname, '..', 'venues.js'), 'utf8');
  const venues = vm.runInNewContext(code + '\n;venues', {});
  return venues[VENUE_ID].hall.tables.map(t => ({ id: t.id, seats: t.seats, min: t.min || 0 }));
}

function fileStore(file) {
  const all = () => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) {
    if (e.code === 'ENOENT') return []; throw e; } };
  return {
    busy: (venueId, date) => Promise.resolve(all().filter(b => b.venueId === venueId && b.date === date)),
    create: b => {
      const saved = Object.assign({ id: crypto.randomUUID(), createdAt: new Date().toISOString() }, b);
      fs.writeFileSync(file, JSON.stringify(all().concat(saved), null, 2));
      return Promise.resolve(saved);
    }
  };
}

function today() {
  const d = new Date();
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}

/* Ответ на одно сообщение. state = { code, allowed:Set, tries:Map, tables, store } */
async function answer(msg, state) {
  const chat = msg.chat.id, text = String(msg.text || '').trim();
  if (msg.chat.type !== 'private') return null;          // телефоны гостей — только в личке
  if (!state.allowed.has(chat)) {
    const n = state.tries.get(chat) || 0;
    if (n >= 5) return null;
    if (text === state.code) { state.allowed.add(chat); return 'Доступ открыт.\n' + HELP; }
    if (text !== '/start') state.tries.set(chat, n + 1);
    return 'Это бот для администраторов. Отправьте код доступа.';
  }
  if (!text || text.startsWith('/')) return HELP;
  const r = await Bot.handle(text, { venueId: VENUE_ID, date: today(), tables: state.tables, store: state.store });
  return r.reply;
}

function newState(file) {
  return { code: String(crypto.randomInt(100000, 1000000)), allowed: new Set(), tries: new Map(),
           tables: loadTables(), store: fileStore(file) };
}

async function main() {
  const token = (process.env.TELEGRAM_BOT_TOKEN || '').trim();
  if (!token) { console.error('Нет токена: задайте TELEGRAM_BOT_TOKEN.'); process.exit(1); }
  const api = async (method, body) => {
    const res = await fetch('https://api.telegram.org/bot' + token + '/' + method,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const json = await res.json();
    if (!json.ok) throw Object.assign(new Error(json.description), { code: json.error_code });
    return json.result;
  };
  const state = newState(path.join(__dirname, 'bookings-demo.json'));
  const me = await api('getMe', {});
  console.log('Бот @' + me.username + ' запущен. Код доступа для администратора: ' + state.code);
  let offset = 0;
  for (;;) {
    try {
      const updates = await api('getUpdates', { offset, timeout: 30, allowed_updates: ['message'] });
      for (const u of updates) {
        offset = u.update_id + 1;
        if (!u.message) continue;
        const reply = await answer(u.message, state);
        if (reply) await api('sendMessage', { chat_id: u.message.chat.id, text: reply });
      }
    } catch (e) {
      if (e.code === 401) { console.error('Токен не принят.'); process.exit(1); }
      console.error('Ошибка связи: ' + e.message);
      await new Promise(r => setTimeout(r, 5000));
    }
  }
}

module.exports = { answer, newState };
if (require.main === module) main().catch(e => { console.error(e.message); process.exit(1); });
