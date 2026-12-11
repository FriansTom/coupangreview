/*
 * Coupang Lens — background service worker.
 * Stores the user's local product library in IndexedDB. No network calls,
 * no remote analytics, no account.
 */
"use strict";

const DB_NAME = "coupang-lens";
const DB_VERSION = 2;
const PRODUCTS = "products";
const SNAPSHOTS = "snapshots";
const REVIEWS = "reviews";
const TRANSLATIONS = "translations";
const SETTINGS_KEY = "cl:settings";
const BACKUP_SCHEMA = 3;
const BACKUP_APP = "coupang-lens";

const DEFAULT_SETTINGS = {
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

/* Fields that only exist in memory and must never be persisted. */
const TRANSIENT_FIELDS = new Set(["card", "cardText", "raw", "_reviewVelocity"]);

/*
 * A product row is rebuilt from several sources (search card, detail fetch,
 * background refetch). Only fields that actually carry a value may overwrite
 * what is already stored, otherwise "记录前100" would blank out a seller or
 * rating that was collected earlier.
 */
function hasValue(value) {
  if (value === undefined || value === null) return false;
  if (typeof value === "string") return value.trim() !== "";
  if (typeof value === "number") return Number.isFinite(value);
  if (Array.isArray(value)) return value.length > 0;
  return true;
}

function mergeProduct(base, patch) {
  const output = { ...(base || {}) };
  for (const key of Object.keys(patch || {})) {
    if (TRANSIENT_FIELDS.has(key)) continue;
    if (!hasValue(patch[key])) continue;
    output[key] = patch[key];
  }
  return output;
}

function openDB() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(PRODUCTS)) {
        const store = db.createObjectStore(PRODUCTS, { keyPath: "key" });
        store.createIndex("updatedAt", "updatedAt", { unique: false });
        store.createIndex("categoryId", "categoryId", { unique: false });
        store.createIndex("productId", "productId", { unique: false });
      }
      if (!db.objectStoreNames.contains(SNAPSHOTS)) {
        const store = db.createObjectStore(SNAPSHOTS, { keyPath: "id", autoIncrement: true });
        store.createIndex("key", "key", { unique: false });
        store.createIndex("ts", "ts", { unique: false });
      }
      if (!db.objectStoreNames.contains(REVIEWS)) {
        const store = db.createObjectStore(REVIEWS, { keyPath: "id" });
        store.createIndex("productId", "productId", { unique: false });
        store.createIndex("date", "date", { unique: false });
        store.createIndex("rating", "rating", { unique: false });
      }
      if (!db.objectStoreNames.contains(TRANSLATIONS)) {
        db.createObjectStore(TRANSLATIONS, { keyPath: "key" });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function transactionDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error("transaction aborted"));
  });
}

function requestResult(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function getProduct(key) {
  const db = await openDB();
  const tx = db.transaction(PRODUCTS, "readonly");
  return requestResult(tx.objectStore(PRODUCTS).get(key));
}

async function getSnapshots(key, days) {
  const db = await openDB();
  const tx = db.transaction(SNAPSHOTS, "readonly");
  const store = tx.objectStore(SNAPSHOTS);
  const rows = await requestResult(store.index("key").getAll(key));
  const cutoff = Date.now() - Math.max(1, days || 90) * 86400000;
  return rows
    .filter((row) => row.ts >= cutoff)
    .sort((a, b) => a.ts - b.ts);
}

async function findProduct(productId) {
  const raw = String(productId == null ? "" : productId).trim();
  if (!raw) return null;
  const db = await openDB();
  const tx = db.transaction(PRODUCTS, "readonly");
  const index = tx.objectStore(PRODUCTS).index("productId");
  let rows = await requestResult(index.getAll(raw));
  if (!rows.length) {
    const numeric = Number(raw);
    if (Number.isFinite(numeric) && String(numeric) === raw) rows = await requestResult(index.getAll(numeric));
  }
  if (!rows.length) return null;
  rows.sort((a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")));
  return rows[0];
}

async function saveProduct(product) {
  if (!product || !product.productId) throw new Error("productId required");
  const now = Date.now();
  const key = product.key || String(product.productId) + ":" + (product.vendorItemId || "");
  const existing = await getProduct(key);
  const firstSeenAt = existing && existing.firstSeenAt ? existing.firstSeenAt : product.firstSeenAt || new Date(now).toISOString();

  const merged = mergeProduct(existing, product);
  merged.key = key;
  merged.productId = merged.productId || product.productId;
  merged.firstSeenAt = firstSeenAt;
  merged.lastSeenAt = new Date(now).toISOString();
  merged.updatedAt = new Date(now).toISOString();
  if (!merged.listedAt && existing && existing.listedAt) merged.listedAt = existing.listedAt;

  const db = await openDB();
  const tx = db.transaction([PRODUCTS, SNAPSHOTS], "readwrite");
  tx.objectStore(PRODUCTS).put(merged);

  let shouldSnapshot = !existing;
  if (existing) {
    const lastTs = existing.lastSnapshotAt ? new Date(existing.lastSnapshotAt).getTime() : 0;
    // Normalise with `|| 0` so missing fields (NaN) do not look like a change.
    const priceChanged = (Number(existing.price) || 0) !== (Number(merged.price) || 0);
    const reviewChanged = (Number(existing.reviewCount) || 0) !== (Number(merged.reviewCount) || 0);
    const rankChanged = (Number(existing.searchRank) || 0) !== (Number(merged.searchRank) || 0);
    const stale = now - lastTs > 6 * 3600 * 1000;
    shouldSnapshot = stale || priceChanged || reviewChanged || rankChanged;
  }
  if (shouldSnapshot) {
    tx.objectStore(SNAPSHOTS).add({
      key,
      ts: now,
      price: Number(merged.price) || null,
      originalPrice: Number(merged.originalPrice) || null,
      reviewCount: Number(merged.reviewCount) || null,
      rating: Number(merged.rating) || null,
      parentSales30d: Number(merged.parentSales30d) || null,
      smallRank: Number(merged.smallRank) || null,
      searchRank: Number(merged.searchRank) || null
    });
    merged.lastSnapshotAt = new Date(now).toISOString();
    tx.objectStore(PRODUCTS).put(merged);
  }

  await transactionDone(tx);
  const history = await getSnapshots(key, 90);
  return { product: merged, history };
}

async function listProducts(options) {
  const opts = options || {};
  const db = await openDB();
  const tx = db.transaction(PRODUCTS, "readonly");
  const rows = await requestResult(tx.objectStore(PRODUCTS).getAll());
  const sorted = rows.sort((a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")));
  // No default cap: a library full of batch-recorded search cards can easily
  // exceed a few hundred rows, and silently cutting the tail made the history
  // page look like older products had been deleted. Pages that really want a
  // slice pass `limit` explicitly.
  const requested = Number(opts.limit);
  const limit = Number.isFinite(requested) && requested > 0 ? Math.min(20000, Math.floor(requested)) : sorted.length;
  return sorted.slice(0, limit);
}

/* How many snapshots each product key has — used by the history picker so a
 * product without any history is labelled instead of opening a blank chart. */
async function snapshotCounts() {
  const db = await openDB();
  const tx = db.transaction(SNAPSHOTS, "readonly");
  const store = tx.objectStore(SNAPSHOTS);
  const counts = {};
  await new Promise((resolve, reject) => {
    const request = store.openCursor();
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) {
        resolve();
        return;
      }
      const row = cursor.value || {};
      const key = String(row.key || "");
      if (key) counts[key] = (counts[key] || 0) + 1;
      cursor.continue();
    };
    request.onerror = () => reject(request.error);
  });
  return counts;
}

/* Read-only health report: what is actually stored, without changing anything. */
async function diagnostics() {
  const products = await readAllRows(PRODUCTS);
  const snapshots = await readAllRows(SNAPSHOTS);
  const reviews = await readAllRows(REVIEWS);
  const perKey = {};
  let oldestTs = null;
  let newestTs = null;
  for (const row of snapshots) {
    const key = String((row && row.key) || "");
    if (key) perKey[key] = (perKey[key] || 0) + 1;
    const ts = Number(row && row.ts);
    if (!Number.isFinite(ts)) continue;
    if (oldestTs == null || ts < oldestTs) oldestTs = ts;
    if (newestTs == null || ts > newestTs) newestTs = ts;
  }
  const byProductId = new Map();
  let missingFirstSeen = 0;
  let withoutSnapshots = 0;
  for (const product of products) {
    const id = String((product && product.productId) || "");
    if (id) byProductId.set(id, (byProductId.get(id) || 0) + 1);
    if (!product || !product.firstSeenAt) missingFirstSeen += 1;
    if (!perKey[String((product && product.key) || "")]) withoutSnapshots += 1;
  }
  let duplicateProductIds = 0;
  for (const count of byProductId.values()) {
    if (count > 1) duplicateProductIds += 1;
  }
  const ranked = products
    .map((product) => ({
      key: String((product && product.key) || ""),
      title: String((product && product.title) || ""),
      snapshots: perKey[String((product && product.key) || "")] || 0,
      firstSeenAt: (product && product.firstSeenAt) || null
    }))
    .sort((a, b) => b.snapshots - a.snapshots)
    .slice(0, 10);
  return {
    version: chrome.runtime.getManifest().version,
    generatedAt: new Date().toISOString(),
    database: DB_NAME,
    schemaVersion: DB_VERSION,
    counts: {
      products: products.length,
      snapshots: snapshots.length,
      reviews: reviews.length,
      distinctProductIds: byProductId.size
    },
    productsWithSnapshots: products.length - withoutSnapshots,
    productsWithoutSnapshots: withoutSnapshots,
    duplicateProductIds,
    missingFirstSeen,
    snapshotRange: {
      oldest: oldestTs == null ? null : new Date(oldestTs).toISOString(),
      newest: newestTs == null ? null : new Date(newestTs).toISOString()
    },
    topProducts: ranked
  };
}

async function stats() {
  const db = await openDB();
  const tx = db.transaction(PRODUCTS, "readonly");
  const rows = await requestResult(tx.objectStore(PRODUCTS).getAll());
  const today = new Date().toISOString().slice(0, 10);
  let todayCount = 0;
  let sales30d = 0;
  const brands = new Set();
  for (const row of rows) {
    if (!row.firstSeenAt) continue;
    if (String(row.firstSeenAt).slice(0, 10) === today) todayCount += 1;
    if (Number.isFinite(Number(row.parentSales30d))) sales30d += Number(row.parentSales30d);
    if (row.brand) brands.add(String(row.brand).toLowerCase());
  }
  return {
    total: rows.length,
    today: todayCount,
    brands: brands.size,
    sales30d
  };
}

async function readAllRows(storeName) {
  const db = await openDB();
  const tx = db.transaction(storeName, "readonly");
  return requestResult(tx.objectStore(storeName).getAll());
}

async function readBackupSettings(includeApiKey) {
  try {
    const stored = await chrome.storage.local.get(SETTINGS_KEY);
    const value = stored && stored[SETTINGS_KEY];
    if (!value) return null;
    const copy = { ...value };
    // The backup file travels between machines (USB, chat, cloud drive), so the
    // API key is stripped unless the user explicitly asks for it.
    if (!includeApiKey) copy.aiApiKey = "";
    return copy;
  } catch (_error) {
    return null;
  }
}

async function exportAll(options) {
  const opts = options || {};
  const products = await readAllRows(PRODUCTS);
  const snapshotRows = await readAllRows(SNAPSHOTS);
  const reviews = await readAllRows(REVIEWS);
  const snapshots = snapshotRows.map((row) => {
    const copy = { ...row };
    delete copy.id;
    return copy;
  });
  let extensionVersion = "";
  try {
    extensionVersion = chrome.runtime.getManifest().version;
  } catch (_error) {
    extensionVersion = "";
  }
  const exportedAt = new Date().toISOString();
  return {
    meta: {
      app: BACKUP_APP,
      schema: BACKUP_SCHEMA,
      extensionVersion,
      exportedAt,
      counts: {
        products: products.length,
        snapshots: snapshots.length,
        reviews: reviews.length
      }
    },
    exportedAt,
    version: 2,
    products,
    snapshots,
    reviews,
    settings: await readBackupSettings(Boolean(opts.includeApiKey))
  };
}

/* ---------- automatic backup into the Downloads folder ----------
 * Extension storage (IndexedDB + chrome.storage) is deleted when the extension
 * is removed or reloaded under a new folder, so "uninstall, then load the new
 * build" used to wipe the whole library. This pushes a full JSON snapshot into
 * <Downloads>/CoupangLens once a day. That file lives outside the extension and
 * therefore survives uninstall, profile resets and re-installing.
 */
const AUTO_BACKUP_KEY = "cl:auto-backup";
const AUTO_BACKUP_ALARM = "cl:auto-backup";
const AUTO_BACKUP_FOLDER = "CoupangLens";
const RESTORE_HINT_KEY = "cl:restore-hint";
const OFFSCREEN_PATH = "src/offscreen/offscreen.html";

async function ensureOffscreen() {
  if (!chrome.offscreen || typeof chrome.offscreen.createDocument !== "function") return false;
  try {
    const has = typeof chrome.offscreen.hasDocument === "function" ? await chrome.offscreen.hasDocument() : false;
    if (has) return true;
    await chrome.offscreen.createDocument({
      url: OFFSCREEN_PATH,
      reasons: ["BLOBS"],
      justification: "Create a blob URL so the JSON backup can be saved to the Downloads folder."
    });
    return true;
  } catch (error) {
    const message = String(error && error.message ? error.message : error);
    // A concurrent call may have created the document already.
    return /single offscreen|already/i.test(message);
  }
}

function makeBlobUrl(text) {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage({ type: "OFFSCREEN_BLOB", text }, (response) => {
        if (chrome.runtime.lastError) {
          resolve(null);
          return;
        }
        resolve(response && response.url ? response.url : null);
      });
    } catch (_error) {
      resolve(null);
    }
  });
}

async function readAutoBackupRecord() {
  try {
    const stored = await chrome.storage.local.get(AUTO_BACKUP_KEY);
    return (stored && stored[AUTO_BACKUP_KEY]) || null;
  } catch (_error) {
    return null;
  }
}

async function autoBackup(options) {
  const opts = options || {};
  if (!chrome.downloads || typeof chrome.downloads.download !== "function") {
    return { ok: false, error: "当前浏览器不支持自动备份，请用「导出 JSON」手动备份" };
  }
  const last = await readAutoBackupRecord();
  const now = Date.now();
  if (!opts.force && last && now - Number(last.at || 0) < 20 * 3600 * 1000) {
    return { ok: true, skipped: "recent", last };
  }
  const payload = await exportAll({ includeApiKey: false });
  if (!payload.products.length) {
    return { ok: true, skipped: "empty", last };
  }
  const text = JSON.stringify(payload);
  const ready = await ensureOffscreen();
  const url = ready ? await makeBlobUrl(text) : null;
  if (!url) return { ok: false, error: "生成备份文件失败，请用「导出 JSON」手动备份" };
  const stamp = new Date().toISOString().slice(0, 10);
  const filename = AUTO_BACKUP_FOLDER + "/coupang-lens-auto-" + stamp + ".json";
  let downloadId = null;
  try {
    downloadId = await chrome.downloads.download({ url, filename, saveAs: false, conflictAction: "overwrite" });
  } catch (error) {
    return { ok: false, error: String(error && error.message ? error.message : error) };
  }
  const record = {
    at: now,
    downloadId,
    filename,
    products: payload.products.length,
    snapshots: payload.snapshots.length,
    reviews: payload.reviews.length,
    bytes: text.length
  };
  await chrome.storage.local.set({ [AUTO_BACKUP_KEY]: record });
  return { ok: true, ...record };
}

/* After a reinstall the library is empty. Look for yesterday's auto backup in
 * the download history so the options page can offer a one-click way back. */
async function detectRestoreHint() {
  if (!chrome.downloads || typeof chrome.downloads.search !== "function") return null;
  const products = await readAllRows(PRODUCTS);
  if (products.length) return null;
  let found = [];
  try {
    found = await chrome.downloads.search({
      filenameRegex: "coupang-lens-auto-\\d{4}-\\d{2}-\\d{2}\\.json$",
      limit: 10,
      orderBy: ["-startTime"]
    });
  } catch (_error) {
    return null;
  }
  const hit = (found || []).find((item) => item && item.filename && item.exists !== false);
  if (!hit) return null;
  const hint = {
    filename: hit.filename,
    at: hit.startTime || null,
    detectedAt: new Date().toISOString()
  };
  try {
    await chrome.storage.local.set({ [RESTORE_HINT_KEY]: hint });
  } catch (_error) {
    /* hint is best-effort */
  }
  return hint;
}

async function clearAll() {
  const db = await openDB();
  const tx = db.transaction([PRODUCTS, SNAPSHOTS, REVIEWS, TRANSLATIONS], "readwrite");
  tx.objectStore(PRODUCTS).clear();
  tx.objectStore(SNAPSHOTS).clear();
  tx.objectStore(REVIEWS).clear();
  tx.objectStore(TRANSLATIONS).clear();
  await transactionDone(tx);
  try {
    const all = await chrome.storage.local.get(null);
    const cacheKeys = Object.keys(all).filter(
      (key) =>
        key.startsWith("cl:detail:") ||
        key.startsWith("cl:rank:") ||
        key.startsWith("cl:firstreview:") ||
        key === "cl:detail-cooldown"
    );
    if (cacheKeys.length) await chrome.storage.local.remove(cacheKeys);
  } catch (_error) {
    // Cache cleanup is best-effort; the product library is already cleared.
  }
  return true;
}

/*
 * Restores a backup from another machine.
 * - merge (default): keeps local rows, imported rows win where they have data.
 * - replace: wipes products / snapshots / reviews first, then restores.
 * Snapshots are deduplicated by key + ts so importing the same file twice does
 * not double the trend line.
 */
async function importAll(payload, options) {
  if (!payload || !Array.isArray(payload.products)) {
    throw new Error("备份文件格式不正确：缺少 products 列表");
  }
  const opts = options || {};
  const mode = opts.mode === "replace" ? "replace" : "merge";
  const existingProducts = new Map();
  const snapshotKeys = new Set();
  const reviewIds = new Set();

  if (mode === "merge") {
    for (const row of await readAllRows(PRODUCTS)) {
      if (row && row.key) existingProducts.set(String(row.key), row);
    }
    for (const row of await readAllRows(SNAPSHOTS)) {
      snapshotKeys.add(String(row.key) + "|" + Number(row.ts));
    }
    for (const row of await readAllRows(REVIEWS)) {
      reviewIds.add(String(row.id));
    }
  }

  const counts = {
    products: { added: 0, updated: 0, skipped: 0 },
    snapshots: { added: 0, skipped: 0 },
    reviews: { added: 0, skipped: 0 }
  };

  const db = await openDB();
  const tx = db.transaction([PRODUCTS, SNAPSHOTS, REVIEWS], "readwrite");
  const productsStore = tx.objectStore(PRODUCTS);
  const snapshotsStore = tx.objectStore(SNAPSHOTS);
  const reviewsStore = tx.objectStore(REVIEWS);

  if (mode === "replace") {
    productsStore.clear();
    snapshotsStore.clear();
    reviewsStore.clear();
  }

  for (const row of payload.products) {
    if (!row || (!row.key && !row.productId)) {
      counts.products.skipped += 1;
      continue;
    }
    const key = row.key || String(row.productId) + ":" + (row.vendorItemId || "");
    const existing = existingProducts.get(String(key));
    const merged = mode === "replace" ? { ...row } : mergeProduct(existing, row);
    merged.key = key;
    if (row.firstSeenAt) merged.firstSeenAt = row.firstSeenAt;
    productsStore.put(merged);
    if (existing) counts.products.updated += 1;
    else counts.products.added += 1;
  }

  if (Array.isArray(payload.snapshots)) {
    for (const row of payload.snapshots) {
      if (!row || !row.key || !row.ts) {
        counts.snapshots.skipped += 1;
        continue;
      }
      const signature = String(row.key) + "|" + Number(row.ts);
      if (mode !== "replace" && snapshotKeys.has(signature)) {
        counts.snapshots.skipped += 1;
        continue;
      }
      snapshotsStore.add({
        key: row.key,
        ts: Number(row.ts),
        price: row.price == null ? null : Number(row.price) || null,
        originalPrice: row.originalPrice == null ? null : Number(row.originalPrice) || null,
        reviewCount: row.reviewCount == null ? null : Number(row.reviewCount) || null,
        rating: row.rating == null ? null : Number(row.rating) || null,
        parentSales30d: row.parentSales30d == null ? null : Number(row.parentSales30d) || null,
        smallRank: row.smallRank == null ? null : Number(row.smallRank) || null,
        searchRank: row.searchRank == null ? null : Number(row.searchRank) || null
      });
      snapshotKeys.add(signature);
      counts.snapshots.added += 1;
    }
  }

  if (Array.isArray(payload.reviews)) {
    for (const row of payload.reviews) {
      if (!row || !row.id) {
        counts.reviews.skipped += 1;
        continue;
      }
      if (mode !== "replace" && reviewIds.has(String(row.id))) {
        counts.reviews.skipped += 1;
        continue;
      }
      reviewsStore.put(row);
      reviewIds.add(String(row.id));
      counts.reviews.added += 1;
    }
  }

  await transactionDone(tx);

  let settingsApplied = false;
  if (payload.settings && opts.applySettings !== false) {
    try {
      const stored = await chrome.storage.local.get(SETTINGS_KEY);
      const current = (stored && stored[SETTINGS_KEY]) || {};
      const next = { ...DEFAULT_SETTINGS, ...current, ...payload.settings };
      if (!payload.settings.aiApiKey) next.aiApiKey = current.aiApiKey || "";
      await chrome.storage.local.set({ [SETTINGS_KEY]: next });
      settingsApplied = true;
    } catch (_error) {
      settingsApplied = false;
    }
  }

  return {
    imported: counts.products.added + counts.products.updated,
    mode,
    settingsApplied,
    ...counts
  };
}

async function listReviews(productId) {
  const db = await openDB();
  const tx = db.transaction(REVIEWS, "readonly");
  const store = tx.objectStore(REVIEWS);
  const rows = productId
    ? await requestResult(store.index("productId").getAll(String(productId)))
    : await requestResult(store.getAll());
  return rows.sort((a, b) => String(b.date || "").localeCompare(String(a.date || "")));
}

async function saveReviews(reviews) {
  if (!Array.isArray(reviews) || !reviews.length) return { saved: 0, total: 0 };
  const productId = reviews[0].productId;
  const existing = productId ? await listReviews(productId) : [];
  const existingById = new Map(existing.map((review) => [review.id, review]));
  const db = await openDB();
  const tx = db.transaction(REVIEWS, "readwrite");
  const store = tx.objectStore(REVIEWS);
  let saved = 0;
  for (const review of reviews) {
    if (!review || !review.id) continue;
    const old = existingById.get(review.id);
    const merged = {
      ...(old || {}),
      ...review,
      translation: review.translation || (old && old.translation) || "",
      savedAt: new Date().toISOString()
    };
    store.put(merged);
    saved += 1;
  }
  await transactionDone(tx);
  return { saved, total: productId ? (await listReviews(productId)).length : saved };
}

async function clearReviews(productId) {
  const rows = productId ? await listReviews(productId) : [];
  const db = await openDB();
  const tx = db.transaction(REVIEWS, "readwrite");
  const store = tx.objectStore(REVIEWS);
  if (productId) {
    for (const row of rows) store.delete(row.id);
  } else {
    store.clear();
  }
  await transactionDone(tx);
  return true;
}

function textHash(text) {
  let hash = 5381;
  const value = String(text || "");
  for (let i = 0; i < value.length; i += 1) {
    hash = (hash * 33) ^ value.charCodeAt(i);
  }
  return (hash >>> 0).toString(36) + "-" + value.length;
}

function translationKey(text, target) {
  return String(target || "zh-CN") + ":" + textHash(text);
}

async function translateGoogle(text, target) {
  const url =
    "https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=" +
    encodeURIComponent(target || "zh-CN") +
    "&dt=t&q=" +
    encodeURIComponent(text);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const response = await fetch(url, { signal: controller.signal, headers: { Accept: "application/json" } });
    if (!response.ok) throw new Error("google HTTP " + response.status);
    const data = await response.json();
    if (!data || !data[0] || !Array.isArray(data[0])) return "";
    return data[0].map((segment) => (segment && segment[0]) || "").join("").trim();
  } finally {
    clearTimeout(timer);
  }
}

async function translateTexts(texts, target, provider) {
  const list = Array.isArray(texts) ? texts.map((text) => String(text || "")).filter(Boolean) : [];
  if (!list.length) return [];
  const langTarget = target || "zh-CN";
  const db = await openDB();
  const output = new Array(list.length).fill("");
  const pending = [];
  const lookupTx = db.transaction(TRANSLATIONS, "readonly");
  const lookupStore = lookupTx.objectStore(TRANSLATIONS);
  const lookups = await Promise.all(
    list.map((text, index) =>
      requestResult(lookupStore.get(translationKey(text, langTarget))).then((cached) => ({ index, text, cached }))
    )
  );
  for (const item of lookups) {
    if (item.cached && item.cached.text) output[item.index] = item.cached.text;
    else pending.push({ index: item.index, text: item.text, key: translationKey(item.text, langTarget) });
  }

  const records = [];
  const fallback = [];
  if ((provider || "google") === "google") {
    for (let i = 0; i < pending.length; i += 1) {
      const item = pending[i];
      try {
        const text = await translateGoogle(item.text, langTarget);
        if (text) {
          output[item.index] = text;
          records.push({
            key: item.key,
            source: item.text,
            text,
            target: langTarget,
            ts: Date.now()
          });
          await new Promise((resolve) => setTimeout(resolve, 120));
        } else {
          fallback.push(...pending.slice(i));
          break;
        }
      } catch (_error) {
        // Google may be blocked in some networks (including mainland China).
        // Stop trying it for this batch and use MyMemory for the rest.
        fallback.push(...pending.slice(i));
        break;
      }
    }
  } else {
    fallback.push(...pending);
  }

  // MyMemory has a short query limit; group short reviews with a delimiter.
  const batches = [];
  let current = [];
  let currentLength = 0;
  for (const item of fallback) {
    const length = item.text.length + 6;
    if (current.length && (current.length >= 4 || currentLength + length > 430)) {
      batches.push(current);
      current = [];
      currentLength = 0;
    }
    current.push(item);
    currentLength += length;
  }
  if (current.length) batches.push(current);

  const delimiter = "\n␟\n";
  for (const batch of batches) {
    try {
      const joined = batch.map((item) => item.text).join(delimiter);
      const url =
        "https://api.mymemory.translated.net/get?langpair=" +
        encodeURIComponent("ko|" + langTarget) +
        "&q=" +
        encodeURIComponent(joined);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 12000);
      let payload;
      try {
        const response = await fetch(url, {
          signal: controller.signal,
          headers: { Accept: "application/json" }
        });
        if (!response.ok) throw new Error("translate HTTP " + response.status);
        payload = await response.json();
      } finally {
        clearTimeout(timer);
      }
      const translated = payload && payload.responseData && payload.responseData.translatedText;
      if (!translated) continue;
      let parts = String(translated).split(/\s*␟\s*/);
      if (parts.length !== batch.length) {
        // Do not duplicate one translation across several reviews; leave them
        // untranslated so the next run can retry individually.
        continue;
      }
      for (let i = 0; i < batch.length; i += 1) {
        const text = String(parts[i] || "").trim();
        if (!text) continue;
        output[batch[i].index] = text;
        records.push({
          key: batch[i].key,
          source: batch[i].text,
          text,
          target: langTarget,
          ts: Date.now()
        });
      }
      await new Promise((resolve) => setTimeout(resolve, 220));
    } catch (_error) {
      // Keep original text when translation is unavailable; analysis still works.
    }
  }

  if (records.length) {
    const tx = db.transaction(TRANSLATIONS, "readwrite");
    const store = tx.objectStore(TRANSLATIONS);
    for (const record of records) store.put(record);
    await transactionDone(tx);
  }
  return output;
}

/*
 * Takes an even sample across star ratings instead of the newest 100 only.
 * Otherwise a product with thousands of old 5-star reviews and a recent wave of
 * 1-star complaints would be summarised as "no problems".
 */
function sampleReviews(reviews, limit) {
  const pool = (reviews || []).filter((review) => review && review.content);
  if (pool.length <= limit) return pool;
  const buckets = new Map();
  for (const review of pool) {
    const rating = Math.round(Number(review.rating));
    const key = Number.isFinite(rating) ? Math.min(5, Math.max(1, rating)) : 0;
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(review);
  }
  for (const bucket of buckets.values()) {
    bucket.sort((a, b) => String(b.date || "").localeCompare(String(a.date || "")));
  }
  const order = Array.from(buckets.keys()).sort((a, b) => b - a);
  const picked = [];
  while (picked.length < limit) {
    let added = false;
    for (const key of order) {
      const bucket = buckets.get(key);
      if (!bucket.length) continue;
      picked.push(bucket.shift());
      added = true;
      if (picked.length >= limit) break;
    }
    if (!added) break;
  }
  return picked.sort((a, b) => String(b.date || "").localeCompare(String(a.date || "")));
}

async function analyzeReviews(payload) {
  const endpoint = String((payload && payload.endpoint) || "").trim();
  const model = String((payload && payload.model) || "").trim();
  const apiKey = String((payload && payload.apiKey) || "").trim();
  const product = (payload && payload.product) || {};
  const sourceReviews = Array.isArray(payload && payload.reviews) ? payload.reviews : [];
  if (!endpoint || !model) throw new Error("请先在设置里填写 AI Endpoint 和模型");
  if (!/^https?:\/\//.test(endpoint)) throw new Error("AI Endpoint 必须是 http(s) 地址");
  if (!sourceReviews.length) throw new Error("没有可分析的评论");
  const needsKey = !/localhost|127\.0\.0\.1|ollama/i.test(endpoint);
  if (needsKey && !apiKey) throw new Error("请先在设置里填写 AI API Key");

  const sampled = sampleReviews(sourceReviews, 100).map((review) => ({
    rating: review.rating,
    date: review.date,
    option: review.option || "",
    content: String(review.content || "").slice(0, 320)
  }));
  const prompt = [
    "你是资深 Coupang 选品与产品经理。请基于下面的真实评论做中文分析。",
    "只输出一个 JSON 对象，不要 markdown，不要额外解释。",
    "JSON 结构：",
    '{"summary":"一句话总体判断","goodPoints":[{"point":"好评点","evidence":"评论依据"}],"badPoints":[{"point":"差评点","evidence":"评论依据"}],"userNeeds":["用户真实需求"],"opportunities":["产品/listing 改进机会"],"risks":["进入风险"],"keywords":["最重要的关键词"]}',
    "要求：goodPoints/badPoints 各 3-6 条；opportunities 3-6 条；要具体，不要空话；不要编造评论中没有的信息。",
    "商品标题：" + String(product.title || ""),
    "评论 JSON：",
    JSON.stringify(sampled)
  ].join("\n");

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 60000);
  try {
    const headers = { "Content-Type": "application/json", Accept: "application/json" };
    if (apiKey) headers.Authorization = "Bearer " + apiKey;
    const response = await fetch(endpoint, {
      method: "POST",
      headers,
      signal: controller.signal,
      body: JSON.stringify({
        model,
        temperature: 0.2,
        messages: [
          { role: "system", content: "你是严谨的电商评论分析师，只输出 JSON。" },
          { role: "user", content: prompt }
        ]
      })
    });
    if (!response.ok) {
      const errorText = await response.text();
      throw new Error("AI HTTP " + response.status + " " + errorText.slice(0, 180));
    }
    const data = await response.json();
    const raw =
      (data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content) ||
      (data && data.message && data.message.content) ||
      "";
    if (!raw) throw new Error("AI 返回为空");
    let parsed = null;
    const cleaned = String(raw)
      .replace(/^```(?:json)?\s*/i, "")
      .replace(/\s*```$/i, "")
      .trim();
    try {
      parsed = JSON.parse(cleaned);
    } catch (_error) {
      const start = cleaned.indexOf("{");
      const end = cleaned.lastIndexOf("}");
      if (start >= 0 && end > start) {
        try {
          parsed = JSON.parse(cleaned.slice(start, end + 1));
        } catch (_e) {
          parsed = null;
        }
      }
    }
    return { raw, parsed, reviewCount: sampled.length, model };
  } finally {
    clearTimeout(timer);
  }
}

async function ensureDefaults() {
  try {
    const result = await chrome.storage.local.get(SETTINGS_KEY);
    if (!result[SETTINGS_KEY]) {
      await chrome.storage.local.set({ [SETTINGS_KEY]: DEFAULT_SETTINGS });
    }
  } catch (_error) {
    // storage may be unavailable during first install; content script has defaults.
  }
}

function scheduleAutoBackup() {
  if (!chrome.alarms || typeof chrome.alarms.create !== "function") return;
  try {
    chrome.alarms.create(AUTO_BACKUP_ALARM, { delayInMinutes: 2, periodInMinutes: 360 });
  } catch (_error) {
    /* alarms are best-effort */
  }
}

if (chrome.alarms && chrome.alarms.onAlarm && typeof chrome.alarms.onAlarm.addListener === "function") {
  chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm && alarm.name === AUTO_BACKUP_ALARM) autoBackup().catch(() => {});
  });
}

if (chrome.runtime.onStartup && typeof chrome.runtime.onStartup.addListener === "function") {
  chrome.runtime.onStartup.addListener(() => {
    scheduleAutoBackup();
    autoBackup().catch(() => {});
    detectRestoreHint().catch(() => {});
  });
}

chrome.runtime.onInstalled.addListener(() => {
  ensureDefaults();
  scheduleAutoBackup();
  detectRestoreHint().catch(() => {});
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || !message.type) return false;
  // The offscreen document owns this one; the worker must stay silent or it
  // would answer first with "unknown message".
  if (message.type === "OFFSCREEN_BLOB") return false;
  const respond = (promise) => {
    promise
      .then((data) => sendResponse({ ok: true, data }))
      .catch((error) => sendResponse({ ok: false, error: String(error && error.message ? error.message : error) }));
    return true;
  };

  switch (message.type) {
    case "PRODUCT_SAVE":
      return respond(saveProduct(message.product));
    case "PRODUCT_GET":
      return respond(getProduct(message.key));
    case "PRODUCT_FIND":
      return respond(findProduct(message.productId));
    case "PRODUCT_LIST":
      return respond(listProducts(message.options));
    case "SNAPSHOT_COUNTS":
      return respond(snapshotCounts());
    case "DIAGNOSTICS":
      return respond(diagnostics());
    case "AUTO_BACKUP":
      return respond(autoBackup({ force: Boolean(message.force) }));
    case "AUTO_BACKUP_STATUS":
      return respond(readAutoBackupRecord());
    case "RESTORE_HINT":
      return respond(detectRestoreHint());
    case "HISTORY":
      return respond(getSnapshots(message.key, message.days));
    case "STATS":
      return respond(stats());
    case "EXPORT_DATA":
      return respond(exportAll(message.options));
    case "REVIEWS_SAVE":
      return respond(saveReviews(message.reviews));
    case "REVIEWS_LIST":
      return respond(listReviews(message.productId));
    case "REVIEWS_CLEAR":
      return respond(clearReviews(message.productId));
    case "TRANSLATE_TEXTS":
      return respond(translateTexts(message.texts, message.target, message.provider));
    case "AI_ANALYZE":
      return respond(analyzeReviews(message));
    case "OPEN_TAB":
      return respond(
        chrome.tabs.create({ url: message.url, active: true }).then((tab) => ({ tabId: tab.id }))
      );
    case "OPEN_HISTORY": {
      const params = new URLSearchParams({
        key: String(message.key || ""),
        metric: String(message.metric || "parentSales30d"),
        period: String(message.period || "week")
      });
      const url = chrome.runtime.getURL("src/history/history.html") + "?" + params.toString();
      return respond(chrome.tabs.create({ url, active: true }).then((tab) => ({ tabId: tab.id })));
    }
    case "OPEN_REVIEWS": {
      const params = new URLSearchParams({
        key: String(message.key || ""),
        productId: String(message.productId || ""),
        vendorItemId: String(message.vendorItemId || "")
      });
      const url = chrome.runtime.getURL("src/reviews/reviews.html") + "?" + params.toString();
      return respond(chrome.tabs.create({ url, active: true }).then((tab) => ({ tabId: tab.id })));
    }
    case "CLEAR_DATA":
      return respond(clearAll());
    case "IMPORT_DATA":
      return respond(importAll(message.payload, message.options));
    case "PING":
      sendResponse({ ok: true, data: { version: chrome.runtime.getManifest().version } });
      return true;
    default:
      return false;
  }
});













