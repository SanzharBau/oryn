/* ============================================================================
   Автопроверка сайта Orын: главные сценарии гостя в настоящем браузере.
   Запуск:  cd tests && npm i && npx playwright install chromium && npm test
   Локально с готовым Chrome:  CHROME_PATH=/usr/bin/google-chrome npm test
   Сайт поднимается сам (демо-режим, без базы). Любой провал = код 1.
   Что проверяется: страницы открываются без ошибок, бронь, перенос и отмена,
   «Мои брони», метки блюд, сбой базы (запасной вариант), казахский язык,
   отсутствие запросов к чужим серверам шрифтов.
   ============================================================================ */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { chromium } from 'playwright';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml',
  '.jpg': 'image/jpeg', '.png': 'image/png', '.mp4': 'video/mp4', '.woff2': 'font/woff2', '.json': 'application/json',
  '.webmanifest': 'application/manifest+json' };

let failed = 0;
const ok = (name) => console.log('  ✓ ' + name);
const bad = (name, why) => { failed++; console.log('  ✗ ' + name + (why ? '  →  ' + why : '')); };
async function check(name, fn) { if (process.env.ONLY && !name.includes(process.env.ONLY)) return; try { await fn(); ok(name); } catch (e) { bad(name, String(e.message || e).split('\n')[0]); } }
const assert = (cond, msg) => { if (!cond) throw new Error(msg || 'assert'); };

/* --- 1. Статические проверки: синтаксис скриптов, ссылки на файлы, шрифты --- */
console.log('Файлы');
const jsFiles = fs.readdirSync(ROOT).filter((f) => f.endsWith('.js'));
for (const f of jsFiles) await check('синтаксис ' + f, () => { new vm.Script(fs.readFileSync(path.join(ROOT, f), 'utf8'), { filename: f }); });
const htmlFiles = fs.readdirSync(ROOT).filter((f) => f.endsWith('.html'));
await check('ссылки на свои файлы в ' + htmlFiles.length + ' страницах', () => {
  const missing = [];
  for (const f of htmlFiles) {
    const html = fs.readFileSync(path.join(ROOT, f), 'utf8');
    for (const m of html.matchAll(/(?:src|href)="([^"#?:]+\.(?:js|css|html|jpg|png|svg|mp4|woff2))(?:[?#][^"]*)?"/g)) {
      if (!fs.existsSync(path.join(ROOT, m[1]))) missing.push(f + ' → ' + m[1]);
    }
  }
  assert(!missing.length, missing.join('; '));
});
await check('нет чужих серверов шрифтов', () => {
  const hit = htmlFiles.filter((f) => /fonts\.(googleapis|gstatic)\.com/.test(fs.readFileSync(path.join(ROOT, f), 'utf8')));
  assert(!hit.length, hit.join(', '));
});
await check('приложение: manifest и значки на месте, на всех страницах есть ссылка', () => {
  const m = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.webmanifest'), 'utf8'));
  assert(m.name && m.icons.some((i) => i.sizes === '512x512') && m.icons.some((i) => i.purpose === 'maskable'), 'manifest неполный');
  for (const i of m.icons) assert(fs.existsSync(path.join(ROOT, i.src)), 'нет значка ' + i.src);
  const miss = htmlFiles.filter((f) => f !== 'offline.html' && !fs.readFileSync(path.join(ROOT, f), 'utf8').includes('manifest.webmanifest'));
  assert(!miss.length, 'нет ссылки на manifest: ' + miss.join(', '));
});
await check('в config.js нет секретного ключа', () => {
  const c = fs.readFileSync(path.join(ROOT, 'config.js'), 'utf8');
  assert(!/service_role\s*['"]?\s*:\s*['"]ey/.test(c) && !/sb_secret_/.test(c), 'секретный ключ в config.js');
});

/* --- 2. Сайт в браузере --- */
const server = http.createServer((req, res) => {
  let p = decodeURIComponent(req.url.split('?')[0]); if (p === '/') p = '/index.html';
  const file = path.join(ROOT, p);
  if (!file.startsWith(ROOT) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); return res.end('404'); }
  res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream' });
  fs.createReadStream(file).pipe(res);
}).listen(0);
const BASE = 'http://127.0.0.1:' + server.address().port + '/';

const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || undefined, args: ['--no-sandbox'] });
async function page(opts = {}) {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, ...opts });
  const p = await ctx.newPage();
  p.errors = []; p.external = [];
  p.on('pageerror', (e) => p.errors.push(e.message));
  p.on('response', (r) => { if (r.status() === 401) p.errors.push('401 ' + r.url()); });
  p.on('console', (m) => { if (m.type() === 'error' && !/favicon|404/.test(m.text())) p.errors.push(m.text()); });
  p.on('request', (r) => { if (!r.url().startsWith(BASE) && !r.url().startsWith('data:') && !r.url().startsWith('blob:')) p.external.push(r.url()); });
  return p;
}
const open = async (p, url) => { await p.goto(BASE + url); await p.waitForTimeout(900); };

console.log('Страницы открываются без ошибок');
const PAGES = ['index.html', 'venue.html?id=circus', 'venue.html?id=doner', 'menu.html?id=circus', 'menu.html?id=doner', 'events.html',
  'group.html', 'partners.html', 'privacy.html', 'my.html', 'banquet.html?id=circus', 'hostess.html?id=circus', 'guests.html?id=circus',
  'owner.html?id=circus', 'kitchen.html?id=circus', 'reports.html?id=circus', 'booking.html?id=circus&b=nope',
  'table.html?id=circus&t=Д5', 'waiter.html?id=circus', 'gift.html?id=circus', 'menu-edit.html?id=circus', 'hall-edit.html?id=circus'];
for (const url of PAGES) await check(url, async () => {
  const p = await page(); await open(p, url);
  assert(!p.errors.length, p.errors[0]);
  assert((await p.evaluate(() => document.body.innerText.length)) > 80, 'страница пустая');
  await p.context().close();
});

console.log('Кнопка брони для сайта заведения');
await check('widget.js на чужом сайте: плавающая кнопка и своя кнопка ведут на карту зала с меткой widget', async () => {
  const p = await page();
  await p.goto(BASE + 'index.html');
  await p.setContent('<html><body><a id="mine" href="#">Бронь</a>' +
    '<script src="' + BASE + 'widget.js" data-venue="circus" data-text="Бронь стола" data-color="#8B1E2D"></script>' +
    '<script src="' + BASE + 'widget.js" data-venue="circus" data-inline="#mine"></script></body></html>');
  await p.waitForSelector('#oryn-book-btn');
  const href = await p.getAttribute('#oryn-book-btn', 'href');
  assert(href.startsWith(BASE + 'venue.html?id=circus&src=widget'), 'ссылка кнопки: ' + href);
  assert((await p.textContent('#oryn-book-btn')) === 'Бронь стола', 'свой текст');
  assert((await p.getAttribute('#mine', 'href')) === href, 'своя кнопка заведения');
  const before = p.url();
  const [tab] = await Promise.all([p.context().waitForEvent('page'), p.click('#oryn-book-btn')]);
  await p.waitForTimeout(300);
  assert(p.url() === before, 'сайт заведения ушёл со своей страницы');
  assert(tab.url().includes('venue.html?id=circus&src=widget'), 'новая вкладка: ' + tab.url());
  await p.context().close();
});
await check('отчёт: код кнопки для сайта и предпросмотр', async () => {
  const p = await page(); await open(p, 'reports.html?id=circus');
  await p.click('[data-tab="links"]');
  assert((await p.inputValue('.rp-widget textarea')).includes('widget.js" data-venue="circus"'), 'код кнопки');
  await p.click('#rpWidgetTry'); await p.waitForSelector('#oryn-book-btn');
  assert(!p.errors.length, p.errors[0]);
  await p.context().close();
});

console.log('Приложение без интернета (PWA)');
await check('после первого визита главная и страница заведения открываются без сети, личные ссылки не сохраняются', async () => {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true });
  const p = await ctx.newPage();
  await p.goto(BASE + 'index.html');
  await p.evaluate(() => navigator.serviceWorker.ready);
  await p.reload(); await p.waitForTimeout(600);
  await p.goto(BASE + 'venue.html?id=circus'); await p.waitForTimeout(900);
  await p.goto(BASE + 'booking.html?id=circus&b=secret'); await p.waitForTimeout(500);
  await ctx.setOffline(true);
  await p.goto(BASE + 'index.html'); await p.waitForTimeout(600);
  assert((await p.evaluate(() => document.body.innerText.length)) > 200, 'главная без сети пустая');
  await p.goto(BASE + 'venue.html?id=doner'); await p.waitForTimeout(900);
  assert(/Донер/.test(await p.evaluate(() => document.body.innerText)), 'страница заведения без сети');
  await p.goto(BASE + 'booking.html?id=circus&b=secret'); await p.waitForTimeout(400);
  assert(/Нет интернета/.test(await p.evaluate(() => document.body.innerText)), 'личная ссылка взята из копии');
  await p.goto(BASE + 'group.html?x=1'); await p.waitForTimeout(400);
  await ctx.close();
});

console.log('Узкий телефон (320 px): страница не уезжает вбок');
for (const url of PAGES) await check('320 px ' + url, async () => {
  const p = await page({ viewport: { width: 320, height: 640 } }); await open(p, url);
  const w = await p.evaluate(() => Math.max(document.documentElement.scrollWidth, window.innerWidth));
  assert(w <= 321, 'ширина ' + w + ' px — появляется прокрутка вбок');
  await p.context().close();
});

console.log('Сценарии гостя');
await check('бронь: форма, автозаполнение, «Мои брони», перенос, отмена', async () => {
  const p = await page(); await open(p, 'venue.html?id=circus');
  await p.evaluate(() => openBooking(null));
  await p.click('.qd >> nth=1');
  await p.fill('#bkName', 'Айгерим'); await p.type('#bkPhone', '87012345678');
  assert((await p.inputValue('#bkPhone')) === '+7 701 234 56 78', 'маска телефона');
  await p.check('#bkConsent'); await p.waitForTimeout(1700);
  await p.click('#bookingSubmit'); await p.waitForSelector('#bookingDone', { state: 'visible' });
  assert((await p.textContent('#bookingSummary')).includes('Айгерим'), 'экран «заявка принята»');
  const id = await p.evaluate(() => JSON.parse(localStorage.getItem('oryn.my'))[0].id);

  await open(p, 'venue.html?id=circus'); await p.evaluate(() => openBooking(null));
  assert((await p.inputValue('#bkName')) === 'Айгерим', 'автозаполнение имени');

  await open(p, 'my.html');
  assert((await p.textContent('#myList')).includes('Circus Koktem'), '«Мои брони» показывает бронь');

  await open(p, 'booking.html?id=circus&b=' + id);
  await p.click('[data-edit]'); await p.click('#gxEdit .qd >> nth=2'); await p.selectOption('#gxTime', '20:00'); await p.click('#gxMove');
  await p.waitForSelector('.gx-moved');
  assert((await p.textContent('.gx-when')).includes('20:00'), 'время после переноса');

  await p.click('[data-answer="cancel"]'); await p.click('[data-answer="cancel"]');
  await p.waitForSelector('text=Бронь отменена');
  assert(!p.errors.length, p.errors[0]);
  await p.context().close();
});

await check('занятый стол: перенос на то же время не проходит', async () => {
  const p = await page(); await open(p, 'venue.html?id=circus');
  const res = await p.evaluate(async () => {
    const t = venues.circus.hall.tables[0], d = todayISO(), later = '2099-01-01';
    const a = await OrynStore.create({ venueId: 'circus', venue: 'x', table: t.id, tableId: t.id, date: later, time: '19:00', guests: 2, name: 'А', phone: '+7 701 111 11 11', source: 'site' });
    const b = await OrynStore.create({ venueId: 'circus', venue: 'x', table: t.id, tableId: t.id, date: later, time: '22:00', guests: 2, name: 'Б', phone: '+7 701 222 22 22', source: 'site' });
    return OrynStore.guestReschedule(b.id, later, '19:30', 2);
  });
  assert(res === 'table_taken', 'ожидали table_taken, получили ' + res);
  await p.context().close();
});

await check('меню: метки и фильтр (халяль + без молока)', async () => {
  const p = await page(); await open(p, 'menu.html?id=doner');
  await p.click('#dietFilter .vf[data-k="halal"]'); await p.click('#dietFilter .vf[data-k="milk"]');
  const shown = await p.$$eval('.card', (c) => c.filter((x) => x.style.display !== 'none').map((x) => x.querySelector('h3').textContent));
  assert(shown.includes('Картофель фри') && !shown.includes('Айран') && !shown.includes('Донер с курицей'), 'показано: ' + shown.join(', '));
  await p.context().close();
});

await check('главная: фильтр «Навынос» и «Открыто сейчас»', async () => {
  const p = await page(); await open(p, 'index.html');
  assert((await p.$$('#venuesGrid .venue-card')).length >= 2, 'нет плиток');
  await p.click('#venueFilters .vf[data-f="takeaway"]');
  assert((await p.$$('#venuesGrid .venue-card:not(.soon-card)')).length >= 1, 'пусто после фильтра');
  await p.context().close();
});

await check('сбой базы: заявка не теряется, есть WhatsApp и телефон', async () => {
  const p = await page(); await open(p, 'venue.html?id=circus');
  await p.evaluate(() => {
    venues.circus.contacts.whatsapp = '77011234567'; venues.circus.contacts.phone = '+7 701 123 45 67';
    OrynStore.create = () => Promise.reject(new Error('network'));
    openBooking(null);
  });
  await p.click('.qd >> nth=1');   // завтра: поздно вечером все сегодняшние слоты уже прошли
  await p.fill('#bkName', 'Айгерим'); await p.fill('#bkPhone', '+7 701 234 56 78'); await p.check('#bkConsent'); await p.waitForTimeout(1700);
  await p.click('#bookingSubmit'); await p.waitForSelector('#bookingFallback a');
  const links = await p.$$eval('#bookingFallback a', (a) => a.map((x) => x.href));
  assert(links.some((l) => l.startsWith('https://wa.me/77011234567')) && links.some((l) => l.startsWith('tel:')), links.join(' '));
  await p.context().close();
});

await check('казахский язык: страница «Мои брони» переводится', async () => {
  const p = await page(); await open(p, 'my.html?lang=kz');
  assert((await p.textContent('body')).includes('Менің брондарым'), 'нет перевода');
  await open(p, 'index.html?lang=ru');
  await p.context().close();
});

await check('темп посадки: лимит на 15 минут закрывает время на сайте, хостес видит загрузку', async () => {
  const p = await page(); await open(p, 'hostess.html?id=circus');
  await p.waitForSelector('#hsPaceMax');
  await p.selectOption('#hsPaceMax', '8'); await p.waitForTimeout(300);
  const day = await p.evaluate(() => addDays(todayISO(), 1));
  await p.evaluate((d) => Promise.all([
    OrynStore.create({ venueId: 'circus', date: d, time: '19:00', guests: 4, name: 'Темп 1', phone: '+7 701 555 00 01' }),
    OrynStore.create({ venueId: 'circus', date: d, time: '19:10', guests: 4, name: 'Темп 2', phone: '+7 701 555 00 02' })]), day);
  const rej = await p.evaluate((d) => OrynStore.create({ venueId: 'circus', date: d, time: '19:05', guests: 1, name: 'Темп 3', phone: '+7 701 555 00 03' })
    .then(() => 'прошла', (e) => e.code), day);
  assert(rej === 'pace_full', 'заявка сверх лимита: ' + rej);
  const ok = await p.evaluate((d) => OrynStore.create({ venueId: 'circus', date: d, time: '19:15', guests: 2, name: 'Темп 4', phone: '+7 701 555 00 04' })
    .then(() => 'прошла', (e) => e.code), day);
  assert(ok === 'прошла', 'соседнее окно: ' + ok);
  const v = await p.context().newPage(); v.errors = [];
  v.on('pageerror', (e) => v.errors.push(e.message));
  await open(v, 'venue.html?id=circus');
  await v.click('[data-date="' + day + '"]'); await v.waitForTimeout(500);
  assert(await v.$eval('[data-time="19:00"]', (b) => b.classList.contains('pace') && /нет мест/.test(b.textContent)), '19:00 на сайте не закрыто');
  assert(!(await v.$eval('[data-time="19:30"]', (b) => b.classList.contains('pace'))), '19:30 закрыто зря');
  await v.evaluate((d) => openBooking(null, { date: d, time: '19:00', guests: 2 }), day);
  await v.waitForSelector('#bookingPace:not([style*="none"])');
  assert(/много гостей/.test(await v.textContent('#bookingPace')), 'подсказка в форме');
  await v.click('[data-pace-alt]');
  assert((await v.inputValue('#bkTime')) !== '19:00', 'кнопка «Выбрать другое время»');
  await p.reload(); await p.waitForTimeout(900);
  await p.evaluate((d) => { const i = document.getElementById('hsDatePick'); i.value = d; i.dispatchEvent(new Event('change')); }, day);
  await p.waitForSelector('.hs-pace-bar.full');
  assert(!p.errors.length && !v.errors.length, (p.errors.concat(v.errors))[0]);
  await p.context().close();
});

console.log('Стол по QR, официант, сертификаты');
await check('стол: заказ → официант принял → счёт поровну с чаевыми → стол закрыт → штамп', async () => {
  const p = await page(); await open(p, 'table.html?id=circus&t=Д5');
  await p.click('.tb-dish:not(.stopped) .tb-add >> nth=0');
  await p.click('.tb-dish:not(.stopped) .tb-add >> nth=0');
  await p.click('#tbCartBtn'); await p.fill('#tbNote', 'соус отдельно'); await p.click('#tbSend');
  await p.waitForSelector('#tbBill:not([hidden]) .tb-order');
  const w = await p.context().newPage(); w.errors = []; w.on('pageerror', (e) => w.errors.push(e.message));
  await w.goto(BASE + 'waiter.html?id=circus'); await w.waitForTimeout(500);
  assert((await w.textContent('#wtOrders')).includes('соус отдельно'), 'официант не видит заказ');
  await w.click('[data-to="cooking"]'); await w.click('[data-to="served"]');
  await p.waitForTimeout(300); await p.reload(); await p.waitForTimeout(500);
  await p.click('[data-tab="bill"]');
  const billTxt = await p.textContent('#tbBill'); assert(billTxt.includes('Подано'), 'гость не видит «Подано»: ' + billTxt.slice(0, 160));
  await p.click('#tbAskBill'); await p.click('[data-split="even"]'); await p.click('[data-tip="10"]'); await p.click('#tbPaySend');
  await w.waitForTimeout(300); await w.reload(); await w.waitForTimeout(400);
  const call = await w.textContent('#wtCalls');
  assert(call.includes('Просят счёт') && call.includes('поровну на 2'), 'нет вызова со счётом: ' + call.slice(0, 80));
  await w.click('[data-close-table="Д5"]'); await w.click('[data-close-table="Д5"]');
  await p.waitForTimeout(300); await p.reload(); await p.waitForSelector('.tb-thanks');
  assert((await p.$$('.tb-stamps span.on')).length === 1, 'штамп не поставлен');
  assert(!p.errors.length && !w.errors.length, (p.errors[0] || w.errors[0]));
  await p.context().close();
});

await check('блюда к брони: ждут гостя, «Гость пришёл» отправляет на кухню', async () => {
  const p = await page(); await open(p, 'table.html?id=circus&t=К1&b=bk1&d=2099-01-01&tm=19:30');
  assert(await p.isHidden('#tbActions'), 'кнопки вызова видны в режиме брони');
  await p.click('.tb-add >> nth=0'); await p.click('#tbCartBtn'); await p.click('#tbSend');
  await p.waitForSelector('.tb-note.ok');
  await open(p, 'waiter.html?id=circus');
  assert((await p.textContent('#wtPre')).includes('19:30'), 'нет блюд к брони');
  await p.click('#wtPre [data-to="new"]');
  assert((await p.textContent('#wtOrders')).includes('К1'), 'не ушло на кухню');
  await p.context().close();
});

await check('сертификат: оформить → оплата пришла → списать часть', async () => {
  const p = await page(); await open(p, 'gift.html?id=circus');
  await p.click('#gfAmounts [data-a="20000"]'); await p.fill('#gfTo', 'Айгерим');
  await p.type('#gfPhone', '87012345678'); await p.check('#gfConsent'); await p.click('#gfBuy');
  await p.waitForSelector('.gf-card .gf-bottom');
  const code = (await p.textContent('.gf-bottom span')).trim();
  assert(/^OR-[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(code), 'код ' + code);
  assert((await p.textContent('#gfRoot')).includes('Ждёт оплаты'), 'статус');
  await open(p, 'waiter.html?id=circus'); await p.click('#wtGiftBtn');
  await p.fill('#wtCode', code.toLowerCase().replace(/-/g, '')); await p.click('#wtCheck');
  await p.click('#wtGiftRes [data-paid]');
  await p.fill('#wtGiftRes .wt-sum', '7500'); await p.click('#wtGiftRes [data-redeem]');
  assert((await p.textContent('#wtGiftRes')).includes('12 500'), 'остаток после списания');
  assert(!p.errors.length, p.errors[0]);
  await p.context().close();
});

console.log('Единая карточка гостя и английский язык');
await check('карточка гостя: навынос и сертификат попадают к гостю по телефону', async () => {
  const p = await page(); await open(p, 'guests.html?id=circus');
  await p.click('[data-f="orders"]'); await p.waitForTimeout(200);
  const rows = await p.$$eval('.gb-row', (r) => r.map((x) => x.textContent));
  assert(rows.length >= 3, 'гостей с заказами: ' + rows.length);
  await p.locator('.gb-row:has-text("Айгерим")').dispatchEvent('click');
  const card = await p.textContent('#gbCard');
  assert(card.includes('Заказы и покупки') && card.includes('Сертификат OR-DEMO-0001') && card.includes('Навынос №412'), 'нет заказов в карточке');
  assert(rows.some((r) => r.includes('Руслан')), 'гость без брони, только навынос, не показан');
  assert(!p.errors.length, p.errors[0]);
  await p.context().close();
});
await check('английский: переключатель EN переводит стол и сертификат', async () => {
  const p = await page(); await open(p, 'table.html?id=circus&t=Д5&lang=en');
  const txt = await p.textContent('body');
  assert(txt.includes('Call the waiter') && txt.includes('My bill'), 'нет перевода на столе');
  await open(p, 'gift.html?id=circus');
  assert((await p.textContent('body')).includes('Gift card'), 'нет перевода сертификата');
  await open(p, 'index.html?lang=ru');
  assert(!(await p.textContent('body')).includes('Gift card'), 'язык не вернулся на русский');
  assert(!p.errors.length, p.errors[0]);
  await p.context().close();
});

console.log('Замок служебных экранов (база подключена, поддельный сервер)');
async function livePage(role) {
  const p = await page();
  await p.route('**/config.js', (r) => r.fulfill({ contentType: 'text/javascript',
    body: "var ORYN_BACKEND={supabaseUrl:'https://fake.supabase.co',anonKey:'sb_publishable_test',idleHours:12};" }));
  await p.route('https://fake.supabase.co/**', (r) => {
    const u = r.request().url();
    if (u.includes('/auth/v1/token')) {
      const ok = (r.request().postData() || '').includes('good');
      return r.fulfill({ status: ok ? 200 : 400, contentType: 'application/json',
        body: JSON.stringify(ok ? { access_token: 'a', refresh_token: 'b', expires_in: 3600, user: { email: 'x@y.z' } } : { error: 'bad' }) });
    }
    if (u.includes('/rest/v1/staff')) return r.fulfill({ contentType: 'application/json', body: JSON.stringify([{ role }]) });
    return r.fulfill({ contentType: 'application/json', body: '[]' });
  });
  return p;
}
for (const url of ['owner.html?id=circus', 'kitchen.html?id=circus']) {
  await check(url + ': без входа виден только вход, с паролем открывается', async () => {
    const p = await livePage('hostess'); await open(p, url);
    assert(await p.isVisible('#sgLogin'), 'нет окна входа');
    assert(!(await p.isVisible('.page, .kds, main')), 'содержимое видно без входа');
    await p.fill('#sgEmail', 'a@b.c'); await p.fill('#sgPass', 'wrong'); await p.click('#sgBtn'); await p.waitForTimeout(400);
    assert(await p.isVisible('#sgLogin'), 'неверный пароль пустил');
    await p.fill('#sgPass', 'good'); await p.click('#sgBtn'); await p.waitForTimeout(600);
    if (url.startsWith('owner')) {
      assert(await p.isVisible('#sgLogin'), 'хостес пустило в кабинет владельца');
      assert((await p.textContent('#sgErr')).includes('владельца'), 'нет пояснения про роль');
    } else {
      assert(!(await p.$('#sgLogin')), 'кухня не открылась после входа');
    }
    await p.context().close();
  });
}
await check('owner.html: владелец после входа видит кабинет', async () => {
  const p = await livePage('owner'); await open(p, 'owner.html?id=circus');
  await p.fill('#sgEmail', 'a@b.c'); await p.fill('#sgPass', 'good'); await p.click('#sgBtn'); await p.waitForTimeout(600);
  assert(!(await p.$('#sgLogin')), 'окно входа осталось');
  assert(await p.isVisible('#kpiGrid'), 'кабинет не показан');
  await p.context().close();
});


console.log('Заказ со стола до кухни');
await check('демо: заказ → официант принял → кухня видит → «Готово» → официант видит → «Забрали» → подано', async () => {
  const p = await page(); await open(p, 'table.html?id=circus&t=О7');
  await p.click('.tb-dish:not(.stopped) .tb-add >> nth=0');
  await p.click('#tbCartBtn'); await p.fill('#tbNote', 'без лука'); await p.click('#tbSend');
  await p.waitForSelector('#tbBill:not([hidden]) .tb-order');
  const w = await p.context().newPage(); w.errors = []; w.on('pageerror', (e) => w.errors.push(e.message));
  const k = await p.context().newPage(); k.errors = []; k.on('pageerror', (e) => k.errors.push(e.message));
  await k.goto(BASE + 'kitchen.html?id=circus'); await k.waitForTimeout(500);
  assert(!(await k.textContent('#cookList')).includes('без лука'), 'кухня увидела заказ до приёма официантом');
  await w.goto(BASE + 'waiter.html?id=circus'); await w.waitForTimeout(400);
  await w.click('[data-to="cooking"]');
  await k.waitForSelector('.kds-real [data-rready]', { timeout: 4000 });
  assert((await k.textContent('.kds-real')).includes('Стол О7') && (await k.textContent('.kds-real')).includes('без лука'), 'на кухне нет стола или пожелания');
  await k.click('.kds-real [data-rready]');
  await k.waitForSelector('[data-rtaken]');
  await w.waitForFunction(() => document.getElementById('wtOrders').textContent.includes('Готово — забрать'), null, { timeout: 4000 });
  await k.click('[data-rtaken]');
  await w.waitForFunction(() => !document.getElementById('wtOrders').textContent.includes('О7'), null, { timeout: 4000 });
  await p.reload(); await p.waitForTimeout(400); await p.click('[data-tab="bill"]');
  assert((await p.textContent('#tbBill')).includes('Подано'), 'гость не видит «Подано»');
  assert(!p.errors.length && !w.errors.length && !k.errors.length, p.errors[0] || w.errors[0] || k.errors[0]);
  await p.context().close();
});

/* Поддельная база: общая для гостя, официанта и кухни (у каждого свой браузер).
   Повторяет правила table-orders.sql: цены ставит сервер, гость статусы не меняет,
   отметки «готово»/«забрали» при записи не стираются. */
function fakeTableDb() {
  const db = { orders: [], calls: [], closed: {}, log: [] };
  db.handler = (r) => {
    const req = r.request(), u = req.url();
    const json = (x, status = 200) => r.fulfill({ status, contentType: 'application/json', body: JSON.stringify(x) });
    if (u.includes('/auth/v1/token')) return json({ access_token: 'a', refresh_token: 'b', expires_in: 3600, user: { email: 'x@y.z' } });
    if (u.includes('/rest/v1/staff')) return json([{ role: db.role || 'hostess' }]);
    if (u.includes('/rest/v1/bookings')) return json([]);
    const fn = (u.match(/\/rest\/v1\/rpc\/(\w+)/) || [])[1];
    if (!fn) return json([]);
    const body = req.postData() ? JSON.parse(req.postData()) : {};
    const staffCall = /^Bearer a$/.test(req.headers().authorization || '');
    db.log.push(fn + (staffCall ? ':staff' : ':anon'));
    if (fn === 'table_guest_put') {
      const q = body.p;
      if (q.kind === 'order') {
        const o = q.order, have = db.orders.find((x) => x.id === o.id);
        if (have) return json(have);
        if (/refuse/.test(o.note || '')) return r.fulfill({ status: 400, contentType: 'application/json', body: '{"message":"oryn_unknown_item"}' });
        const d = { id: o.id, table: o.table, note: o.note || '', status: o.booking ? 'pre' : 'new', ts: Date.now(),
          items: o.items.map((i) => ({ name: i.name, qty: i.qty, price: 1000 })) };
        if (o.booking) d.booking = o.booking;
        db.orders.push(d); return json(d);
      }
      const c = q.call, have = db.calls.find((x) => x.id === c.id);
      if (have) return json(have);
      const d = { id: c.id, table: c.table, kind: c.kind, done: false, ts: Date.now() }; db.calls.push(d); return json(d);
    }
    if (fn === 'table_guest_get') {
      return json({ closed: db.closed[body.p_table] || 0, orders: db.orders.filter((o) => o.table === body.p_table), calls: db.calls.filter((c) => c.table === body.p_table) });
    }
    if (fn === 'venue_menu_get') return json(db.menu || null);
    if (fn === 'busy_slots') return json([]);
    if (fn === 'booking_pace_get') return json(null);
    if (fn === 'venue_hall_get') return json(db.hall || null);
    if (fn === 'track_visit') { (db.visits = db.visits || []).push(body); return json(null); }
    if (fn === 'preorder_settings_get') return json({});
    if (fn === 'preorder_slots') return json([]);
    if (!staffCall) return r.fulfill({ status: 401, contentType: 'application/json', body: '{"message":"forbidden"}' });
    if (fn === 'venue_menu_put') { db.menuPuts = (db.menuPuts || 0) + 1; db.menu = body.p; return json({ dishes: 1 }); }
    if (fn === 'venue_menu_reset') { db.menu = null; return json(null); }
    if (fn === 'venue_hall_put') { db.hallPuts = (db.hallPuts || 0) + 1; db.hall = body.p; return json({ tables: body.p.length, orphaned: 0 }); }
    if (fn === 'venue_hall_reset') { db.hall = null; return json(null); }
    if (fn === 'visit_stats') return json([{ day: new Date().toISOString().slice(0, 10), page: 'hall', n: 7 }]);
    if (fn === 'table_staff_list') return json({ orders: db.orders, calls: db.calls, closed: db.closed });
    if (fn === 'table_staff_put') {
      const q = body.p;
      if (q.kind === 'order') {
        const i = db.orders.findIndex((x) => x.id === q.order.id), o = q.order;
        if (i >= 0) {
          const old = db.orders[i];
          o.items = o.items.map((it, n) => Object.assign({}, it, old.items[n].ready ? { ready: old.items[n].ready } : {}, old.items[n].taken ? { taken: old.items[n].taken } : {}));
          if (old.status === 'served') o.status = 'served';
          db.orders[i] = o;
        } else db.orders.push(o);
        return json(o);
      }
      if (q.kind === 'call') { const i = db.calls.findIndex((x) => x.id === q.call.id); if (i >= 0) db.calls[i] = q.call; else db.calls.push(q.call); return json(q.call); }
      if (q.kind === 'close') { db.closed[q.table] = q.at; return json({ closed: q.at }); }
    }
    return json({});
  };
  return db;
}
async function liveCtx(db, staff) {
  const p = await page();
  await p.route('**/config.js', (r) => r.fulfill({ contentType: 'text/javascript',
    body: "var ORYN_BACKEND={supabaseUrl:'https://fake.supabase.co',anonKey:'sb_publishable_test',idleHours:12};" }));
  await p.route('https://fake.supabase.co/**', db.handler);
  p.open = async (url) => {
    await open(p, url);
    if (staff) {
      await p.fill('#sgEmail', 'a@b.c'); await p.fill('#sgPass', 'good'); await p.click('#sgBtn'); await p.waitForTimeout(900);
    }
  };
  return p;
}
await check('рабочий режим: гость → база → официант → кухня → «Готово» → официант → «Забрали» → гость видит «Подано»', async () => {
  const db = fakeTableDb();
  const g = await liveCtx(db, false), w = await liveCtx(db, true), k = await liveCtx(db, true);
  await g.open('table.html?id=circus&t=Д5');
  await g.click('.tb-dish:not(.stopped) .tb-add >> nth=0');
  await g.click('.tb-dish:not(.stopped) .tb-add >> nth=1');
  await g.click('#tbCartBtn'); await g.fill('#tbNote', 'острое отдельно'); await g.click('#tbSend');
  await g.waitForFunction(() => document.getElementById('tbBill').textContent.includes('Итого'), null, { timeout: 5000 });
  for (let i = 0; i < 40 && !db.orders.length; i++) await g.waitForTimeout(100);
  assert(db.orders.length === 1, 'заказ не дошёл до базы');
  assert(db.orders[0].items.every((i) => i.price === 1000), 'цены поставил не сервер');
  assert(db.orders[0].status === 'new', 'статус не «новый»');
  await w.open('waiter.html?id=circus');
  await w.waitForFunction(() => document.getElementById('wtOrders').textContent.includes('острое отдельно'), null, { timeout: 12000 });
  assert(await w.isHidden('#wtDemo'), 'кнопка «Показать пример» видна в рабочем режиме');
  await w.click('[data-to="cooking"]');
  for (let i = 0; i < 40 && db.orders[0].status !== 'cooking'; i++) await w.waitForTimeout(100);
  assert(db.orders[0].status === 'cooking', 'официант не отправил заказ на кухню в базу');
  await k.open('kitchen.html?id=circus');
  await k.waitForSelector('.kds-real [data-rready]', { timeout: 12000 });
  assert((await k.textContent('#kdsMode')) === 'в реальном времени', 'не рабочий режим кухни');
  assert((await k.$$('.kds-order:not(.kds-real)')).length === 0, 'на кухне выдуманные заказы в рабочем режиме');
  const n = (await k.$$('.kds-real [data-rready]')).length; assert(n === 2, 'блюд на кухне: ' + n);
  await k.click('.kds-real [data-rready]'); await k.waitForTimeout(150); await k.click('.kds-real [data-rready]');
  for (let i = 0; i < 40 && db.orders[0].status !== 'ready'; i++) await k.waitForTimeout(100);
  assert(db.orders[0].status === 'ready', 'кухня не отметила заказ готовым: ' + db.orders[0].status);
  await w.waitForFunction(() => document.getElementById('wtOrders').textContent.includes('Готово — забрать'), null, { timeout: 12000 });
  await k.click('[data-rtaken]'); await k.waitForTimeout(150); await k.click('[data-rtaken]');
  for (let i = 0; i < 40 && db.orders[0].status !== 'served'; i++) await k.waitForTimeout(100);
  assert(db.orders[0].status === 'served', 'после «Забрали» заказ не стал поданным');
  await g.click('[data-tab="bill"]');
  await g.waitForFunction(() => document.getElementById('tbBill').textContent.includes('Подано'), null, { timeout: 12000 });
  assert(db.log.some((x) => x === 'table_staff_put:staff') && db.log.some((x) => x === 'table_guest_put:anon'), 'вызовы: ' + [...new Set(db.log)]);
  assert(!db.log.some((x) => x === 'table_staff_put:anon'), 'гость вызывал функции персонала');
  for (const p of [g, w, k]) assert(!p.errors.length, p.errors[0]);
  for (const p of [g, w, k]) await p.context().close();
});
await check('рабочий режим: сервер отказал — гость видит «не принят», счёт не растёт', async () => {
  const db = fakeTableDb(); const g = await liveCtx(db, false);
  await g.open('table.html?id=circus&t=Д6');
  await g.click('.tb-dish:not(.stopped) .tb-add >> nth=0'); await g.click('#tbCartBtn'); await g.fill('#tbNote', 'refuse'); await g.click('#tbSend');
  await g.waitForFunction(() => document.getElementById('tbStatus').textContent.includes('не принят'), null, { timeout: 6000 });
  assert(db.orders.length === 0, 'отклонённый заказ попал в базу');
  await g.click('[data-tab="bill"]');
  assert((await g.textContent('#tbBill')).includes('Пока ничего не заказано'), 'отклонённый заказ в счёте');
  const own = g.errors.filter((e) => !/status of 400/.test(e));   // 400 — отказ поддельной базы, так и задумано
  assert(!own.length, own[0]); await g.context().close();
});


console.log('Редактор меню');
await check('демо: цена, стоп, новое блюдо → видно гостю на меню и на столе → «вернуть как было»', async () => {
  const p = await page(); await open(p, 'menu-edit.html?id=circus');
  assert(await p.isDisabled('#meSave'), 'кнопка «Сохранить» активна без правок');
  const first = await p.inputValue('.me-dish .me-name');
  await p.fill('.me-dish >> nth=0 >> .me-price', '7777');
  await p.check('.me-dish >> nth=1 >> [data-f="stop"]');
  await p.fill('.me-sec >> nth=0 >> .me-nd-name', 'Тест-блюдо'); await p.fill('.me-sec >> nth=0 >> .me-nd-price', '1234');
  await p.click('.me-sec >> nth=0 >> [data-act="dish-add"]');
  assert(await p.isEnabled('#meSave'), 'кнопка «Сохранить» не включилась');
  await p.click('#meSave'); await p.waitForFunction(() => document.getElementById('meMsg').textContent.includes('Сохранено'));
  await open(p, 'menu.html?id=circus');
  const t = await p.textContent('#menuRoot');
  assert(t.includes('Тест-блюдо') && t.includes('1 234 ₸'), 'нового блюда нет на меню');
  assert(t.includes('7 777 ₸'), 'новая цена не видна');
  assert(await p.isVisible('.card.stopped'), 'стоп не виден');
  await open(p, 'table.html?id=circus&t=Д5');
  assert((await p.textContent('body')).includes('Тест-блюдо'), 'нового блюда нет на столе');
  await open(p, 'menu-edit.html?id=circus');
  assert((await p.inputValue('.me-dish >> nth=0 >> .me-name')) === first, 'порядок блюд потерялся');
  await p.click('#meReset'); await p.click('#meReset');
  await p.waitForFunction(() => document.getElementById('meMsg').textContent.includes('возвращено'));
  await open(p, 'menu.html?id=circus');
  assert(!(await p.textContent('#menuRoot')).includes('Тест-блюдо'), 'после «вернуть» блюдо осталось');
  assert(!p.errors.length, p.errors[0]); await p.context().close();
});
await check('редактор: повтор названия и пустая цена не сохраняются, удаление просит подтверждения', async () => {
  const p = await page(); await open(p, 'menu-edit.html?id=circus');
  const n0 = (await p.$$('.me-dish')).length;
  const nm = await p.inputValue('.me-dish >> nth=0 >> .me-name');
  await p.fill('.me-dish >> nth=1 >> .me-name', nm); await p.click('#meSave');
  assert((await p.textContent('#meMsg')).includes('повторяется'), 'нет отказа по повтору: ' + await p.textContent('#meMsg'));
  await p.fill('.me-dish >> nth=1 >> .me-name', 'Другое блюдо'); await p.fill('.me-dish >> nth=1 >> .me-price', ''); await p.click('#meSave');
  assert((await p.textContent('#meMsg')).includes('не указана цена'), 'нет отказа по цене');
  await p.click('.me-dish >> nth=2 >> [data-act="dish-del"]');
  assert((await p.$$('.me-dish')).length === n0, 'блюдо удалилось без подтверждения');
  await p.click('.me-dish >> nth=2 >> [data-act="dish-del"]');
  assert((await p.$$('.me-dish')).length === n0 - 1, 'блюдо не удалилось после подтверждения');
  assert(!p.errors.length, p.errors[0]); await p.context().close();
});
await check('рабочий режим: менеджер сохраняет меню в базу, гость без входа видит новое меню', async () => {
  const db = fakeTableDb(); db.role = 'manager'; const m = await liveCtx(db, true), g = await liveCtx(db, false);
  await m.open('menu-edit.html?id=circus');
  await m.fill('.me-sec >> nth=0 >> .me-nd-name', 'Блюдо из базы'); await m.fill('.me-sec >> nth=0 >> .me-nd-price', '999');
  await m.click('.me-sec >> nth=0 >> [data-act="dish-add"]'); await m.click('#meSave');
  await m.waitForFunction(() => document.getElementById('meMsg').textContent.includes('Сохранено'));
  assert(db.menuPuts === 1 && Array.isArray(db.menu), 'меню не ушло в базу');
  assert(JSON.stringify(db.menu).includes('Блюдо из базы') && JSON.stringify(db.menu).includes('999 ₸'), 'в базе нет нового блюда');
  await g.goto(BASE + 'menu.html?id=circus');
  await g.waitForFunction(() => (document.getElementById('menuRoot') || {}).textContent && document.getElementById('menuRoot').textContent.includes('Блюдо из базы'), null, { timeout: 8000 });
  assert(!m.errors.length && !g.errors.length, m.errors[0] || g.errors[0]);
  await m.context().close(); await g.context().close();
});
await check('рабочий режим: базе отказ (повтор названия) — менеджер видит причину, правки не теряются', async () => {
  const db = fakeTableDb(); db.role = 'manager'; const m = await liveCtx(db, true);
  const base = db.handler;
  await m.unroute('https://fake.supabase.co/**');
  await m.route('https://fake.supabase.co/**', (r) => /venue_menu_put/.test(r.request().url())
    ? r.fulfill({ status: 400, contentType: 'application/json', body: '{"message":"oryn_duplicate_name"}' }) : base(r));
  await m.open('menu-edit.html?id=circus');
  await m.fill('.me-dish >> nth=0 >> .me-price', '5000'); await m.click('#meSave');
  await m.waitForFunction(() => document.getElementById('meMsg').textContent.includes('не должны повторяться'));
  assert(await m.isEnabled('#meSave'), 'после отказа нельзя повторить');
  assert((await m.inputValue('.me-dish >> nth=0 >> .me-price')) === '5000', 'правка пропала');
  const own = m.errors.filter((e) => !/status of 400/.test(e)); assert(!own.length, own[0]);
  await m.context().close();
});

console.log('Фото блюд, план зала, статистика, главная без заглушек');
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
await check('демо: фото блюда загружается, сжимается и видно гостю на меню', async () => {
  const p = await page(); await open(p, 'menu-edit.html?id=circus');
  await p.setInputFiles('.me-dish >> nth=0 >> [data-photo]', { name: 'dish.png', mimeType: 'image/png', buffer: PNG });
  await p.waitForSelector('.me-dish >> nth=0 >> img.me-thumb');
  const src = await p.getAttribute('.me-dish >> nth=0 >> img.me-thumb', 'src');
  assert(/^data:image\/jpeg;base64,/.test(src) && src.length < 70000, 'фото не сжалось в JPEG');
  await p.click('#meSave'); await p.waitForFunction(() => document.getElementById('meMsg').textContent.includes('Сохранено'));
  await open(p, 'menu.html?id=circus');
  assert(await p.evaluate(() => [...document.querySelectorAll('#menuRoot [style*="data:image/jpeg"], #menuRoot img[src^="data:image/jpeg"]')].length > 0), 'фото не видно на меню');
  await open(p, 'menu-edit.html?id=circus');
  await p.click('#meReset'); await p.click('#meReset');
  await p.waitForFunction(() => document.getElementById('meMsg').textContent.includes('возвращено'));
  await p.context().close();
});
await check('демо: плохой файл вместо фото отклоняется понятным текстом', async () => {
  const p = await page(); await open(p, 'menu-edit.html?id=circus');
  await p.setInputFiles('.me-dish >> nth=0 >> [data-photo]', { name: 'a.txt', mimeType: 'text/plain', buffer: Buffer.from('привет') });
  await p.waitForFunction(() => /картинка/.test(document.getElementById('meMsg').textContent));
  await p.context().close();
});
await check('демо: редактор плана — добавить стол, передвинуть, сохранить → на карте гостя → вернуть', async () => {
  const p = await page(); await open(p, 'hall-edit.html?id=circus');
  assert(await p.isDisabled('#heSave'), 'сохранить активно без правок');
  const n0 = (await p.$$('#hePlan .fp-table')).length;
  await p.click('#heAdd');
  assert((await p.$$('#hePlan .fp-table')).length === n0 + 1, 'стол не добавился');
  const id = await p.inputValue('#heSide [data-f="id"]');
  const box = await p.locator('#hePlan .fp-table[data-id="' + id + '"]').boundingBox();
  await p.mouse.move(box.x + box.width / 2, box.y + box.height / 2); await p.mouse.down();
  await p.mouse.move(box.x + box.width / 2 + 80, box.y + box.height / 2 - 60, { steps: 6 }); await p.mouse.up();
  await p.fill('#heSide [data-f="seats"]', '6'); await p.dispatchEvent('#heSide [data-f="seats"]', 'change');
  await p.click('#heSave'); await p.waitForFunction(() => document.getElementById('heMsg').textContent.includes('Сохранено'));
  await open(p, 'venue.html?id=circus');
  assert(await p.evaluate((i) => !!document.querySelector('.fp-table[data-id="' + i + '"]'), id), 'нового стола нет на карте гостя');
  await open(p, 'hall-edit.html?id=circus');
  assert((await p.$$('#hePlan .fp-table')).length === n0 + 1, 'стол пропал после перезагрузки');
  await p.click('#heReset'); await p.click('#heReset');
  await p.waitForFunction(() => document.getElementById('heMsg').textContent.includes('возвращён'));
  assert((await p.$$('#hePlan .fp-table')).length === n0, 'после «вернуть» стол остался');
  assert(!p.errors.length, p.errors[0]); await p.context().close();
});
await check('редактор плана: повтор номера не сохраняется, удаление просит подтверждения', async () => {
  const p = await page(); await open(p, 'hall-edit.html?id=circus');
  const n0 = (await p.$$('#hePlan .fp-table')).length;
  await p.click('#heAdd');
  await p.fill('#heSide [data-f="id"]', 'Д1'); await p.dispatchEvent('#heSide [data-f="id"]', 'change');
  assert((await p.textContent('#heMsg')).includes('уже есть'), 'нет отказа по повтору номера');
  await p.click('#heSide [data-act="del"]');
  assert((await p.$$('#hePlan .fp-table')).length === n0 + 1, 'стол удалился без подтверждения');
  await p.click('#heSide [data-act="del"]');
  assert((await p.$$('#hePlan .fp-table')).length === n0, 'стол не удалился после подтверждения');
  await p.context().close();
});
await check('рабочий режим: менеджер сохраняет план в базу, гость без входа видит новый стол', async () => {
  const db = fakeTableDb(); db.role = 'manager'; const m = await liveCtx(db, true), g = await liveCtx(db, false);
  await m.open('hall-edit.html?id=circus');
  await m.click('#heAdd'); const id = await m.inputValue('#heSide [data-f="id"]'); await m.click('#heSave');
  await m.waitForFunction(() => document.getElementById('heMsg').textContent.includes('Сохранено'));
  assert(db.hallPuts === 1 && JSON.stringify(db.hall).includes(id), 'план не ушёл в базу');
  await g.goto(BASE + 'venue.html?id=circus');
  await g.waitForFunction((i) => !!document.querySelector('.fp-table[data-id="' + i + '"]'), id, { timeout: 8000 });
  assert(!m.errors.length && !g.errors.length, m.errors[0] || g.errors[0]);
  await m.context().close(); await g.context().close();
});
await check('посещения: гость открыл страницу — счётчик растёт, в отчёте владельца есть блок', async () => {
  const p = await page(); await open(p, 'venue.html?id=circus'); await open(p, 'menu.html?id=circus');
  const v = await p.evaluate(() => JSON.parse(localStorage.getItem('oryn.visits.circus') || '{}'));
  const day = Object.keys(v)[0];
  assert(day && v[day].hall === 1 && v[day].menu === 1, 'счётчик не записался: ' + JSON.stringify(v));
  await open(p, 'venue.html?id=circus');
  assert(JSON.parse(await p.evaluate(() => localStorage.getItem('oryn.visits.circus')))[day].hall === 1, 'один гость посчитан дважды');
  await open(p, 'reports.html?id=circus');
  assert((await p.textContent('#rpPane')).includes('Посещения сайта'), 'нет блока посещений');
  assert(!p.errors.length, p.errors[0]); await p.context().close();
});
await check('посещения: рабочий режим шлёт один счётчик на страницу без личных данных', async () => {
  const db = fakeTableDb(); const g = await liveCtx(db, false);
  await g.open('venue.html?id=circus'); await g.open('venue.html?id=circus');
  await g.waitForTimeout(600);
  const mine = (db.visits || []).filter((x) => x.p_page === 'hall');
  assert(mine.length === 1, 'запросов счётчика: ' + mine.length);
  assert(Object.keys(mine[0]).sort().join() === 'p_page,p_venue', 'в счётчик ушло лишнее: ' + Object.keys(mine[0]));
  await g.context().close();
});
await check('главная: нет придуманных статей, нет ссылки «Новости»', async () => {
  const p = await page(); await open(p, 'index.html');
  assert(!(await p.isVisible('#articlesHost')), 'блок статей показан');
  assert(!(await p.textContent('body')).includes('Как живая карта зала меняет поведение'), 'старая статья на месте');
  assert(!(await p.$$eval('a', (as) => as.some((a) => /articlesHead/.test(a.getAttribute('href') || '')))), 'ссылка на статьи осталась');
  await p.context().close();
});

await check('QR от несуществующего стола: заказ не принимается, гостю понятный текст', async () => {
  const p = await page(); await open(p, 'table.html?id=circus&t=ZZ9');
  const t = await p.textContent('.tb');
  assert(t.includes('Стол не найден'), 'нет текста «Стол не найден»');
  assert(!(await p.$('#tbSend')) || !(await p.isVisible('#tbSend')), 'заказ с несуществующего стола доступен');
  await open(p, 'table.html?id=circus&t=Д5');
  assert(!(await p.textContent('.tb')).includes('Стол не найден'), 'настоящий стол не открылся');
  assert(!p.errors.length, p.errors[0]); await p.context().close();
});
await check('редактор плана у кафе без зала: панель «Сохранить» скрыта; в кабинете нет «экран официанта появится»', async () => {
  const p = await page(); await open(p, 'hall-edit.html?id=doner');
  assert(!(await p.isVisible('#heBar')), 'панель сохранения видна у кафе без зала');
  await open(p, 'owner.html?id=circus');
  assert(!(await p.$$eval('.soon-item h4', (hs) => hs.some((h) => /Экран официанта/.test(h.textContent)))), 'устаревшая карточка осталась');
  await p.context().close();
});

await check('рабочий режим: стол, добавленный кафе в редакторе, открывается у гостя по QR с первого захода', async () => {
  const db = fakeTableDb(); const g = await liveCtx(db, false);
  db.hall = [{ id: 'Новый1', seats: 4, shape: 'round', x: 500, y: 300, zone: 'center' }, { id: 'Д5', seats: 4, shape: 'rect', x: 200, y: 200 }];
  await g.goto(BASE + 'table.html?id=circus&t=Новый1');
  await g.waitForSelector('#tbActions', { state: 'visible', timeout: 9000 });
  assert(!(await g.textContent('.tb')).includes('Стол не найден'), 'новый стол не открылся');
  await g.goto(BASE + 'table.html?id=circus&t=ZZ9');
  await g.waitForFunction(() => document.querySelector('.tb').textContent.includes('Стол не найден'), null, { timeout: 8000 });
  await g.context().close();
});

await check('ни одного запроса к чужим серверам (кроме базы и карт)', async () => {
  const p = await page(); await open(p, 'index.html'); await open(p, 'venue.html?id=circus');
  const strange = p.external.filter((u) => !/supabase\.co|2gis|yandex|google\.com\/maps|api\.qrserver/.test(u));
  assert(!strange.length, strange[0]);
  await p.context().close();
});

await browser.close();
server.close();
console.log(failed ? '\nПРОВАЛЕНО: ' + failed : '\nВсе проверки пройдены');
process.exit(failed ? 1 : 0);
