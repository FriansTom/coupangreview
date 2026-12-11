"use strict";

const $ = (id) => document.getElementById(id);

let currentTab = null;
let lastExport = null;

function formatNumber(value) {
  if (value == null || !Number.isFinite(Number(value))) return "—";
  return new Intl.NumberFormat("ko-KR").format(Number(value));
}

function formatCompact(value) {
  if (value == null || !Number.isFinite(Number(value))) return "—";
  const n = Number(value);
  if (n >= 10000) return (n / 10000).toFixed(n >= 100000 ? 0 : 1).replace(/\.0$/, "") + "万";
  return formatNumber(n);
}

function formatPrice(value) {
  if (value == null || !Number.isFinite(Number(value))) return "—";
  return "₩" + formatNumber(value);
}

function toast(message) {
  const node = $("toast");
  node.textContent = message;
  node.classList.add("show");
  clearTimeout(toast._timer);
  toast._timer = setTimeout(() => node.classList.remove("show"), 2600);
}

async function sendBackground(type, payload) {
  try {
    const response = await chrome.runtime.sendMessage({ type, ...(payload || {}) });
    if (!response || response.ok === false) throw new Error(response && response.error ? response.error : "请求失败");
    return response.data;
  } catch (error) {
    return null;
  }
}

async function sendTab(tabId, type, payload) {
  try {
    return await chrome.tabs.sendMessage(tabId, { type, ...(payload || {}) });
  } catch (_error) {
    return null;
  }
}

function isCoupang(url) {
  return /^https:\/\/(www|m)\.coupang\.com\//.test(String(url || ""));
}

function setStatus(text, tone) {
  $("statusText").textContent = text;
  $("statusDot").className = "dot" + (tone ? " " + tone : "");
}

async function loadCurrentTab() {
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  currentTab = tabs && tabs[0] ? tabs[0] : null;
  if (!currentTab || !isCoupang(currentTab.url)) {
    setStatus("请先打开 Coupang 商品页或搜索页", "warn");
    $("refreshBtn").disabled = true;
    return;
  }
  const pong = await sendTab(currentTab.id, "PING");
  if (!pong || !pong.ok) {
    setStatus("页面已打开，刷新一次即可启用插件", "warn");
    return;
  }
  const info = pong.data || {};
  if (info.route === "detail") setStatus("详情页已识别 · " + (info.title ? truncate(info.title, 34) : "商品面板已就绪"), "ok");
  else if (info.route === "search") setStatus("搜索页已识别 · 已注入 " + (info.cards || 0) + " 个商品", "ok");
  else setStatus("当前页面已连接，等待商品数据", "");
}

function truncate(value, length) {
  const text = String(value || "");
  return text.length > length ? text.slice(0, length - 1) + "…" : text;
}

async function loadStats() {
  const stats = await sendBackground("STATS");
  if (!stats) return;
  $("statTotal").textContent = formatNumber(stats.total);
  $("statToday").textContent = formatNumber(stats.today);
  $("statBrands").textContent = formatNumber(stats.brands);
}

async function loadRecent() {
  const rows = await sendBackground("PRODUCT_LIST", { options: { limit: 6 } });
  const list = $("recentList");
  if (!rows || !rows.length) {
    list.innerHTML =
      '<div class="empty" id="emptyState"><div class="empty-mark">◎</div><p>还没有采集记录</p><span>打开 Coupang 商品页或搜索页，插件会自动记录。</span></div>';
    return;
  }
  list.textContent = "";
  for (const row of rows) {
    const item = document.createElement("button");
    item.type = "button";
    item.className = "item";
    item.title = row.title || "";
    item.addEventListener("click", () => openProduct(row));

    if (row.image) {
      const img = document.createElement("img");
      img.className = "thumb";
      img.src = row.image;
      img.alt = "";
      img.loading = "lazy";
      img.referrerPolicy = "no-referrer";
      item.appendChild(img);
    } else {
      const placeholder = document.createElement("div");
      placeholder.className = "thumb";
      item.appendChild(placeholder);
    }

    const body = document.createElement("div");
    body.className = "item-body";
    const title = document.createElement("div");
    title.className = "item-title";
    title.textContent = row.title || "未命名商品";
    body.appendChild(title);

    const meta = document.createElement("div");
    meta.className = "item-meta";
    const brand = document.createElement("b");
    brand.textContent = row.brand || row.seller || "—";
    meta.appendChild(brand);
    const sales = document.createElement("span");
    sales.textContent = row.parentSales30d != null ? "30天 " + formatCompact(row.parentSales30d) + "人" : "销量待采集";
    meta.appendChild(sales);
    const price = document.createElement("span");
    price.className = "item-price";
    price.textContent = formatPrice(row.price);
    meta.appendChild(price);
    body.appendChild(meta);
    item.appendChild(body);
    list.appendChild(item);
  }
}

function openProduct(row) {
  const url = row.url || (row.productId ? "https://www.coupang.com/vp/products/" + row.productId : "");
  if (!url) return;
  chrome.tabs.create({ url });
  window.close();
}

async function refreshCurrent() {
  if (!currentTab) return;
  const response = await sendTab(currentTab.id, "SCAN");
  if (!response) {
    toast("无法连接页面，请刷新 Coupang 页面后重试");
    return;
  }
  toast("已请求页面重新采集");
  setTimeout(async () => {
    await loadStats();
    await loadRecent();
    await loadCurrentTab();
  }, 900);
}

function csvEscape(value) {
  const text = value == null ? "" : String(value);
  if (/[",\n\r]/.test(text)) return '"' + text.replace(/"/g, '""') + '"';
  return text;
}

function buildCsv(products, translations) {
  const columns = [
    ["productId", "商品ID"],
    ["vendorItemId", "SKU/vendorItemId"],
    ["title", "标题"],
    ["seller", "卖家"],
    ["brand", "品牌"],
    ["categoryPathText", "类目路径"],
    ["bigCategoryName", "大分类"],
    ["smallCategoryName", "小分类"],
    ["searchRank", "搜索结果自然排名"],
    ["isAd", "是否广告"],
    ["parentSales30d", "父体近30天购买人数"],
    ["parentSalesBasis", "父体销量口径"],
    ["skuSales30d", "SKU近30天估算"],
    ["skuSalesBasis", "SKU销量口径"],
    ["price", "价格(KRW)"],
    ["originalPrice", "原价(KRW)"],
    ["listedAt", "上架时间/首评"],
    ["rating", "评分"],
    ["reviewCount", "评论数"],
    ["optionCount", "选项数"],
    ["url", "商品链接"],
    ["firstSeenAt", "首次采集"],
    ["updatedAt", "最后更新"]
  ];
  const lines = [columns.map((column) => csvEscape(column[1])).join(",")];
  for (const product of products) {
    lines.push(
      columns
        .map((column) => {
          const raw = product[column[0]];
          const translated = translations && translations.get(String(raw || ""));
          return csvEscape(translated || raw);
        })
        .join(",")
    );
  }
  return "\ufeff" + lines.join("\r\n");
}

const CSV_TRANSLATABLE_FIELDS = [
  "title",
  "seller",
  "brand",
  "categoryPathText",
  "bigCategoryName",
  "smallCategoryName"
];

async function translationsForCsv(products) {
  const values = new Set();
  for (const product of products) {
    for (const field of CSV_TRANSLATABLE_FIELDS) {
      if (product[field]) values.add(String(product[field]));
    }
  }
  const texts = Array.from(values);
  if (!texts.length) return new Map();
  const stored = await new Promise((resolve) => {
    chrome.storage.local.get("cl:settings", (result) => resolve((result && result["cl:settings"]) || {}));
  });
  const translated = await sendBackground("TRANSLATE_TEXTS", {
    texts,
    target: "zh-CN",
    provider: stored.translationProvider || "google"
  });
  if (!Array.isArray(translated)) return null;
  const map = new Map();
  texts.forEach((text, index) => {
    if (translated[index]) map.set(text, translated[index]);
  });
  return map.size ? map : null;
}

function download(filename, content, type) {
  const blob = new Blob([content], { type: type || "text/plain;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

async function exportCsv() {
  const payload = await sendBackground("EXPORT_DATA");
  if (!payload || !payload.products || !payload.products.length) {
    toast("选品库为空，先去 Coupang 采集商品");
    return;
  }
  lastExport = payload;
  const language = $("csvLang").value;
  let translations = null;
  if (language === "zh") {
    $("exportBtn").disabled = true;
    const originalHtml = $("exportBtn").innerHTML;
    $("exportBtn").innerHTML = "正在翻译…";
    translations = await translationsForCsv(payload.products);
    $("exportBtn").disabled = false;
    $("exportBtn").innerHTML = originalHtml;
    if (!translations) {
      toast("翻译失败，请检查翻译服务后重试");
      return;
    }
  }
  const stamp = new Date().toISOString().slice(0, 10);
  download(
    "coupang-lens-" + stamp + (language === "zh" ? "-zh" : "") + ".csv",
    buildCsv(payload.products, translations),
    "text/csv;charset=utf-8"
  );
  toast("已导出 " + payload.products.length + " 个商品" + (language === "zh" ? "（中文）" : "（原文）"));
}

async function exportJson() {
  const payload = lastExport || (await sendBackground("EXPORT_DATA"));
  if (!payload || !payload.products || !payload.products.length) {
    toast("选品库为空");
    return;
  }
  const stamp = new Date().toISOString().slice(0, 10);
  download("coupang-lens-backup-" + stamp + ".json", JSON.stringify(payload, null, 2), "application/json");
  toast("已导出完整备份");
}

function bind() {
  $("refreshBtn").addEventListener("click", refreshCurrent);
  $("exportBtn").addEventListener("click", exportCsv);
  $("optionsBtn").addEventListener("click", () => chrome.runtime.openOptionsPage());
  $("trendBtn").addEventListener("click", () => {
    chrome.tabs.create({ url: chrome.runtime.getURL("src/history/history.html") });
    window.close();
  });
  $("libraryBtn").addEventListener("click", () => {
    chrome.tabs.create({ url: chrome.runtime.getURL("src/library/library.html") });
    window.close();
  });
  $("allBtn").addEventListener("click", exportJson);
  $("openCoupang").addEventListener("click", () => window.close());
}

async function init() {
  const stored = await new Promise((resolve) => {
    chrome.storage.local.get("cl:settings", (result) => resolve((result && result["cl:settings"]) || {}));
  });
  document.documentElement.dataset.theme = stored.theme === "dark" ? "dark" : "light";
  const versionLabel = $("versionLabel");
  if (versionLabel) versionLabel.textContent = "v" + chrome.runtime.getManifest().version;
  bind();
  await loadCurrentTab();
  await loadStats();
  await loadRecent();
}

init();
