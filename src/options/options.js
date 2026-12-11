"use strict";

const SETTINGS_KEY = "cl:settings";
const DEFAULTS = {
  enabled: true,
  showPanel: true,
  showCards: true,
  autoEnrich: true,
  autoRank: false,
  maxCards: 30,
  concurrency: 1,
  cacheHours: 12,
  rankDepth: 3,
  probeFirstReview: false,
  reviewRate: 1.5,
  reviewPages: 0,
  maxReviews: 0,
  notifyRecorded: true,
  inlineSkuCard: true,
  theme: "light",
  translationProvider: "google",
  aiEndpoint: "https://api.deepseek.com/chat/completions",
  aiModel: "deepseek-chat",
  aiApiKey: "",
  settingsVersion: 6
};

let settings = { ...DEFAULTS };
let saveTimer = null;
let pendingBackup = null;

function $(id) {
  return document.getElementById(id);
}

function toast(message) {
  const node = $("toast");
  node.textContent = message;
  node.classList.add("show");
  clearTimeout(toast._timer);
  toast._timer = setTimeout(() => node.classList.remove("show"), 2400);
}

function setSaved(text, error) {
  const node = $("saveState");
  node.textContent = text;
  node.style.color = error ? "#fb7185" : "#34d399";
}

function readSettings() {
  const next = { ...settings };
  document.querySelectorAll("[data-setting]").forEach((input) => {
    const key = input.getAttribute("data-setting");
    if (input.type === "checkbox") next[key] = input.checked;
    else if (input.type === "number") {
      const value = Number(input.value);
      next[key] = Number.isFinite(value) ? value : DEFAULTS[key];
    } else {
      next[key] = input.value;
    }
  });
  return next;
}

function clampSettings(next) {
  next.maxCards = Math.max(1, Math.min(120, Math.round(next.maxCards || DEFAULTS.maxCards)));
  next.concurrency = Math.max(1, Math.min(4, Math.round(next.concurrency || DEFAULTS.concurrency)));
  next.cacheHours = Math.max(1, Math.min(168, Math.round(next.cacheHours || DEFAULTS.cacheHours)));
  next.rankDepth = Math.max(1, Math.min(10, Math.round(next.rankDepth || DEFAULTS.rankDepth)));
  next.reviewPages = Math.max(0, Math.min(100, Math.round(next.reviewPages || 0)));
  next.maxReviews = Math.max(0, Math.min(2000, Math.round(next.maxReviews || 0)));
  next.theme = next.theme === "dark" ? "dark" : "light";
  next.translationProvider = next.translationProvider === "mymemory" ? "mymemory" : "google";
  next.aiEndpoint = String(next.aiEndpoint || DEFAULTS.aiEndpoint).trim();
  next.aiModel = String(next.aiModel || DEFAULTS.aiModel).trim();
  next.aiApiKey = String(next.aiApiKey || "").trim();
  next.reviewRate = Math.max(0.2, Math.min(20, Number(next.reviewRate) || DEFAULTS.reviewRate));
  return next;
}

function render() {
  document.querySelectorAll("[data-setting]").forEach((input) => {
    const key = input.getAttribute("data-setting");
    if (input.type === "checkbox") input.checked = Boolean(settings[key]);
    else input.value = settings[key] == null ? "" : settings[key];
  });
}

async function load() {
  const manifest = chrome.runtime.getManifest();
  const versionLabel = $("versionLabel");
  if (versionLabel) versionLabel.textContent = "v" + manifest.version;
  const stored = await new Promise((resolve) => {
    chrome.storage.local.get(SETTINGS_KEY, (result) => resolve((result && result[SETTINGS_KEY]) || {}));
  });
  settings = clampSettings({ ...DEFAULTS, ...stored });
  document.documentElement.dataset.theme = settings.theme === "dark" ? "dark" : "light";
  if (Number(stored.settingsVersion || 0) < 3) {
    settings.probeFirstReview = false;
    settings.concurrency = 1;
    settings.settingsVersion = 3;
    await new Promise((resolve) => {
      chrome.storage.local.set({ [SETTINGS_KEY]: settings }, resolve);
    });
  }
  if (Number(stored.settingsVersion || 0) < 4) {
    settings.reviewPages = 0;
    settings.maxReviews = 0;
    settings.settingsVersion = 4;
    await new Promise((resolve) => {
      chrome.storage.local.set({ [SETTINGS_KEY]: settings }, resolve);
    });
  }
  if (Number(stored.settingsVersion || 0) < 5) {
    settings.maxCards = 30;
    settings.settingsVersion = 5;
    await new Promise((resolve) => {
      chrome.storage.local.set({ [SETTINGS_KEY]: settings }, resolve);
    });
  }
  if (Number(stored.settingsVersion || 0) < 6) {
    settings.notifyRecorded = true;
    settings.settingsVersion = 6;
    await new Promise((resolve) => {
      chrome.storage.local.set({ [SETTINGS_KEY]: settings }, resolve);
    });
  }
  render();
  setSaved("设置自动保存");
}

async function persist(immediate) {
  settings = clampSettings(readSettings());
  document.documentElement.dataset.theme = settings.theme === "dark" ? "dark" : "light";
  render();
  clearTimeout(saveTimer);
  const run = async () => {
    await chrome.storage.local.set({ [SETTINGS_KEY]: settings });
    setSaved("已保存 " + new Date().toLocaleTimeString("zh-CN", { hour12: false }));
  };
  if (immediate) await run();
  else saveTimer = setTimeout(run, 260);
}

function bind() {
  document.querySelectorAll("[data-setting]").forEach((input) => {
    input.addEventListener("change", () => persist(true));
  });

  $("resetSettings").addEventListener("click", async () => {
    settings = { ...DEFAULTS };
    await chrome.storage.local.set({ [SETTINGS_KEY]: settings });
    render();
    setSaved("已恢复默认设置");
    toast("已恢复默认设置");
  });

  $("exportJson").addEventListener("click", async () => {
    const response = await chrome.runtime.sendMessage({ type: "EXPORT_DATA" });
    if (!response || !response.ok) {
      toast("导出失败");
      return;
    }
    const payload = response.data;
    const counts = (payload.meta && payload.meta.counts) || {};
    if (!payload.products || !payload.products.length) {
      toast("选品库为空，没有可导出的数据");
      return;
    }
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = "coupang-lens-backup-" + new Date().toISOString().slice(0, 10) + ".json";
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
    toast(
      "已导出 " + payload.products.length + " 个商品 · " + (counts.snapshots || 0) + " 条快照 · " +
      (counts.reviews || 0) + " 条评论"
    );
  });

  $("importFile").addEventListener("change", async (event) => {
    const file = event.target.files && event.target.files[0];
    event.target.value = "";
    if (!file) return;
    await previewBackup(file);
  });

  $("restoreDialog").addEventListener("click", (event) => {
    const button = event.target.closest("[data-restore]");
    if (button) {
      const mode = button.getAttribute("data-restore");
      if (mode === "cancel") closeRestore();
      else runImport(mode);
      return;
    }
    if (event.target === $("restoreDialog")) closeRestore();
  });

  $("clearData").addEventListener("click", async () => {
    const ok = window.confirm("确定清空全部商品、价格历史和采集记录？\n\n清空前会先自动备份一份到 下载\\CoupangLens\\，之后可以用它恢复。");
    if (!ok) return;
    const backup = await sendBackground("AUTO_BACKUP", { force: true });
    if (!backup || !backup.ok || backup.skipped === "empty") {
      const proceed = window.confirm("自动备份没有成功，继续清空就没有退路了。仍要清空吗？");
      if (!proceed) return;
    }
    const response = await chrome.runtime.sendMessage({ type: "CLEAR_DATA" });
    if (response && response.ok) toast("本地数据已清空" + (backup && backup.ok && !backup.skipped ? "，已先备份到 下载\\CoupangLens\\" : ""));
    else toast("清空失败");
    await refreshDiagnostics();
    await refreshAutoBackup();
  });
}

function formatCount(value) {
  return new Intl.NumberFormat("zh-CN").format(Number(value) || 0);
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

function closeRestore() {
  pendingBackup = null;
  $("restoreDialog").hidden = true;
}

async function previewBackup(file) {
  try {
    const payload = JSON.parse(await readFileText(file));
    if (!payload || !Array.isArray(payload.products)) throw new Error("不是 Coupang Lens 的备份文件");
    pendingBackup = payload;
    const meta = payload.meta || {};
    const counts = meta.counts || {
      products: payload.products.length,
      snapshots: Array.isArray(payload.snapshots) ? payload.snapshots.length : 0,
      reviews: Array.isArray(payload.reviews) ? payload.reviews.length : 0
    };
    const rawDate = meta.exportedAt || payload.exportedAt;
    const date = rawDate ? new Date(rawDate) : null;
    $("restoreSummary").textContent =
      "备份时间 " +
      (date && !Number.isNaN(date.getTime()) ? date.toLocaleString("zh-CN", { hour12: false }) : "未知") +
      (meta.extensionVersion ? " · 版本 v" + meta.extensionVersion : "");

    const detail = $("restoreDetail");
    detail.textContent = "";
    for (const line of [
      "商品（选品库）" + formatCount(counts.products) + " 个",
      "趋势快照 " + formatCount(counts.snapshots) + " 条",
      "评论 " + formatCount(counts.reviews) + " 条"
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
    toast("读取备份失败：" + (error && error.message ? error.message : "文件格式不正确"));
  }
}

async function runImport(mode) {
  if (!pendingBackup) return;
  const payload = pendingBackup;
  const applySettings = $("restoreSettings").checked;
  pendingBackup = null;
  $("restoreDialog").hidden = true;
  toast("正在导入，商品多时可能需要几秒…");
  const response = await chrome.runtime.sendMessage({
    type: "IMPORT_DATA",
    payload,
    options: { mode, applySettings }
  });
  if (!response || !response.ok) {
    toast("导入失败：" + (response && response.error ? response.error : "请重试"));
    return;
  }
  const data = response.data;
  toast(
    (mode === "replace" ? "覆盖恢复完成：" : "合并导入完成：") +
    "商品 +" + data.products.added + " / 更新 " + data.products.updated +
    " · 快照 +" + data.snapshots.added + " · 评论 +" + data.reviews.added
  );
  if (data.settingsApplied) await load();
}

/* ---------- data safety: auto backup + diagnostics ---------- */

async function sendBackground(type, payload) {
  try {
    const response = await chrome.runtime.sendMessage({ type, ...(payload || {}) });
    if (!response || response.ok === false) throw new Error(response && response.error ? response.error : "请求失败");
    return response.data;
  } catch (error) {
    toast(error && error.message ? error.message : "后台请求失败");
    return null;
  }
}

function formatStamp(value) {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "—";
  return date.toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false });
}

async function refreshAutoBackup() {
  const hint = $("autoBackupHint");
  const record = await sendBackground("AUTO_BACKUP_STATUS");
  if (!record || !record.at) {
    hint.textContent = "还没有自动备份。点右侧「立即备份」会存一份到 下载\\CoupangLens\\，即使卸载扩展也能找回。";
    return;
  }
  hint.textContent =
    "上次备份 " + formatStamp(record.at) + " · " + formatCount(record.products) + " 个商品 / " +
    formatCount(record.snapshots) + " 条快照 · " + record.filename;
}

async function runAutoBackup() {
  const button = $("autoBackupBtn");
  button.disabled = true;
  button.textContent = "备份中…";
  const result = await sendBackground("AUTO_BACKUP", { force: true });
  button.disabled = false;
  button.textContent = "立即备份";
  if (result && result.ok && !result.skipped) {
    toast("已备份 " + formatCount(result.products) + " 个商品到 下载\\CoupangLens\\");
  } else if (result && result.skipped === "empty") {
    toast("选品库是空的，没有可备份的数据");
  } else {
    toast("备份失败：" + (result && result.error ? result.error : "请重试"));
  }
  await refreshAutoBackup();
}

async function refreshDiagnostics() {
  const body = $("diagBody");
  const hint = $("diagHint");
  const data = await sendBackground("DIAGNOSTICS");
  if (!data) {
    hint.textContent = "读取本地数据库失败，请重新加载扩展后再试";
    return;
  }
  const counts = data.counts || {};
  hint.textContent =
    "商品 " + formatCount(counts.products) + " · 快照 " + formatCount(counts.snapshots) +
    " · 评论 " + formatCount(counts.reviews);
  const range = data.snapshotRange || {};
  const rows = [
    ["商品（选品库）", formatCount(counts.products) + " 个"],
    ["其中有快照的", formatCount(data.productsWithSnapshots) + " 个"],
    ["还没有快照的", formatCount(data.productsWithoutSnapshots) + " 个", data.productsWithoutSnapshots > 0],
    ["趋势快照", formatCount(counts.snapshots) + " 条"],
    ["快照时间范围", range.oldest ? formatStamp(range.oldest) + " → " + formatStamp(range.newest) : "暂无快照"],
    ["评论", formatCount(counts.reviews) + " 条"],
    ["重复商品ID", formatCount(data.duplicateProductIds) + " 组", data.duplicateProductIds > 0],
    ["数据库", data.database + " · schema v" + data.schemaVersion]
  ];
  body.textContent = "";
  for (const [label, value, warn] of rows) {
    const row = document.createElement("div");
    row.className = "diag-row" + (warn ? " warn-row" : "");
    const l = document.createElement("span");
    l.textContent = label;
    const v = document.createElement("b");
    v.textContent = value;
    row.appendChild(l);
    row.appendChild(v);
    body.appendChild(row);
  }
  body.hidden = false;
}

async function refreshRestoreHint() {
  const banner = $("restoreHint");
  if (!banner) return;
  const hint = await sendBackground("RESTORE_HINT");
  if (!hint || !hint.filename) {
    banner.hidden = true;
    return;
  }
  $("restoreHintText").textContent =
    hint.filename + "（" + formatStamp(hint.at) + "）。选中这个文件导入，就能把卸载前的商品和趋势找回来。";
  banner.hidden = false;
  $("restoreHintFile").addEventListener("change", async (event) => {
    const file = event.target.files && event.target.files[0];
    event.target.value = "";
    if (!file) return;
    await previewBackup(file);
  });
}

load().then(async () => {
  bind();
  await refreshAutoBackup();
  await refreshDiagnostics();
  await refreshRestoreHint();
  $("autoBackupBtn").addEventListener("click", runAutoBackup);
  $("diagBtn").addEventListener("click", async () => {
    await refreshDiagnostics();
    await refreshAutoBackup();
  });
});












