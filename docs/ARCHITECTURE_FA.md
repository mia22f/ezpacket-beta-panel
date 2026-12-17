# طرح معماری و برنامهٔ اجرایی EZpacket_beta

> نسخهٔ طراحی ۰٫۱ — مبنای توسعهٔ محلی؛ بدون استقرار، ساخت منبع Cloudflare یا فعال‌کردن صورتحساب.

## جمع‌بندی تصمیم‌ها

- پروژه به‌صورت مخزنی مستقل نگهداری می‌شود؛ پیکربندی پیش‌فرض آن از Worker و D1 دیگری استفاده می‌کند.
- Cloudflare Worker یکپارچه، API، وبهوک تلگرام و فایل‌های داشبورد را ارائه می‌کند. D1 تنها منبع حقیقت تراکنشی است. در توسعه از D1 محلی Wrangler/Miniflare استفاده می‌شود؛ هیچ DB یا Worker راه‌دور ساخته نمی‌شود.
- هستهٔ Worker با TypeScript و APIهای استاندارد Web/Worker پیاده می‌شود تا سطح وابستگی‌ها محدود بماند. رابط داشبورد HTML/CSS/JS فارسی، تیره، واکنش‌گرا و RTL است.
- Telegram Bot API تنها مسیر تعامل کاربر و مدیر است. گروه ادمین با Topicهای فارسی، `chat_id` و `message_thread_id` پایدار، فرم‌های چندمرحله‌ای، بررسی مجوز در سرور، idempotency و Audit Log طراحی می‌شود.
- رسید پرداخت از مسیر خصوصی و کنترل‌شده ارائه می‌شود؛ در این نسخه هیچ binding یا bucket از نوع R2 پیکربندی نشده است. نگهداری پایدار رسید در محیط استقرار نیازمند تصمیم و تغییر جداگانه برای ذخیره‌سازی است.
- موجودی کیف پول با Ledger تغییر می‌کند؛ عملیات وابسته در `D1Database.batch()` اتمیک اجرا می‌شوند. مقدار پول به‌صورت عدد صحیح ذخیره و اعتبارسنجی می‌شود؛ واحد نمایشی باید در تنظیمات نصب مشخص شود و به‌صورت پیش‌فرض از روی حدس تعیین نمی‌شود.
- احراز هویت پنل با گذرواژهٔ `scrypt-v1` (`N=2^13`, `r=8`, `p=10`) از `node:crypto` و salt تصادفی، Session تصادفی هش‌شده در D1، Cookie امن، CSRF token و محدودیت تلاش ورود است. این پارامترها یکی از گزینه‌های حداقل پیشنهادی OWASP هستند و `nodejs_compat` در Wrangler روشن است. Hashهای قدیمی `pbkdf2-sha256` تا ۱۰۰٬۰۰۰ دور حفظ می‌شوند؛ مقادیر بالاتر رد می‌شوند، چون Workers آن‌ها را نمی‌پذیرد. وضعیت راه‌اندازی عمومی فقط مشخص می‌کند مدیر ساخته شده یا نه؛ bootstrap تک‌بار همچنان به secret محیطی نیاز دارد و ساخت مدیر با شرط اتمیک انجام می‌شود. مدیر می‌تواند با گذرواژهٔ فعلی، گذرواژهٔ خود را عوض کند؛ نشست‌های دیگر پس از آن باطل می‌شوند.
- ساخت کانفیگ، تولید کانفیگ تستی واقعی، اتصال به سرورهای تولید، کیف پول/پرداخت بیرونی، مدل مالی نمایندگان، AI Support و کمپین پیام همگانی پیاده‌سازی نمی‌شوند. فقط قرارداد Adapter/دادهٔ لازم برای گسترش آینده آماده می‌شود.

## بررسی رسمی رفتار سرویس‌ها

- D1، `batch()` را به‌ترتیب در یک تراکنش SQLite اجرا می‌کند و در شکست یکی از دستورها کل تغییرات را برمی‌گرداند. برای شرایطی مانند برداشت کیف پول، `UPDATE` محافظت‌شده یا قید `CHECK (balance >= 0)` لازم است؛ صرفاً `UPDATE` بدون تغییر، خطا و rollback ایجاد نمی‌کند. [مستند D1 Database](https://developers.cloudflare.com/d1/worker-api/d1-database/)
- ساخت Topic در Supergroup نیازمند ادمین‌بودن بات با `can_manage_topics` است. ارسال به Topic با `message_thread_id` انجام می‌شود. [Telegram `createForumTopic`](https://core.telegram.org/bots/api/methods/createforumtopic.md) و [Telegram Bot API](https://core.telegram.org/bots/api/)
- سبک رسمی دکمه‌های Inline که API برایشان رنگ مشخص دارد `danger` (قرمز)، `success` (سبز) و `primary` (آبی) است. زرد و نارنجی در این گزینه‌ها پشتیبانی نمی‌شوند؛ رابط باید این دو مورد را غیرفعال و محدودیت را روشن نمایش دهد. حالت پیش‌فرض با حذف `style` اعمال می‌شود.

## معماری سطح بالا

```mermaid
flowchart LR
  U[کاربر تلگرام] --> TG[Telegram Bot API]
  A[مدیر در گفت‌وگوی خصوصی یا Topic] --> TG
  W[مرورگر مدیر] -->|HTTPS و Cookie امن| WORKER[Cloudflare Worker]
  TG -->|Webhook با secret header| WORKER
  WORKER --> DOMAIN[سرویس‌های دامنه و RBAC]
  DOMAIN --> D1[(D1: منبع حقیقت)]
  WORKER -->|رسید خصوصی| R2[(R2 اختیاری)]
  WORKER -. قرارداد آینده، غیرفعال .-> ADAPTER[ConfigService interface]
```

مرزهای ماژولی: `api` برای مسیرها و اعتبارسنجی HTTP؛ `security` برای رمز، Session، CSRF و RBAC؛ `db` برای schema/query و migrations؛ `services` برای سفارش، مالی، پشتیبانی، رفرال و تنظیمات؛ `telegram` برای کلاینت Bot API و Topicها؛ `bot` برای state machine گفتگوهای کاربر/ادمین؛ `adapters` برای قرارداد خالی سرویس کانفیگ؛ `public` برای پنل وب.

## مدل داده و ERD منطقی

```mermaid
erDiagram
  USERS ||--o{ ORDERS : places
  USERS ||--|| WALLETS : owns
  USERS ||--o{ WALLET_TRANSACTIONS : has
  PRODUCTS ||--o{ ORDERS : snapshot
  ORDERS ||--o{ PAYMENTS : paid_by
  PAYMENTS ||--o{ PAYMENT_RECEIPTS : evidence
  USERS ||--o{ REFERRALS : inviter_or_invitee
  ORDERS ||--o{ REFERRAL_REWARDS : qualifies
  USERS ||--o{ SUPPORT_TICKETS : opens
  SUPPORT_TICKETS ||--o{ SUPPORT_MESSAGES : contains
  SUPPORT_TICKETS ||--o{ SUPPORT_ASSIGNMENTS : assigned
  ADMINS ||--o{ ADMIN_ROLES : has
  ROLES ||--o{ ADMIN_ROLES : assigned
  ROLES ||--o{ ROLE_PERMISSIONS : grants
  PERMISSIONS ||--o{ ROLE_PERMISSIONS : included
  ADMINS ||--o{ AUDIT_LOGS : acts
  TELEGRAM_ADMIN_CHATS ||--o{ TELEGRAM_TOPICS : routes
```

جداول حداقل: `users`, `admins`, `roles`, `permissions`, `role_permissions`, `admin_roles`, `admin_sessions`, `products`, `orders`, `payments`, `payment_receipts`, `wallets`, `wallet_transactions`, `referrals`, `referral_rewards`, `support_tickets`, `support_messages`, `support_assignments`, `bot_settings`, `telegram_admin_chats`, `telegram_topics`, `system_settings`, `audit_logs`, `notifications`, `idempotency_keys`, `telegram_updates`, `admin_conversations`, `trial_usage`, `migrations`.

اصول اسکیما:

- کلیدهای داخلی UUID/متنی؛ شناسهٔ تلگرام در ستون‌های مستقل و یکتا نگهداری می‌شود.
- قیمت و Ledger عدد صحیح و با واحد پول تنظیم‌پذیر؛ مبالغ نامعتبر، صفر یا اعشاری رد می‌شوند.
- سفارش، نام/حجم/مدت/قیمت محصول را Snapshot می‌کند؛ حذف محصول دارای سفارش فیزیکی نیست.
- موجودی Cache عملیاتی است و فقط همراه با Ledger و در Batch اتمیک تغییر می‌کند؛ Ledger شامل مبلغ تغییر، قبل/بعد، علت، سفارش، actor و زمان است.
- پرداخت، رسید و وضعیت سفارش با قیدهای یکتا، state transition کنترل‌شده و Audit Log محافظت می‌شوند.
- `telegram_topics` برای هر `(chat_id, topic_key)` یکتا است؛ هر مسیریابی همراه `message_thread_id` ثبت می‌شود.
- هیچ Secret یا محتوای رسید در log یا خروجی عمومی قرار نمی‌گیرد.

## API و مرزهای دسترسی

- عمومی/ربات: `GET /health`, `POST /telegram/webhook`, `GET /api/public/settings`, `GET /api/public/products`؛ دسترسی رسید فقط از `GET /api/admin/receipts/:id` و با مجوز مالی است.
- احراز هویت: `GET /api/auth/setup-status`, `POST /api/auth/bootstrap` (فقط وقتی هیچ مدیری وجود ندارد و bootstrap secret معتبر است)، `POST /api/auth/login`, `POST /api/auth/password` (نیازمند نشست و CSRF، تأیید گذرواژهٔ فعلی و باطل‌سازی نشست‌های دیگر), `GET /api/auth/session`, `POST /api/auth/logout`.
- داشبورد مدیر: `/api/admin/dashboard`; کاربران و وضعیت حساب؛ محصولات؛ سفارش‌ها؛ پرداخت و رسید؛ کیف پول، تاریخچه و اصلاح Ledger؛ پشتیبانی و انتقال مسئولیت؛ دعوت‌ها؛ تنظیمات؛ راه‌اندازی/وضعیت Topics؛ مدیریت نقش و عضویت ادمین؛ و Audit Log. فهرست‌های اصلی از جستجو/فیلتر و صفحه‌بندی پشتیبانی می‌کنند.
- API نقش‌ها و ادمین‌ها ساخت/ویرایش/حذف نقش غیراصلی، تغییر مجوزها، ساخت/ویرایش/غیرفعال‌سازی ادمین و تخصیص نقش را فراهم می‌کند. نوشتن این بخش فقط برای مالک اصلی است؛ نقش‌های سیستمی و غیرفعال‌سازی مالک محافظت می‌شوند.
- هر endpoint مدیریتی مجوز مشخصی دارد؛ برای نمونه `payments.review`, `products.write`, `support.claim`, `support.transfer`, `roles.manage`, `telegram_topics.manage`, `settings.write`. مجوز از session سمت Backend استخراج می‌شود، نه از ورودی مرورگر؛ مالک اصلی علاوه بر RBAC guard اختصاصی دارد.
- تغییر وضعیت مالی/حساس درخواست idempotency دارد؛ callbackها و Telegram `update_id`های تکراری ثبت و بی‌اثر می‌شوند.
- خطاهای کاربر فارسی و بدون جزئیات داخلی هستند؛ log فنی فقط اطلاعات پاک‌سازی‌شده و شناسهٔ درخواست را دارد.

## جریان‌های مهم

1. **خرید کارت‌به‌کارت:** انتخاب محصول فعال → نام سه‌حرفی با الگوی `[A-Za-z][A-Za-z0-9]{2}` و یکتایی → Snapshot سفارش → دستور پرداخت کارت مقصد → دریافت و ثبت رسید → اعلان در Topic پرداخت‌ها → تأیید/رد مجاز و ثبت Audit → سفارش در حالت «آمادهٔ اتصال به سرویس مستقل»؛ هیچ کانفیگی ساخته نمی‌شود.
2. **خرید کیف پول:** Batch اتمیک برای سفارش، برداشت محافظت‌شده، Ledger و جلوگیری از موجودی منفی؛ اگر شرط موجودی/قیدها برقرار نباشد، کل تراکنش rollback می‌شود. Idempotency مانع کسر دوباره است.
3. **شارژ کیف پول:** درخواست شارژ و رسید تا زمان تأیید منتظر می‌مانند؛ پس از تأیید، یک بار Ledger اعتباری و تغییر موجودی ثبت می‌شود.
4. **گروه Topics:** فرمان امن از مدیرکل در گروه → بررسی پاسخ واقعی `getChat`, `getMe`, `getChatMember` و `is_forum`/`can_manage_topics` → قفل کوتاه‌مدت D1 برای جلوگیری از اجرای هم‌زمان → ساخت و نگاشت پایدار ۹ Topic: سفارش‌ها، پرداخت‌ها، پشتیبانی، کاربران، محصولات، کیف پول، گزارش‌ها، رویدادهای فنی و مدیران/نقش‌ها → ارسال رویدادها با `message_thread_id`. قفل پس از پایان آزاد می‌شود و در صورت توقف ناگهانی منقضی خواهد شد.
5. **پشتیبانی:** ایجاد تیکت → اعلان در Topic پشتیبانی با callbackهای مجاز → Claim با guarded update → پاسخ مرحله‌ای یا انتقال از وب/Topic. مقصد انتقال باید مدیر فعال، دارای مجوز پاسخ‌گویی و عضو مدیریتی همان گروه باشد؛ تغییر تخصیص، تاریخچه و Audit به‌صورت اتمیک ثبت می‌شود.
6. **مدیریت و مالی در Topics:** مدیرانِ مجاز می‌توانند وضعیت کاربر/محصول و سفارش‌های پرداخت‌نشده را مدیریت کنند، پرداخت و شارژ را بررسی یا رد کنند، سوابق پرداخت را ببینند و کیف پول را فقط با گردش تأیید مرحله‌ای و Ledger/Audit اصلاح کنند. Topic گزارش‌ها، جمع‌بندی‌های فروش، سفارش، پرداخت، کیف پول، تراکنش‌ها، عملکرد مدیران و Audit را ارائه می‌کند. منوی خصوصی و Topic بر اساس RBAC فیلتر می‌شوند؛ ساخت/ویرایش نقش و مدیر در Topic مدیران به مالک اصلی محدود است و فرم‌های چندمرحله‌ای نیز مجوز و مالکیت را دوباره بررسی می‌کنند.
7. **راه‌اندازی مدیر:** فقط قبل از ایجاد نخستین مدیر؛ Bootstrap secret موقت از env، محدودیت تلاش، رمز عبور قوی و نقش مدیرکل. ایجاد bootstrap secret/Telegram credentials جزو محیط تولید است و از فایل نمونه یا git تأمین نمی‌شود.

## مراحل اجرا

1. **تحلیل (انجام شد):** مرور سند کامل، فایل‌های موجود، ابزار محلی و محدودیت «فقط محلی»؛ هیچ فایل قبلی تغییر نکرد.
2. **طراحی (انجام شد):** معماری، مدل داده، API، جریان‌ها، RBAC و مرزهای scope در همین سند.
3. **هسته و داده:** ساخت migrations، TypeScript interfaces، Worker router، پاسخ Health، bootstrap/login/session/RBAC، audit و تست migration.
4. **دامنهٔ مالی و کاتالوگ:** محصولات، سفارش snapshot، پرداخت/رسید، wallet Ledger و idempotency؛ تست موارد تکراری و هم‌زمان.
5. **ربات و Topics:** Webhook امن، منوها، جریان‌های خرید/حساب/پشتیبانی، bootstrap گروه، Topics، فرم‌های مکالمه‌ای و تست‌های mock برای Telegram API.
6. **پنل مدیریت:** داشبورد تیره/RTL، مدیریت کاربران و وضعیت، محصولات، سفارش‌ها، پرداخت، کیف پول/Ledger، دعوت‌ها، پشتیبانی، تنظیمات و گزارش‌ها با backend واقعی و CSRF؛ مدیریت نقش‌ها/ادمین‌ها برای مالک، انتقال تیکت از وب و Topic، و جستجو/فیلتر/صفحه‌بندی فهرست‌ها پیاده‌سازی شده‌اند.
7. **امنیت و QA:** `npm run check` شامل TypeScript و آزمون‌های Worker/D1 است؛ `node --check public/app.js` نیز برای بررسی نحوی رابط کاربرد دارد. آزمون‌ها RBAC و فیلتر منو، محافظت مالک، مدیریت نقش/مدیر، انتقال تیکت، عملیات مالی و callbackهای تکراری از Topics، Ledger/idempotency، راه‌اندازی هم‌زمان گروه و Telegram mock را پوشش می‌دهند. این آزمون‌ها محلی‌اند و اتصال زنده به تلگرام یا Cloudflare تولیدی را تأیید نمی‌کنند.
8. **خروجی:** سورس و migrations، تست‌ها، `.dev.vars.example` بدون Secret، راهنمای فارسی محلی/Cloudflare/Telegram، قرارداد Adapter. مرحلهٔ استقرار در این کار عمداً انجام نمی‌شود.

## مواردی که در زمان نصب/راه‌اندازی باید مالک تعیین کند

- واحد پول و قالب نمایش مبلغ؛ تا آن زمان، هسته مبلغ را عدد صحیح نگه می‌دارد و آن را با برچسب محلیِ تنظیم‌پذیر نمایش می‌دهد.
- شماره کارت مقصد و نام صاحب حساب؛ اینها در تنظیمات مدیر وارد می‌شوند و در نمونه‌ها واقعی نیستند.
- Telegram bot token، webhook secret، مدیرکل اولیه و گروه مدیریتی واقعی؛ باید در Cloudflare Secrets تنظیم شوند و گروه باید Supergroup با Topics و مجوز `can_manage_topics` داشته باشد.
- مبلغ/شرایط پاداش Referral؛ تا تعیین صریح، پاداش غیرفعال است و فقط رابطهٔ دعوت ثبت می‌شود.
- AI provider، کلید/مدل و سیاست حریم خصوصی؛ اتصال فعلی خاموش است.

این موارد مانع توسعهٔ محلی نیستند، اما بدون مقادیر و دسترسی واقعی نمی‌توان تولید، دریافت رسید در R2 واقعی، setup واقعی گروه یا صحت End-to-end تلگرام را اعلام کرد.
