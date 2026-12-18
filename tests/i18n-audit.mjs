/* ============================================================================
   Проверка перевода: открывает гостевые страницы и сценарии на выбранном языке
   и печатает русские фразы, которые остались без перевода.
   Запуск:  CHROME_PATH=/usr/bin/google-chrome node tests/i18n-audit.mjs en|kz [--strict]
   С --strict код выхода 1, если непереведённые фразы остались.
   Служебные экраны (хостес, кабинет, кухня, официант) на русском: это рабочие
   экраны персонала, переводить их не нужно.
   ============================================================================ */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const lang = process.argv[2] || 'en';
const strict = process.argv.includes('--strict');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml',
  '.jpg': 'image/jpeg', '.png': 'image/png', '.mp4': 'video/mp4', '.woff2': 'font/woff2', '.json': 'application/json' };
const server = http.createServer((req, res) => {
  let p = decodeURIComponent(req.url.split('?')[0]); if (p === '/') p = '/index.html';
  const file = path.join(ROOT, p);
  if (!file.startsWith(ROOT) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); return res.end('404'); }
  res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream' });
  fs.createReadStream(file).pipe(res);
}).listen(0);
const BASE = 'http://127.0.0.1:' + server.address().port + '/';
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || undefined, args: ['--no-sandbox'] });
const ctx = await browser.newContext({ viewport: { width: 1100, height: 900 } });
await ctx.addInitScript((l) => { try { localStorage.setItem('oryn.lang', l); } catch (e) {} }, lang);

const found = new Map();
async function grab(p, tag) {
  /* переводчик сам запоминает фразы, для которых нет перевода (I18N.missed) */
  const items = await p.evaluate(() => (window.I18N && I18N.missed) ? I18N.missed() : []);
  items.forEach((t) => { if (!found.has(t)) found.set(t, tag); });
}
async function step(name, fn) { try { await fn(); } catch (e) { console.error('  (пропуск шага: ' + name + ': ' + String(e.message).split('\n').slice(0, 3).join(' | ').slice(0, 260) + ')'); } }
async function open(p, url) { await p.goto(BASE + url + (url.includes('?') ? '&' : '?') + 'lang=' + lang); await p.waitForTimeout(900); }
const FRI = (() => { const d = new Date(); d.setDate(d.getDate() + ((5 - d.getDay() + 7) % 7 || 7)); return d.toISOString().slice(0, 10); })();

/* простые страницы */
for (const u of ['index.html', 'venue.html?id=circus', 'venue.html?id=doner', 'menu.html?id=circus', 'menu.html?id=doner', 'events.html', 'group.html',
  'partners.html', 'privacy.html', 'my.html', 'banquet.html?id=circus', 'booking.html?id=circus&b=nope', 'review.html?id=circus&b=nope',
  'table.html?id=circus&t=Д5', 'table.html?id=circus&t=К1&b=bk1&d=2099-01-01&tm=19:30', 'gift.html?id=circus', 'gift.html?id=circus&c=OR-NONE-0000']) {
  const p = await ctx.newPage();
  await step(u, async () => { await open(p, u); await grab(p, u); });
  await p.close();
}

/* бронь: форма, ошибки, согласие, пятница с депозитом, готово, лист ожидания */
{
  const p = await ctx.newPage();
  await step('бронь', async () => {
    await open(p, 'venue.html?id=circus');
    await p.evaluate(() => openBooking(null)); await p.waitForTimeout(300); await grab(p, 'форма брони');
    await p.click('#bookingSubmit'); await p.waitForTimeout(300); await grab(p, 'ошибки формы');
    await p.fill('#bkName', 'Айгерим'); await p.fill('#bkPhone', '+7 701 234 56 78');
    await p.evaluate((d) => { const e = document.getElementById('bkDate'); e.value = d; e.dispatchEvent(new Event('change', { bubbles: true })); }, FRI);
    await p.waitForTimeout(300); await grab(p, 'форма в пятницу (депозит)');
    await p.click('#bkMoreBtn').catch(() => {}); await grab(p, 'форма: пожелания');
    await p.click('#bookingSubmit'); await p.waitForTimeout(300); await grab(p, 'форма без согласия');
    await p.check('#bkConsent'); await p.waitForTimeout(1700); await p.click('#bookingSubmit');
    await p.waitForSelector('#bookingDone', { state: 'visible' }); await p.waitForTimeout(300); await grab(p, 'бронь принята');
  });
  await step('мои брони и страница брони', async () => {
    const id = await p.evaluate(() => JSON.parse(localStorage.getItem('oryn.my'))[0].id);
    await open(p, 'my.html'); await grab(p, 'мои брони');
    await open(p, 'booking.html?id=circus&b=' + id); await grab(p, 'страница брони');
    await p.click('[data-edit]').catch(() => {}); await p.waitForTimeout(300); await grab(p, 'перенос брони');
    await open(p, 'review.html?id=circus&b=' + id); await grab(p, 'отзыв');
    await p.click('[data-score="5"], .star >> nth=4').catch(() => {}); await p.waitForTimeout(300); await grab(p, 'отзыв 5');
    await open(p, 'review.html?id=circus&b=' + id); await p.click('[data-score="2"], .star >> nth=1').catch(() => {}); await p.waitForTimeout(300); await grab(p, 'отзыв 2');
    await open(p, 'booking.html?id=circus&b=' + id); await p.click('[data-answer="cancel"]').catch(() => {}); await p.click('[data-answer="cancel"]').catch(() => {});
    await p.waitForTimeout(400); await grab(p, 'бронь отменена');
  });
  await step('лист ожидания', async () => {
    await open(p, 'venue.html?id=circus'); await p.evaluate(() => openWaitlist && openWaitlist()); await p.waitForTimeout(300); await grab(p, 'лист ожидания');
  });
  await p.close();
}

/* меню: окно блюда, стоп, корзина, оформление навынос */
{
  const p = await ctx.newPage();
  await step('меню', async () => {
    await open(p, 'menu.html?id=circus');
    await p.click('.card >> nth=0'); await p.waitForTimeout(400); await grab(p, 'окно блюда'); await p.keyboard.press('Escape');
    await p.click('.card.stopped'); await p.waitForTimeout(300); await grab(p, 'блюдо на стопе'); await p.keyboard.press('Escape');
  });
  await step('навынос', async () => {
    await open(p, 'menu.html?id=doner');
    await p.click('.add-btn >> nth=0'); await p.waitForTimeout(300); await grab(p, 'корзина');
    await p.click('.ord-bar button, .ord-bar-btn, #ordBar').catch(() => {}); await p.waitForTimeout(400); await grab(p, 'оформление навынос');
    await p.fill('#ordName', 'Айгерим').catch(() => {}); await p.fill('#ordPhone', '+7 701 234 56 78').catch(() => {});
    await grab(p, 'оформление: поля');
    await p.click('[data-pay="pickup"], .ord-pay >> nth=2').catch(() => {}); await p.waitForTimeout(200);
    await p.click('#ordSubmit, .ord-submit').catch(() => {}); await p.waitForTimeout(800); await grab(p, 'статус заказа');
  });
  await p.close();
}

/* компания, банкет, сертификат, стол, партнёры */
{
  const p = await ctx.newPage();
  await step('группа', async () => {
    await open(p, 'group.html'); await p.click('text=/Создать|Собрать|Начать/').catch(() => {}); await p.waitForTimeout(400); await grab(p, 'группа: создание');
    await p.fill('#gcName', 'Санжар').catch(() => {}); await p.click('#gcCreate, .gp-box button.btn').catch(() => {}); await p.waitForTimeout(800); await grab(p, 'группа: анкета');
  });
  await step('банкет', async () => {
    await open(p, 'banquet.html?id=circus'); await p.waitForTimeout(500); await grab(p, 'банкет');
    await p.fill('#bqName', 'Айгерим').catch(() => {}); await p.fill('#bqPhone', '+7 701 234 56 78').catch(() => {});
    await p.click('#bqSubmit, button[type=submit], .btn-coral').catch(() => {}); await p.waitForTimeout(600); await grab(p, 'банкет: итог');
  });
  await step('сертификат', async () => {
    await open(p, 'gift.html?id=circus'); await p.fill('#gfTo', 'Айгерим'); await p.click('#gfBuy'); await p.waitForTimeout(300); await grab(p, 'сертификат: ошибка');
    await p.type('#gfPhone', '87012345678'); await p.check('#gfConsent'); await p.click('#gfBuy'); await p.waitForTimeout(500); await grab(p, 'сертификат: готов');
  });
  await step('стол', async () => {
    await open(p, 'table.html?id=circus&t=Д5'); await p.click('.tb-add >> nth=0'); await p.click('#tbCartBtn'); await p.waitForTimeout(300); await grab(p, 'стол: корзина');
    await p.click('#tbSend'); await p.waitForTimeout(400); await grab(p, 'стол: счёт');
    await p.click('#tbAskBill'); await p.waitForTimeout(300); await grab(p, 'стол: оплата');
    await p.click('[data-split="even"]'); await p.waitForTimeout(200); await grab(p, 'стол: поровну');
    await p.click('[data-split="items"]'); await p.waitForTimeout(200); await grab(p, 'стол: каждый за своё');
    await p.click('[data-pstep="1"] >> nth=0'); await p.waitForTimeout(200);
    await p.click('#tbPaySend'); await p.waitForTimeout(300); await grab(p, 'стол: вызов');
  });
  await step('партнёры', async () => {
    await open(p, 'partners.html'); await p.click('#ptForm button[type=submit]'); await p.waitForTimeout(300); await grab(p, 'партнёры: ошибка формы');
  });
  await p.close();
}

await browser.close(); server.close();
const rows = [...found.entries()];
if (process.env.AUDIT_OUT) fs.writeFileSync(process.env.AUDIT_OUT, rows.map(([t, u]) => u + '\t' + t).join('\n'));
console.log(rows.length ? 'Не переведено (' + lang + '): ' + rows.length : 'Всё переведено (' + lang + ')');
if (!process.env.AUDIT_OUT) rows.forEach(([t, u]) => console.log('  [' + u + '] ' + t));
if (strict && rows.length) process.exit(1);
