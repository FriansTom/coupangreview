"use strict";

const $ = (id) => document.getElementById(id);

const PICKER_LIMIT = 150;
const ONLY_SNAPSHOTS_KEY = "cl:history-only-snapshots";

const state = {
  products: [],
  snapCounts: {},
  product: null,
  snapshots: [],
  period: "week",
  metric: "parentSales30d",
  query: "",
  onlySnapshots: true,
  matches: []
};

const METRICS = {
  parentSales30d: { label: "近30天购买人数", format: (v) => (v == null ? "—" : formatCompact(v) + " 人") },
  price: { label: "价格", format: (v) => (v == null ? "—" : formatPrice(v)) },
  reviewCount: { label: "评论数", format: (v) => (v == null ? "—" : formatNumber(v)) },
  rating: { label: "评分", format: (v) => (v == null ? "—" : Number(v).toFixed(1)) },
  searchRank: { label: "搜索自然排名", format: (v) => (v == null ? "—" : "#" + formatNumber(v)) },
  smallRank: { label: "小类排名", format: (v) => (v == null ? "—" : "#" + formatNumber(v)) }
};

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

function formatDate(value) {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toLocaleDateString("zh-CN", { year: "numeric", month: "2-digit", day: "2-digit" });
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

function toast(message) {
  const node = $("toast");
  node.textContent = message;
  node.classList.add("show");
  clearTimeout(toast._timer);
  toast._timer = setTimeout(() => node.classList.remove("show"), 2400);
}

async function send(type, payload) {
  try {
    const response = await chrome.runtime.sendMessage({ type, ...(payload || {}) });
    if (!response || response.ok === false) throw new Error(response && response.error ? response.error : "请求失败");
    return response.data;
  } catch (error) {
    toast(error.message || "后台请求失败");
    return null;
  }
}

function isoWeek(date) {
  const d = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));
  const day = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const week = Math.ceil(((d - yearStart) / 86400000 + 1) / 7);
  return String(d.getUTCFullYear()) + "-W" + String(week).padStart(2, "0");
}

function bucketFor(ts) {
  const date = new Date(ts);
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  if (state.period === "year") return { key: String(y), label: String(y) + " 年" };
  if (state.period === "month") return { key: y + "-" + m, label: y + " 年 " + m + " 月" };
  if (state.period === "day") {
    const day = y + "-" + m + "-" + String(date.getDate()).padStart(2, "0");
    return { key: day, label: day };
  }
  const week = isoWeek(date);
  return { key: week, label: week.replace("-W", " 年第 ") + " 周" };
}

/* ---------- product picker ---------- */

function snapCount(product) {
  if (!product) return 0;
  return Number(state.snapCounts[product.key] || 0);
}

function productLabel(product) {
  if (!product) return "未选择商品";
  const brand = product.brand ? "[" + product.brand + "] " : "";
  return brand + (product.title || product.productId || product.key || "未命名商品");
}

function readOnlySnapshotsPref() {
  try {
    const stored = localStorage.getItem(ONLY_SNAPSHOTS_KEY);
    return stored == null ? true : stored === "1";
  } catch (_error) {
    return true;
  }
}

function visibleProducts() {
  const tokens = state.query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  return state.products.filter((product) => {
    if (state.onlySnapshots && !snapCount(product)) return false;
    if (!tokens.length) return true;
    const haystack = [product.title, product.brand, product.productId, product.vendorItemId, product.seller, product.key]
      .map((value) => String(value == null ? "" : value).toLowerCase())
      .join(" ");
    return tokens.every((token) => haystack.includes(token));
  });
}

function renderPickerCurrent() {
  const name = $("pickerName");
  const sub = $("pickerSub");
  if (!state.product) {
    name.textContent = state.products.length ? "请选择商品" : "还没有采集商品";
    sub.textContent = state.products.length ? "共 " + state.products.length + " 个" : "";
    return;
  }
  name.textContent = productLabel(state.product);
  sub.textContent = "记录 " + formatTracking(trackedDays(state.product)) + " · " + snapCount(state.product) + " 条快照";
  name.title = productLabel(state.product);
}

function renderPicker() {
  const items = $("pickerItems");
  items.textContent = "";
  const withSnapshots = state.products.filter((product) => snapCount(product)).length;
  $("libraryHint").textContent = state.products.length
    ? "共 " + state.products.length + " 个商品 · " + withSnapshots + " 个有快照"
    : "选品库是空的";

  const rows = visibleProducts();
  state.matches = rows;
  $("pickerMeta").textContent =
    rows.length > PICKER_LIMIT ? "匹配 " + rows.length + " 个 · 显示前 " + PICKER_LIMIT : "匹配 " + rows.length + " 个";

  if (!rows.length) {
    const empty = document.createElement("div");
    empty.className = "picker-empty";
    if (!state.products.length) {
      empty.textContent = "本地选品库是空的。先去 Coupang 打开商品页采集几条。";
    } else if (state.onlySnapshots && !state.products.some((product) => snapCount(product))) {
      empty.textContent = "整个库里还没有任何快照。取消勾选「只看有快照的商品」可以查看全部商品。";
    } else if (state.onlySnapshots) {
      empty.textContent = "没有匹配的商品。可以取消勾选「只看有快照的商品」再搜。";
    } else {
      empty.textContent = "没有匹配的商品。换个关键词试试（标题 / 品牌 / 商品ID）。";
    }
    items.appendChild(empty);
    return;
  }

  const selectedKey = state.product ? state.product.key : "";
  for (const product of rows.slice(0, PICKER_LIMIT)) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "picker-item" + (product.key === selectedKey ? " active" : "");
    button.dataset.key = product.key;
    const title = document.createElement("b");
    title.textContent = productLabel(product);
    const meta = document.createElement("small");
    const count = snapCount(product);
    meta.textContent =
      "记录 " + formatTracking(trackedDays(product)) + " · " + (count ? count + " 条快照" : "还没有快照") +
      (product.productId ? " · ID " + product.productId : "");
    button.appendChild(title);
    button.appendChild(meta);
    items.appendChild(button);
  }
}

function openPicker() {
  $("pickerPanel").hidden = false;
  renderPicker();
  const input = $("pickerInput");
  input.value = state.query;
  input.focus();
}

function closePicker() {
  $("pickerPanel").hidden = true;
}

/* ---------- data ---------- */

async function loadProduct(key) {
  state.product = state.products.find((product) => product.key === key) || null;
  state.snapshots = [];
  renderPickerCurrent();
  renderPicker();
  if (!state.product) {
    render();
    return;
  }
  const rows = await send("HISTORY", { key, days: 3650 });
  state.snapshots = Array.isArray(rows) ? rows.slice().sort((a, b) => a.ts - b.ts) : [];
  render();
}

function periodRows() {
  const groups = new Map();
  for (const snapshot of state.snapshots) {
    const bucket = bucketFor(snapshot.ts);
    if (!groups.has(bucket.key)) {
      groups.set(bucket.key, { key: bucket.key, label: bucket.label, rows: [] });
    }
    groups.get(bucket.key).rows.push(snapshot);
  }
  return Array.from(groups.values())
    .map((group) => {
      group.rows.sort((a, b) => a.ts - b.ts);
      const first = group.rows[0];
      const last = group.rows[group.rows.length - 1];
      return {
        key: group.key,
        label: group.label,
        count: group.rows.length,
        firstTs: first.ts,
        lastTs: last.ts,
        price: last.price,
        parentSales30d: last.parentSales30d,
        reviewCount: last.reviewCount,
        rating: last.rating,
        smallRank: last.smallRank,
        reviewDelta:
          first.reviewCount != null && last.reviewCount != null ? last.reviewCount - first.reviewCount : null,
        rows: group.rows
      };
    })
    .sort((a, b) => b.lastTs - a.lastTs);
}

/* Coupang detail URL for the currently selected product. Rebuilt from ids so a
   search-card record (whose stored url has no query string) still lands on the
   exact vendor item instead of the parent product page. */
function productUrl(product) {
  if (!product) return "";
  const productId = String(product.productId == null ? "" : product.productId).trim();
  if (!productId) return String(product.url || "");
  const params = new URLSearchParams();
  const itemId = String(product.itemId || product.vendorItemId || "").trim();
  const vendorItemId = String(product.vendorItemId || "").trim();
  if (itemId) params.set("itemId", itemId);
  if (vendorItemId) params.set("vendorItemId", vendorItemId);
  const query = params.toString();
  return "https://www.coupang.com/vp/products/" + productId + (query ? "?" + query : "");
}

function renderSummary(rows) {
  const summary = $("summary");
  summary.textContent = "";
  const latest = rows[0];
  const metric = METRICS[state.metric];
  const days = trackedDays(state.product);
  const cards = [
    {
      label: "当前" + metric.label,
      value: latest ? metric.format(latest[state.metric]) : "—",
      sub: latest ? formatDate(latest.lastTs) : "暂无快照"
    },
    {
      label: "已跟踪",
      value: formatTracking(days),
      sub: days == null ? "没有首次记录时间" : "首次 " + formatDate(state.product.firstSeenAt)
    },
    {
      label: "周期数",
      value: String(rows.length),
      sub: rows.length ? "最早 " + rows[rows.length - 1].label : "还没有周期"
    },
    {
      label: "快照总数",
      value: String(state.snapshots.length),
      sub: rows.length ? "覆盖 " + formatDate(rows[rows.length - 1].firstTs) + " 起" : "访问一次记录一条"
    },
    {
      label: "当前商品",
      value: state.product && state.product.brand ? state.product.brand : "—",
      sub: state.product ? state.product.title || "" : "请先采集商品",
      href: productUrl(state.product)
    }
  ];
  for (const item of cards) {
    // Only the product card is a link; everything else stays a plain block so
    // the existing layout and hover behaviour are unchanged.
    const card = document.createElement(item.href ? "a" : "div");
    card.className = "summary-card" + (item.href ? " summary-card-link" : "");
    if (item.href) {
      card.href = item.href;
      card.target = "_blank";
      card.rel = "noreferrer";
      card.title = "打开商品详情页：" + (state.product.title || item.href);
    }
    const l = document.createElement("div");
    l.className = "summary-label";
    l.textContent = item.label;
    if (item.href) {
      const hint = document.createElement("span");
      hint.className = "summary-link-hint";
      hint.textContent = "详情 ↗";
      l.appendChild(hint);
    }
    const v = document.createElement("div");
    v.className = "summary-value";
    v.textContent = item.value;
    v.title = item.value;
    const s = document.createElement("div");
    s.className = "summary-sub";
    s.textContent = item.sub;
    s.title = item.sub;
    card.appendChild(l);
    card.appendChild(v);
    card.appendChild(s);
    summary.appendChild(card);
  }
}

function renderTable(rows) {
  const body = $("tableBody");
  body.textContent = "";
  for (const row of rows) {
    const tr = document.createElement("tr");
    const values = [
      row.label,
      String(row.count),
      formatPrice(row.price),
      row.parentSales30d == null ? "—" : formatCompact(row.parentSales30d) + " 人",
      formatNumber(row.reviewCount) + (row.reviewDelta ? " (" + (row.reviewDelta > 0 ? "+" : "") + formatNumber(row.reviewDelta) + ")" : ""),
      row.rating == null ? "—" : Number(row.rating).toFixed(1),
      row.smallRank == null ? "—" : "#" + formatNumber(row.smallRank)
    ];
    for (const value of values) {
      const td = document.createElement("td");
      td.textContent = value;
      tr.appendChild(td);
    }
    body.appendChild(tr);
  }
  $("tableCount").textContent = rows.length ? rows.length + " 个周期" : "";
  $("emptyState").hidden = rows.length > 0;
}

function renderChart(rows) {
  const chart = $("chart");
  chart.textContent = "";
  $("chartTitle").textContent = METRICS[state.metric].label;
  $("chartSub").textContent =
    state.period === "day"
      ? "按日聚合"
      : state.period === "week"
        ? "按周聚合"
        : state.period === "month"
          ? "按月聚合"
          : "按年聚合";
  const sequential = rows.slice().reverse();
  const points = sequential
    .map((row, index) => ({
      index,
      label: row.label,
      value: Number(row[state.metric])
    }))
    .filter((point) => Number.isFinite(point.value));
  $("chartHint").textContent = points.length < 2 ? "至少需要两个周期的数据才能画趋势" : "";
  if (!points.length) {
    const empty = document.createElement("div");
    empty.className = "chart-empty";
    empty.textContent = "还没有可绘制的数据。打开商品详情页采集一次，之后每个周期再访问一次。";
    chart.appendChild(empty);
    return;
  }

  const width = 960;
  const height = 230;
  const pad = { top: 18, right: 18, bottom: 28, left: 52 };
  const innerW = width - pad.left - pad.right;
  const innerH = height - pad.top - pad.bottom;
  const values = points.map((point) => point.value);
  const min = Math.min(...values);
  const max = Math.max(...values);
  const span = max - min || Math.max(1, Math.abs(max) * 0.1);
  const x = (index) => pad.left + (points.length === 1 ? innerW / 2 : (index / (points.length - 1)) * innerW);
  const y = (value) => pad.top + innerH - ((value - min) / span) * innerH;

  let grid = "";
  for (let i = 0; i <= 4; i += 1) {
    const lineY = pad.top + (innerH / 4) * i;
    const value = max - (span / 4) * i;
    grid +=
      '<line x1="' + pad.left + '" y1="' + lineY + '" x2="' + (width - pad.right) + '" y2="' + lineY +
      '" stroke="rgba(148,163,184,.1)" stroke-width="1"/>' +
      '<text x="' + (pad.left - 8) + '" y="' + (lineY + 3) + '" text-anchor="end" fill="#6b7b96" font-size="9">' +
      METRICS[state.metric].format(value).replace(/</g, "") +
      "</text>";
  }

  const path = points
    .map((point, index) => (index ? "L" : "M") + x(index).toFixed(1) + " " + y(point.value).toFixed(1))
    .join(" ");
  const area = path + " L " + x(points.length - 1).toFixed(1) + " " + (height - pad.bottom) + " L " + pad.left + " " + (height - pad.bottom) + " Z";
  const dots = points
    .map(
      (point, index) =>
        '<circle cx="' + x(index).toFixed(1) + '" cy="' + y(point.value).toFixed(1) +
        '" r="3" fill="#22d3ee"><title>' + point.label + " " + METRICS[state.metric].format(point.value) + "</title></circle>"
    )
    .join("");
  const labels =
    '<text x="' + pad.left + '" y="' + (height - 8) + '" fill="#6b7b96" font-size="9">' + points[0].label + "</text>" +
    '<text x="' + (width - pad.right) + '" y="' + (height - 8) + '" text-anchor="end" fill="#6b7b96" font-size="9">' +
    points[points.length - 1].label + "</text>";

  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 " + width + " " + height);
  svg.setAttribute("preserveAspectRatio", "none");
  svg.innerHTML =
    '<defs><linearGradient id="histFill" x1="0" y1="0" x2="0" y2="1">' +
    '<stop offset="0" stop-color="#22d3ee" stop-opacity=".25"/><stop offset="1" stop-color="#22d3ee" stop-opacity="0"/>' +
    "</linearGradient></defs>" +
    grid +
    '<path d="' + area + '" fill="url(#histFill)"/>' +
    '<path d="' + path + '" fill="none" stroke="#22d3ee" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>' +
    dots +
    labels;
  chart.appendChild(svg);
}

function render() {
  const rows = periodRows();
  renderSummary(rows);
  renderChart(rows);
  renderTable(rows);
  const noSnapshots = Boolean(state.product) && !state.snapshots.length;
  $("emptyTitle").textContent = noSnapshots ? "这个商品还没有快照" : "还没有足够的历史快照";
  $("emptyText").textContent = noSnapshots
    ? "本地库里记录了这件商品（" + formatTracking(trackedDays(state.product)) + "），但没有任何价格 / 评论快照。打开它的 Coupang 详情页一次，就会写入第一条。"
    : "打开这个商品的详情页一次，插件会记录第一条；之后每周/每月再打开一次，就会形成趋势。";
  $("emptyState").hidden = rows.length > 0 || !state.product;
  $("exportBtn").disabled = !state.snapshots.length;
}

function csvEscape(value) {
  const text = value == null ? "" : String(value);
  return /[",\n\r]/.test(text) ? '"' + text.replace(/"/g, '""') + '"' : text;
}

function exportCsv() {
  if (!state.product || !state.snapshots.length) return;
  const headers = [
    "商品ID", "SKU/vendorItemId", "标题", "品牌", "卖家", "快照时间", "日期",
    "年", "月", "ISO周", "价格", "原价", "近30天购买人数", "评论数", "评分", "搜索自然排名", "小类排名", "已记录天数"
  ];
  const tracked = trackedDays(state.product);
  const lines = [headers.map(csvEscape).join(",")];
  for (const snapshot of state.snapshots) {
    const date = new Date(snapshot.ts);
    lines.push(
      [
        state.product.productId,
        state.product.vendorItemId,
        state.product.title,
        state.product.brand,
        state.product.seller,
        date.toISOString(),
        date.toISOString().slice(0, 10),
        date.getFullYear(),
        String(date.getMonth() + 1).padStart(2, "0"),
        isoWeek(date),
        snapshot.price,
        snapshot.originalPrice,
        snapshot.parentSales30d,
        snapshot.reviewCount,
        snapshot.rating,
        snapshot.searchRank,
        snapshot.smallRank,
        tracked == null ? "" : tracked
      ].map(csvEscape).join(",")
    );
  }
  const blob = new Blob(["\ufeff" + lines.join("\r\n")], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  const safeTitle = String(state.product.title || state.product.productId).replace(/[\\/:*?"<>|]/g, "_").slice(0, 40);
  anchor.download = "coupang-lens-history-" + safeTitle + ".csv";
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
  toast("已导出 " + state.snapshots.length + " 条快照");
}

function bind() {
  $("pickerCurrent").addEventListener("click", () => {
    if ($("pickerPanel").hidden) openPicker();
    else closePicker();
  });
  $("pickerInput").addEventListener("input", (event) => {
    state.query = event.target.value;
    renderPicker();
  });
  $("pickerInput").addEventListener("keydown", (event) => {
    if (event.key !== "Enter") return;
    event.preventDefault();
    const first = state.matches[0];
    if (first) selectProduct(first.key);
  });
  $("onlyWithSnapshots").addEventListener("change", (event) => {
    state.onlySnapshots = event.target.checked;
    try {
      localStorage.setItem(ONLY_SNAPSHOTS_KEY, state.onlySnapshots ? "1" : "0");
    } catch (_error) {
      /* preference is cosmetic */
    }
    renderPicker();
  });
  $("pickerItems").addEventListener("click", (event) => {
    const button = event.target.closest(".picker-item");
    if (button) selectProduct(button.dataset.key);
  });
  document.addEventListener("click", (event) => {
    if ($("pickerPanel").hidden) return;
    if (!$("picker").contains(event.target)) closePicker();
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !$("pickerPanel").hidden) closePicker();
  });
  $("periodTabs").addEventListener("click", (event) => {
    const button = event.target.closest("[data-period]");
    if (!button) return;
    state.period = button.getAttribute("data-period");
    for (const item of $("periodTabs").querySelectorAll("button")) {
      item.classList.toggle("active", item === button);
    }
    render();
  });
  $("metricSelect").addEventListener("change", (event) => {
    state.metric = event.target.value;
    render();
  });
  $("exportBtn").addEventListener("click", exportCsv);
}

async function selectProduct(key) {
  if (!key) return;
  closePicker();
  state.query = "";
  $("pickerInput").value = "";
  await loadProduct(key);
}

async function init() {
  bind();
  const stored = await new Promise((resolve) => {
    chrome.storage.local.get("cl:settings", (result) => resolve((result && result["cl:settings"]) || {}));
  });
  document.documentElement.dataset.theme = stored.theme === "dark" ? "dark" : "light";

  const [products, counts] = await Promise.all([send("PRODUCT_LIST"), send("SNAPSHOT_COUNTS")]);
  state.products = Array.isArray(products) ? products : [];
  state.snapCounts = counts && typeof counts === "object" ? counts : {};
  state.onlySnapshots = readOnlySnapshotsPref();
  $("onlyWithSnapshots").checked = state.onlySnapshots;

  if (!state.products.length) {
    renderPickerCurrent();
    renderPicker();
    render();
    $("pickerCurrent").disabled = false;
    return;
  }

  const params = new URLSearchParams(location.search);
  const requestedKey = params.get("key");
  const initial =
    (requestedKey && state.products.find((product) => product.key === requestedKey)) ||
    // With "only products that have snapshots" on, the picker defaults to the
    // most recently updated product that actually has history.
    state.products.find((product) => snapCount(product)) ||
    state.products[0];

  const period = params.get("period");
  if (["day", "week", "month", "year"].includes(period)) {
    state.period = period;
    for (const button of $("periodTabs").querySelectorAll("[data-period]")) {
      button.classList.toggle("active", button.getAttribute("data-period") === period);
    }
  }
  const metric = params.get("metric");
  if (METRICS[metric]) {
    state.metric = metric;
    $("metricSelect").value = metric;
  }

  await loadProduct(initial.key);
}

init();
