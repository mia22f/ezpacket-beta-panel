# راهنمای استقرار EZpacket Beta روی Cloudflare

این راهنما مسیر اصلی پروژه را آموزش می‌دهد: استقرار Worker روی پلن **Cloudflare Workers Free** و اتصال آن به یک پایگاه‌دادهٔ **D1 اختصاصی**. R2 برای اجرای این نسخه لازم نیست و در پیکربندی آن وجود ندارد. توسعهٔ محلی در انتهای راهنما آمده و اختیاری است.

سهمیه‌های Free محدودند و با زمان تغییر می‌کنند. [صفحهٔ رسمی قیمت و سهمیهٔ Cloudflare](https://developers.cloudflare.com/workers/platform/pricing/) را پیش از استقرار و هنگام پایش مصرف ببینید. جدول فعلی، برای نمونه، ۱۰۰٬۰۰۰ درخواست Worker در روز و ۱۰ میلی‌ثانیه CPU برای هر درخواست، و برای D1 روزانه ۵ میلیون ردیف خوانده‌شده، ۱۰۰٬۰۰۰ ردیف نوشته‌شده، ۵ گیگابایت فضای کل و حداکثر ۱۰ پایگاه‌داده را فهرست می‌کند. محدودیت‌های دقیق و شرایط حساب را از [صفحهٔ رسمی محدودیت‌ها](https://developers.cloudflare.com/workers/platform/limits/) بررسی کنید.

## پیش‌نیازها

- حساب Cloudflare با دسترسی به Workers و D1؛ این راهنما پلن Free را هدف می‌گیرد.
- Node.js نسخهٔ ۲۲ یا بالاتر، npm و Git.
- برای بخش Telegram: یک Bot ساخته‌شده با BotFather و یک گروه مدیریتی که بتوان Topics را در آن فعال کرد.

## ۱. دریافت پروژه و ورود Wrangler

در ترمینال اجرا کنید:

```bash
git clone https://github.com/mia22f/ezpacket-beta-panel.git
cd ezpacket-beta-panel
npm ci
npx wrangler login
```

دستور آخر مرورگر را برای مجوزدهی Wrangler باز می‌کند. اگر حساب Cloudflare چند محیط یا حساب دارد، مقصد درست را در فرایند ورود انتخاب کنید. Wrangler ابزار رسمی Cloudflare برای مدیریت Worker و D1 است؛ فرمان‌های نصب و اجرا در [مستند Wrangler](https://developers.cloudflare.com/workers/wrangler/commands/) آمده‌اند.

## ۲. ساخت D1 اختصاصی

این پروژه به bindingای با نام `DB` و پایگاه‌داده‌ای با نام `ezpacket-beta-panel-db` نیاز دارد. فرمان زیر یک D1 راه‌دور جدید در حساب انتخاب‌شده می‌سازد؛ پیش از تأیید، مطمئن شوید حساب مقصد و نام پایگاه‌داده درست است:

```bash
npx wrangler d1 create ezpacket-beta-panel-db --binding DB
```

Wrangler در خروجی، شناسهٔ واقعی پایگاه‌داده (`database_id`) را نشان می‌دهد. آن شناسه را برای مرحلهٔ بعد نگه دارید؛ آن را در issue، پیام عمومی یا فایل‌های مخزن منتشر نکنید. دستورهای ایجاد D1 و اجرای migration در [مستند رسمی Wrangler D1](https://developers.cloudflare.com/workers/wrangler/commands/d1/) مستند شده‌اند.

## ۳. نگه‌داری شناسهٔ D1 در پیکربندی محلی

فایل tracked `wrangler.jsonc` یک شناسهٔ placeholder دارد. آن را تغییر ندهید. به‌جای آن، از پیکربندی خصوصی محلی استفاده کنید:

```bash
cp wrangler.jsonc wrangler.production.jsonc
```

فایل `wrangler.production.jsonc` را در ویرایشگر باز کنید و فقط مقدار `database_id` را با شناسه‌ای که Wrangler در مرحلهٔ قبل نشان داد جایگزین کنید. `name` را `ezpacket-beta-panel`، `database_name` را `ezpacket-beta-panel-db`، binding را `DB` و `APP_ENV` را `production` نگه دارید. پیکربندی همچنین `nodejs_compat` را برای runtime پروژه فعال می‌کند؛ این گزینه را حذف نکنید. توضیح رسمی این قابلیت در [مستند compatibility flags](https://developers.cloudflare.com/workers/configuration/compatibility-flags/) است.

این فایل محلی در `.gitignore` قرار دارد. می‌توانید نادیده‌گرفته‌شدن آن را تأیید کنید:

```bash
git check-ignore wrangler.production.jsonc
```

تمام فرمان‌های راه‌دور بعدی باید همین فایل را با `--config wrangler.production.jsonc` دریافت کنند؛ وگرنه ممکن است به پیکربندی placeholder برگردند.

## ۴. اجرای migrationها روی D1 راه‌دور

این فرمان schema پروژه را روی D1 انتخاب‌شده ایجاد یا به‌روزرسانی می‌کند. نام حساب، فایل config و مقصد را پیش از تأیید Wrangler دوباره بررسی کنید:

```bash
npx wrangler d1 migrations apply ezpacket-beta-panel-db --remote --config wrangler.production.jsonc
```

گزینهٔ `--remote` مهم است: بدون آن، Wrangler به‌طور پیش‌فرض D1 محلی را هدف می‌گیرد. migrationهای پروژه در پوشهٔ `migrations/` هستند.

## ۵. استقرار نسخهٔ اولیهٔ Worker

ابتدا آزمون‌های پروژه را اجرا کنید:

```bash
npm run check
```

سپس Worker و فایل‌های پنل را مستقر کنید:

```bash
npx wrangler deploy --config wrangler.production.jsonc
```

Wrangler URL عمومی Worker را در خروجی نشان می‌دهد. با نام فعلی Worker، شکل معمول آن `https://ezpacket-beta-panel.<account-subdomain>.workers.dev` است؛ زیر دامنهٔ واقعی حساب را از خروجی Wrangler بردارید. جزئیات در [مستند workers.dev](https://developers.cloudflare.com/workers/configuration/routing/workers-dev/) آمده است. Cloudflare این زیر دامنه را برای شروع سریع و پروژه‌های شخصی معرفی می‌کند و برای سرویس‌های حیاتی، custom domain یا route را توصیه می‌کند؛ این راهنما workers.dev را برای مسیر سادهٔ Free نشان می‌دهد. `/health` را برای بررسی وضعیت و `/` را برای بازشدن پنل آزمایش کنید. فایل config پروژه `APP_ENV=production` و `nodejs_compat` را از قبل تنظیم کرده است؛ برای محیط واقعی آن‌ها را به حالت توسعه تغییر ندهید.

## ۶. افزودن Secretهای Worker

Secretها را در Wrangler ثبت کنید، نه در `wrangler.jsonc`، `.dev.vars.example` یا کد. هر دستور از شما مقدار را به‌شکل تعاملی می‌پرسد؛ مقدار را داخل خود فرمان ننویسید. Cloudflare Secretها را به‌صورت binding رمزگذاری‌شده در اختیار Worker می‌گذارد و دستور `secret put` نسخهٔ Worker را منتشر می‌کند؛ جزئیات در [مستند رسمی Secrets](https://developers.cloudflare.com/workers/configuration/secrets/) است.

برای Bot از BotFather مقدار `BOT_TOKEN` بگیرید. دو مقدار مستقل و تصادفی برای webhook و bootstrap بسازید؛ این فرمان را برای هر مقدار جداگانه اجرا کنید و خروجی را امن نگه دارید:

```bash
openssl rand -hex 32
```

سپس هر Secret را ثبت کنید:

```bash
npx wrangler secret put BOT_TOKEN --config wrangler.production.jsonc
npx wrangler secret put TELEGRAM_WEBHOOK_SECRET --config wrangler.production.jsonc
npx wrangler secret put BOOTSTRAP_TOKEN --config wrangler.production.jsonc
```

`TELEGRAM_WEBHOOK_SECRET` را برای مرحلهٔ اتصال Telegram نگه دارید. `BOOTSTRAP_TOKEN` را فقط تا ساخت مدیرکل اولیه نگه دارید و پس از ورود موفق مدیر، آن را از Worker حذف کنید. نام‌ها به بزرگی و کوچکی حروف حساس‌اند. هیچ‌یک از مقادیر واقعی را در Git، shell script، issue یا log نگذارید.

## ۷. ثبت webhook ربات تلگرام

Webhook فقط پس از استقرار Worker و ثبت `BOT_TOKEN` و `TELEGRAM_WEBHOOK_SECRET` قابل اتصال است. URL باید HTTPS عمومی Worker باشد و مسیر endpoint دقیقاً `/telegram/webhook` است. secret ارسالی به Telegram باید با `TELEGRAM_WEBHOOK_SECRET` در Worker یکی باشد؛ Telegram آن را در header `X-Telegram-Bot-Api-Secret-Token` می‌فرستد. مشخصات در [Bot API رسمی Telegram](https://core.telegram.org/bots/api#setwebhook) آمده است.

برای اینکه Bot Token در command history یا آرگومان `curl` قرار نگیرد، در Bash می‌توانید آن را با ورودی مخفی بخوانید و درخواست را از Python بفرستید. جایگزین `WORKER_URL` با URL واقعی Worker کنید؛ Token و webhook secret را در promptهای مخفی وارد کنید:

```bash
read -r -s -p 'Bot token: ' TG_BOT_TOKEN; printf '\n'
read -r -s -p 'Webhook secret: ' TG_WEBHOOK_SECRET; printf '\n'
export TG_BOT_TOKEN TG_WEBHOOK_SECRET
export WORKER_URL='https://ezpacket-beta-panel.<account-subdomain>.workers.dev'
python3 - <<'PY'
import json
import os
import urllib.request

payload = {
    "url": os.environ["WORKER_URL"].rstrip("/") + "/telegram/webhook",
    "secret_token": os.environ["TG_WEBHOOK_SECRET"],
}
request = urllib.request.Request(
    "https://api.telegram.org/bot" + os.environ["TG_BOT_TOKEN"] + "/setWebhook",
    data=json.dumps(payload).encode(),
    headers={"Content-Type": "application/json"},
    method="POST",
)
with urllib.request.urlopen(request, timeout=30) as response:
    print(response.read().decode())
PY
unset TG_BOT_TOKEN TG_WEBHOOK_SECRET
```

پاسخ موفق Telegram شامل `"ok":true` و `"result":true` است. برای عیب‌یابی، `getWebhookInfo` را در Bot API بررسی کنید و `/health` را روی Worker باز کنید. هرگز URLای که Bot Token را در خود دارد منتشر نکنید.

## ۸. ساخت مدیرکل اولیه و حذف bootstrap موقت

در مرورگر `/` را باز کنید. تا وقتی هیچ مدیری وجود نداشته باشد، فرم راه‌اندازی اولیه نمایش داده می‌شود. مقدار `BOOTSTRAP_TOKEN` را همان‌طور که برای Worker ثبت کرده‌اید وارد کنید و نام ورود، نام نمایشی و گذرواژهٔ مدیرکل را انتخاب کنید؛ شناسهٔ Telegram اختیاری است. گذرواژه باید دست‌کم ۱۲ نویسه باشد. گذرواژه‌های تازه با scrypt ذخیره می‌شوند. ساخت نخستین مدیر، مسیر bootstrap را یک‌باره می‌بندد.

پس از آنکه ورود مدیر را آزمایش کردید، Secret موقت bootstrap را حذف کنید:

```bash
npx wrangler secret delete BOOTSTRAP_TOKEN --config wrangler.production.jsonc
```

این فرمان نیز نسخهٔ Worker را به‌روزرسانی می‌کند. حذف Secret راه‌اندازی اولیه را می‌بندد؛ ورود عادی مدیر و تغییر گذرواژه از پنل ادامه پیدا می‌کند.

## ۹. آماده‌سازی گروه مدیریتی دارای Topics

1. در Telegram یک Supergroup بسازید و Topics را در تنظیمات گروه فعال کنید.
2. Bot را به گروه اضافه کنید و administrator کنید؛ مجوز مدیریت Topics (`can_manage_topics`) را به آن بدهید.
3. در پنل وارد حساب مدیرکل شوید و از بخش تنظیمات/راه‌اندازی گروه، شناسهٔ عددی گروه را ثبت کنید. Worker دسترسی Bot و فعال‌بودن Topics را بررسی می‌کند و ۹ Topic مدیریتی را می‌سازد یا به Topicهای موجود متصل می‌کند: سفارش‌ها، پرداخت‌ها، پشتیبانی، کاربران، محصولات، کیف پول، گزارش‌ها، رویدادهای فنی و مدیران/نقش‌ها.
4. یک پیام و یک جریان فرم ربات را آزمایش کنید و ببینید رویدادها به Topic درست می‌روند.

اگر ثبت گروه ناموفق بود، مطمئن شوید webhook و `BOT_TOKEN` درست‌اند، گروه واقعاً Topics دارد و Bot مجوز `can_manage_topics` گرفته است. هیچ شناسه یا Token واقعی گروه را در مخزن قرار ندهید.

## ۱۰. نکتهٔ مهم دربارهٔ رسیدها و R2

این راهنما فقط Worker و D1 را راه‌اندازی می‌کند و R2 نمی‌سازد یا متصل نمی‌کند. در این نسخه ذخیره‌سازی پایدار رسید در R2 پیاده‌سازی نشده است؛ استقرار موفق را به‌معنی آماده‌بودن نگه‌داری رسید، درگاه پرداخت، واحد پول یا فرایند مالی واقعی ندانید. پیش از استفادهٔ مالی، برای ذخیره‌سازی و دسترسی به فایل رسید راهکار جداگانه طراحی و آزمون کنید.

## توسعهٔ محلی (اختیاری)

برای اجرای محلی به‌جای Worker عمومی، از D1 محلی و فایل خصوصی `.dev.vars` استفاده کنید:

```bash
cp .dev.vars.example .dev.vars
```

یک `BOOTSTRAP_TOKEN` محلی و تصادفی در `.dev.vars` قرار دهید. برای اجرای بدون Telegram، `BOT_TOKEN` و `TELEGRAM_WEBHOOK_SECRET` را خالی بگذارید. سپس:

```bash
npm run db:migrate:local
npm run dev
```

Wrangler محلی روی `http://127.0.0.1:8789` گوش می‌دهد. این محیط از D1 محلی استفاده می‌کند و webhook عمومی Telegram را جایگزین نمی‌کند. برای پاک‌کردن کامل D1 محلی و اجرای دوبارهٔ migrationها، `npm run db:reset:local` را اجرا کنید؛ این کار تمام داده‌های محلی همان Worker را حذف می‌کند.
