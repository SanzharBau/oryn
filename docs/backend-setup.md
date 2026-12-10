# Как включить настоящие брони

Пока в `config.js` пусто, сайт работает в демо-режиме: брони хранятся в браузере, а экран хостес видит их, только если открыт в том же браузере. Чтобы брони шли в общую базу, нужно минут 15.

## 1. База (бесплатно)

1. Зарегистрируйтесь на [supabase.com](https://supabase.com) и нажмите **New project**. Регион лучше выбрать ближе к Казахстану, например Frankfurt.
2. Откройте **SQL Editor → New query**, вставьте весь файл `supabase/schema.sql` и нажмите **Run**.
3. Откройте **Project Settings → API**. Скопируйте **Project URL** и ключ **anon public** в `config.js`:

```js
var ORYN_BACKEND = {
  supabaseUrl: 'https://xxxx.supabase.co',
  anonKey: 'eyJhbGciOi...'
};
```

Ключ `anon` можно хранить в коде сайта: он даёт гостю только одно право, оставить заявку. Чужие брони с ним прочитать нельзя. Ключ **service_role** в сайт не вставляйте никогда.

## 2. Сотрудник (хостес или менеджер)

1. **Authentication → Users → Add user → Create new user**: почта и пароль, галочка «Auto confirm».
2. В **SQL Editor** дайте ему доступ к заведению (вместо почты подставьте свою, вместо `circus` — id заведения из `venues.js`):

```sql
insert into public.staff (user_id, venue_id, role)
select id, 'circus', 'hostess' from auth.users where email = 'hostess@example.com';
```

3. На планшете откройте `hostess.html?id=circus` и войдите этой почтой.

## 3. Уведомления в Telegram

1. В Telegram напишите [@BotFather](https://t.me/BotFather) команду `/newbot` и получите токен бота.
2. Менеджер пишет своему боту любое сообщение. Потом в браузере откройте `https://api.telegram.org/bot<ТОКЕН>/getUpdates` и найдите `"chat":{"id":...}`: это `chat_id`. Если уведомления должны приходить в группу, добавьте бота в группу и сделайте то же самое: у группы id отрицательный.
3. В **SQL Editor**:

```sql
insert into private.telegram (venue_id, bot_token, chat_id)
values ('circus', '123456:ABC...', '987654321')
on conflict (venue_id) do update set bot_token = excluded.bot_token, chat_id = excluded.chat_id;
```

Теперь каждая заявка с сайта приходит менеджеру сообщением: дата, время, гости, стол, имя, телефон, пожелания.

## Как это работает

- Гость бронирует на `venue.html`: заявка уходит в таблицу `bookings` со статусом «новая», стол на карте сразу становится занятым на это время.
- База сама отправляет сообщение в Telegram.
- Хостес видит заявку на `hostess.html` (обновление раз в 15 секунд, со звуком), подтверждает её или пишет гостю в WhatsApp готовым текстом, а потом отмечает «Пришли», «Не пришли» и «Ушли». По этим отметкам карта гостя показывает, какие столы заняты прямо сейчас.
- Брони по телефону и гостей без брони хостес добавляет сама, кнопками вверху экрана.
