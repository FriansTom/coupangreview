"use strict";

const $ = (id) => document.getElementById(id);
const state = {
  products: [],
  filtered: [],
  language: "original",
  sort: "updated",
  filter: "all",
  search: "",
  exporting: false
};

const CSV_TEXT_FIELDS = ["title", "seller", "brand", "categoryPathText", "bigCategoryName", "smallCategoryName"];

async function send(type, payload) {
  try {
    const response = await chrome.runtime.sendMessage({ type, ...(payload || {}) });
    if (!response || response.ok === false) return null;
    return response.data;
  } catch (_error) {
    return null;
  }
}

function formatNumber(value) {
  if (value == null || !Number.isFinite(Number(value))) return "—";
  return new Intl.NumberFormat("zh-CN").format(Number(value));
}

function formatCompact(value) {
  if (value == null || !Number.isFinite(Number(value))) return "—";
  const n = Number(value);
  if (n >= 100000000) return (n / 100000000).toFixed(1).replace(/\.0$/, "") + "亿";
  if (n >= 10000) return (n / 10000).toFixed(n >= 100000 ? 0 : 1).replace(/\.0$/, "") + "万";
  return formatNumber(n);
}

function formatPrice(value) {
  if (value == null || !Number.isFinite(Number(value))) return "—";
  return "₩" + formatNumber(value);
}

function formatDate(value) {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "—";
  return date.toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
}

function shortDate(value) {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleDateString("zh-CN", { year: "numeric", month: "2-digit", day: "2-digit" });
}

/* File.text() is not available in every engine; fall back to FileReader. */
function readFileText(file) {
  if (file && typeof file.text === "function") return file.text();
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(reader.error || new Error("文件读取失败"));
    reader.readAsText(file);
  });
}

/* Days tracked since the first record, with automatic unit switching. */
function trackedDays(product) {
  if (!product || !product.firstSeenAt) return null;
  const ts = new Date(product.firstSeenAt).getTime();
  if (!Number.isFinite(ts)) return null;
  return Math.max(0, Math.floor((Date.now() - ts) / 86400000));
}

function formatTracking(days) {
  if (days == null) return "未记录";
  if (days < 1) return "今天";
  if (days < 14) return days + " 天";
  if (days < 60) return Math.floor(days / 7) + " 周";
  if (days < 730) return Math.floor(days / 30) + " 个月";
  return (days / 365).toFixed(1).replace(/\.0$/, "") + " 年";
}

function productUrl(product) {
  if (product.url) return product.url;
  if (!product.productId) return "";
  const params = new URLSearchParams();
  if (product.vendorItemId) params.set("vendorItemId", product.vendorItemId);
  return "https://www.coupang.com/vp/products/" + product.productId + (params.toString() ? "?" + params.toString() : "");
}

function trendUrl(product) {
  const key = product.key || product.productId + ":" + (product.vendorItemId || "");
  return chrome.runtime.getURL("src/history/history.html") + "?key=" + encodeURIComponent(key);
}

function categoryText(product) {
  return [product.bigCategoryName, product.smallCategoryName].filter(Boolean).join(" / ") ||
    product.categoryPathText || "—";
}

function toast(message) {
  const node = $("toast");
  node.textContent = message;
  node.classList.add("show");
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => node.classList.remove("show"), 2600);
}

function filteredProducts() {
  const query = state.search.toLowerCase();
  let rows = state.products.slice();
  if (query) {
    rows = rows.filter((row) =>
      [row.title, row.brand, row.seller, row.productId, row.vendorItemId, row.categoryPathText]
        .join(" ")
        .toLowerCase()
        .includes(query)
    );
  }
  if (state.filter === "sales") rows = rows.filter((row) => Number(row.parentSales30d) > 0);
  if (state.filter === "ad") rows = rows.filter((row) => row.isAd);
  if (state.filter === "natural") rows = rows.filter((row) => !row.isAd && row.searchRank);
  if (state.filter === "missing") rows = rows.filter((row) => !row.parentSales30d);
  if (state.filter === "tracked") {
    // Few days tracked = still needs visits/snapshots.
    rows = rows.filter((row) => {
      const days = trackedDays(row);
      return days == null || days <= 7;
    });
  }
  const byNumber = (key, direction) => (a, b) => {
    const av = Number(a[key]);
    const bv = Number(b[key]);
    const an = Number.isFinite(av) ? av : direction > 0 ? Number.POSITIVE_INFINITY : -1;
    const bn = Number.isFinite(bv) ? bv : direction > 0 ? Number.POSITIVE_INFINITY : -1;
    return (an - bn) * direction;
  };
  if (state.sort === "sales") rows.sort(byNumber("parentSales30d", -1));
  if (state.sort === "priceAsc") rows.sort(byNumber("price", 1));
  if (state.sort === "priceDesc") rows.sort(byNumber("price", -1));
  if (state.sort === "rank") rows.sort(byNumber("searchRank", 1));
  if (state.sort === "reviews") rows.sort(byNumber("reviewCount", -1));
  if (state.sort === "trackedAsc" || state.sort === "trackedDesc") {
    const direction = state.sort === "trackedAsc" ? 1 : -1;
    // Ascending puts the products you have tracked for the fewest days (i.e.
    // the ones still missing snapshots) on top, which is the point of this sort.
    rows.sort((a, b) => {
      const av = trackedDays(a);
      const bv = trackedDays(b);
      const an = av == null ? Number.POSITIVE_INFINITY : av;
      const bn = bv == null ? Number.POSITIVE_INFINITY : bv;
      if (an === bn) return String(b.updatedAt || "").localeCompare(String(a.updatedAt || ""));
      return (an - bn) * direction;
    });
  }
  if (state.sort === "updated") {
    rows.sort((a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")));
  }
  return rows;
}

function renderStats(rows) {
  const total = state.products.length;
  const withSales = state.products.filter((row) => Number(row.parentSales30d) > 0).length;
  const prices = state.products.map((row) => Number(row.price)).filter((value) => value > 0);
  const average = prices.length ? prices.reduce((sum, value) => sum + value, 0) / prices.length : null;
  const today = new Date().toISOString().slice(0, 10);
  const todayCount = state.products.filter((row) => String(row.firstSeenAt || "").slice(0, 10) === today).length;
  const cards = [
    ["选品库商品", formatNumber(total), "本地 IndexedDB"],
    ["有父体销量", formatNumber(withSales), "可直接看需求"],
    ["平均价格", average == null ? "—" : formatPrice(Math.round(average)), "按有价格商品"],
    ["今日新增", formatNumber(todayCount), "今天首次采集"]
  ];
  const box = $("stats");
  box.textContent = "";
  for (const [label, value, hint] of cards) {
    const card = document.createElement("div");
    card.className = "stat";
    const l = document.createElement("span");
    l.className = "stat-label";
    l.textContent = label;
    const strong = document.createElement("strong");
    strong.textContent = value;
    const small = document.createElement("small");
    small.textContent = hint;
    card.appendChild(l);
    card.appendChild(strong);
    card.appendChild(small);
    box.appendChild(card);
  }
  $("resultHint").textContent = rows.length === total ? "共 " + total + " 个商品" : "筛选出 " + rows.length + " / " + total + " 个商品";
}

function imageNode(product) {
  if (product.image) {
    const image = document.createElement("img");
    image.className = "product-img";
    image.src = product.image;
    image.alt = "";
    image.loading = "lazy";
    image.addEventListener("error", () => image.replaceWith(placeholder()), { once: true });
    return image;
  }
  return placeholder();
}

function placeholder() {
  const div = document.createElement("div");
  div.className = "product-img";
  return div;
}

function renderTable(rows) {
  const body = $("productBody");
  body.textContent = "";
  $("emptyState").hidden = rows.length > 0;
  for (const product of rows) {
    const tr = document.createElement("tr");

    const titleCell = document.createElement("td");
    const productCell = document.createElement("div");
    productCell.className = "product-cell";
    productCell.appendChild(imageNode(product));
    const titleBox = document.createElement("div");
    const link = document.createElement("a");
    link.className = "product-title";
    link.href = productUrl(product);
    link.target = "_blank";
    link.rel = "noreferrer";
    link.textContent = product.title || "未命名商品";
    const meta = document.createElement("div");
    meta.className = "product-meta";
    meta.textContent = "ID " + (product.productId || "—") + (product.vendorItemId ? " · " + product.vendorItemId : "");
    titleBox.appendChild(link);
    titleBox.appendChild(meta);
    productCell.appendChild(titleBox);
    titleCell.appendChild(productCell);
    tr.appendChild(titleCell);

    const trackedCell = document.createElement("td");
    trackedCell.className = "tracked";
    const days = trackedDays(product);
    if (days == null) {
      trackedCell.classList.add("muted");
      trackedCell.textContent = "未记录";
    } else {
      if (days < 1) trackedCell.classList.add("fresh");
      else if (days > 90) trackedCell.classList.add("stale");
      const strong = document.createElement("b");
      strong.textContent = formatTracking(days);
      trackedCell.appendChild(strong);
      const sub = document.createElement("span");
      sub.textContent = "首次 " + shortDate(product.firstSeenAt);
      trackedCell.appendChild(sub);
      trackedCell.title =
        "已记录 " + days + " 天 · 首次记录 " + formatDate(product.firstSeenAt) +
        (product.lastSeenAt ? " · 最近查看 " + formatDate(product.lastSeenAt) : "");
    }
    tr.appendChild(trackedCell);

    const sellerCell = document.createElement("td");
    sellerCell.className = "cat";
    const seller = document.createElement("b");
    seller.textContent = product.seller || "—";
    sellerCell.appendChild(seller);
    const brand = document.createElement("div");
    brand.className = "muted";
    brand.textContent = product.brand || "";
    sellerCell.appendChild(brand);
    tr.appendChild(sellerCell);

    const categoryCell = document.createElement("td");
    categoryCell.className = "cat";
    categoryCell.textContent = categoryText(product);
    tr.appendChild(categoryCell);

    const rankCell = document.createElement("td");
    rankCell.className = "mono";
    if (product.isAd) {
      rankCell.textContent = "广告";
      rankCell.classList.add("rank", "ad");
    } else if (product.searchRank) {
      rankCell.textContent = "#" + formatNumber(product.searchRank);
      rankCell.classList.add("rank");
    } else {
      rankCell.textContent = "—";
      rankCell.classList.add("muted");
    }
    tr.appendChild(rankCell);

    const parentCell = document.createElement("td");
    parentCell.className = "mono";
    // 「N 人以上」的分档口径要带 ≥，不然看起来像精确人数。
    const parentFloor = product.parentSalesBasis === "coupang_badge_floor";
    parentCell.textContent = product.parentSales30d
      ? (parentFloor ? "≥" : "") + formatCompact(product.parentSales30d) + " 人"
      : "—";
    tr.appendChild(parentCell);

    const skuCell = document.createElement("td");
    skuCell.className = "mono";
    skuCell.textContent = product.skuSales30d ? formatCompact(product.skuSales30d) + " 单" : "—";
    tr.appendChild(skuCell);

    const priceCell = document.createElement("td");
    priceCell.className = "price";
    priceCell.textContent = formatPrice(product.price);
    tr.appendChild(priceCell);

    const ratingCell = document.createElement("td");
    ratingCell.className = "rating";
    ratingCell.textContent = (product.rating == null ? "—" : Number(product.rating).toFixed(1)) + " / " +
      (product.reviewCount == null ? "—" : formatCompact(product.reviewCount));
    tr.appendChild(ratingCell);

    const updatedCell = document.createElement("td");
    updatedCell.className = "mono muted";
    updatedCell.textContent = formatDate(product.updatedAt || product.firstSeenAt);
    tr.appendChild(updatedCell);

    const actionCell = document.createElement("td");
    const actions = document.createElement("div");
    actions.className = "actions-cell";
    const trendButton = document.createElement("button");
    trendButton.className = "mini";
    trendButton.type = "button";
    trendButton.textContent = "趋势";
    trendButton.addEventListener("click", () => chrome.tabs.create({ url: trendUrl(product) }));
    const openButton = document.createElement("button");
    openButton.className = "mini";
    openButton.type = "button";
    openButton.textContent = "商品";
    openButton.addEventListener("click", () => chrome.tabs.create({ url: productUrl(product) }));
    actions.appendChild(trendButton);
    actions.appendChild(openButton);
    actionCell.appendChild(actions);
    tr.appendChild(actionCell);

    body.appendChild(tr);
  }
}

function render() {
  const rows = filteredProducts();
  state.filtered = rows;
  renderStats(rows);
  renderTable(rows);
  $("exportCsvBtn").disabled = state.exporting || !state.products.length;
  $("exportJsonBtn").disabled = state.exporting || !state.products.length;
}

function csvEscape(value) {
  const text = value == null ? "" : String(value);
  return /[",\n\r]/.test(text) ? '"' + text.replace(/"/g, '""') + '"' : text;
}

async function translationsForCsv(products) {
  const values = new Set();
  for (const product of products) {
    for (const field of CSV_TEXT_FIELDS) {
      if (product[field]) values.add(String(product[field]));
    }
  }
  const texts = Array.from(values);
  if (!texts.length) return new Map();
  const stored = await new Promise((resolve) => {
    chrome.storage.local.get("cl:settings", (result) => resolve((result && result["cl:settings"]) || {}));
  });
  const translated = await send("TRANSLATE_TEXTS", {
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

async function exportCsv() {
  if (!state.filtered.length || state.exporting) return;
  state.exporting = true;
  const button = $("exportCsvBtn");
  const original = button.textContent;
  button.textContent = "准备中…";
  render();
  let translations = null;
  if (state.language === "zh") {
    button.textContent = "正在翻译…";
    translations = await translationsForCsv(state.filtered);
    if (!translations) {
      state.exporting = false;
      button.textContent = original;
      render();
      toast("翻译失败，请检查翻译服务后重试");
      return;
    }
  }
  const columns = [
    ["searchRank", "自然排名"],
    ["productId", "商品ID"],
    ["vendorItemId", "SKU/vendorItemId"],
    ["title", "标题"],
    ["seller", "卖家"],
    ["brand", "品牌"],
    ["bigCategoryName", "大分类"],
    ["smallCategoryName", "小分类"],
    ["categoryPathText", "类目路径"],
    ["isAd", "是否广告"],
    ["parentSales30d", "父体30天购买人数"],
    ["skuSales30d", "SKU30天估算"],
    ["price", "价格(KRW)"],
    ["rating", "评分"],
    ["reviewCount", "评论数"],
    ["url", "商品链接"],
    ["firstSeenAt", "首次采集"],
    ["__trackedDays", "已记录天数"],
    ["updatedAt", "最后更新"]
  ];
  const lines = [columns.map((column) => csvEscape(column[1])).join(",")];
  for (const product of state.filtered) {
    lines.push(
      columns.map(([field]) => {
        const raw = field === "__trackedDays" ? (trackedDays(product) == null ? "" : trackedDays(product)) : product[field];
        const translated = translations && translations.get(String(raw || ""));
        return csvEscape(translated || raw);
      }).join(",")
    );
  }
  const stamp = new Date().toISOString().slice(0, 10);
  downloadText(
    "coupang-library-" + stamp + (state.language === "zh" ? "-zh" : "") + ".csv",
    "\ufeff" + lines.join("\r\n"),
    "text/csv;charset=utf-8"
  );
  state.exporting = false;
  button.textContent = original;
  render();
  toast("已导出 " + state.filtered.length + " 个商品");
}

async function exportJson() {
  if (state.exporting) return;
  state.exporting = true;
  render();
  const payload = await send("EXPORT_DATA");
  state.exporting = false;
  render();
  if (!payload) {
    toast("导出失败，请重试");
    return;
  }
  downloadText(
    "coupang-lens-backup-" + new Date().toISOString().slice(0, 10) + ".json",
    JSON.stringify(payload, null, 2),
    "application/json;charset=utf-8"
  );
  toast("已导出完整 JSON 备份");
}

function downloadText(filename, text, type) {
  const blob = new Blob([text], { type: type || "text/plain;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

let pendingBackup = null;

function backupStamp(payload) {
  const meta = (payload && payload.meta) || {};
  const raw = meta.exportedAt || (payload && payload.exportedAt);
  const date = raw ? new Date(raw) : null;
  const when = date && !Number.isNaN(date.getTime())
    ? date.toLocaleString("zh-CN", { hour12: false })
    : "时间未知";
  return when + (meta.extensionVersion ? " · 版本 v" + meta.extensionVersion : "");
}

function backupCounts(payload) {
  const meta = (payload && payload.meta) || {};
  if (meta.counts) return meta.counts;
  return {
    products: Array.isArray(payload.products) ? payload.products.length : 0,
    snapshots: Array.isArray(payload.snapshots) ? payload.snapshots.length : 0,
    reviews: Array.isArray(payload.reviews) ? payload.reviews.length : 0
  };
}

async function handleImportFile(file) {
  if (!file) return;
  try {
    const text = await readFileText(file);
    const payload = JSON.parse(text);
    if (!payload || !Array.isArray(payload.products)) throw new Error("不是 Coupang Lens 的备份文件");
    pendingBackup = payload;
    const counts = backupCounts(payload);
    $("restoreSummary").textContent = "备份时间 " + backupStamp(payload);
    const detail = $("restoreDetail");
    detail.textContent = "";
    for (const line of [
      "商品 " + formatNumber(counts.products) + " 个",
      "趋势快照 " + formatNumber(counts.snapshots) + " 条",
      "评论 " + formatNumber(counts.reviews) + " 条"
    ]) {
      const li = document.createElement("li");
      li.textContent = line;
      detail.appendChild(li);
    }
    const settingsCheck = $("restoreSettings");
    settingsCheck.checked = Boolean(payload.settings);
    settingsCheck.disabled = !payload.settings;
    $("restoreDialog").hidden = false;
  } catch (error) {
    toast("备份文件无法读取：" + (error && error.message ? error.message : "格式不正确"));
  }
}

async function runImport(mode) {
  if (!pendingBackup) return;
  const payload = pendingBackup;
  const applySettings = $("restoreSettings").checked;
  pendingBackup = null;
  $("restoreDialog").hidden = true;
  if (mode === "replace") {
    // Overwriting drops everything that is not inside the backup, so keep a
    // copy in the Downloads folder first; it can always be re-imported.
    toast("覆盖前先自动备份当前数据…");
    await send("AUTO_BACKUP", { force: true });
  }
  toast("正在导入，请稍候…");
  const result = await send("IMPORT_DATA", { payload, options: { mode, applySettings } });
  if (!result) {
    toast("导入失败，请重试");
    return;
  }
  await reloadProducts();
  const parts = [
    "商品 +" + result.products.added + " / 更新 " + result.products.updated,
    "快照 +" + result.snapshots.added,
    "评论 +" + result.reviews.added
  ];
  toast((mode === "replace" ? "覆盖恢复完成：" : "合并导入完成：") + parts.join(" · "));
}

async function reloadProducts() {
  const products = await send("PRODUCT_LIST");
  state.products = Array.isArray(products) ? products : [];
  render();
}

function bind() {
  $("searchInput").addEventListener("input", (event) => {
    state.search = event.target.value.trim();
    render();
  });
  $("sortSelect").addEventListener("change", (event) => {
    state.sort = event.target.value;
    render();
  });
  $("filterSelect").addEventListener("change", (event) => {
    state.filter = event.target.value;
    render();
  });
  $("csvLang").addEventListener("change", (event) => {
    state.language = event.target.value;
  });
  $("exportCsvBtn").addEventListener("click", exportCsv);
  $("exportJsonBtn").addEventListener("click", exportJson);
  $("importFile").addEventListener("change", async (event) => {
    const file = event.target.files && event.target.files[0];
    event.target.value = "";
    await handleImportFile(file);
  });
  $("restoreDialog").addEventListener("click", (event) => {
    const button = event.target.closest("[data-restore]");
    if (button) {
      const mode = button.getAttribute("data-restore");
      if (mode === "cancel") {
        pendingBackup = null;
        $("restoreDialog").hidden = true;
      } else {
        runImport(mode);
      }
      return;
    }
    if (event.target === $("restoreDialog")) {
      pendingBackup = null;
      $("restoreDialog").hidden = true;
    }
  });
}

async function init() {
  bind();
  const stored = await new Promise((resolve) => {
    chrome.storage.local.get("cl:settings", (result) => resolve((result && result["cl:settings"]) || {}));
  });
  document.documentElement.dataset.theme = stored.theme === "dark" ? "dark" : "light";
  const manifest = chrome.runtime.getManifest();
  $("versionLabel").textContent = "v" + manifest.version;
  const products = await send("PRODUCT_LIST");
  state.products = Array.isArray(products) ? products : [];
  if (!state.products.length) {
    $("resultHint").textContent = "选品库是空的";
  }
  render();
  try {
    const estimate = await navigator.storage.estimate();
    if (estimate && estimate.usage) {
      $("storageHint").textContent = "本地占用 " + (estimate.usage / 1024 / 1024).toFixed(1) + " MB";
    }
  } catch (_error) {
    // Storage estimate is optional.
  }
}

init();

