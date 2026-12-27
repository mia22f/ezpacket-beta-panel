(() => {
  "use strict";

  const state = { csrf: null, admin: null, permissions: new Set(), section: "overview", cache: {}, currency: "", pages: {}, pageSize: 20 };
  const $ = (selector, root = document) => root.querySelector(selector);
  const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);
  const arrayFrom = (value, ...keys) => {
    if (Array.isArray(value)) return value;
    for (const key of [...keys, "items", "data", "results"]) if (Array.isArray(value?.[key])) return value[key];
    return [];
  };
  const val = (object, ...keys) => {
    for (const key of keys) if (object?.[key] !== undefined && object?.[key] !== null) return object[key];
    return "";
  };
  const can = (permission) => state.permissions.has("*") || state.permissions.has(permission);
  const money = (amount, unit = state.currency) => amount === null || amount === undefined || amount === "" ? "—" : `${Number(amount).toLocaleString("fa-IR")} ${esc(unit)}`.trim();
  const date = (value) => {
    if (!value) return "—";
    const parsed = new Date(value);
    return Number.isNaN(parsed.valueOf()) ? esc(value) : parsed.toLocaleString("fa-IR", { dateStyle: "short", timeStyle: "short" });
  };
  const badge = (value) => {
    const label = String(value || "نامشخص");
    const translations = { active: "فعال", blocked: "مسدود", pending_payment: "در انتظار پرداخت", awaiting_review: "در انتظار بررسی", paid_ready: "آمادهٔ اتصال", pending_review: "در انتظار بررسی", awaiting_receipt: "در انتظار رسید", approved: "تأییدشده", rejected: "ردشده", cancelled: "لغوشده", open: "باز", claimed: "در حال رسیدگی", closed: "بسته", success: "موفق", failed: "ناموفق", adjustment: "اصلاح", credit: "افزایش", debit: "کاهش", active: "فعال", inactive: "غیرفعال" };
    const color = /approved|paid_ready|active|open|success|فعال|تأیید/i.test(label) ? "green" : /rejected|cancelled|closed|failed|blocked|رد|بسته/i.test(label) ? "red" : /pending|awaiting|claimed|در انتظار/i.test(label) ? "yellow" : "blue";
    return `<span class="badge ${color}">${esc(translations[label] || label.replaceAll("_", " "))}</span>`;
  };
  const showError = (message = "درخواست انجام نشد؛ اطلاعات یا سطح دسترسی را بررسی کنید.") => {
    const box = $("#globalError");
    box.textContent = message;
    box.className = "error-box";
    box.style.cssText = "";
    window.setTimeout(() => box.classList.add("hidden"), 7000);
  };
  const showNotice = (message) => {
    const box = $("#globalError");
    box.textContent = message;
    box.className = "error-box success";
    box.style.cssText = "background:#103d2b;border-color:#287e57;color:#a3f2c7";
    window.setTimeout(() => box.classList.add("hidden"), 4000);
  };
  const loading = (element) => { element.innerHTML = '<div class="loading"><strong>در حال دریافت اطلاعات…</strong>لطفاً کمی صبر کنید.</div>'; };
  const empty = (element, title = "داده‌ای برای نمایش وجود ندارد", message = "در حال حاضر رکوردی ثبت نشده است.") => {
    element.innerHTML = `<div class="empty"><strong>${esc(title)}</strong>${esc(message)}</div>`;
  };

  async function request(path, options = {}) {
    const headers = new Headers(options.headers || {});
    headers.set("Accept", "application/json");
    if (options.body) headers.set("Content-Type", "application/json");
    if (options.method && options.method !== "GET" && state.csrf) headers.set("X-CSRF-Token", state.csrf);
    const response = await fetch(path, { credentials: "same-origin", ...options, headers });
    let body = null;
    try { body = await response.json(); } catch { /* binary or empty response */ }
    if (!response.ok) {
      if (response.status === 401) { state.csrf = null; showLogin(); }
      throw new Error(body?.message || body?.error?.message || "درخواست با خطا روبه‌رو شد.");
    }
    return body;
  }

  function showLogin(mode = "login") {
    $("#loginView").classList.remove("hidden");
    $("#appView").classList.add("hidden");
    $("#loginPanel").classList.toggle("hidden", mode !== "login");
    $("#setupPanel").classList.toggle("hidden", mode !== "setup");
    $("#setupUnavailable").classList.toggle("hidden", mode !== "unavailable");
  }
  async function showFirstUseOrLogin() {
    try {
      const status = await request("/api/auth/setup-status");
      if (status.setup_required) showLogin(status.setup_enabled ? "setup" : "unavailable");
      else showLogin("login");
    } catch { showLogin("login"); }
  }
  function showApp() {
    $("#loginView").classList.add("hidden");
    $("#appView").classList.remove("hidden");
    $("#userName").textContent = val(state.admin, "display_name", "login_name") || "مدیر";
    $("#userAvatar").textContent = $("#userName").textContent.slice(0, 1);
    document.querySelectorAll(".nav [data-section]").forEach((button) => {
      const permissions = { overview: "dashboard.read", users: "users.read", products: "products.read", orders: "orders.read", wallets: "wallets.read", referrals: "referrals.read", payments: "payments.read", support: "support.read", settings: "settings.read", audit: "audit.read", management: "roles.manage" };
      button.classList.toggle("hidden", !can(permissions[button.dataset.section]));
    });
    $("#newProductBtn").classList.toggle("hidden", !can("products.write"));
    $("[data-management-nav]")?.classList.toggle("hidden", !can("roles.manage"));
    $("#newRoleBtn")?.classList.toggle("hidden", !state.admin?.is_owner || !can("roles.manage"));
    $("#newAdminBtn")?.classList.toggle("hidden", !state.admin?.is_owner || !can("roles.manage"));
    loadSection(can("dashboard.read") ? "overview" : document.querySelector(".nav [data-section]:not(.hidden)")?.dataset.section || "overview");
  }

  async function session() {
    try {
      const data = await request("/api/auth/session");
      if (!data?.authenticated) { await showFirstUseOrLogin(); return; }
      state.admin = data.admin || {};
      state.permissions = new Set(data.permissions || []);
      state.csrf = data.csrf_token || null;
      showApp();
    } catch { showLogin(); }
  }

  $("#loginForm").addEventListener("submit", async (event) => {
    event.preventDefault();
    const button = $("#loginForm button");
    const error = $("#loginError");
    button.disabled = true;
    error.classList.add("hidden");
    try {
      const form = new FormData(event.currentTarget);
      const data = await request("/api/auth/login", { method: "POST", body: JSON.stringify({ login_name: form.get("login_name"), password: form.get("password") }) });
      state.csrf = data?.csrf_token || null;
      await session();
    } catch (failure) {
      error.textContent = failure.message || "ورود ناموفق بود. اطلاعات واردشده را بررسی کنید.";
      error.classList.remove("hidden");
    } finally { button.disabled = false; }
  });
  $("#setupForm").addEventListener("submit", async (event) => {
    event.preventDefault();
    const setupForm = event.currentTarget;
    const form = new FormData(event.currentTarget);
    const loginName = String(form.get("login_name") || "").trim();
    const displayName = String(form.get("display_name") || "").trim();
    const password = String(form.get("password") || "");
    const telegramUserId = String(form.get("telegram_user_id") || "").trim();
    const error = $("#setupError");
    const button = $("#setupForm button");
    error.classList.add("hidden");
    if (password !== String(form.get("confirm_password") || "")) {
      error.textContent = "تکرار گذرواژهٔ جدید یکسان نیست.";
      error.classList.remove("hidden");
      return;
    }
    button.disabled = true;
    try {
      await request("/api/auth/bootstrap", {
        method: "POST",
        headers: { "X-Bootstrap-Token": String(form.get("bootstrap_token") || "") },
        body: JSON.stringify({ login_name: loginName, display_name: displayName, ...(telegramUserId ? { telegram_user_id: telegramUserId } : {}), password }),
      });
      setupForm.reset();
      $("#loginName").value = loginName;
      $("#loginNotice").textContent = "مدیر ساخته شد و گذرواژه به‌صورت هش‌شده ذخیره شد؛ اکنون وارد شوید.";
      $("#loginNotice").classList.remove("hidden");
      showLogin("login");
    } catch (failure) {
      error.textContent = failure.message || "راه‌اندازی انجام نشد.";
      error.classList.remove("hidden");
    } finally { button.disabled = false; }
  });
  $("#changePasswordBtn").addEventListener("click", () => {
    $("#modalRoot").innerHTML = `<div class="modal-back"><div class="modal"><div class="modal-head"><h3>تغییر گذرواژه</h3><button class="close-x" data-close aria-label="بستن">×</button></div><p class="muted small">گذرواژهٔ فعلی را برای تأیید وارد کنید. گذرواژهٔ جدید باید ۱۲ تا ۲۵۶ نویسه باشد.</p><form id="changePasswordForm"><div class="form-row"><label>گذرواژهٔ فعلی</label><input name="current_password" type="password" autocomplete="current-password" maxlength="256" required></div><div class="form-row"><label>گذرواژهٔ جدید</label><input name="new_password" type="password" autocomplete="new-password" minlength="12" maxlength="256" required></div><div class="form-row"><label>تکرار گذرواژهٔ جدید</label><input name="confirm_password" type="password" autocomplete="new-password" minlength="12" maxlength="256" required></div><button class="primary">ذخیرهٔ گذرواژه</button></form></div></div>`;
    $("#modalRoot [data-close]").onclick = () => { $("#modalRoot").innerHTML = ""; };
    $("#changePasswordForm").onsubmit = async (event) => {
      event.preventDefault();
      const form = new FormData(event.currentTarget);
      const currentPassword = String(form.get("current_password") || "");
      const newPassword = String(form.get("new_password") || "");
      const confirmPassword = String(form.get("confirm_password") || "");
      if (newPassword !== confirmPassword) { showError("تکرار گذرواژهٔ جدید یکسان نیست."); return; }
      try {
        await request("/api/auth/password", { method: "POST", body: JSON.stringify({ current_password: currentPassword, new_password: newPassword, confirm_password: confirmPassword }) });
        $("#modalRoot").innerHTML = "";
        showNotice("گذرواژه تغییر کرد و نشست‌های دیگر از حساب خارج شدند.");
      } catch (failure) { showError(failure.message); }
    };
  });
  $("#logoutBtn").addEventListener("click", async () => {
    try { await request("/api/auth/logout", { method: "POST" }); state.csrf = null; state.admin = null; showLogin(); }
    catch (failure) { showError(failure.message); }
  });
  $("#menuBtn").addEventListener("click", () => $("#sidebar").classList.toggle("open"));
  document.querySelectorAll(".nav [data-section]").forEach((button) => button.addEventListener("click", () => {
    if (!button.classList.contains("hidden")) loadSection(button.dataset.section);
    $("#sidebar").classList.remove("open");
  }));
  document.querySelectorAll("[data-refresh]").forEach((button) => button.addEventListener("click", () => loadSection(button.dataset.refresh, true)));

  function activate(name) {
    state.section = name;
    document.querySelectorAll(".section").forEach((section) => section.classList.toggle("active", section.id === `section-${name}`));
    document.querySelectorAll(".nav [data-section]").forEach((button) => button.classList.toggle("active", button.dataset.section === name));
  }
  async function loadSection(name, force = false) {
    activate(name);
    if (!force && state.cache[name]) return;
    state.cache[name] = true;
    const loaders = { overview: loadOverview, users: loadUsers, products: loadProducts, orders: loadOrders, wallets: loadWallets, referrals: loadReferrals, payments: loadPayments, support: loadSupport, settings: loadSettings, audit: loadAudit, management: loadManagement };
    if (loaders[name]) await loaders[name]();
  }

  async function loadOverview() {
    loading($("#overviewStats"));
    loading($("#overviewOrders"));
    try {
      const data = await request("/api/admin/dashboard");
      const cards = [
        ["کل کاربران", val(data.users, "total")], ["کاربران فعال", val(data.users, "active")],
        ["کل سفارش‌ها", val(data.orders, "total")], ["سفارش‌های در انتظار", val(data.orders, "pending")],
        ["پرداخت تأییدشده", money(val(data.payments, "approved_amount"))], ["پرداخت‌های در انتظار", val(data.payments, "pending")],
        ["موجودی کیف پول‌ها", money(val(data.wallets, "total_balance"))], ["تیکت‌های باز", val(data.support, "open")],
      ];
      $("#overviewStats").innerHTML = cards.map(([label, value]) => `<div class="card stat-card"><div class="stat-label">${esc(label)}</div><div class="stat-value">${value === "" ? "—" : esc(typeof value === "number" ? value.toLocaleString("fa-IR") : value)}</div></div>`).join("");
      const rows = arrayFrom(data, "recent_activity");
      if (!rows.length) empty($("#overviewOrders"), "رویداد تازه‌ای ثبت نشده است");
      else $("#overviewOrders").innerHTML = `<div class="table-wrap"><table class="table"><thead><tr><th>رویداد</th><th>عامل</th><th>نتیجه</th><th>زمان</th></tr></thead><tbody>${rows.map((row) => `<tr><td>${esc(val(row, "event_type"))}</td><td>${esc(val(row, "actor_type"))}</td><td>${badge(val(row, "result"))}</td><td>${date(val(row, "created_at"))}</td></tr>`).join("")}</tbody></table></div>`;
      const now = new Date().toLocaleTimeString("fa-IR");
      $("#syncTime").textContent = now;
      $("#lastUpdated").textContent = `آخرین به‌روزرسانی: ${now}`;
    } catch (failure) { showError(failure.message); empty($("#overviewStats"), "دریافت اطلاعات ناموفق بود"); empty($("#overviewOrders"), "دریافت اطلاعات ناموفق بود"); }
  }

  async function loadProducts() {
    const element = $("#productsBox"); loading(element);
    try {
      const response = await request(listUrl("/api/admin/products", { q: $("#productSearchInput")?.value.trim() || "", status: $("#productStatusFilter")?.value || "" }, "products"));
      const rows = arrayFrom(response, "products");
      if (!rows.length) { empty(element); return; }
      element.innerHTML = `<div class="table-wrap"><table class="table"><thead><tr><th>نام</th><th>حجم</th><th>اعتبار</th><th>قیمت</th><th>وضعیت</th><th>عملیات</th></tr></thead><tbody>${rows.map((product) => `<tr><td>${esc(product.name)}</td><td>${esc(product.volume_gb)} گیگابایت</td><td>${esc(product.validity_days)} روز</td><td>${money(product.price_amount, product.currency_unit)}</td><td>${badge(product.active ? "فعال" : "غیرفعال")}</td><td>${can("products.write") ? `<button class="ghost small" data-edit-product="${esc(product.id)}">ویرایش</button> <button class="ghost small" data-toggle-product="${esc(product.id)}" data-active="${product.active ? "1" : "0"}">${product.active ? "غیرفعال‌سازی" : "فعال‌سازی"}</button>` : "—"}</td></tr>`).join("")}</tbody></table></div>`;
      addPager(element, "products", response);
      element.querySelectorAll("[data-edit-product]").forEach((button) => button.addEventListener("click", () => productModal(button.dataset.editProduct, rows.find((item) => String(item.id) === button.dataset.editProduct))));
      element.querySelectorAll("[data-toggle-product]").forEach((button) => button.addEventListener("click", () => toggleProduct(button.dataset.toggleProduct, button.dataset.active === "1")));
    } catch (failure) { showError(failure.message); empty(element, "دریافت محصولات ناموفق بود"); }
  }
  function productModal(id, product = {}) {
    const editing = Boolean(id);
    $("#modalRoot").innerHTML = `<div class="modal-back"><div class="modal"><div class="modal-head"><h3>${editing ? "ویرایش محصول" : "افزودن محصول"}</h3><button class="close-x" data-close aria-label="بستن">×</button></div><form id="productForm"><div class="form-row"><label>نام محصول</label><input name="name" required maxlength="120" value="${esc(product.name)}"></div><div class="form-row"><label>توضیحات</label><textarea name="description" maxlength="1000">${esc(product.description)}</textarea></div><div class="form-row"><label>حجم (گیگابایت)</label><input name="volume_gb" type="number" min="1" required value="${esc(product.volume_gb)}"></div><div class="form-row"><label>اعتبار (روز)</label><input name="validity_days" type="number" min="1" required value="${esc(product.validity_days)}"></div><div class="form-row"><label>قیمت</label><input name="price_amount" type="number" min="1" required value="${esc(product.price_amount)}"></div><div class="form-row"><label>واحد پول</label><input name="currency_unit" required maxlength="30" value="${esc(product.currency_unit || state.currency)}"></div><button class="primary">ذخیره محصول</button></form></div></div>`;
    $("#modalRoot [data-close]").onclick = () => { $("#modalRoot").innerHTML = ""; };
    $("#productForm").onsubmit = async (event) => {
      event.preventDefault();
      const form = new FormData(event.currentTarget);
      const payload = { name: String(form.get("name")).trim(), description: String(form.get("description")).trim(), volume_gb: Number(form.get("volume_gb")), validity_days: Number(form.get("validity_days")), price_amount: Number(form.get("price_amount")), currency_unit: String(form.get("currency_unit")).trim(), active: product.active !== 0 };
      try {
        await request(editing ? `/api/admin/products/${encodeURIComponent(id)}` : "/api/admin/products", { method: editing ? "PATCH" : "POST", body: JSON.stringify(payload) });
        $("#modalRoot").innerHTML = ""; state.cache.products = false; await loadProducts(); showNotice("محصول ذخیره شد.");
      } catch (failure) { showError(failure.message); }
    };
  }
  $("#newProductBtn").addEventListener("click", () => productModal());
  async function toggleProduct(id, active) {
    if (!window.confirm(active ? "آیا محصول غیرفعال شود؟" : "آیا محصول فعال شود؟")) return;
    try { await request(`/api/admin/products/${encodeURIComponent(id)}/active`, { method: "PATCH", body: JSON.stringify({ active: !active }) }); state.cache.products = false; await loadProducts(); }
    catch (failure) { showError(failure.message); }
  }

  async function loadUsers() {
    const element = $("#usersBox");
    const query = $("#userSearchInput")?.value.trim() || "";
    loading(element);
    try {
      const response = await request(listUrl("/api/admin/users", { q: query, status: $("#userStatusFilter")?.value || "" }, "users"));
      const rows = arrayFrom(response, "users");
      if (!rows.length) { empty(element); return; }
      element.innerHTML = `<div class="table-wrap"><table class="table"><thead><tr><th>کاربر</th><th>شناسه تلگرام</th><th>وضعیت</th><th>سفارش‌ها</th><th>کیف پول</th><th>عضویت</th><th>عملیات</th></tr></thead><tbody>${rows.map((user) => `<tr><td>${esc(user.first_name)}${user.username ? ` (@${esc(user.username)})` : ""}</td><td>${esc(user.telegram_id)}</td><td>${badge(user.status)}</td><td>${esc(user.order_count)}</td><td>${money(user.wallet_balance)}</td><td>${date(user.created_at)}</td><td>${can("users.write") ? `<button class="ghost small" data-user-status="${esc(user.id)}" data-status="${esc(user.status)}">${user.status === "blocked" ? "فعال‌سازی" : "مسدودکردن"}</button>` : "—"}</td></tr>`).join("")}</tbody></table></div>`;
      addPager(element, "users", response);
      element.querySelectorAll("[data-user-status]").forEach((button) => button.addEventListener("click", async () => {
        const next = button.dataset.status === "blocked" ? "active" : "blocked";
        if (!window.confirm(next === "blocked" ? "حساب کاربر مسدود شود؟" : "حساب کاربر فعال شود؟")) return;
        try { await request(`/api/admin/users/${encodeURIComponent(button.dataset.userStatus)}/status`, { method: "PATCH", body: JSON.stringify({ status: next }) }); state.cache.users = false; await loadUsers(); }
        catch (failure) { showError(failure.message); }
      }));
    } catch (failure) { showError(failure.message); empty(element, "دریافت کاربران ناموفق بود"); }
  }
  $("#userSearchForm")?.addEventListener("submit", (event) => { event.preventDefault(); state.pages.users = 1; state.cache.users = false; loadUsers(); });

  async function loadWallets() {
    const element = $("#walletsBox"); loading(element);
    try {
      const response = await request(listUrl("/api/admin/wallets", { q: $("#walletSearchInput")?.value.trim() || "" }, "wallets"));
      const rows = arrayFrom(response, "wallets");
      if (!rows.length) { empty(element); return; }
      element.innerHTML = `<div class="table-wrap"><table class="table"><thead><tr><th>کاربر</th><th>شناسه تلگرام</th><th>موجودی</th><th>به‌روزرسانی</th><th>عملیات</th></tr></thead><tbody>${rows.map((wallet) => `<tr><td>${esc(wallet.first_name)}${wallet.username ? ` (@${esc(wallet.username)})` : ""}</td><td>${esc(wallet.telegram_id)}</td><td>${money(wallet.balance, wallet.currency_unit)}</td><td>${date(wallet.updated_at)}</td><td><button class="ghost small" data-wallet-history="${esc(wallet.user_id)}">تراکنش‌ها</button>${can("wallets.adjust") ? ` <button class="secondary small" data-wallet-adjust="${esc(wallet.user_id)}">اصلاح با دلیل</button>` : ""}</td></tr>`).join("")}</tbody></table></div>`;
      addPager(element, "wallets", response);
      element.querySelectorAll("[data-wallet-history]").forEach((button) => button.addEventListener("click", () => loadWalletTransactions(button.dataset.walletHistory)));
      element.querySelectorAll("[data-wallet-adjust]").forEach((button) => button.addEventListener("click", () => walletAdjustment(button.dataset.walletAdjust)));
    } catch (failure) { showError(failure.message); empty(element, "دریافت کیف پول‌ها ناموفق بود"); }
  }
  async function loadWalletTransactions(userId) {
    const detail = $("#walletDetail"); loading(detail);
    try {
      const key = `walletTransactions:${userId}`; const page = state.pages[key] || 1;
      const response = await request(`/api/admin/wallets/${encodeURIComponent(userId)}/transactions?page=${page}&limit=${state.pageSize}`);
      const rows = arrayFrom(response, "transactions");
      if (!rows.length) { empty(detail, "تراکنشی ثبت نشده است"); return; }
      detail.innerHTML = `<h3>تراکنش‌های کیف پول</h3><div class="table-wrap"><table class="table"><thead><tr><th>نوع</th><th>تغییر</th><th>قبل</th><th>بعد</th><th>دلیل</th><th>زمان</th></tr></thead><tbody>${rows.map((row) => `<tr><td>${esc(row.transaction_type)}</td><td>${money(row.amount_delta)}</td><td>${money(row.balance_before)}</td><td>${money(row.balance_after)}</td><td>${esc(row.reason)}</td><td>${date(row.created_at)}</td></tr>`).join("")}</tbody></table></div>`;
      addPager(detail, key, response, () => loadWalletTransactions(userId));
    } catch (failure) { showError(failure.message); empty(detail, "دریافت تراکنش‌ها ناموفق بود"); }
  }
  function walletAdjustment(userId) {
    $("#modalRoot").innerHTML = `<div class="modal-back"><div class="modal"><div class="modal-head"><h3>تراکنش اصلاحی کیف پول</h3><button class="close-x" data-close aria-label="بستن">×</button></div><p class="notice">موجودی فقط از مسیر Ledger اصلاح می‌شود. دلیل ثبت می‌شود و تراکنش قابل حذف نیست.</p><form id="walletAdjustmentForm"><div class="form-row"><label>عملیات</label><select name="direction"><option value="credit">افزایش موجودی</option><option value="debit">کاهش موجودی</option></select></div><div class="form-row"><label>مبلغ (عدد صحیح)</label><input name="amount" type="number" min="1" required></div><div class="form-row"><label>دلیل (حداقل ۵ نویسه)</label><textarea name="reason" minlength="5" maxlength="500" required></textarea></div><button class="primary">ثبت تراکنش</button></form></div></div>`;
    $("#modalRoot [data-close]").onclick = () => { $("#modalRoot").innerHTML = ""; };
    $("#walletAdjustmentForm").onsubmit = async (event) => {
      event.preventDefault();
      const form = new FormData(event.currentTarget);
      const payload = { direction: String(form.get("direction")), amount: Number(form.get("amount")), reason: String(form.get("reason")).trim(), idempotency_key: crypto.randomUUID().replaceAll("-", "") };
      try { await request(`/api/admin/wallets/${encodeURIComponent(userId)}/adjust`, { method: "POST", body: JSON.stringify(payload) }); $("#modalRoot").innerHTML = ""; state.cache.wallets = false; await loadWallets(); showNotice("تراکنش اصلاحی ثبت شد."); }
      catch (failure) { showError(failure.message); }
    };
  }

  async function loadReferrals() {
    const element = $("#referralsBox"); loading(element);
    try {
      const response = await request(listUrl("/api/admin/referrals", { q: $("#referralSearchInput")?.value.trim() || "" }, "referrals"));
      const rows = arrayFrom(response, "referrals");
      if (!rows.length) { empty(element, "دعوتی ثبت نشده است", "رابطه‌های دعوت نمایش داده می‌شوند؛ پاداش مالی تا تعیین شرایط مالک غیرفعال است."); return; }
      element.innerHTML = `<div class="table-wrap"><table class="table"><thead><tr><th>دعوت‌کننده</th><th>دعوت‌شده</th><th>خرید موفق دعوت‌شده</th><th>زمان ثبت</th></tr></thead><tbody>${rows.map((row) => `<tr><td>${esc(row.inviter_username ? `@${row.inviter_username}` : row.inviter_telegram_id)}</td><td>${esc(row.invitee_username ? `@${row.invitee_username}` : row.invitee_telegram_id)}</td><td>${esc(row.successful_orders)}</td><td>${date(row.created_at)}</td></tr>`).join("")}</tbody></table></div>`;      addPager(element, "referrals", response);
    } catch (failure) { showError(failure.message); empty(element, "دریافت دعوت‌ها ناموفق بود"); }
  }

  async function loadOrders() {
    const element = $("#ordersBox"); loading(element);
    try {
      const response = await request(listUrl("/api/admin/orders", { q: $("#orderSearchInput")?.value.trim() || "", status: $("#orderStatusFilter")?.value || "" }, "orders"));
      const rows = arrayFrom(response, "orders");
      if (!rows.length) { empty(element); return; }
      element.innerHTML = `<div class="table-wrap"><table class="table"><thead><tr><th>شناسه</th><th>کاربر</th><th>محصول</th><th>نام کانفیگ</th><th>حجم / اعتبار</th><th>مبلغ</th><th>وضعیت</th><th>اتصال / تحویل</th><th>تاریخ</th><th>عملیات</th></tr></thead><tbody>${rows.map((order) => `<tr><td>${esc(order.id)}</td><td>${esc(order.first_name || order.username || order.telegram_id)}</td><td>${esc(order.product_name_snapshot)}</td><td>${esc(order.config_name)}</td><td>${esc(order.volume_gb_snapshot)} GB / ${esc(order.validity_days_snapshot)} روز</td><td>${money(order.price_amount_snapshot, order.currency_unit_snapshot)}</td><td>${badge(order.status)}</td><td>${order.config_assigned ? (order.config_delivery_status === "sent" ? "ثبت شده · ارسال موفق" : order.config_delivery_status === "failed" ? "ثبت شده · ارسال ناموفق" : "ثبت شده · در انتظار") : "ثبت نشده"}</td><td>${date(order.created_at)}</td><td>${can("orders.write") && order.status === "paid_ready" ? (order.config_assigned ? `<button class="ghost small" data-order-config="${esc(order.id)}">مشاهده توکن</button>` : `<button class="ghost small" data-assign-config="${esc(order.id)}">ثبت توکن</button>`) : "—"}</td></tr>`).join("")}</tbody></table></div><div id="orderConfigPanel" aria-live="polite"></div>`;
      const panel = element.querySelector("#orderConfigPanel");
      element.querySelectorAll("[data-assign-config]").forEach((button) => button.addEventListener("click", () => {
        panel.innerHTML = `<section class="card" aria-labelledby="configAssignTitle"><h3 id="configAssignTitle">ثبت توکن موجود</h3><p>UUID استانداردی را که در پنل اصلی ساخته‌اید وارد کنید. این کار توکن جدید نمی‌سازد.</p><form id="configAssignForm"><label for="configUuidInput">UUID کانفیگ</label><input id="configUuidInput" name="config_uuid" autocomplete="off" required pattern="[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}" aria-describedby="configAssignStatus"><button class="primary" type="submit">ثبت و ارسال خصوصی</button></form><p id="configAssignStatus" role="status"></p></section>`;
        const form = panel.querySelector("#configAssignForm"); form.addEventListener("submit", async (event) => { event.preventDefault(); const uuid = form.elements.config_uuid.value.trim(); const status = panel.querySelector("#configAssignStatus"); status.textContent = "در حال ثبت…"; try { const result = await request(`/api/admin/orders/${encodeURIComponent(button.dataset.assignConfig)}/config`, { method: "POST", body: JSON.stringify({ config_uuid: uuid }) }); showOrderConfig(panel, result, button.dataset.assignConfig); state.cache.orders = false; } catch (error) { status.textContent = error.message || "ثبت توکن انجام نشد."; } });
        panel.querySelector("#configUuidInput").focus();
      }));
      element.querySelectorAll("[data-order-config]").forEach((button) => button.addEventListener("click", async () => { try { showOrderConfig(panel, await request(`/api/admin/orders/${encodeURIComponent(button.dataset.orderConfig)}/config`), button.dataset.orderConfig); } catch (error) { panel.textContent = error.message || "دریافت وضعیت انجام نشد."; } }));
      function showOrderConfig(target, result, orderId) {
        if (!result) return; const token = esc(result.config_uuid); const urlConfigured = Boolean(result.url_configured); const delivery = result.delivery_status === "sent" ? "ارسال خصوصی به خریدار با موفقیت انجام شد." : result.delivery_status === "failed" ? "ارسال خصوصی ناموفق بود؛ می‌توانید ارسال را دوباره امتحان کنید." : "توکن ثبت شد.";
        target.innerHTML = `<section class="card" aria-live="polite"><h3>توکن ثبت‌شده</h3><p>${delivery}</p><label for="assignedConfigUuid">توکن برای مدیر مجاز</label><input id="assignedConfigUuid" readonly value="${token}"><button class="ghost small" type="button" data-copy-config>کپی توکن</button>${urlConfigured ? `<p>لینک اشتراک: <a href="${esc(result.subscription_url)}" target="_blank" rel="noopener">${esc(result.subscription_url)}</a></p>` : `<p role="alert">EZPACKET_PANEL_BASE_URL تنظیم نشده یا معتبر نیست؛ لینک ساخته نشد. توکن بالا را برای استفادهٔ مدیر کپی کنید.</p>`}${result.delivery_status === "failed" ? `<button class="ghost small" type="button" data-retry-config>تلاش دوباره برای ارسال خصوصی</button>` : ""}<p id="configActionStatus" role="status"></p></section>`;
        target.querySelector("[data-copy-config]").addEventListener("click", async () => { try { await navigator.clipboard.writeText(result.config_uuid); target.querySelector("#configActionStatus").textContent = "توکن کپی شد."; } catch { target.querySelector("#configActionStatus").textContent = "کپی خودکار در دسترس نیست؛ توکن را انتخاب و کپی کنید."; } });
        target.querySelector("[data-retry-config]")?.addEventListener("click", async () => { try { showOrderConfig(target, await request(`/api/admin/orders/${encodeURIComponent(orderId)}/config/retry`, { method: "POST", body: "{}" }), orderId); state.cache.orders = false; } catch (error) { target.querySelector("#configActionStatus").textContent = error.message || "ارسال دوباره انجام نشد."; } });
      }
      element.querySelectorAll("[data-cancel-order]").forEach((button) => button.addEventListener("click", async () => {
        if (!window.confirm("سفارش پرداخت‌نشده لغو شود؟")) return;
        try { await request(`/api/admin/orders/${encodeURIComponent(button.dataset.cancelOrder)}`, { method: "PATCH", body: JSON.stringify({ status: "cancelled" }) }); state.cache.orders = false; await loadOrders(); }
        catch (failure) { showError(failure.message); }
      }));      addPager(element, "orders", response);
    } catch (failure) { showError(failure.message); empty(element, "دریافت سفارش‌ها ناموفق بود"); }
  }

  async function loadPayments() {
    const element = $("#paymentsBox"); loading(element);
    try {
      const response = await request(listUrl("/api/admin/payments", { q: $("#paymentSearchInput")?.value.trim() || "", status: $("#paymentStatusFilter")?.value || "" }, "payments"));
      const rows = arrayFrom(response, "payments");
      if (!rows.length) { empty(element); return; }
      element.innerHTML = `<div class="table-wrap"><table class="table"><thead><tr><th>شناسه</th><th>کاربر</th><th>نوع</th><th>مبلغ</th><th>وضعیت</th><th>رسید / زمان</th><th>عملیات</th></tr></thead><tbody>${rows.map((payment) => `<tr><td>${esc(payment.id)}</td><td>${esc(payment.first_name || payment.username || payment.telegram_id)}</td><td>${esc(payment.payment_type === "wallet_topup" ? "شارژ کیف پول" : payment.config_name || "سفارش")}</td><td>${money(payment.amount, payment.currency_unit)}</td><td>${badge(payment.status)}</td><td>${payment.receipt_id ? `<a href="/api/admin/receipts/${encodeURIComponent(payment.receipt_id)}" target="_blank" rel="noopener">مشاهده رسید</a>` : "بدون رسید"}<br>${date(payment.created_at)}</td><td>${payment.status === "pending_review" && can("payments.review") ? `<button class="secondary small" data-review="${esc(payment.id)}">بررسی</button>` : "—"}</td></tr>`).join("")}</tbody></table></div>`;
      element.querySelectorAll("[data-review]").forEach((button) => button.addEventListener("click", () => reviewPayment(button.dataset.review)));      addPager(element, "payments", response);
    } catch (failure) { showError(failure.message); empty(element, "دریافت پرداخت‌ها ناموفق بود"); }
  }
  function reviewPayment(id) {
    $("#modalRoot").innerHTML = `<div class="modal-back"><div class="modal"><div class="modal-head"><h3>بررسی پرداخت</h3><button class="close-x" data-close aria-label="بستن">×</button></div><form id="reviewForm"><div class="form-row"><label>تصمیم</label><select name="decision"><option value="approve">تأیید</option><option value="reject">رد</option></select></div><div class="form-row"><label>دلیل (برای رد الزامی است)</label><textarea name="reason" maxlength="500"></textarea></div><button class="primary">ثبت تصمیم</button></form></div></div>`;
    $("#modalRoot [data-close]").onclick = () => { $("#modalRoot").innerHTML = ""; };
    $("#reviewForm").onsubmit = async (event) => {
      event.preventDefault();
      const form = new FormData(event.currentTarget);
      const decision = String(form.get("decision"));
      const reason = String(form.get("reason")).trim();
      if (decision === "reject" && reason.length < 3) { showError("برای رد پرداخت دست‌کم سه نویسه دلیل بنویسید."); return; }
      if (!window.confirm(decision === "approve" ? "پرداخت تأیید شود؟" : "پرداخت رد شود؟")) return;
      try { await request(`/api/admin/payments/${encodeURIComponent(id)}/review`, { method: "POST", body: JSON.stringify({ decision, reason }) }); $("#modalRoot").innerHTML = ""; state.cache.payments = false; await loadPayments(); showNotice("تصمیم پرداخت ثبت شد."); }
      catch (failure) { showError(failure.message); }
    };
  }

  async function loadSupport() {
    const element = $("#ticketsBox"); loading(element);
    $("#ticketDetail").innerHTML = '<div class="empty"><strong>تیکتی انتخاب نشده است</strong>برای مشاهدهٔ جزئیات، یک تیکت را انتخاب کنید.</div>';
    try {
      const response = await request(listUrl("/api/admin/support/tickets", { q: $("#supportSearchInput")?.value.trim() || "", status: $("#supportStatusFilter")?.value || "" }, "support"));
      const rows = arrayFrom(response, "tickets");
      if (!rows.length) { empty(element); return; }
      element.innerHTML = rows.map((ticket) => `<button class="ghost" style="display:block;width:100%;text-align:right;margin-bottom:8px" data-ticket="${esc(ticket.id)}"><b>${esc(ticket.subject)}</b><br><span class="muted small">${esc(ticket.public_code)} · ${esc(ticket.status)} · ${date(ticket.updated_at)}</span></button>`).join("");
      addPager(element, "support", response);
      element.querySelectorAll("[data-ticket]").forEach((button) => button.addEventListener("click", () => loadTicket(button.dataset.ticket)));
    } catch (failure) { showError(failure.message); empty(element, "دریافت تیکت‌ها ناموفق بود"); }
  }
  async function loadTicket(id) {
    const element = $("#ticketDetail"); loading(element);
    try {
      const result = await request(`/api/admin/support/tickets/${encodeURIComponent(id)}`);
      const ticket = result.ticket || {};
      const messages = arrayFrom(result, "messages");
      const messageHtml = messages.map((message) => `<div class="card" style="margin:8px 0"><div class="muted small">${esc(message.sender_type)} · ${date(message.created_at)}</div><div style="white-space:pre-wrap;margin-top:7px">${esc(message.body)}</div></div>`).join("") || '<p class="muted">پیامی ثبت نشده است.</p>';
      const actions = [];
      if (ticket.status === "open" && can("support.claim")) actions.push('<button class="secondary" data-claim>دریافت مسئولیت</button>');
      if (ticket.status === "claimed" && can("support.close")) actions.push('<button class="danger-btn" data-close-ticket>بستن تیکت</button>');
      if (ticket.status === "closed" && can("support.close")) actions.push('<button class="secondary" data-reopen-ticket>بازگشایی</button>');
      if (can("support.transfer")) actions.push('<button class="ghost" data-transfer-ticket>انتقال مسئولیت</button>');
      const canReply = ticket.status === "claimed" && can("support.reply");
      element.innerHTML = `<h3>${esc(ticket.subject || "تیکت")}</h3><div class="detail"><div class="kv"><span>کد</span><span>${esc(ticket.public_code)}</span></div><div class="kv"><span>وضعیت</span>${badge(ticket.status)}</div><div class="kv"><span>کاربر</span><span>${esc(ticket.first_name || "")}${ticket.username ? ` (@${esc(ticket.username)})` : ""} · ${esc(ticket.telegram_id)}</span></div><div class="kv"><span>مسئول</span><span>${esc(ticket.assigned_admin || "بدون مسئول")}</span></div></div><h4>گفتگو</h4>${messageHtml}<div class="actions">${actions.join("")}</div>${canReply ? '<form id="replyForm"><div class="form-row"><label>پاسخ</label><textarea name="message" maxlength="2500" required></textarea></div><button class="primary">ارسال پاسخ</button></form>' : ""}`;
      const refresh = async () => { state.cache.support = false; await loadSupport(); await loadTicket(id); };
      $("[data-claim]", element)?.addEventListener("click", async () => { try { await request(`/api/admin/support/tickets/${encodeURIComponent(id)}/claim`, { method: "POST" }); await refresh(); } catch (failure) { showError(failure.message); } });
      $("[data-close-ticket]", element)?.addEventListener("click", async () => { if (!window.confirm("تیکت بسته شود؟")) return; try { await request(`/api/admin/support/tickets/${encodeURIComponent(id)}/close`, { method: "POST" }); await refresh(); } catch (failure) { showError(failure.message); } });
      $("[data-transfer-ticket]", element)?.addEventListener("click", () => transferTicket(id));
      $("[data-reopen-ticket]", element)?.addEventListener("click", async () => { try { await request(`/api/admin/support/tickets/${encodeURIComponent(id)}/reopen`, { method: "POST" }); await refresh(); } catch (failure) { showError(failure.message); } });
      $("#replyForm", element)?.addEventListener("submit", async (event) => { event.preventDefault(); const message = String(new FormData(event.currentTarget).get("message")).trim(); try { await request(`/api/admin/support/tickets/${encodeURIComponent(id)}/reply`, { method: "POST", body: JSON.stringify({ message }) }); await refresh(); } catch (failure) { showError(failure.message); } });
    } catch (failure) { showError(failure.message); empty(element, "دریافت جزئیات تیکت ناموفق بود"); }
  }

  async function loadSettings() {
    const element = $("#settingsBox"); loading(element);
    try {
      const response = await request("/api/admin/settings");
      const settings = response.settings || {};
      state.currency = settings.currency_unit || "";
      element.innerHTML = `<form id="settingsForm"><div class="form-row"><label>نام سامانه</label><input name="system_name" maxlength="80" value="${esc(settings.system_name)}"></div><div class="form-row"><label>واحد پول</label><input name="currency_unit" maxlength="30" value="${esc(settings.currency_unit)}"></div><div class="form-row"><label>نام صاحب کارت</label><input name="card_holder_name" maxlength="120" value="${esc(settings.card_holder_name)}"></div><div class="form-row"><label>شماره کارت</label><input name="card_number" inputmode="numeric" maxlength="23" value="${esc(settings.card_number)}"></div><div class="form-row"><label>سقف استفادهٔ آزمایشی</label><input name="trial_limit" type="number" min="1" value="${esc(settings.trial_limit)}"></div><div class="form-row"><label>حجم آزمایشی (GB)</label><input name="trial_volume_gb" type="number" min="1" value="${esc(settings.trial_volume_gb)}"></div><div class="form-row"><label>اعتبار آزمایشی (روز)</label><input name="trial_validity_days" type="number" min="1" value="${esc(settings.trial_validity_days)}"></div><div class="form-row"><label>رنگ دکمه‌های تلگرام</label><select name="button_color"><option value="default">پیش‌فرض</option><option value="red">قرمز</option><option value="blue">آبی</option><option value="green">سبز</option></select></div><div class="form-row"><label><input name="sales_enabled" type="checkbox" ${settings.sales_enabled ? "checked" : ""}> فروش فعال</label><label><input name="test_configs_enabled" type="checkbox" ${settings.test_configs_enabled ? "checked" : ""}> کانفیگ آزمایشی فعال</label><label><input name="support_enabled" type="checkbox" ${settings.support_enabled ? "checked" : ""}> پشتیبانی فعال</label></div><div class="form-row"><label>پیام آغاز</label><textarea name="start_message" maxlength="1000">${esc(settings.start_message)}</textarea></div><div class="form-row"><label>پیام راهنما</label><textarea name="help_message" maxlength="2000">${esc(settings.help_message)}</textarea></div><button class="primary" ${can("settings.write") ? "" : "disabled"}>ذخیره تنظیمات</button></form>`;
      $("#settingsForm [name=button_color]").value = settings.button_color || "default";
      $("#settingsForm").addEventListener("submit", async (event) => {
        event.preventDefault();
        const form = event.currentTarget;
        const payload = {};
        for (const name of ["system_name", "currency_unit", "card_holder_name", "card_number", "start_message", "help_message"]) payload[name] = String(new FormData(form).get(name) || "").trim();
        for (const name of ["trial_limit", "trial_volume_gb", "trial_validity_days"]) payload[name] = Number(new FormData(form).get(name));
        for (const name of ["sales_enabled", "test_configs_enabled", "support_enabled"]) payload[name] = form.elements[name].checked;
        payload.button_color = form.elements.button_color.value;
        try { await request("/api/admin/settings", { method: "PATCH", body: JSON.stringify(payload) }); state.currency = payload.currency_unit; showNotice("تنظیمات ذخیره شد."); }
        catch (failure) { showError(failure.message); }
      });
      const telegram = $("#telegramForm");
      telegram.classList.toggle("hidden", !(can("*") || can("technical.write")));
      const status = await request("/api/admin/telegram-group/status").catch(() => null);
      let statusBox = $("#telegramStatus");
      if (!statusBox) { statusBox = document.createElement("div"); statusBox.id = "telegramStatus"; statusBox.className = "notice"; telegram.before(statusBox); }
      if (!status) statusBox.textContent = "وضعیت گروه تلگرام برای این حساب قابل مشاهده نیست.";
      else {
        const chat = status.chat;
        statusBox.innerHTML = chat ? `<strong>${status.ready ? "گروه آماده است" : "راه‌اندازی ناقص است"}</strong><br>${esc(chat.chat_title)} · ${status.topics.length} موضوع ثبت‌شده${status.topics.map((topic) => `<div class="kv"><span>${esc(topic.title_fa)}</span>${badge(topic.is_active ? "فعال" : "غیرفعال")}</div>`).join("")}` : "گروه مدیران هنوز ثبت نشده است.";
      }
    } catch (failure) { showError(failure.message); empty(element, "دریافت تنظیمات ناموفق بود"); }
  }
  $("#colorChoice").addEventListener("change", (event) => { const colors = { default: "#4b8dff", red: "#ef3340", blue: "#4b8dff", green: "#39d98a" }; $("#colorPreview").style.background = colors[event.target.value] || colors.default; });
  $("#telegramForm").addEventListener("submit", async (event) => {
    event.preventDefault();
    const chatId = $("#chatId").value.trim();
    if (!/^-?\d{5,24}$/.test(chatId)) { showError("شناسهٔ گروه باید ۵ تا ۲۴ رقم باشد."); return; }
    const button = $("#telegramForm button"); button.disabled = true;
    try { await request("/api/admin/telegram-group/setup", { method: "POST", body: JSON.stringify({ chat_id: chatId }) }); showNotice("گروه و Topicهای مدیریتی راه‌اندازی شدند."); await loadSettings(); }
    catch (failure) { showError(failure.message); }
    finally { button.disabled = false; }
  });

  async function loadAudit() {
    const logBox = $("#auditBox"), dataBox = $("#usersRolesBox");
    loading(logBox); loading(dataBox);
    try {
      const response = await request(listUrl("/api/admin/audit-logs", { q: $("#auditSearchInput")?.value.trim() || "" }, "audit"));
      const logs = arrayFrom(response, "logs");
      if (!logs.length) empty(logBox);
      else logBox.innerHTML = `<div class="table-wrap"><table class="table"><thead><tr><th>رویداد</th><th>عامل</th><th>مقصد</th><th>نتیجه</th><th>زمان</th></tr></thead><tbody>${logs.map((row) => `<tr><td>${esc(row.event_type)}</td><td>${esc(row.admin_name || row.actor_type)}</td><td>${esc(row.target_type)} · ${esc(row.target_id)}</td><td>${badge(row.result)}</td><td>${date(row.created_at)}</td></tr>`).join("")}</tbody></table></div>`;
      addPager(logBox, "audit", response);
    } catch (failure) { empty(logBox, "دریافت گزارش ناموفق بود", failure.message); }
    const chunks = [];
    try {
      const users = arrayFrom(await request("/api/admin/users"), "users");
      chunks.push(`<h4>کاربران (${users.length})</h4>${users.length ? users.map((user) => `<div class="kv"><span>${esc(user.first_name)}${user.username ? ` (@${esc(user.username)})` : ""} · ${esc(user.telegram_id)}</span><span>${badge(user.status)} ${esc(user.order_count)} سفارش · ${money(user.wallet_balance)}</span></div>`).join("") : '<div class="empty">کاربری ثبت نشده است.</div>'}`);
    } catch (failure) { chunks.push(`<div class="notice">فهرست کاربران: ${esc(failure.message)}</div>`); }
    try {
      const response = await request("/api/admin/roles");
      const roles = arrayFrom(response, "roles"), admins = arrayFrom(response, "admins");
      chunks.push(`<h4>نقش‌ها</h4>${roles.length ? roles.map((role) => `<div class="kv"><span>${esc(role.title_fa)} (${esc(role.name)})</span><span>${esc(role.permission_count)} مجوز</span></div>`).join("") : '<div class="empty">نقشی ثبت نشده است.</div>'}<h4>مدیران</h4>${admins.length ? admins.map((admin) => `<div class="kv"><span>${esc(admin.display_name)}${admin.is_owner ? " · مدیرکل" : ""}</span><span>${esc(admin.roles || "بدون نقش")}</span></div>`).join("") : '<div class="empty">مدیری ثبت نشده است.</div>'}`);
    } catch (failure) { chunks.push(`<div class="notice">نمایش نقش‌ها نیازمند مجوز مدیریت نقش‌ها است: ${esc(failure.message)}</div>`); }
    dataBox.innerHTML = chunks.join("");
  }


  function listUrl(path, filters = {}, key = path) {
    const page = state.pages[key] || 1; const params = new URLSearchParams({ page: String(page), limit: String(state.pageSize) });
    Object.entries(filters).forEach(([name, value]) => { if (value !== undefined && value !== null && String(value).trim()) params.set(name, String(value).trim()); });
    return `${path}?${params.toString()}`;
  }
  function addPager(element, key, response = null, reload = null) {
    const total = response?.total ?? null; const page = state.pages[key] || 1;
    const hasNext = total !== null ? page * state.pageSize < Number(total) : element.querySelectorAll("tbody tr").length >= state.pageSize;
    const nav = document.createElement("div"); nav.className = "actions"; nav.style.marginTop = "14px";
    nav.innerHTML = `<button class="ghost small" data-page-prev ${page <= 1 ? "disabled" : ""}>صفحه قبل</button><span class="muted small" style="padding:9px">صفحه ${page.toLocaleString("fa-IR")}</span><button class="ghost small" data-page-next ${hasNext ? "" : "disabled"}>صفحه بعد</button>`;
    element.appendChild(nav);
    nav.querySelector("[data-page-prev]").onclick = () => { if (page > 1) { state.pages[key] = page - 1; state.cache[key] = false; (reload || (() => loadSection(key, true)))(); } };
    nav.querySelector("[data-page-next]").onclick = () => { if (hasNext) { state.pages[key] = page + 1; state.cache[key] = false; (reload || (() => loadSection(key, true)))(); } };
  }
  function bindFilter(id, key, reload = null) { const run = () => { state.pages[key] = 1; state.cache[key] = false; (reload || (() => loadSection(key, true)))(); }; $(id)?.addEventListener("change", run); $(id)?.addEventListener("keydown", (event) => { if (event.key === "Enter") { event.preventDefault(); run(); } }); }
  function roleModal(role, permissions) {
    const editing = Boolean(role?.id); const selected = new Set(role?.permissions || []);
    $("#modalRoot").innerHTML = `<div class="modal-back"><div class="modal"><div class="modal-head"><h3>${editing ? "ویرایش نقش" : "نقش جدید"}</h3><button class="close-x" data-close aria-label="بستن">×</button></div><form id="roleForm"><div class="form-row"><label>نام فنی</label><input name="name" required maxlength="80" value="${esc(role?.name)}" ${role?.is_system ? "readonly" : ""}></div><div class="form-row"><label>عنوان فارسی</label><input name="title_fa" required maxlength="120" value="${esc(role?.title_fa)}"></div><div class="form-row"><label>توضیحات</label><textarea name="description_fa" maxlength="500">${esc(role?.description_fa)}</textarea></div><fieldset><legend>مجوزها</legend>${permissions.map(p => `<label style="display:block;margin:7px 0"><input type="checkbox" name="permissions" value="${esc(p.name)}" ${selected.has(p.name) ? "checked" : ""}> ${esc(p.description_fa || p.name)}</label>`).join("")}</fieldset><button class="primary">ذخیره نقش</button></form></div></div>`;
    $("#modalRoot [data-close]").onclick = () => $("#modalRoot").innerHTML = "";
    $("#roleForm").onsubmit = async e => { e.preventDefault(); const f = new FormData(e.currentTarget); const payload = { name: String(f.get("name")).trim(), title_fa: String(f.get("title_fa")).trim(), description_fa: String(f.get("description_fa")).trim(), permissions: f.getAll("permissions") }; try { await request(editing ? `/api/admin/roles/${encodeURIComponent(role.id)}` : "/api/admin/roles", { method: editing ? "PATCH" : "POST", body: JSON.stringify(payload) }); $("#modalRoot").innerHTML = ""; state.cache.management = false; loadManagement(); showNotice("نقش ذخیره شد."); } catch (failure) { showError(failure.message); } };
  }
  function adminModal(admin, roles) {
    const editing = Boolean(admin?.id); const selected = new Set((admin?.role_ids || []).map(String));
    $("#modalRoot").innerHTML = `<div class="modal-back"><div class="modal"><div class="modal-head"><h3>${editing ? "ویرایش عضویت مدیر" : "مدیر جدید"}</h3><button class="close-x" data-close aria-label="بستن">×</button></div><form id="adminForm">${editing ? `<div class="form-row"><label>نام نمایشی</label><input name="display_name" required maxlength="100" value="${esc(admin.display_name)}"></div><div class="form-row"><label>شناسه عددی تلگرام (اختیاری)</label><input name="telegram_user_id" inputmode="numeric" value="${esc(admin.telegram_user_id)}"></div><div class="form-row"><label>گذرواژهٔ جدید (اختیاری، حداقل ۱۲ نویسه)</label><input name="password" type="password" minlength="12" autocomplete="new-password"></div>` : '<div class="form-row"><label>نام کاربری ورود</label><input name="login_name" required maxlength="64"></div><div class="form-row"><label>نام نمایشی</label><input name="display_name" required maxlength="100"></div><div class="form-row"><label>رمز عبور</label><input name="password" type="password" required minlength="12" maxlength="256" autocomplete="new-password"></div><div class="form-row"><label>شناسه عددی تلگرام (اختیاری)</label><input name="telegram_user_id" inputmode="numeric"></div>'}<fieldset><legend>نقش‌ها</legend>${roles.filter(r => r.name !== "super_admin").map(r => `<label style="display:block;margin:7px 0"><input type="checkbox" name="role_ids" value="${esc(r.id)}" ${selected.has(String(r.id)) ? "checked" : ""}> ${esc(r.title_fa || r.name)}</label>`).join("")}</fieldset>${editing && !admin.is_owner ? '<label class="form-row"><span>وضعیت</span><select name="active"><option value="true" '+(admin.active !== false ? 'selected' : '')+'>فعال</option><option value="false" '+(admin.active === false ? 'selected' : '')+'>غیرفعال</option></select></label>' : ""}<button class="primary" ${admin?.is_owner ? "disabled" : ""}>ذخیره</button></form></div></div>`;
    $("#modalRoot [data-close]").onclick = () => $("#modalRoot").innerHTML = "";
    $("#adminForm").onsubmit = async e => { e.preventDefault(); if (admin?.is_owner) return; const f = new FormData(e.currentTarget); const role_ids = f.getAll("role_ids"); try { const payload = { role_ids }; if (editing) { payload.display_name = String(f.get("display_name")).trim(); payload.telegram_user_id = String(f.get("telegram_user_id") || "").trim(); payload.active = f.get("active") === "true"; const password = String(f.get("password") || ""); if (password) payload.password = password; await request(`/api/admin/admins/${encodeURIComponent(admin.id)}`, { method: "PATCH", body: JSON.stringify(payload) }); } else { payload.login_name = String(f.get("login_name")).trim(); payload.display_name = String(f.get("display_name")).trim(); payload.password = String(f.get("password")); const tg = String(f.get("telegram_user_id") || "").trim(); if (tg) payload.telegram_user_id = tg; await request("/api/admin/admins", { method: "POST", body: JSON.stringify(payload) }); } $("#modalRoot").innerHTML = ""; state.cache.management = false; loadManagement(); showNotice("مدیر ذخیره شد."); } catch (failure) { showError(failure.message); } };
  }
  async function loadManagement() { const rolesBox = $("#rolesBox"), adminsBox = $("#adminsBox"); loading(rolesBox); loading(adminsBox); try { const data = await request("/api/admin/roles"); const roles = data.roles || [], admins = data.admins || [], permissions = data.permissions || []; rolesBox.innerHTML = roles.length ? `<div class="table-wrap"><table class="table"><thead><tr><th>نقش</th><th>مجوزها</th><th>عملیات</th></tr></thead><tbody>${roles.map(r => `<tr><td>${esc(r.title_fa || r.name)}${r.is_system ? ' <span class="badge blue">سیستمی</span>' : ''}</td><td>${esc((r.permissions || []).length)}</td><td>${state.admin?.is_owner && can("roles.manage") && !r.is_system ? `<button class="ghost small" data-role-edit="${esc(r.id)}">ویرایش</button> <button class="danger-btn small" data-role-delete="${esc(r.id)}">حذف</button>` : (r.is_system ? "محافظت‌شده" : "—")}</td></tr>`).join("")}</tbody></table></div>` : '<div class="empty">نقشی ثبت نشده است.</div>'; adminsBox.innerHTML = admins.length ? `<div class="table-wrap"><table class="table"><thead><tr><th>مدیر</th><th>نقش‌ها</th><th>وضعیت</th><th>عملیات</th></tr></thead><tbody>${admins.map(a => `<tr><td>${esc(a.display_name || a.login_name)}${a.is_owner ? ' <span class="badge yellow">مالک</span>' : ''}</td><td>${esc(a.roles || (a.role_names || []).join("، ") || "بدون نقش")}</td><td>${badge(a.active === false ? "inactive" : "active")}</td><td>${a.is_owner ? "محافظت‌شده" : state.admin?.is_owner ? `<button class="ghost small" data-admin-edit="${esc(a.id)}">ویرایش</button>` : "فقط مشاهده"}</td></tr>`).join("")}</tbody></table></div>` : '<div class="empty">مدیری ثبت نشده است.</div>'; rolesBox.querySelectorAll("[data-role-edit]").forEach(b => b.onclick = () => roleModal(roles.find(r => String(r.id) === b.dataset.roleEdit), permissions)); rolesBox.querySelectorAll("[data-role-delete]").forEach(b => b.onclick = async () => { if (!window.confirm("نقش سفارشی حذف شود؟")) return; try { await request(`/api/admin/roles/${encodeURIComponent(b.dataset.roleDelete)}`, { method: "DELETE" }); state.cache.management = false; await loadManagement(); showNotice("نقش حذف شد."); } catch (failure) { showError(failure.message); } }); adminsBox.querySelectorAll("[data-admin-edit]").forEach(b => b.onclick = () => adminModal(admins.find(a => String(a.id) === b.dataset.adminEdit), roles)); $("#newRoleBtn").onclick = () => { if (state.admin?.is_owner) roleModal(null, permissions); }; $("#newAdminBtn").onclick = () => { if (state.admin?.is_owner) adminModal(null, roles); }; } catch (failure) { showError(failure.message); empty(rolesBox, "دریافت نقش‌ها ناموفق بود"); empty(adminsBox, "دریافت مدیران ناموفق بود"); } }
  async function transferTicket(id) { const box = $("#modalRoot"); try { const data = await request("/api/admin/support/assignees"); const admins = data.admins || []; box.innerHTML = `<div class="modal-back"><div class="modal"><div class="modal-head"><h3>انتقال مسئولیت تیکت</h3><button class="close-x" data-close aria-label="بستن">×</button></div><form id="transferForm"><div class="form-row"><label>مدیر مقصد</label><select name="target_admin_id" required>${admins.map(a => `<option value="${esc(a.id)}">${esc(a.display_name)}</option>`).join("")}</select></div><div class="form-row"><label>یادداشت</label><textarea name="note" maxlength="500"></textarea></div><button class="primary">ثبت انتقال</button></form></div></div>`; $("[data-close]", box).onclick = () => box.innerHTML = ""; $("#transferForm", box).onsubmit = async e => { e.preventDefault(); const f = new FormData(e.currentTarget); try { await request(`/api/admin/support/tickets/${encodeURIComponent(id)}/transfer`, { method: "POST", body: JSON.stringify({ target_admin_id: f.get("target_admin_id"), note: String(f.get("note") || "").trim() }) }); box.innerHTML = ""; state.cache.support = false; await loadSupport(); await loadTicket(id); showNotice("مسئولیت تیکت منتقل شد."); } catch (failure) { showError(failure.message); } }; } catch (failure) { showError(failure.message); } }
  ["#productSearchInput","#productStatusFilter","#userStatusFilter","#orderSearchInput","#orderStatusFilter","#paymentSearchInput","#paymentStatusFilter","#walletSearchInput","#referralSearchInput","#supportSearchInput","#supportStatusFilter","#auditSearchInput"].forEach((id) => bindFilter(id, ({"#productSearchInput":"products","#productStatusFilter":"products","#userStatusFilter":"users","#orderSearchInput":"orders","#orderStatusFilter":"orders","#paymentSearchInput":"payments","#paymentStatusFilter":"payments","#walletSearchInput":"wallets","#referralSearchInput":"referrals","#supportSearchInput":"support","#supportStatusFilter":"support","#auditSearchInput":"audit"})[id]));

  session();
})();
