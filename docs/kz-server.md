# Переезд базы на сервер в Казахстане

Закон РК «О персональных данных» (ст. 12) требует хранить базу с данными граждан РК
на территории Казахстана. Облачная Supabase (supabase.com) региона в РК не имеет,
поэтому для настоящих гостей ставим ту же Supabase на свой сервер в казахстанском
дата-центре. Код сайта не меняется: в `config.js` меняется только адрес базы и ключ.

## 1. Какой сервер нужен

| Что | Минимум | Комментарий |
|---|---|---|
| Процессор | 2 vCPU | |
| Память | 4 ГБ | Supabase в Docker на 2 ГБ работает нестабильно |
| Диск | 50–80 ГБ SSD | база маленькая, место нужно под Docker-образы и копии |
| Система | Ubuntu 22.04 или 24.04 | |
| Сеть | публичный IPv4 | |
| Копии | снимки диска (snapshots) | плюс ежедневная копия базы, см. п. 5 |

Варианты (проверено 14.12.2026, цены уточнить перед покупкой):

- **Yandex Cloud, регион kz1** (Казахстан): цены на сайте в тенге с НДС.
  vCPU 8,70 ₸/час, память 2,33 ₸/ГБ·час, снимки 0,036 ₸/ГБ·час.
  2 vCPU / 4 ГБ — около 19 500 ₸/мес на полной мощности процессора или около 12 000 ₸
  при доле процессора 20 %, плюс диск. https://yandex.cloud/ru-kz/docs/compute/pricing
- **PS Cloud (ps.kz)**: дата-центры в Алматы и Астане, оплата картой. Цену на 4 ГБ
  нужно запросить у менеджера. https://www.ps.kz/en/hosting/vpc
- Казахтелеком (telecom.kz): тариф «Орташа» 2 vCPU / 3 ГБ / 50 ГБ, около 6 500 ₸ с НДС,
  но памяти меньше нужного и без резервных копий.

Перед покупкой спросить у провайдера письменно: дата-центр находится в РК,
данные не копируются за границу, можно заключить договор на ИП.

## 2. Установка Supabase на сервер

Официальная инструкция: https://supabase.com/docs/guides/self-hosting/docker

```bash
# на сервере, под пользователем с sudo
sudo apt update && sudo apt install -y docker.io docker-compose-v2 git ufw
git clone --depth 1 https://github.com/supabase/supabase
cd supabase/docker && cp .env.example .env
```

В `.env` обязательно заменить ВСЕ значения по умолчанию:
`POSTGRES_PASSWORD`, `JWT_SECRET`, `ANON_KEY`, `SERVICE_ROLE_KEY`,
`DASHBOARD_USERNAME`, `DASHBOARD_PASSWORD` (ключи генерируются по инструкции выше).
`SITE_URL` и `API_EXTERNAL_URL` — адрес сервера, например `https://db.orynkz.kz`.
Отключить свободную регистрацию: `DISABLE_SIGNUP=true` (сотрудников заводим вручную).

```bash
docker compose pull && docker compose up -d
```

## 3. Закрыть лишнее

```bash
sudo ufw default deny incoming
sudo ufw allow 22/tcp      # SSH, лучше только с вашего IP: sudo ufw allow from <IP> to any port 22
sudo ufw allow 443/tcp     # сайт ходит в базу только по HTTPS
sudo ufw enable
```

- Порт базы 5432 и панель Supabase Studio наружу не открывать. В Studio заходить
  через SSH-туннель: `ssh -L 8000:localhost:8000 user@server`.
- HTTPS: поставить Caddy или nginx с сертификатом Let's Encrypt перед портом 8000.
- Вход на сервер только по SSH-ключу, вход по паролю выключить.
- Включить автоматические обновления безопасности: `sudo apt install unattended-upgrades`.

## 4. Перенести схему и данные

В Studio нового сервера → SQL Editor выполнить по порядку:

1. `supabase/schema.sql`
2. `supabase/preorders.sql`
3. `supabase/hardening.sql`
   (дальше, если нужны: `preorder-extras.sql`, `guest-reschedule.sql`, `booking-pacing.sql`, `table-orders.sql` — заказы со стола до кухни, `menu-editor.sql` — редактор меню и фото блюд, `hall-editor.sql` — редактор плана зала, `site-stats.sql` — счётчики посещений)
4. меню пилотного кафе: `node supabase/menu-to-sql.mjs <id>` → результат в SQL Editor
5. Telegram: строка в `private.telegram` (см. docs/backend-setup.md)
6. Turnstile: `insert into private.settings values ('turnstile_secret', '…')`

Сотрудников завести заново (Authentication → Add user) и добавить строки в `public.staff`.
Если в облачной Supabase уже были настоящие брони — перенести их через
`pg_dump --data-only -t public.bookings -t public.guests -t public.preorders …`
и после проверки удалить из облака.

В `config.js`: `supabaseUrl` = адрес сервера, `anonKey` = новый `ANON_KEY`.

## 5. Резервные копии

Ежедневная копия базы на другой диск/сервер в РК (не за границу):

```bash
# /etc/cron.d/oryn-backup — каждую ночь в 03:30, хранить 14 дней
30 3 * * * root docker exec supabase-db pg_dump -U postgres -Fc postgres > /backup/oryn-$(date +\%F).dump && find /backup -name 'oryn-*.dump' -mtime +14 -delete
```

Раз в месяц проверять, что копия восстанавливается: `pg_restore` во временную базу.
Копия без проверки восстановления — не копия.

## 6. Что проверить после переезда

- `supabase/tests/run-local.sh` — все проверки PASS (на копии, не на боевой базе).
- С сайта проходит бронь и предзаказ, на экране хостес и кафе они появляются.
- Без входа `GET https://<сервер>/rest/v1/bookings` отвечает отказом.
- Telegram получает сообщение без полного телефона гостя.
