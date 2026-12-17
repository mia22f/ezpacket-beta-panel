(() => {
  "use strict";
  const escapeHtml = (value) => String(value ?? "").replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);
  const formatNumber = (value) => Number(value ?? 0).toLocaleString("fa-IR");
  const message = document.getElementById("catalogMessage");
  const productList = document.getElementById("productList");
  const salesStatus = document.getElementById("salesStatus");

  async function getJson(path) {
    const response = await fetch(path, { headers: { Accept: "application/json" }, cache: "no-store", credentials: "same-origin" });
    let body;
    try { body = await response.json(); } catch { body = null; }
    if (!response.ok) throw new Error(body?.message || "دریافت اطلاعات انجام نشد.");
    return body;
  }

  async function loadCatalog() {
    try {
      const [settingsResult, productResult] = await Promise.all([
        getJson("/api/public/settings"),
        getJson("/api/public/products"),
      ]);
      const settings = settingsResult?.settings ?? {};
      const products = Array.isArray(productResult?.products) ? productResult.products : [];
      const systemName = typeof settings.system_name === "string" && settings.system_name.trim() ? settings.system_name : "EZpacket";
      document.getElementById("systemName").textContent = systemName;
      document.title = `${systemName} | کاتالوگ عمومی`;
      const salesEnabled = productResult?.sales_enabled === true;
      salesStatus.textContent = salesEnabled ? "فروش فعال" : "فروش غیرفعال";
      salesStatus.style.color = salesEnabled ? "#7cf0b2" : "#ff9aa2";
      if (!salesEnabled) message.textContent = "فروش در حال حاضر غیرفعال است؛ اطلاعات محصولات فعال برای مشاهده نمایش داده شده‌اند.";
      else message.textContent = products.length ? "محصولات فعال سامانه در ادامه نمایش داده شده‌اند." : "در حال حاضر محصول فعالی برای نمایش وجود ندارد.";
      productList.innerHTML = products.map((product) => {
        const currency = product.currency_unit || settings.currency_unit || "";
        const price = `${formatNumber(product.price_amount)}${currency ? ` ${escapeHtml(currency)}` : ""}`;
        const description = product.description ? escapeHtml(product.description) : "توضیحی برای این محصول ثبت نشده است.";
        return `<article class="product-card"><h3>${escapeHtml(product.name)}</h3><p class="intro">${description}</p><div class="product-meta"><span>${formatNumber(product.volume_gb)} گیگابایت</span><span>اعتبار ${formatNumber(product.validity_days)} روز</span></div><div class="product-price">${price}</div></article>`;
      }).join("");
    } catch (error) {
      salesStatus.textContent = "دریافت ناموفق";
      message.textContent = error instanceof Error ? error.message : "دریافت فهرست محصولات انجام نشد.";
      productList.innerHTML = "";
    }
  }
  loadCatalog();
})();
