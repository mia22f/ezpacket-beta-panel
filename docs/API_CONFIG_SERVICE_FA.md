# قرارداد آیندهٔ سرویس مستقل کانفیگ

این سند قرارداد توسعهٔ آینده است؛ **هیچ endpoint، اتصال شبکه یا منطق واقعی ساخت کانفیگ در EZpacket_beta فعال نیست**. کد TypeScript متناظر فقط نوع‌ها و interface را تعریف می‌کند.

## مرز مسئولیت

- Worker سفارش را در D1 با Snapshot محصول و شناسهٔ یکتای درخواست ثبت می‌کند.
- Adapter در آینده می‌تواند پس از وضعیت مجاز سفارش، درخواست ساخت/تعویض/استعلام را به سرویس مستقل بفرستد.
- سرویس کانفیگ منبع حقیقت سفارش، پرداخت، کیف پول یا Ledger نیست و نباید آن‌ها را تغییر دهد.
- عدم دسترسی Adapter نباید سفارش یا اطلاعات مالی را حذف کند. درخواست قابل Retry است و با `idempotency_key` تکراری، منبع نباید دوباره ساخته شود.
- Secret سرویس آینده از Cloudflare Secret/env امن خوانده می‌شود؛ در دیتابیس، log یا متن گروه تلگرام ذخیره نمی‌شود.

## عملیات پیشنهادی

### ایجاد

`POST /v1/configs`

درخواست نمونهٔ قراردادی:

```json
{
  "request_id": "uuid",
  "idempotency_key": "order-id-or-stable-key",
  "order_id": "order_id_from_ezpacket",
  "user_ref": "opaque-user-reference",
  "config_name": "Ab1",
  "volume_gb": 20,
  "validity_days": 30,
  "mode": "purchase"
}
```

پاسخ موفق باید حداقل این موارد را برگرداند: `request_id`, `provider_request_id`, `config_id`, `status`, `config_name`, `volume_gb`, `validity_days`, `subscription_url` (اگر برای نمایش به کاربر مجاز باشد), `created_at`, `expires_at`. پاسخ باید سمت Worker اعتبارسنجی شود. پاسخ تکراریِ همان idempotency key باید همان `config_id` را بازگرداند.

### استعلام، تعویض و مصرف

- `GET /v1/configs/{config_id}` — وضعیت، نام، حجم/مدت و زمان انقضا.
- `POST /v1/configs/{config_id}/replace` — درخواست تعویض با `request_id`, `idempotency_key`, و `reason`; باید سابقهٔ وضعیت قبلی حفظ شود.
- `GET /v1/configs/{config_id}/usage` — snapshot مصرف و زمان ثبت آن.

این مسیرها **پیشنهادی‌اند و API واقعیِ سرویس آینده محسوب نمی‌شوند**. مالک قبل از پیاده‌سازی باید قرارداد، احراز هویت، امضای درخواست، محدودیت داده، retry/backoff، timeout، پاک‌سازی URL اشتراک و سیاست دسترس‌پذیری را با صاحب سرویس تأیید کند.

## وضعیت و خطا

وضعیت‌های پیشنهادی: `queued`, `provisioning`, `active`, `failed`, `expired`, `revoked`, `replace_pending`. هر پاسخ خطا شامل `code`, پیام عمومی امن، و شناسهٔ درخواست باشد؛ Token، credential یا پاسخ خام محرمانه در log ثبت نشود. Retry فقط برای خطاهای گذرا انجام شود؛ خطاهای اعتبارسنجی یا سفارش نامعتبر نباید خودکار retry شوند.

## ملاحظات سازگاری و امنیت

- مقدارهای درخواست باید با سفارش D1 تطبیق داده شوند؛ به ورودی Frontend اعتماد نشود.
- `order_id` و `request_id` باید قابل ردیابی باشند، اما شناسهٔ داخلی حساب یا اطلاعات شخصی غیرضروری ارسال نشود.
- `subscription_url` یک دادهٔ حساس دسترسی است؛ نمایش آن به کاربر مجاز باید از Bot خصوصی باشد و در Topic عمومی یا Audit متن کامل آن چاپ نشود.
- نتیجهٔ Adapter باید پیش از ذخیره‌سازی اعتبارسنجی شود و با state transition مجاز در D1 ثبت گردد.
- خطای Adapter نباید سفارش پرداخت‌شده را به وضعیت مالی دیگری تبدیل کند.

نوع‌های پایهٔ این قرارداد در `src/adapters/config-service.ts` قرار دارد؛ هیچ پیاده‌سازی network adapter در این نسخه وجود ندارد.
