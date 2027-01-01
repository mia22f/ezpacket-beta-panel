# پنل EZpacket Beta

پنل و Worker آزمایشی برای مدیریت یک سرویس فروش/پشتیبانی از راه Cloudflare Workers، پایگاه‌دادهٔ D1 و ربات تلگرام. پنل فارسی و راست‌چین است؛ ربات و گروه مدیران از Topicها و فرم‌های چندمرحله‌ای استفاده می‌کنند.

> **وضعیت:** نسخهٔ بتا. این مخزن شامل سورس TypeScript، فایل‌های رابط وب، migrationهای D1، آزمون‌ها و راهنمای استقرار است. آزمون‌های محلی جایگزین بازبینی محیط واقعی نیستند.

## چه چیزهایی دارد؟

- ورود مدیر، ساخت یک‌بارهٔ مدیرکل اولیه، نشست امن، تغییر گذرواژه و کنترل دسترسی مبتنی بر نقش.
- مدیریت کاربران، محصولات، سفارش‌ها، پرداخت‌ها، رسیدها، کیف پول و دفترکل تراکنش، پشتیبانی، دعوت‌ها، تنظیمات و گزارش رویدادها. مدیر دارای `orders.write` می‌تواند UUID موجودی را پس از پرداخت دستی به سفارش متصل و برای خریدار در گفت‌وگوی خصوصی Telegram ارسال کند.
- ربات تلگرام با webhook و گروه مدیرانِ دارای Topics؛ فرم‌های مکالمه‌ای برای عملیات مدیریتی و مسیرهای رویداد مبتنی بر دسترسی.
- پنل وب فارسی، راست‌چین و سازگار با صفحه‌های کوچک.
- migrationهای SQL و آزمون‌های محلی برای Worker و D1.

## مسیر پیشنهادی: استقرار روی Cloudflare Free

مسیر اصلی این پروژه اجرای Worker روی پلن **Cloudflare Workers Free** با یک پایگاه‌دادهٔ **D1 اختصاصی** است؛ R2 لازم نیست و در پیکربندی پروژه فعال نشده است. راهنمای گام‌به‌گام، از ساخت D1 و نگه‌داری امن شناسهٔ آن تا secretها، migration راه‌دور، استقرار Worker، ساخت مدیرکل و اتصال Telegram، در [راهنمای استقرار Cloudflare و نصب](docs/INSTALL_FA.md) آمده است.

سهمیه‌های Free محدودند و ممکن است تغییر کنند. بر اساس [جدول فعلی Cloudflare](https://developers.cloudflare.com/workers/platform/pricing/)، نمونهٔ سقف‌ها شامل ۱۰۰٬۰۰۰ درخواست Worker در روز، ۱۰ میلی‌ثانیه CPU برای هر درخواست، ۵ میلیون ردیف خوانده‌شده و ۱۰۰٬۰۰۰ ردیف نوشته‌شده در D1 در روز و ۵ گیگابایت فضای D1 در مجموع حساب است؛ پیش از استفاده، [محدودیت‌های به‌روز](https://developers.cloudflare.com/workers/platform/limits/) را بررسی کنید.

پیکربندی عمومی `wrangler.jsonc` عمداً شناسهٔ آزمایشی D1 دارد. در راهنما یک کپی محلیِ نادیده‌گرفته‌شده به نام `wrangler.production.jsonc` می‌سازید و شناسهٔ D1 خودتان را فقط در همان فایل قرار می‌دهید. هیچ شناسهٔ واقعی، گذرواژه یا توکن نباید به Git اضافه شود. فرمان‌های استقرار و migration، فقط وقتی خودتان آن‌ها را اجرا می‌کنید منابع Cloudflare را می‌سازند یا تغییر می‌دهند.

## محدودهٔ این نسخه

API provisioning یا ساخت خودکار کانفیگ در این نسخه وجود ندارد. قابلیت ثبت دستی فقط UUID از قبل ساخته‌شده در پنل اصلی را به یک سفارش `paid_ready` نسبت می‌دهد؛ برای هر سفارش و هر UUID قید یکتا وجود دارد و ثبت دوبارهٔ همان UUID برای همان سفارش پیام را دوباره نمی‌فرستد. URL اشتراک، در صورت تنظیم `EZPACKET_PANEL_BASE_URL` معتبر، فقط از HTTPS origin آن و مسیر `/link/{config_uuid}` ساخته می‌شود. مقدار این env باید مانند `https://panel.example` باشد: فقط origin با HTTPS، بدون نام کاربری/گذرواژه، مسیر، query یا fragment. دامنهٔ واقعی را نصب‌کننده تعیین می‌کند؛ مقدار پیش‌فرض یا دامنهٔ فرضی وجود ندارد. اگر env تنظیم نشده یا نامعتبر باشد، UUID ذخیره می‌شود و در پیام خصوصی فقط خود UUID ارسال می‌شود. ارسال ناموفق از UI با اقدام صریح قابل retry است. قرارداد آیندهٔ provisioning در [مستند API](docs/API_CONFIG_SERVICE_FA.md) پیشنهادی است و API فعلی محسوب نمی‌شود.

تولید کانفیگ، اتصال به سرورهای تولید، درگاه پرداخت بیرونی، پرداخت پاداش Referral، AI Support و ذخیره‌سازی پایدار رسید در R2 در این نسخه پیاده‌سازی نشده‌اند. پیش از استفادهٔ واقعی مالی، واحد پول، مقصد پرداخت، سیاست نگه‌داری رسید و نقش‌های دسترسی را تعیین و آزمون کنید.

## توسعه و آزمون محلی (اختیاری)

نیاز است: Node.js نسخهٔ ۲۲ یا بالاتر، npm و Git.

```bash
npm ci
cp .dev.vars.example .dev.vars
```

در `.dev.vars` یک `BOOTSTRAP_TOKEN` محلی و تصادفی بگذارید؛ مقدار واقعی را در فایل نمونه یا Git ننویسید. برای ساخت Token:

```bash
openssl rand -hex 32
```

سپس اجرا کنید:

```bash
npm run db:migrate:local
npm run dev
```

Worker محلی روی `http://127.0.0.1:8789` اجرا می‌شود. مسیر `/health` وضعیت Worker را می‌دهد و `/` پنل را باز می‌کند. برای بررسی کد و آزمون‌ها:

```bash
npm run check
node --check public/app.js
```

این مسیر از D1 محلی استفاده می‌کند و اتصال زنده به Cloudflare یا Telegram را اثبات نمی‌کند.

## راهنماها

- [راهنمای استقرار Cloudflare و نصب](docs/INSTALL_FA.md)
- [معماری و مرزهای امنیتی](docs/ARCHITECTURE_FA.md)
- [قرارداد آیندهٔ سرویس کانفیگ](docs/API_CONFIG_SERVICE_FA.md)
- [گزارش آسیب‌پذیری امنیتی](SECURITY.md)
- [مشارکت در پروژه](CONTRIBUTING.md)

## مجوز

پروژه تحت مجوز **GNU GPL-3.0-only** منتشر شده است؛ متن کامل در [`LICENSE`](LICENSE) قرار دارد. وابستگی‌های npm جداگانه و تحت مجوزهای خودشان توزیع می‌شوند؛ فایل‌های `node_modules` جزو این مخزن نیستند.
# Ultra control plane / اتصال مرکزی Ultra

Optional central Ultra management is stored separately from Store submissions. Apply `migrations/0006_ultra_control_plane.sql` and configure the Beta Worker secret `ULTRA_API_TOKEN_ENCRYPTION_KEY` as a unique random Base64 encoding of exactly 32 bytes (`openssl rand -base64 32`). Beta encrypts each callable `ezpck_` token with AES-GCM in D1; the API and UI expose only metadata and exact registered origin. Ultra needs `EZPACKET_BETA_BASE_URL` and `PUBLIC_BASE_URL`, both exact public HTTPS origins without explicit ports or URL components. Pairing codes are owner-created, single-use, and expire after ten minutes. Issue a fresh pairing code before each token rotation.

The owner interface is the **پنل‌های Ultra** section. Migration `0007_ultra_shared_settings.sql` adds the persisted central profile/version and per-instance apply status. Save protocol, traffic GB, expiry days, concurrent connections, speed Mbps and server label in the shared form; select each panel's own inbound and save its local settings before applying. **اعمال روی همهٔ پنل‌های فعال** attempts each active link and returns per-panel applied/failed status; one failure does not discard the central profile. The per-panel user form asks for a unique username at creation time. User precedence is per-user values over that panel's stored override over the central profile; each Ultra validates the final payload against its own inbound IDs. Supported fields are `username`, `protocol`, `inbound_id` or `inbound_ids`, `traffic_limit_gb`, `expire_days`, `concurrent_connections`, `speed_limit_mbps`, and `server`. Store credentials and their submission/provisioning workflow remain separate. A registered public hostname is validated syntactically, but hostname resolution and ownership cannot be proven from these local source changes; production deployment needs controlled public DNS and egress.

## اتصال مرکزی Ultra

migration شمارهٔ ۰۰۰۶ را اجرا کنید و secret مستقل `ULTRA_API_TOKEN_ENCRYPTION_KEY` را به‌صورت Base64 از ۳۲ بایت تصادفی تعریف کنید (`openssl rand -base64 32`). Beta توکن `ezpck_` موردنیاز تماس‌های بعدی را با AES-GCM در D1 رمز می‌کند و فقط metadata و origin ثبت‌شده را نمایش می‌دهد. مقادیر `PUBLIC_BASE_URL` و `EZPACKET_BETA_BASE_URL` در دو نصب باید origin دقیق عمومی HTTPS، بدون پورت صریح، مسیر یا query باشند. کد pairing مالک یک‌بارمصرف و ده‌دقیقه‌ای است؛ پیش از هر rotation کد تازه صادر کنید.
