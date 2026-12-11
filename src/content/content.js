/*
 * Coupang Lens — content script.
 *
 * The extension only reads pages the user is already viewing. It never buys,
 * logs in, or sends product data to a remote server.
 */
(function () {
  "use strict";

  const P = window.CoupangLensParser;
  if (!P) return;

  const VERSION = (function () {
    try {
      return chrome.runtime.getManifest().version;
    } catch (_error) {
      return "0.7.1";
    }
  })();
  const HOST_ID = "coupang-lens-root";
  const STORAGE_SETTINGS = "cl:settings";
  const CACHE_PREFIX = "cl:detail:";
  const COOLDOWN_KEY = "cl:detail-cooldown";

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

  const state = {
    settings: { ...DEFAULT_SETTINGS },
    route: null,
    host: null,
    shadow: null,
    panel: null,
    fab: null,
    notice: null,
    detail: null,
    detailKey: null,
    detailHistory: [],
    recordInfo: null,
    cards: new Map(),
    cardQueue: [],
    activeEnrich: 0,
    blockedDetailCount: 0,
    batchButton: null,
    collectingReviews: false,
    recordingSearch: false,
    scanTimer: null,
    routeTimer: null,
    searchReadyAt: 0,
    initialScanTimer: null,
    observer: null,
    intersectObserver: null,
    lastUrl: location.href,
    destroyed: false
  };

  /* ------------------------------------------------------------------ */
  /* Small helpers                                                       */
  /* ------------------------------------------------------------------ */

  function h(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = String(text);
    return node;
  }

  function setText(node, value) {
    if (node) node.textContent = value == null || value === "" ? "—" : String(value);
  }

  function formatNumber(value) {
    if (value == null || !Number.isFinite(Number(value))) return "—";
    return new Intl.NumberFormat("ko-KR").format(Number(value));
  }

  function formatPrice(value) {
    if (value == null || !Number.isFinite(Number(value))) return "—";
    return "₩" + new Intl.NumberFormat("ko-KR").format(Number(value));
  }

  function formatCompact(value) {
    if (value == null || !Number.isFinite(Number(value))) return "—";
    const n = Number(value);
    if (n >= 10000) return (n / 10000).toFixed(n >= 100000 ? 0 : 1).replace(/\.0$/, "") + "万";
    return formatNumber(n);
  }

  function formatDate(value) {
    if (!value) return "—";
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return String(value);
    return date.toISOString().slice(0, 10);
  }

  function truncate(value, length) {
    const text = String(value || "");
    return text.length > length ? text.slice(0, length - 1) + "…" : text;
  }

  /* Days tracked since the first record, with automatic unit switching. */
  function trackedDays(firstSeenAt) {
    if (!firstSeenAt) return null;
    const ts = new Date(firstSeenAt).getTime();
    if (!Number.isFinite(ts)) return null;
    return Math.max(0, Math.floor((Date.now() - ts) / 86400000));
  }

  function formatTracking(days) {
    if (days == null) return "—";
    if (days < 1) return "今天";
    if (days < 14) return days + " 天";
    if (days < 60) return Math.floor(days / 7) + " 周";
    if (days < 730) return Math.floor(days / 30) + " 个月";
    return (days / 365).toFixed(1).replace(/\.0$/, "") + " 年";
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function storageGet(keys) {
    return new Promise((resolve) => {
      try {
        chrome.storage.local.get(keys, (result) => resolve(result || {}));
      } catch (_error) {
        resolve({});
      }
    });
  }

  function storageSet(values) {
    return new Promise((resolve) => {
      try {
        chrome.storage.local.set(values, () => resolve(true));
      } catch (_error) {
        resolve(false);
      }
    });
  }

  function storageRemove(keys) {
    return new Promise((resolve) => {
      try {
        chrome.storage.local.remove(keys, () => resolve(true));
      } catch (_error) {
        resolve(false);
      }
    });
  }

  async function sendBackground(type, payload) {
    if (typeof chrome === "undefined" || !chrome.runtime || !chrome.runtime.id) return null;
    try {
      const response = await chrome.runtime.sendMessage({ type, ...(payload || {}) });
      if (!response || response.ok === false) return null;
      return response.data;
    } catch (_error) {
      return null;
    }
  }

  function productCacheKey(productId, vendorItemId) {
    return CACHE_PREFIX + productId + ":" + (vendorItemId || "");
  }

  /* ------------------------------------------------------------------ */
  /* Settings                                                            */
  /* ------------------------------------------------------------------ */

  async function loadSettings() {
    const result = await storageGet(STORAGE_SETTINGS);
    const stored = result[STORAGE_SETTINGS] || {};
    state.settings = { ...DEFAULT_SETTINGS, ...stored };
    // 0.1.0 shipped with the experimental review probe enabled and the old
    // request concurrency. Migrate existing installs once.
    if (Number(stored.settingsVersion || 0) < 3) {
      state.settings.probeFirstReview = false;
      state.settings.concurrency = 1;
      state.settings.settingsVersion = 3;
      await storageSet({ [STORAGE_SETTINGS]: state.settings });
    }
    if (Number(stored.settingsVersion || 0) < 4) {
      state.settings.reviewPages = 0;
      state.settings.maxReviews = 0;
      state.settings.settingsVersion = 4;
      await storageSet({ [STORAGE_SETTINGS]: state.settings });
    }
    if (Number(stored.settingsVersion || 0) < 5) {
      state.settings.maxCards = 30;
      state.settings.settingsVersion = 5;
      await storageSet({ [STORAGE_SETTINGS]: state.settings });
    }
    if (Number(stored.settingsVersion || 0) < 6) {
      state.settings.notifyRecorded = true;
      state.settings.settingsVersion = 6;
      await storageSet({ [STORAGE_SETTINGS]: state.settings });
    }
    return state.settings;
  }

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local" || !changes[STORAGE_SETTINGS]) return;
    state.settings = { ...DEFAULT_SETTINGS, ...(changes[STORAGE_SETTINGS].newValue || {}) };
    applySettings();
  });

  function isLightTheme() {
    return state.settings.theme !== "dark";
  }

  function applyTheme() {
    const light = isLightTheme();
    if (state.panel) state.panel.classList.toggle("cl-light", light);
    if (state.fab) state.fab.classList.toggle("cl-light", light);
    if (state.notice) state.notice.classList.toggle("cl-light", light);
    for (const entry of state.cards.values()) {
      for (const node of entryNodes(entry)) node.wrapper.classList.toggle("cl-light", light);
    }
  }

  function applySettings() {
    applyTheme();
    if (!state.settings.enabled) {
      removeSearchCards();
      removeInlineSku();
      hidePanel();
      if (state.fab) state.fab.hidden = true;
      return;
    }
    if (state.fab) state.fab.hidden = state.route !== "detail";
    if (state.route === "search") {
      if (state.settings.showCards) scanSearch();
      else removeSearchCards();
      hidePanel();
      removeInlineSku();
    } else if (state.route === "detail") {
      if (state.settings.showPanel) showPanel();
      else hidePanel();
      if (state.detail) refreshSkuSplit(state.detail);
    }
  }

  /* ------------------------------------------------------------------ */
  /* Network                                                             */
  /* ------------------------------------------------------------------ */

  async function fetchText(url, timeoutMs) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs || 15000);
    try {
      const response = await fetch(url, {
        credentials: "include",
        cache: "no-store",
        signal: controller.signal,
        referrerPolicy: "strict-origin-when-cross-origin",
        headers: {
          Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
          "Accept-Language": "ko-KR,ko;q=0.9,zh-CN;q=0.8,zh;q=0.7"
        }
      });
      if (!response.ok) throw new Error("HTTP " + response.status);
      return await response.text();
    } finally {
      clearTimeout(timer);
    }
  }

  function canonicalProductUrl(entry) {
    const info = P.parseProductUrl(entry.trackedUrl || entry.url) || {};
    const productId = info.productId || entry.productId;
    if (!productId) return entry.trackedUrl || entry.url;
    const itemId = info.itemId || entry.itemId || "";
    const vendorItemId = info.vendorItemId || entry.vendorItemId || "";
    const params = new URLSearchParams();
    if (itemId) params.set("itemId", itemId);
    if (vendorItemId) params.set("vendorItemId", vendorItemId);
    const query = params.toString();
    return "https://www.coupang.com/vp/products/" + productId + (query ? "?" + query : "");
  }

  function fetchViaIframe(url, timeoutMs) {
    return new Promise((resolve, reject) => {
      const iframe = document.createElement("iframe");
      iframe.setAttribute("aria-hidden", "true");
      iframe.setAttribute("sandbox", "allow-same-origin");
      iframe.setAttribute("referrerpolicy", "strict-origin-when-cross-origin");
      iframe.style.cssText =
        "position:fixed;left:-9999px;top:0;width:2px;height:2px;opacity:0;pointer-events:none;border:0";
      let settled = false;
      const finish = (error, html) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        iframe.remove();
        if (error) reject(error);
        else resolve(html);
      };
      const timer = setTimeout(() => finish(new Error("iframe timeout")), timeoutMs || 12000);
      iframe.addEventListener(
        "load",
        () => {
          setTimeout(() => {
            try {
              const doc = iframe.contentDocument;
              const html = doc && doc.documentElement ? doc.documentElement.outerHTML : "";
              if (!html || html.length < 500) finish(new Error("iframe empty"));
              else finish(null, html);
            } catch (error) {
              finish(error);
            }
          }, 350);
        },
        { once: true }
      );
      iframe.src = url;
      document.body.appendChild(iframe);
    });
  }

  async function fetchDetail(entry) {
    const canonical = canonicalProductUrl(entry);
    const original = entry.trackedUrl || entry.url;
    const candidates = canonical === original ? [canonical] : [canonical, original];
    let lastError = null;
    for (const url of candidates) {
      try {
        const html = await fetchText(url, 15000);
        if (!html || html.length < 500) throw new Error("empty response");
        if (/Access Denied|errors\.edgesuite\.net/i.test(html) && html.length < 6000) {
          throw new Error("access denied");
        }
        const doc = new DOMParser().parseFromString(html, "text/html");
        const data = P.parseDetail(doc, url);
        if (!data.productId) throw new Error("product id missing");
        if (data.pageError === "access_denied") throw new Error("access_denied");
        return data;
      } catch (error) {
        lastError = error;
      }
    }

    // Coupang sometimes blocks XHR/fetch to product pages but still permits a
    // same-origin iframe navigation. The sandbox keeps the framed app from
    // running scripts while allowing us to read the server-rendered document.
    for (const url of candidates) {
      try {
        const html = await fetchViaIframe(url, 12000);
        const doc = new DOMParser().parseFromString(html, "text/html");
        const data = P.parseDetail(doc, url);
        if (data.productId && data.pageError !== "access_denied") return data;
        lastError = new Error("access_denied");
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError || new Error("detail fetch failed");
  }

  /* ------------------------------------------------------------------ */
  /* Panel shell (shadow DOM)                                            */
  /* ------------------------------------------------------------------ */

  const PANEL_CSS = `
    :host { all: initial; }
    * { box-sizing: border-box; }
    .cl-shell {
      --ink: #e8eefc;
      --muted: #93a2bd;
      --muted-2: #6b7b96;
      --bg: #0b1220;
      --bg-2: #101a2e;
      --line: rgba(148, 163, 184, .16);
      --cyan: #22d3ee;
      --coral: #fb7185;
      --amber: #fbbf24;
      --green: #34d399;
      pointer-events: auto;
      font-family: "Pretendard", "Noto Sans KR", "Malgun Gothic", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      color: var(--ink);
      position: fixed;
      top: 88px;
      right: 20px;
      width: 388px;
      max-width: calc(100vw - 24px);
      max-height: calc(100vh - 112px);
      z-index: 2147483646;
      display: flex;
      flex-direction: column;
      border-radius: 18px;
      background: linear-gradient(160deg, #0e1729 0%, #0b1220 58%, #0a101c 100%);
      border: 1px solid rgba(148, 163, 184, .22);
      box-shadow: 0 24px 70px rgba(0, 0, 0, .48), 0 0 0 1px rgba(34, 211, 238, .06) inset;
      overflow: hidden;
      animation: cl-in .22s cubic-bezier(.2,.8,.2,1);
    }
    @keyframes cl-in { from { opacity: 0; transform: translateY(8px) scale(.985); } to { opacity: 1; transform: none; } }
    .cl-shell[hidden] { display: none !important; }
    .cl-head {
      display: flex;
      align-items: center;
      gap: 11px;
      padding: 14px 14px 12px;
      border-bottom: 1px solid var(--line);
      background: radial-gradient(120% 160% at 0% 0%, rgba(34, 211, 238, .12), transparent 58%);
    }
    .cl-mark {
      width: 34px; height: 34px; border-radius: 10px;
      background: linear-gradient(145deg, #10233d, #0b1220);
      border: 1px solid rgba(34, 211, 238, .28);
      display: grid; place-items: center; flex: 0 0 auto;
      position: relative;
    }
    .cl-mark::before {
      content: ""; width: 18px; height: 18px; border-radius: 50%;
      border: 2px solid var(--cyan);
      box-shadow: 0 0 12px rgba(34, 211, 238, .35);
    }
    .cl-mark::after {
      content: ""; width: 5px; height: 5px; border-radius: 50%;
      background: var(--coral); position: absolute; right: 6px; top: 6px;
    }
    .cl-head-text { min-width: 0; flex: 1; }
    .cl-eyebrow {
      font-size: 11px; letter-spacing: .16em; font-weight: 800;
      color: var(--cyan); text-transform: uppercase; line-height: 1.2;
    }
    .cl-head-title { font-size: 16px; font-weight: 800; letter-spacing: -.01em; margin-top: 2px; }
    .cl-version { color: var(--muted-2); font-size: 11px; font-weight: 600; margin-left: 5px; }
    .cl-icon-btn {
      width: 28px; height: 28px; border-radius: 9px; border: 1px solid transparent;
      background: transparent; color: var(--muted); font-size: 20px; line-height: 1;
      cursor: pointer; display: grid; place-items: center; flex: 0 0 auto;
    }
    .cl-icon-btn:hover { background: rgba(148, 163, 184, .1); color: var(--ink); border-color: var(--line); }
    .cl-scroll { overflow-y: auto; overscroll-behavior: contain; padding: 14px; scrollbar-width: thin; scrollbar-color: #334155 transparent; }
    .cl-scroll::-webkit-scrollbar { width: 6px; }
    .cl-scroll::-webkit-scrollbar-thumb { background: #334155; border-radius: 99px; }
    .cl-product { display: flex; gap: 11px; align-items: flex-start; }
    .cl-cover {
      width: 62px; height: 62px; border-radius: 12px; object-fit: cover;
      background: #111c30; border: 1px solid var(--line); flex: 0 0 auto;
    }
    .cl-product-body { min-width: 0; flex: 1; }
    .cl-product-title {
      font-size: 14.5px; line-height: 1.45; font-weight: 700; color: #f1f5ff;
      display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden;
    }
    .cl-meta { display: flex; flex-wrap: wrap; gap: 5px; margin-top: 7px; }
    .cl-chip {
      font-size: 11.5px; line-height: 1.45; padding: 2px 7px; border-radius: 99px;
      background: rgba(148, 163, 184, .1); color: var(--muted); border: 1px solid var(--line);
      white-space: nowrap;
    }
    .cl-chip.rocket { color: #fecdd3; border-color: rgba(251, 113, 133, .3); background: rgba(251, 113, 133, .09); }
    .cl-hero { display: grid; grid-template-columns: 1fr 1fr; gap: 9px; margin-top: 14px; }
    .cl-metric {
      border-radius: 13px; padding: 11px 11px 10px; border: 1px solid var(--line);
      background: linear-gradient(150deg, rgba(34, 211, 238, .08), rgba(15, 23, 42, .2));
      min-width: 0;
    }
    .cl-metric.coral { background: linear-gradient(150deg, rgba(251, 113, 133, .09), rgba(15, 23, 42, .2)); }
    .cl-metric-label { font-size: 11.5px; color: var(--muted); font-weight: 700; letter-spacing: .02em; }
    .cl-metric-value { font-size: 22px; font-weight: 900; letter-spacing: -.04em; margin-top: 4px; line-height: 1.1; white-space: nowrap; }
    .cl-metric-value small { font-size: 12px; font-weight: 700; color: var(--muted); margin-left: 3px; letter-spacing: 0; }
    .cl-metric-note { font-size: 11px; color: var(--muted-2); margin-top: 4px; line-height: 1.35; }
    .cl-section { margin-top: 15px; }
    .cl-section-head { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; margin-bottom: 8px; }
    .cl-section-title { font-size: 12px; color: var(--muted); font-weight: 800; letter-spacing: .1em; text-transform: uppercase; }
    .cl-section-note { font-size: 11px; color: var(--muted-2); }
    .cl-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; }
    .cl-sku-list { display: flex; flex-direction: column; gap: 5px; }
    .cl-sku-row {
      display: grid; grid-template-columns: minmax(58px, 1.15fr) minmax(38px, 1fr) 34px auto;
      align-items: center; gap: 7px;
      padding: 5px 7px; border-radius: 8px;
      background: rgba(148, 163, 184, .04); border: 1px solid rgba(148, 163, 184, .08);
    }
    .cl-sku-row.current { border-color: rgba(34, 211, 238, .35); background: rgba(34, 211, 238, .06); }
    .cl-sku-row.out { opacity: .5; }
    .cl-sku-name { font-size: 11.5px; font-weight: 700; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .cl-sku-bar { height: 5px; border-radius: 999px; background: rgba(148, 163, 184, .16); overflow: hidden; }
    .cl-sku-bar i { display: block; height: 100%; border-radius: 999px; background: linear-gradient(90deg, #22d3ee, #38bdf8); }
    .cl-sku-row.current .cl-sku-bar i { background: linear-gradient(90deg, #fb7185, #f472b6); }
    .cl-sku-pct { font-size: 10.5px; color: var(--muted-2); text-align: right; font-variant-numeric: tabular-nums; }
    .cl-sku-value { font-size: 12px; font-weight: 800; color: var(--cyan); white-space: nowrap; font-variant-numeric: tabular-nums; }
    .cl-field {
      background: rgba(148, 163, 184, .045); border: 1px solid rgba(148, 163, 184, .1);
      border-radius: 10px; padding: 8px 9px; min-width: 0;
    }
    .cl-field-label { font-size: 11px; color: var(--muted-2); font-weight: 700; display: flex; justify-content: space-between; gap: 4px; }
    .cl-field-value { font-size: 13.5px; font-weight: 750; margin-top: 3px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .cl-field-value.est { color: var(--cyan); }
    .cl-field-value.warn { color: var(--amber); }
    .cl-source { font-size: 10px; font-weight: 700; color: var(--muted-2); }
    .cl-source.page { color: var(--green); }
    .cl-source.est { color: var(--cyan); }
    .cl-path { display: flex; flex-wrap: wrap; gap: 4px; align-items: center; }
    .cl-path span { font-size: 11.5px; color: var(--muted); }
    .cl-path b { font-size: 11.5px; color: #c9d6ee; font-weight: 650; }
    .cl-path .sep { color: #40506b; }
    .cl-chart {
      height: 56px; border-radius: 10px; background: rgba(148, 163, 184, .04);
      border: 1px solid rgba(148, 163, 184, .1); padding: 7px 9px; display: flex; align-items: flex-end;
    }
    .cl-chart svg { width: 100%; height: 100%; overflow: visible; }
    .cl-empty-chart { font-size: 11.5px; color: var(--muted-2); margin: auto; }
    .cl-actions { display: grid; grid-template-columns: 1fr 1fr; gap: 7px; margin-top: 12px; }
    .cl-actions .wide { grid-column: 1 / -1; }
    .cl-btn {
      border: 1px solid var(--line); border-radius: 10px; background: rgba(148, 163, 184, .07);
      color: #dbe7fb; font-size: 12.5px; font-weight: 800; font-family: inherit;
      padding: 8px 9px; cursor: pointer; text-align: center;
    }
    .cl-btn:hover { background: rgba(148, 163, 184, .13); border-color: rgba(148, 163, 184, .28); }
    .cl-btn.primary { background: rgba(34, 211, 238, .12); border-color: rgba(34, 211, 238, .28); color: #cffafe; }
    .cl-btn.primary:hover { background: rgba(34, 211, 238, .18); }
    .cl-btn:disabled { opacity: .45; cursor: default; }
    .cl-note { font-size: 11px; line-height: 1.55; color: var(--muted-2); margin-top: 12px; border-top: 1px solid var(--line); padding-top: 10px; }
    .cl-note b { color: var(--muted); font-weight: 750; }
    .cl-toast {
      position: absolute; left: 14px; right: 14px; bottom: 12px; padding: 8px 10px;
      border-radius: 9px; background: #17233a; border: 1px solid var(--line); color: #dbe7fb;
      font-size: 12px; line-height: 1.4; opacity: 0; transform: translateY(4px); transition: .18s; pointer-events: none;
    }
    .cl-toast.show { opacity: 1; transform: none; }
    .cl-notice {
      position: fixed; top: 18px; left: 50%; z-index: 2147483647;
      display: flex; align-items: center; gap: 9px;
      max-width: min(520px, calc(100vw - 32px));
      padding: 10px 16px 10px 13px; border-radius: 999px;
      background: rgba(9, 17, 32, .95);
      border: 1px solid rgba(52, 211, 153, .5);
      box-shadow: 0 16px 40px rgba(0, 0, 0, .45), 0 0 0 1px rgba(255, 255, 255, .03) inset;
      color: #e8eefc; opacity: 0; pointer-events: none;
      transform: translate(-50%, -14px) scale(.97);
      transition: opacity .2s ease, transform .2s cubic-bezier(.2,.8,.2,1);
      font-family: "Pretendard", "Noto Sans KR", "Malgun Gothic", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    }
    .cl-notice.show { opacity: 1; transform: translate(-50%, 0) scale(1); }
    .cl-notice[hidden] { display: none !important; }
    .cl-notice .cl-notice-mark {
      width: 20px; height: 20px; border-radius: 50%; flex: 0 0 auto;
      display: grid; place-items: center; font-size: 12px; font-weight: 800;
      background: rgba(52, 211, 153, .16); color: #34d399; border: 1px solid rgba(52, 211, 153, .45);
    }
    .cl-notice.new .cl-notice-mark { background: rgba(34, 211, 238, .14); color: #22d3ee; border-color: rgba(34, 211, 238, .45); }
    .cl-notice.new { border-color: rgba(34, 211, 238, .45); }
    .cl-notice-text { font-size: 13px; font-weight: 700; letter-spacing: -.01em; white-space: nowrap; }
    .cl-notice-sub { font-size: 11.5px; font-weight: 600; color: #93a2bd; white-space: nowrap; }
    .cl-notice.cl-light { background: #ffffff; color: #0f172a; border-color: #a7f3d0; box-shadow: 0 16px 40px rgba(15, 23, 42, .16); }
    .cl-notice.cl-light .cl-notice-mark { background: #ecfdf5; color: #059669; border-color: #a7f3d0; }
    .cl-notice.cl-light.new .cl-notice-mark { background: #eff6ff; color: #2563eb; border-color: #bfdbfe; }
    .cl-notice.cl-light .cl-notice-sub { color: #64748b; }
    .cl-chip.record { background: rgba(52, 211, 153, .12); border-color: rgba(52, 211, 153, .38); color: #34d399; }
    .cl-shell.cl-light .cl-chip.record { background: #ecfdf5; border-color: #a7f3d0; color: #047857; }
    .cl-fab {
      position: fixed; right: 22px; bottom: 22px; z-index: 2147483645;
      width: 50px; height: 50px; border-radius: 16px; border: 1px solid rgba(34, 211, 238, .35);
      background: linear-gradient(145deg, #0f223b, #0b1220); color: #cffafe;
      box-shadow: 0 12px 32px rgba(0, 0, 0, .35), 0 0 20px rgba(34, 211, 238, .12);
      cursor: pointer; display: grid; place-items: center; font-family: inherit;
      pointer-events: auto;
    }
    .cl-fab:hover { transform: translateY(-1px); }
    .cl-fab svg { width: 22px; height: 22px; }
    .cl-fab.cl-light {
      background: #ffffff;
      border-color: #bfdbfe;
      color: #2563eb;
      box-shadow: 0 12px 32px rgba(37, 99, 235, .16), 0 0 0 1px rgba(37, 99, 235, .05);
    }
    .cl-shell.cl-light {
      --ink: #0f172a;
      --muted: #475569;
      --muted-2: #64748b;
      --line: #dbeafe;
      --cyan: #2563eb;
      --coral: #e11d48;
      --amber: #b45309;
      --green: #059669;
      background: #ffffff;
      border-color: #dbeafe;
      box-shadow: 0 24px 70px rgba(30, 64, 175, .16), 0 0 0 1px rgba(37, 99, 235, .04) inset;
    }
    .cl-shell.cl-light .cl-head {
      background: linear-gradient(120deg, #eff6ff, #f8fbff 60%, #ffffff);
      border-bottom-color: #e2e8f0;
    }
    .cl-shell.cl-light .cl-head-title,
    .cl-shell.cl-light .cl-product-title,
    .cl-shell.cl-light .cl-metric-value,
    .cl-shell.cl-light .cl-field-value { color: #0f172a; }
    .cl-shell.cl-light .cl-eyebrow { color: #2563eb; }
    .cl-shell.cl-light .cl-version { color: #94a3b8; }
    .cl-shell.cl-light .cl-mark { background: #eff6ff; border-color: #bfdbfe; }
    .cl-shell.cl-light .cl-icon-btn { color: #64748b; }
    .cl-shell.cl-light .cl-icon-btn:hover { background: #eff6ff; color: #0f172a; border-color: #dbeafe; }
    .cl-shell.cl-light .cl-metric { background: #f8fbff; border-color: #dbeafe; }
    .cl-shell.cl-light .cl-metric.coral { background: #fff7f8; border-color: #fecdd3; }
    .cl-shell.cl-light .cl-metric-label,
    .cl-shell.cl-light .cl-metric-note,
    .cl-shell.cl-light .cl-field-label,
    .cl-shell.cl-light .cl-section-note,
    .cl-shell.cl-light .cl-source { color: #64748b; }
    .cl-shell.cl-light .cl-metric-value small { color: #64748b; }
    .cl-shell.cl-light .cl-chip { background: #eff6ff; border-color: #dbeafe; color: #475569; }
    .cl-shell.cl-light .cl-chip.rocket { background: #fff1f2; border-color: #fecdd3; color: #be123c; }
    .cl-shell.cl-light .cl-field { background: #f8fafc; border-color: #e2e8f0; }
    .cl-shell.cl-light .cl-field-value.est { color: #0369a1; }
    .cl-shell.cl-light .cl-source.page { color: #059669; }
    .cl-shell.cl-light .cl-source.est { color: #0284c7; }
    .cl-shell.cl-light .cl-path b { color: #0f172a; }
    .cl-shell.cl-light .cl-path span { color: #64748b; }
    .cl-shell.cl-light .cl-chart { background: #f8fbff; border-color: #e2e8f0; }
    .cl-shell.cl-light .cl-sku-row { background: #f8fafc; border-color: #e2e8f0; }
    .cl-shell.cl-light .cl-sku-row.current { background: #eff6ff; border-color: #bfdbfe; }
    .cl-shell.cl-light .cl-sku-name { color: #1e293b; }
    .cl-shell.cl-light .cl-sku-bar { background: #e2e8f0; }
    .cl-shell.cl-light .cl-sku-pct { color: #64748b; }
    .cl-shell.cl-light .cl-sku-value { color: #0369a1; }
    .cl-shell.cl-light .cl-empty-chart { color: #94a3b8; }
    .cl-shell.cl-light .cl-btn { background: #f8fafc; border-color: #dbeafe; color: #1e293b; }
    .cl-shell.cl-light .cl-btn:hover { background: #eff6ff; border-color: #bfdbfe; }
    .cl-shell.cl-light .cl-btn.primary { background: #2563eb; border-color: #2563eb; color: #ffffff; }
    .cl-shell.cl-light .cl-btn.primary:hover { background: #1d4ed8; }
    .cl-shell.cl-light .cl-note { color: #64748b; border-top-color: #e2e8f0; }
    .cl-shell.cl-light .cl-note b { color: #334155; }
    .cl-shell.cl-light .cl-toast { background: #eff6ff; border-color: #bfdbfe; color: #1e3a8a; }
    .cl-shell.cl-light .cl-scroll { scrollbar-color: #bfdbfe transparent; }
    @media (max-width: 560px) {
      .cl-shell { top: auto; bottom: 10px; right: 10px; width: calc(100vw - 20px); max-height: 74vh; }
    }
  `;

  function mountShell() {
    if (state.host || state.destroyed) return;
    const host = document.createElement("div");
    host.id = HOST_ID;
    host.setAttribute("data-coupang-lens", "1");
    host.style.setProperty("all", "initial", "important");
    host.style.setProperty("position", "fixed", "important");
    host.style.setProperty("z-index", "2147483646", "important");
    host.style.setProperty("inset", "0", "important");
    host.style.setProperty("pointer-events", "none", "important");
    document.documentElement.appendChild(host);

    const shadow = host.attachShadow({ mode: "open" });
    const style = document.createElement("style");
    style.textContent = PANEL_CSS;
    shadow.appendChild(style);

    const panel = document.createElement("section");
    panel.className = "cl-shell";
    panel.setAttribute("role", "complementary");
    panel.setAttribute("aria-label", "Coupang Lens 选品面板");
    panel.hidden = true;
    panel.innerHTML = `
      <div class="cl-head">
        <div class="cl-mark" aria-hidden="true"></div>
        <div class="cl-head-text">
          <div class="cl-eyebrow">Coupang Lens</div>
          <div class="cl-head-title">选品数据面板 <span class="cl-version">v${VERSION}</span></div>
        </div>
        <button class="cl-icon-btn" data-act="close" title="收起面板" aria-label="收起面板">×</button>
      </div>
      <div class="cl-scroll">
        <div class="cl-product">
          <img class="cl-cover" alt="" referrerpolicy="no-referrer">
          <div class="cl-product-body">
            <div class="cl-product-title"></div>
            <div class="cl-meta"></div>
          </div>
        </div>
        <div class="cl-hero">
          <div class="cl-metric">
            <div class="cl-metric-label">父体 · 近30天购买</div>
            <div class="cl-metric-value" data-field="parentSales">—</div>
            <div class="cl-metric-note" data-field="parentNote">读取中…</div>
          </div>
          <div class="cl-metric coral">
            <div class="cl-metric-label">当前 SKU · 近30天</div>
            <div class="cl-metric-value" data-field="skuSales">—</div>
            <div class="cl-metric-note" data-field="skuNote">估算</div>
          </div>
        </div>
        <div class="cl-section" data-field="skuSplitSection" hidden>
          <div class="cl-section-head">
            <div class="cl-section-title">SKU 拆分 · 近30天</div>
            <div class="cl-section-note" data-field="skuSplitNote"></div>
          </div>
          <div class="cl-sku-list" data-field="skuSplitList"></div>
        </div>
        <div class="cl-section">
          <div class="cl-section-head">
            <div class="cl-section-title">产品字段</div>
            <div class="cl-section-note" data-field="completeness"></div>
          </div>
          <div class="cl-grid" data-grid></div>
        </div>
        <div class="cl-section">
          <div class="cl-section-head"><div class="cl-section-title">类目路径</div></div>
          <div class="cl-path" data-field="categoryPath"></div>
        </div>
        <div class="cl-section">
          <div class="cl-section-head">
            <div class="cl-section-title">价格记录</div>
            <div class="cl-section-note" data-field="priceRange"></div>
          </div>
          <div class="cl-chart" data-field="priceChart"></div>
        </div>
        <div class="cl-actions">
          <button class="cl-btn primary" data-act="refresh">刷新数据</button>
          <button class="cl-btn" data-act="trend">查看趋势</button>
          <button class="cl-btn" data-act="copy" title="复制当前商品解析结果到剪贴板，不保存、不上传">复制 JSON</button>
          <button class="cl-btn" data-act="save">加入选品库</button>
          <button class="cl-btn wide" data-act="reviews">评论分析 / 翻译</button>
        </div>
        <div class="cl-note">
          <b>数据口径：</b>父体为 Coupang 页面“近30天购买人数”（官方人数口径，不是件数）；页面只给分档
          （如“4만명 이상”）时显示为 <b>≥4万</b>，那是下限不是精确值；SKU 为按在售选项均分估算。
          上架时间仅在页面公开时显示，未公开一律标注“未公开”，不猜测、不伪造。
          插件仅在本机处理数据，不上传服务器。
        </div>
      </div>
      <div class="cl-toast" data-field="toast"></div>
    `;
    shadow.appendChild(panel);

    const fab = document.createElement("button");
    fab.className = "cl-fab";
    fab.hidden = true;
    fab.title = "打开 Coupang Lens";
    fab.setAttribute("aria-label", "打开 Coupang Lens");
    fab.innerHTML = `<svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><circle cx="10.5" cy="10.5" r="6.5" stroke="#22d3ee" stroke-width="1.8"/><path d="M15.5 15.5L21 21" stroke="#22d3ee" stroke-width="1.8" stroke-linecap="round"/><circle cx="10.5" cy="10.5" r="2" fill="#fb7185"/></svg>`;
    shadow.appendChild(fab);

    panel.addEventListener("click", onPanelClick);
    fab.addEventListener("click", () => showPanel());

    const notice = document.createElement("div");
    notice.className = "cl-notice";
    notice.hidden = true;
    notice.setAttribute("role", "status");
    notice.innerHTML =
      '<span class="cl-notice-mark" aria-hidden="true"></span>' +
      '<span class="cl-notice-text"></span>' +
      '<span class="cl-notice-sub"></span>';
    shadow.appendChild(notice);

    state.host = host;
    state.shadow = shadow;
    state.panel = panel;
    state.fab = fab;
    state.notice = notice;
  }

  /*
   * Page-level pill (independent from the panel) so the user can tell at a
   * glance whether the product page they just opened is already in the library.
   */
  function showNotice(title, sub, tone) {
    const node = state.notice;
    if (!node) return;
    node.classList.toggle("new", tone === "new");
    node.classList.toggle("cl-light", isLightTheme());
    const mark = node.querySelector(".cl-notice-mark");
    const text = node.querySelector(".cl-notice-text");
    const note = node.querySelector(".cl-notice-sub");
    if (mark) mark.textContent = tone === "new" ? "＋" : "✓";
    if (text) text.textContent = title || "";
    if (note) {
      note.textContent = sub || "";
      note.hidden = !sub;
    }
    node.hidden = false;
    void node.offsetWidth;
    node.classList.add("show");
    clearTimeout(showNotice._timer);
    showNotice._timer = setTimeout(
      () => {
        node.classList.remove("show");
        setTimeout(() => {
          if (!node.classList.contains("show")) node.hidden = true;
        }, 260);
      },
      tone === "new" ? 3200 : 4600
    );
  }

  function hideNotice() {
    const node = state.notice;
    if (!node) return;
    clearTimeout(showNotice._timer);
    node.classList.remove("show");
    node.hidden = true;
  }

  function showPanel() {
    if (!state.panel) return;
    state.panel.hidden = false;
    if (state.fab) state.fab.hidden = true;
  }

  function hidePanel() {
    if (!state.panel) return;
    state.panel.hidden = true;
    if (state.fab && state.route === "detail") state.fab.hidden = false;
  }

  function panelField(name) {
    return state.shadow && state.shadow.querySelector('[data-field="' + name + '"]');
  }

  function toast(message) {
    const node = panelField("toast");
    if (!node) return;
    node.textContent = message;
    node.classList.add("show");
    clearTimeout(toast._timer);
    toast._timer = setTimeout(() => node.classList.remove("show"), 2600);
  }

  function renderPanel(data, history, extras) {
    if (!state.panel || !data) return;
    const blocked = data.pageError === "access_denied";
    const cover = state.panel.querySelector(".cl-cover");
    if (cover) {
      cover.src = data.image || "";
      cover.alt = data.title || "";
      cover.style.display = data.image ? "" : "none";
    }
    setText(
      state.panel.querySelector(".cl-product-title"),
      blocked ? "Coupang 拒绝访问该商品页" : data.title || "未识别到商品标题"
    );

    const meta = state.panel.querySelector(".cl-meta");
    if (meta) {
      meta.textContent = "";
      if (state.recordInfo) {
        const days = state.recordInfo.days;
        const chip = h("span", "cl-chip record", "已记录 · " + formatTracking(days));
        chip.title =
          "首次记录 " + formatDate(state.recordInfo.firstSeenAt) +
          (days == null ? "" : " · 共 " + days + " 天");
        meta.appendChild(chip);
      }
      if (data.isRocket) meta.appendChild(h("span", "cl-chip rocket", "로켓배송"));
      if (data.productId) meta.appendChild(h("span", "cl-chip", "ID " + data.productId));
      if (data.vendorItemId) meta.appendChild(h("span", "cl-chip", "SKU " + data.vendorItemId));
      if (data.brand) meta.appendChild(h("span", "cl-chip", data.brand));
    }

    const estimates = computeEstimates(data, history, extras);
    if (estimates.skuValue != null && data.skuSales30d == null) {
      data.skuSales30d = estimates.skuValue;
      data.skuSalesBasis = "estimate_option_split";
    }
    if (blocked) {
      estimates.parentText = "—";
      estimates.parentShort = "—";
      estimates.parentNote = "Coupang 返回访问受限：可能是地区/IP 或频率限制";
      estimates.skuText = "—";
      estimates.skuShort = "—";
      estimates.skuNote = "可用无痕窗口关闭其他插件后打开同一商品验证";
    }
    setText(panelField("parentSales"), estimates.parentText);
    setText(panelField("parentNote"), estimates.parentNote);
    setText(panelField("skuSales"), estimates.skuText);
    setText(panelField("skuNote"), estimates.skuNote);
    if (blocked) {
      const splitSection = panelField("skuSplitSection");
      if (splitSection) splitSection.hidden = true;
    } else {
      refreshSkuSplit(data);
    }

    const fields = [
      ["卖家", data.seller, data.seller ? "page" : "none"],
      ["品牌", data.brand, data.brand ? "page" : "none"],
      ["搜索排名", rankLabel(data), data.searchRank || data.isAd || data.isPromo ? "page" : "none"],
      ["搜索位置", rankPlace(data), data.searchRank || data.isAd || data.isPromo ? "page" : "none"],
      ["父体销量 / 30天", estimates.parentShort, estimates.parentBasis, estimates.parentBasis === "page" ? "page" : "est"],
      ["SKU 销量 / 30天", estimates.skuShort, estimates.skuBasis, "est"],
      ["价格", formatPrice(data.price), data.price ? "page" : "none"],
      ["上架时间", data.listedAt ? formatDate(data.listedAt) : "未公开", data.listedAt ? (data.listingBasis === "first_review" ? "est" : "page") : "none"],
      ["评分", data.rating != null ? Number(data.rating).toFixed(1) + " / 5" : "—", data.rating != null ? "page" : "none"],
      ["评论数", data.reviewCount != null ? formatNumber(data.reviewCount) : "—", data.reviewCount != null ? "page" : "none"]
    ];
    const grid = state.panel.querySelector("[data-grid]");
    if (grid) {
      grid.textContent = "";
      for (const [label, value, source] of fields) {
        const field = h("div", "cl-field");
        const labelNode = h("div", "cl-field-label");
        labelNode.appendChild(h("span", null, label));
        const sourceNode = h(
          "span",
          "cl-source" + (source === "page" ? " page" : source === "est" ? " est" : ""),
          source === "page" ? "页面" : source === "est" ? "估算" : "—"
        );
        labelNode.appendChild(sourceNode);
        const valueNode = h(
          "div",
          "cl-field-value" + (source === "est" ? " est" : ""),
          value == null || value === "" ? "—" : value
        );
        valueNode.title = value == null ? "" : String(value);
        field.appendChild(labelNode);
        field.appendChild(valueNode);
        grid.appendChild(field);
      }
    }

    const pathNode = panelField("categoryPath");
    if (pathNode) {
      pathNode.textContent = "";
      if (data.categoryPath && data.categoryPath.length) {
        data.categoryPath.forEach((item, index) => {
          if (index) pathNode.appendChild(h("span", "sep", "›"));
          pathNode.appendChild(h("b", null, item.name));
          if (item.id) pathNode.appendChild(h("span", null, "#" + item.id));
        });
      } else {
        pathNode.appendChild(h("span", null, "未识别类目"));
      }
    }

    setText(panelField("completeness"), blocked ? "访问受限" : completenessLabel(data));
    renderPriceChart(data, history);
  }

  function completenessLabel(data) {
    const keys = ["seller", "brand", "price", "rating", "reviewCount", "parentSales30d"];
    const present = keys.filter((key) => data[key] != null && data[key] !== "").length;
    return present + "/" + keys.length + " 核心字段";
  }

  function reviewVelocity(history) {
    if (!Array.isArray(history) || history.length < 2) return null;
    const points = history
      .filter((item) => item && item.reviewCount != null && item.ts)
      .map((item) => ({ ts: Number(item.ts), reviewCount: Number(item.reviewCount) }))
      .filter((item) => Number.isFinite(item.ts) && Number.isFinite(item.reviewCount))
      .sort((a, b) => a.ts - b.ts);
    if (points.length < 2) return null;
    const first = points[0];
    const last = points[points.length - 1];
    const days = (last.ts - first.ts) / 86400000;
    const delta = last.reviewCount - first.reviewCount;
    if (days < 0.5 || delta <= 0) return null;
    return { delta, days, first, last };
  }

  function computeEstimates(data, history, extras) {
    const parent = Number(data.parentSales30d);
    const hasParent = data.parentSales30d != null && Number.isFinite(parent) && parent > 0;
    const optionCount = Number(data.optionCount);
    const velocityInfo = extras || data._reviewVelocity;
    // 2026-11 实测：Coupang 的购买提示有两种口径——精确人数（内嵌数据里的
    // socialProofNumUsers，例如 278）和页面上写的分档下限（“한 달간 2,000명
    // 이상 구매했어요”，即 ≥2000）。后者是下限而不是精确值，直接显示成 2000
    // 会让人当成实数，所以这里统一加 ≥ 前缀。
    const parentIsFloor = hasParent && data.parentSalesBasis === "coupang_badge_floor";
    let sku = null;
    let parentText = hasParent ? (parentIsFloor ? "≥" : "") + formatCompact(parent) : "—";
    let parentShort = parentText;
    let parentNote = hasParent
      ? parentIsFloor
        ? "Coupang「N 人以上」分档 · 非精确值"
        : "Coupang 近30天购买人数"
      : "页面未提供购买信号";
    let parentBasis = hasParent ? "page" : "none";

    if (!hasParent && Number(data.smallRank) > 0) {
      sku = rankSalesModel(Number(data.smallRank));
      parentText = "≈" + formatCompact(sku);
      parentShort = "≈" + formatCompact(sku);
      parentNote = "按小类排名模型估算";
      parentBasis = "est";
    } else if (!hasParent && velocityInfo) {
      const velocity = velocityInfo;
      const reviewRate = Math.max(0.2, Number(state.settings.reviewRate) || 1.5) / 100;
      const estimated = Math.round((velocity.delta / Math.max(1, velocity.days)) * 30 / reviewRate);
      if (estimated > 0 && estimated < 5000000) {
        sku = estimated;
        parentText = "≈" + formatCompact(estimated);
        parentShort = "≈" + formatCompact(estimated);
        parentNote = "按评论增速 ÷ " + (reviewRate * 100).toFixed(1) + "% 转化率估算";
        parentBasis = "est";
      }
    }

    if (hasParent) {
      if (Number.isFinite(optionCount) && optionCount >= 1) {
        const divisor = optionCount > 1 ? Math.round(optionCount) : 1;
        sku = Math.max(1, Math.round(parent / divisor));
      } else {
        sku = null;
      }
    }

    const skuText = sku != null ? formatCompact(sku) : "—";
    const skuNote = sku != null
      ? (hasParent
          ? (optionCount > 1 ? "父体 ÷ " + Math.round(optionCount) + " 个在售选项" : "单一 SKU，同父体口径") +
            (parentIsFloor ? " · 父体为下限" : "")
          : "模型估算，非官方")
      : "无公开 SKU 拆分";

    return {
      parentText: parentText + (hasParent ? " 人" : ""),
      // Page-provided numbers are official and must not be marked as estimates.
      // A floored badge keeps its ≥ sign so it never reads as an exact count.
      parentShort: hasParent
        ? (parentIsFloor ? "≥" : "") + formatCompact(parent) + " 人"
        : parentShort === "—"
          ? "—"
          : parentShort + " 人",
      parentNote,
      parentBasis,
      skuText: (parentIsFloor && sku != null ? "≥" : "") + skuText + (sku != null ? " 单" : ""),
      skuShort: sku != null ? (parentIsFloor ? "≥" : "≈") + formatCompact(sku) + " 单" : "—",
      skuNote,
      skuBasis: "est",
      parentValue: hasParent ? parent : sku,
      skuValue: sku
    };
  }

  /* ---------- SKU 拆分 ----------
     Coupang 不公开每个选项的销量，所以按「已采集评论里各选项的占比」把父体
     近30天购买人数分摊到每个 SKU；一条评论都对不上时退化成均分，并如实标注。 */
  const skuReviewCache = new Map();

  function normalizeOptionText(value) {
    return String(value == null ? "" : value)
      .toLowerCase()
      .replace(/\s+/g, "")
      .replace(/[×x*]/g, "x")
      .replace(/[()[\]]/g, "");
  }

  function matchOptionRow(reviewOption, options) {
    const text = normalizeOptionText(reviewOption);
    if (!text) return null;
    let best = null;
    let bestLength = 0;
    for (const option of options) {
      const key = normalizeOptionText(option.name);
      if (!key) continue;
      if (text === key) return option;
      if (text.includes(key) && key.length > bestLength) {
        best = option;
        bestLength = key.length;
      }
    }
    return best;
  }

  function computeSkuSplit(data, options, reviews) {
    const parent = Number(data.parentSales30d);
    const hasParent = Number.isFinite(parent) && parent > 0;
    const counts = new Map();
    let matched = 0;
    for (const review of reviews || []) {
      const row = matchOptionRow(review && review.option, options);
      if (!row) continue;
      matched += 1;
      counts.set(row.name, (counts.get(row.name) || 0) + 1);
    }
    // 少于 3 条能对上的评论时，比例没有意义，直接均分。
    const weighted = matched >= 3;
    return options.map((option) => {
      const count = counts.get(option.name) || 0;
      const ratio = weighted ? count / matched : 1 / options.length;
      return {
        name: option.name,
        soldOut: Boolean(option.soldOut),
        selected: Boolean(option.selected),
        count,
        ratio,
        value: hasParent ? Math.max(0, Math.round(parent * ratio)) : null
      };
    });
  }

  function renderSkuSplit(data, reviews) {
    const section = panelField("skuSplitSection");
    const listNode = panelField("skuSplitList");
    const noteNode = panelField("skuSplitNote");
    if (!section || !listNode) return;
    const options = (Array.isArray(data.options) ? data.options : []).filter((option) => option && option.name);
    if (options.length < 2) {
      section.hidden = true;
      return;
    }
    const rows = computeSkuSplit(data, options, reviews);
    const matched = rows.reduce((sum, row) => sum + row.count, 0);
    const weighted = matched >= 3;
    section.hidden = false;
    if (noteNode) {
      noteNode.textContent = weighted
        ? "按 " + matched + " 条评论的选项占比分摊 · 估算"
        : options.length + " 个选项均分 · 估算";
      noteNode.title = weighted
        ? "Coupang 不公开各选项销量。这里用已采集评论中提到的选项占比，把父体近30天购买人数分摊下去。"
        : "没有可用的评论选项数据，按选项个数均分父体近30天购买人数。采集一次评论后再看会更准。";
    }
    listNode.textContent = "";
    const prefix = data.parentSalesBasis === "coupang_badge_floor" ? "≥" : "≈";
    const sorted = rows.slice().sort((a, b) => b.ratio - a.ratio || a.name.localeCompare(b.name));
    for (const row of sorted.slice(0, 10)) {
      const line = document.createElement("div");
      line.className = "cl-sku-row" + (row.selected ? " current" : "") + (row.soldOut ? " out" : "");
      const name = document.createElement("span");
      name.className = "cl-sku-name";
      name.textContent = row.name;
      name.title = row.name + (row.soldOut ? "（품절）" : "");
      const bar = document.createElement("span");
      bar.className = "cl-sku-bar";
      const fill = document.createElement("i");
      fill.style.width = Math.max(2, Math.round(row.ratio * 100)) + "%";
      bar.appendChild(fill);
      const pct = document.createElement("span");
      pct.className = "cl-sku-pct";
      pct.textContent = Math.round(row.ratio * 100) + "%";
      const value = document.createElement("span");
      value.className = "cl-sku-value";
      value.textContent = row.value == null ? "—" : prefix + formatCompact(row.value);
      value.title = row.soldOut ? "已售罄" : "估算，非官方销量";
      line.append(name, bar, pct, value);
      listNode.appendChild(line);
    }
    if (rows.length > 10 && noteNode) {
      noteNode.textContent += " · 仅列前 10";
    }

    // 顶部「当前 SKU」卡也跟着走，不然它（父体÷选项数）会和这里的当前选项
    // 数字打架：同一个 SKU 出现两个不同的估算值。
    const currentRow = rows.find((row) => row.selected);
    if (currentRow && currentRow.value != null) {
      setText(panelField("skuSales"), prefix + formatCompact(currentRow.value) + " 单");
      const floorNote = data.parentSalesBasis === "coupang_badge_floor" ? " · 父体为下限" : "";
      setText(
        panelField("skuNote"),
        (weighted ? "按 " + matched + " 条评论的选项占比" : "父体 ÷ " + options.length + " 均分") + floorNote
      );
      if (data.skuSales30d !== currentRow.value) {
        data.skuSales30d = currentRow.value;
        data.skuSalesBasis = weighted ? "estimate_review_split" : "estimate_option_split";
        saveDetail(false);
      }
    }
  }

  function refreshSkuSplit(data) {
    if (!data || !data.productId) return;
    const cached = skuReviewCache.get(data.productId);
    renderSkuSplit(data, cached || []);
    renderInlineSku(data, cached || []);
    if (cached) return;
    sendBackground("REVIEWS_LIST", { productId: data.productId }).then((rows) => {
      const list = Array.isArray(rows) ? rows : [];
      skuReviewCache.set(data.productId, list);
      if (!state.detail || state.detail.productId !== data.productId) return;
      renderSkuSplit(state.detail, list);
      renderInlineSku(state.detail, list);
    });
  }

  /* ---------- 页面内嵌卡片（注入在 SKU 选项区下面） ----------
     插成选项容器的「兄弟节点」而不是子节点：React 重渲染自己的子树时不会
     连带删掉兄弟节点。万一还是被删，detail 路由下的定时器会补回来。 */
  const INLINE_HOST_ID = "coupang-lens-inline-sku";
  const INLINE_CSS = `
    :host { all: initial; display: block; }
    * { box-sizing: border-box; }
    .clx-card {
      margin: 10px 0 14px; padding: 10px 12px 9px;
      border: 1px solid #e5e7eb; border-radius: 10px; background: #fff;
      font-family: "Pretendard", "Noto Sans KR", "Malgun Gothic", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      color: #0f172a; font-size: 12px; line-height: 1.5;
    }
    .clx-head { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; margin-bottom: 7px; }
    .clx-head b { font-size: 12.5px; font-weight: 700; }
    .clx-head span { font-size: 11px; color: #94a3b8; }
    .clx-row {
      display: grid; grid-template-columns: minmax(0, 1fr) 1.1fr 38px 62px;
      align-items: center; gap: 8px; padding: 3px 0;
    }
    .clx-row.on { font-weight: 700; }
    .clx-name { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; color: #334155; }
    .clx-row.on .clx-name { color: #0f172a; }
    .clx-bar { height: 4px; border-radius: 999px; background: #eef2f7; overflow: hidden; }
    .clx-bar i { display: block; height: 100%; border-radius: 999px; background: #94a3b8; }
    .clx-row.on .clx-bar i { background: #2563eb; }
    .clx-pct { text-align: right; color: #64748b; font-variant-numeric: tabular-nums; }
    .clx-val { text-align: right; font-weight: 700; color: #1d4ed8; font-variant-numeric: tabular-nums; }
    .clx-more { margin-top: 4px; font-size: 11px; color: #94a3b8; }
    .clx-note { margin-top: 6px; padding-top: 6px; border-top: 1px solid #f1f5f9; font-size: 11px; color: #94a3b8; }
  `;

  function inlineSkuAnchor() {
    const selectors = [".option-table-v2", ".option-table-list", "[class*='option-table']"];
    for (const selector of selectors) {
      const node = document.querySelector(selector);
      if (node && node.parentElement) return node;
    }
    return null;
  }

  function removeInlineSku() {
    const host = document.getElementById(INLINE_HOST_ID);
    if (host) host.remove();
  }

  function renderInlineSku(data, reviews) {
    const options = (data && Array.isArray(data.options) ? data.options : []).filter((option) => option && option.name);
    // 默认开启：只有设置里明确关掉才不注入。
    const enabled = !state.settings || state.settings.inlineSkuCard !== false;
    if (!enabled || state.route !== "detail" || options.length < 2) {
      removeInlineSku();
      return;
    }
    const anchor = inlineSkuAnchor();
    if (!anchor) {
      removeInlineSku();
      return;
    }
    let host = document.getElementById(INLINE_HOST_ID);
    if (host && !host.isConnected) {
      host.remove();
      host = null;
    }
    if (!host) {
      host = document.createElement("div");
      host.id = INLINE_HOST_ID;
      host.setAttribute("data-coupang-lens", "1");
      anchor.insertAdjacentElement("afterend", host);
    }
    if (!host.shadowRoot) {
      const shadow = host.attachShadow({ mode: "open" });
      const style = document.createElement("style");
      style.textContent = INLINE_CSS;
      shadow.appendChild(style);
      const shell = document.createElement("div");
      shell.className = "clx-card";
      shadow.appendChild(shell);
    }
    const card = host.shadowRoot.querySelector(".clx-card");
    if (!card) return;
    const rows = computeSkuSplit(data, options, reviews);
    const matched = rows.reduce((sum, row) => sum + row.count, 0);
    const weighted = matched >= 3;
    const prefix = data.parentSalesBasis === "coupang_badge_floor" ? "≥" : "≈";
    const head = document.createElement("div");
    head.className = "clx-head";
    const title = document.createElement("b");
    title.textContent = "分 SKU · 近30天";
    const hint = document.createElement("span");
    hint.textContent = weighted ? "按 " + matched + " 条评论占比估算" : "均分估算";
    head.append(title, hint);

    const sorted = rows.slice().sort((a, b) => b.ratio - a.ratio || a.name.localeCompare(b.name));
    const list = document.createElement("div");
    for (const row of sorted.slice(0, 5)) {
      const line = document.createElement("div");
      line.className = "clx-row" + (row.selected ? " on" : "");
      const name = document.createElement("span");
      name.className = "clx-name";
      name.textContent = row.name;
      name.title = row.name + (row.soldOut ? "（품절）" : "");
      const bar = document.createElement("span");
      bar.className = "clx-bar";
      const fill = document.createElement("i");
      fill.style.width = Math.max(2, Math.round(row.ratio * 100)) + "%";
      bar.appendChild(fill);
      const pct = document.createElement("span");
      pct.className = "clx-pct";
      pct.textContent = Math.round(row.ratio * 100) + "%";
      const value = document.createElement("span");
      value.className = "clx-val";
      value.textContent = row.value == null ? "—" : prefix + formatCompact(row.value);
      line.append(name, bar, pct, value);
      list.appendChild(line);
    }
    const note = document.createElement("div");
    note.className = "clx-note";
    note.textContent = weighted
      ? "Coupang 不公开分选项销量，这里按已采集评论里提到的选项占比，分摊父体近30天购买人数。"
      : "还没有可用的评论选项数据，先按选项个数均分；在面板里采集一次评论会更准。";
    card.textContent = "";
    card.append(head, list);
    if (sorted.length > 5) {
      const more = document.createElement("div");
      more.className = "clx-more";
      more.textContent = "还有 " + (sorted.length - 5) + " 个选项，见右侧面板";
      card.appendChild(more);
    }
    card.appendChild(note);
  }

  function ensureInlineSkuLoop() {
    if (state.inlineTimer) return;
    state.inlineTimer = setInterval(() => {
      if (state.route !== "detail" || !state.detail) return;
      const options = Array.isArray(state.detail.options) ? state.detail.options : [];
      if (options.length < 2) return;
      const host = document.getElementById(INLINE_HOST_ID);
      if (!host || !host.isConnected) {
        renderInlineSku(state.detail, skuReviewCache.get(state.detail.productId) || []);
      }
    }, 1200);
  }

  function clearSkuReviewCache(productId) {
    if (productId) skuReviewCache.delete(productId);
    else skuReviewCache.clear();
  }

  function rankSalesModel(rank) {
    const points = [
      [1, 50000],
      [5, 30000],
      [10, 22000],
      [20, 15000],
      [50, 8000],
      [100, 4500],
      [300, 1800],
      [500, 1000],
      [1000, 400],
      [3000, 100]
    ];
    if (!rank || rank <= 0) return null;
    if (rank <= points[0][0]) return points[0][1];
    for (let i = 1; i < points.length; i += 1) {
      if (rank <= points[i][0]) {
        const [r0, v0] = points[i - 1];
        const [r1, v1] = points[i];
        const ratio = (Math.log(rank) - Math.log(r0)) / (Math.log(r1) - Math.log(r0));
        return Math.round(Math.exp(Math.log(v0) + ratio * (Math.log(v1) - Math.log(v0))));
      }
    }
    return 80;
  }

  function renderPriceChart(data, history) {
    const chart = panelField("priceChart");
    const range = panelField("priceRange");
    if (!chart) return;
    const snapshots = (history || []).filter((item) => Number(item.price) > 0).slice(-30);
    if (!snapshots.length && data.price) {
      snapshots.push({ ts: Date.now(), price: data.price });
    }
    if (range) {
      if (snapshots.length > 1) {
        const prices = snapshots.map((item) => Number(item.price));
        range.textContent = formatPrice(Math.min(...prices)) + " - " + formatPrice(Math.max(...prices));
      } else {
        range.textContent = "积累中";
      }
    }
    chart.textContent = "";
    if (!snapshots.length) {
      chart.appendChild(h("div", "cl-empty-chart", "价格历史将在多次采集后生成"));
      return;
    }
    const width = 320;
    const height = 42;
    const prices = snapshots.map((item) => Number(item.price));
    const min = Math.min(...prices);
    const max = Math.max(...prices);
    const span = max - min || 1;
    let points = snapshots.map((item, index) => {
      const x = snapshots.length === 1 ? 0 : (index / (snapshots.length - 1)) * width;
      const y = height - ((Number(item.price) - min) / span) * (height - 6) - 3;
      return [x, y];
    });
    if (points.length === 1) {
      points = [
        [0, height / 2],
        [width, height / 2]
      ];
    }
    const path = points.map((point, index) => (index ? "L" : "M") + point[0].toFixed(1) + " " + point[1].toFixed(1)).join(" ");
    const area = path + " L " + width + " " + height + " L 0 " + height + " Z";
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", "0 0 " + width + " " + height);
    svg.setAttribute("preserveAspectRatio", "none");
    svg.innerHTML =
      '<defs><linearGradient id="clg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#22d3ee" stop-opacity=".28"/><stop offset="1" stop-color="#22d3ee" stop-opacity="0"/></linearGradient></defs>' +
      '<path d="' + area + '" fill="url(#clg)"/>' +
      '<path d="' + path + '" fill="none" stroke="#22d3ee" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>' +
      '<circle cx="' + points[points.length - 1][0].toFixed(1) + '" cy="' + points[points.length - 1][1].toFixed(1) + '" r="2.6" fill="#22d3ee"/>';
    chart.appendChild(svg);
  }

  function onPanelClick(event) {
    const button = event.target.closest("[data-act]");
    if (!button) return;
    const action = button.getAttribute("data-act");
    if (action === "close") hidePanel();
    if (action === "refresh") refreshDetail();
    if (action === "copy") copyDetail();
    if (action === "save") saveDetail(true);
    if (action === "trend") {
      const url = historyUrl(state.detail);
      if (url) openTarget(url);
    }
    if (action === "reviews") openReviewAnalysis(button);
  }

  /* ------------------------------------------------------------------ */
  /* Detail page                                                         */
  /* ------------------------------------------------------------------ */

  async function mountDetail() {
    const url = location.href;
    const parsed = P.parseProductUrl(url);
    if (!parsed) return;
    state.route = "detail";
    mountShell();
    state.fab.hidden = !state.settings.showPanel;
    state.detailKey = parsed.productId;
    hideNotice();
    showPanel();
    if (!state.settings.showPanel) hidePanel();

    const data = P.parseDetail(document, url);
    if (!data.productId) {
      toast("未能识别商品，请刷新页面");
      return;
    }
    state.detail = data;
    state.detailHistory = [];
    state.recordInfo = null;

    // Ask the library *before* saving: the answer decides whether the page says
    // "该商品已记录" or "新记录". Auto-save below would otherwise make every
    // page look like an existing record.
    const known = await sendBackground("PRODUCT_FIND", { productId: data.productId });
    if (known && known.firstSeenAt) {
      state.recordInfo = {
        firstSeenAt: known.firstSeenAt,
        days: trackedDays(known.firstSeenAt)
      };
    }

    renderPanel(data, []);
    if (state.settings.notifyRecorded && data.pageError !== "access_denied") {
      if (state.recordInfo) {
        showNotice(
          "该商品已记录",
          "跟踪 " + formatTracking(state.recordInfo.days) + " · 首次 " + formatDate(state.recordInfo.firstSeenAt),
          "record"
        );
      } else {
        showNotice("已新记录到选品库", "第一次看到这个商品", "new");
      }
    }

    if (data.pageError === "access_denied") {
      toast("该商品页被 Coupang 拒绝访问，未写入选品库");
      return;
    }

    const saved = await sendBackground("PRODUCT_SAVE", { product: data });
    if (saved && saved.product) {
      state.detail = { ...data, ...saved.product };
      state.detailHistory = saved.history || [];
      state.detail._reviewVelocity = reviewVelocity(saved.history);
      state.recordInfo = {
        firstSeenAt: saved.product.firstSeenAt || (state.recordInfo && state.recordInfo.firstSeenAt),
        days: trackedDays(saved.product.firstSeenAt)
      };
      renderPanel(state.detail, state.detailHistory);
    }

    if (state.settings.probeFirstReview) probeFirstReview(state.detail);

    // Reviews can be loaded after the first paint; refresh the values once.
    setTimeout(() => {
      if (state.route !== "detail") return;
      const refreshed = P.parseDetail(document, location.href);
      if (refreshed.reviewCount && refreshed.reviewCount !== state.detail.reviewCount) {
        state.detail = { ...state.detail, ...refreshed };
        renderPanel(state.detail, []);
        saveDetail(false);
      }
    }, 3500);
  }

  async function refreshDetail() {
    const data = P.parseDetail(document, location.href);
    if (!data.productId) return;
    state.detail = data;
    renderPanel(data, []);
    if (data.pageError === "access_denied") {
      toast("该商品页被 Coupang 拒绝访问");
      return;
    }
    const saved = await sendBackground("PRODUCT_SAVE", { product: data });
    if (saved) {
      state.detail = { ...(saved.product || data), _reviewVelocity: reviewVelocity(saved.history) };
      state.detailHistory = saved.history || [];
      renderPanel(state.detail, state.detailHistory);
    }
    toast("已刷新页面数据");
  }

  async function saveDetail(showToast) {
    if (!state.detail || state.detail.pageError === "access_denied") return;
    const saved = await sendBackground("PRODUCT_SAVE", { product: state.detail });
    if (saved && showToast) toast("已加入选品库：" + formatPrice(state.detail.price) + "（插件弹窗 → 选品库）");
  }

  function reviewPageButtons() {
    const root = document.querySelector("#sdpReview");
    if (!root) return [];
    return Array.from(root.querySelectorAll("button")).filter((button) => {
      if (!/^\d+$/.test(cleanText(button.textContent))) return false;
      const rect = button.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    });
  }

  function cleanText(value) {
    return String(value || "").replace(/\s+/g, " ").trim();
  }

  function reviewNextControl() {
    const root = document.querySelector("#sdpReview");
    if (!root) return null;
    return (
      Array.from(root.querySelectorAll("button, a")).find((node) => {
        const text = cleanText(node.textContent);
        const label = cleanText(node.getAttribute("aria-label"));
        return /^(>|›|»|다음|next)$/i.test(text) || /(다음|next)/i.test(label);
      }) || null
    );
  }

  function reviewSignature() {
    const root = document.querySelector("#sdpReview");
    if (!root) return "none";
    const articles = root.querySelectorAll("article");
    const first = articles[0];
    const head = first ? first.getAttribute("data-review-id") || cleanText(first.textContent).slice(0, 24) : "";
    return articles.length + "|" + head;
  }

  /* Waits until the review list actually changes instead of always sleeping 1s. */
  async function waitForReviewChange(previous, timeoutMs) {
    const deadline = Date.now() + (timeoutMs || 4500);
    while (Date.now() < deadline) {
      await sleep(200);
      if (reviewSignature() !== previous) return true;
    }
    return false;
  }

  async function collectReviewsFromPage(onProgress) {
    const data = state.detail;
    if (!data) return [];
    const root = document.querySelector("#sdpReview");
    if (!root) return [];
    const originalScroll = window.scrollY;
    const reviews = new Map();
    const configuredPages = Number(state.settings.reviewPages);
    const configuredMax = Number(state.settings.maxReviews);
    const maxPages = configuredPages > 0 ? Math.min(100, configuredPages) : 100;
    const maxReviews = configuredMax > 0 ? Math.min(2000, configuredMax) : Infinity;

    try {
      root.scrollIntoView({ block: "start", behavior: "auto" });
      await sleep(1100);

      const first = reviewPageButtons().find((button) => cleanText(button.textContent) === "1");
      if (first) {
        first.click();
        await sleep(900);
      }

      for (let page = 1; page <= maxPages; page += 1) {
        const pageReviews = P.collectReviews(document, data.productId, data.vendorItemId);
        for (const review of pageReviews) {
          if (!reviews.has(review.id)) reviews.set(review.id, review);
        }
        if (onProgress) onProgress(reviews.size, page, maxPages);
        if (reviews.size >= maxReviews) break;
        const next =
          reviewPageButtons().find((button) => cleanText(button.textContent) === String(page + 1)) ||
          reviewNextControl();
        if (!next) break;
        const signature = reviewSignature();
        next.click();
        const changed = await waitForReviewChange(signature, 4500);
        if (!changed) await sleep(600);
      }
    } finally {
      window.scrollTo({ top: originalScroll, behavior: "auto" });
    }
    return Array.from(reviews.values()).slice(0, maxReviews === Infinity ? undefined : maxReviews);
  }

  async function openReviewAnalysis(button) {
    if (!state.detail || state.detail.pageError) {
      toast("当前页面无法读取评论");
      return;
    }
    if (state.collectingReviews) return;
    state.collectingReviews = true;
    const previousText = button ? button.textContent : "";
    if (button) {
      button.disabled = true;
      button.textContent = "正在读取评论…";
    }
    try {
      toast("正在滚动到评论并读取，首次可能需要几秒");
      const reviews = await collectReviewsFromPage((count, page) => {
        if (button) button.textContent = "读取中 " + count + " 条 · 第 " + page + " 页";
      });
      if (!reviews.length) {
        toast("没有读到评论，请确认评论区域已加载后重试");
        return;
      }
      const saved = await sendBackground("REVIEWS_SAVE", { reviews });
      if (!saved) {
        toast("评论保存失败，请重试");
        return;
      }
      // 新评论会改变各选项占比，SKU 拆分要重新算。
      clearSkuReviewCache(state.detail && state.detail.productId);
      if (state.detail) refreshSkuSplit(state.detail);
      toast("已读取 " + reviews.length + " 条评论，正在打开分析页");
      const key = state.detail.key || state.detail.productId + ":" + (state.detail.vendorItemId || "");
      const opened = await sendBackground("OPEN_REVIEWS", {
        key,
        productId: state.detail.productId || "",
        vendorItemId: state.detail.vendorItemId || ""
      });
      if (!opened) toast("无法打开评论分析页，请从插件弹窗进入");
    } catch (_error) {
      toast("读取评论失败，请稍后重试");
    } finally {
      state.collectingReviews = false;
      if (button) {
        button.disabled = false;
        button.textContent = previousText;
      }
    }
  }

  async function copyDetail() {
    if (!state.detail) return;
    const payload = JSON.stringify(cleanForExport(state.detail), null, 2);
    try {
      await navigator.clipboard.writeText(payload);
      toast("商品 JSON 已复制");
    } catch (_error) {
      const area = document.createElement("textarea");
      area.value = payload;
      area.style.position = "fixed";
      area.style.opacity = "0";
      document.body.appendChild(area);
      area.select();
      try {
        document.execCommand("copy");
        toast("商品 JSON 已复制");
      } catch (_e) {
        toast("复制失败，请检查浏览器权限");
      }
      area.remove();
    }
  }

  function cleanForExport(data) {
    const copy = { ...data };
    delete copy.raw;
    delete copy.card;
    delete copy.cardText;
    delete copy._reviewVelocity;
    return copy;
  }

  function mergeCardData(info, detail) {
    const merged = { ...cleanForExport(info), ...cleanForExport(detail) };
    // 详情页不知道搜索位次，别让它把「广告位 / 自然排名 / 推荐位」这些判断冲掉
    if (info) {
      merged.isAd = Boolean(info.isAd);
      merged.isPromo = Boolean(info.isPromo);
      merged.searchRank = info.searchRank != null ? info.searchRank : null;
      merged.pageRank = info.pageRank != null ? info.pageRank : null;
      if (info.sourceType) merged.sourceType = info.sourceType;
    }
    return merged;
  }

  async function probeFirstReview(data) {
    if (!data || !data.productId || data.listedAt || data.pageError) return;
    const cacheKey = "cl:firstreview:" + data.productId;
    const cached = await storageGet(cacheKey);
    if (cached[cacheKey] && Date.now() - cached[cacheKey].ts < 86400000) return;

    const vendorItemId = data.vendorItemId || "";
    const base =
      "https://www.coupang.com/vp/product/reviews?productId=" +
      encodeURIComponent(data.productId) +
      "&vendorItemId=" +
      encodeURIComponent(vendorItemId) +
      "&page=1&size=1&ratingSummary=false&sortBy=";
    const candidates = [base + "ORDER_SCORE_ASC", base + "OLDEST", base + "LATEST"];
    for (const url of candidates) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 8000);
      try {
        const response = await fetch(url, {
          credentials: "include",
          cache: "no-store",
          signal: controller.signal,
          headers: { Accept: "application/json, text/plain, */*" }
        });
        if (!response.ok) continue;
        const json = await response.json();
        const date = earliestDate(json);
        if (date) {
          await storageSet({ [cacheKey]: { ts: Date.now(), date } });
          if (!state.detail || state.detail.productId !== data.productId) return;
          if (!state.detail.listedAt) {
            state.detail.listedAt = date;
            state.detail.listingBasis = "first_review";
            renderPanel(state.detail, state.detailHistory || []);
            saveDetail(false);
          }
          return;
        }
      } catch (_error) {
        // The review endpoint is private and may change; ignore failures.
      } finally {
        clearTimeout(timer);
      }
    }
    await storageSet({ [cacheKey]: { ts: Date.now(), date: null } });
  }

  function earliestDate(value) {
    let earliest = null;
    let visited = 0;
    const stack = [value];
    while (stack.length && visited < 6000) {
      const node = stack.pop();
      visited += 1;
      if (!node || typeof node !== "object") continue;
      for (const key of Object.keys(node)) {
        const child = node[key];
        if (typeof child === "string" && /review|created|written|reg|date/i.test(key) && !/delivery|arrival|ship/i.test(key)) {
          const date = P.findDateString(child);
          if (date && date >= "2000-01-01" && date <= new Date().toISOString().slice(0, 10)) {
            if (!earliest || date < earliest) earliest = date;
          }
        } else if (child && typeof child === "object") {
          stack.push(child);
        }
      }
    }
    return earliest;
  }

  /* ------------------------------------------------------------------ */
  /* Search page                                                         */
  /* ------------------------------------------------------------------ */

  // 一个商品在搜索结果里可能出现多次（广告位 + 自然位，最多见过 7 次）。
  // 所以 entry 里保存的是“多张卡片”：每张对应一个 DOM 商品位。
  function entryNodes(entry) {
    if (!entry) return [];
    if (!Array.isArray(entry.nodes)) {
      entry.nodes = entry.wrapper ? [{ cardEl: entry.card, wrapper: entry.wrapper, info: entry.info }] : [];
    }
    for (const node of entry.nodes) {
      if (!node.info) node.info = entry.info;
    }
    return entry.nodes;
  }

  function scanSearch() {
    if (state.route !== "search" || !state.settings.enabled || !state.settings.showCards) return;
    if (Date.now() < (state.searchReadyAt || 0)) return;
    const cards = P.collectSearchCards(document);
    const limit = Math.max(1, Number(state.settings.maxCards) || DEFAULT_SETTINGS.maxCards);
    let count = 0;
    let enrichBudget = limit;
    for (const card of cards) {
      // 所有商品位都要挂卡片（只显示页面直读字段）；补全请求受 maxCards 限制
      const canEnrich = enrichBudget > 0;
      const existing = state.cards.get(card.key);
      if (existing) {
        existing.card = card.card;
        existing.info = {
          ...existing.info,
          title: card.title || existing.info.title,
          image: card.image || existing.info.image,
          price: card.price || existing.info.price,
          rating: card.rating != null ? card.rating : existing.info.rating,
          reviewCount: card.reviewCount != null ? card.reviewCount : existing.info.reviewCount,
          trackedUrl: card.trackedUrl || existing.info.trackedUrl
        };
        mountForCard(existing, card);
        updateCardUI(existing);
        if (existing.enrichAllowed && !existing.data) enrichBudget -= 1;
        count += 1;
        continue;
      }
      const entry = createCard(card, canEnrich);
      if (!entry) continue;
      state.cards.set(card.key, entry);
      if (canEnrich) enrichBudget -= 1;
      count += 1;
    }
    repairDetachedCards(cards);
  }

  function cardTarget(card) {
    return imageInsertionPoint(card.card);
  }

  function insertWrapper(wrapper, cardEl) {
    if (!wrapper || !cardEl || !cardEl.isConnected) return;
    const target = imageInsertionPoint(cardEl);
    if (target && target.parentElement) {
      target.insertAdjacentElement("afterend", wrapper);
    } else {
      cardEl.prepend(wrapper);
    }
  }

  // 该位置已经有卡片了就算挂好；没有就补一张（同一商品第二次出现时用）。
  function mountForCard(entry, card) {
    if (!entry || !card || !card.card) return;
    if (!card.card.isConnected) return;
    const nodes = entryNodes(entry);
    const node = nodes.find((item) => item.cardEl === card.card);
    if (node) {
      // 同一个商品位重扫时，位次/广告状态以这一格的解析结果为准
      node.info = card;
      if (!node.wrapper.isConnected) insertWrapper(node.wrapper, card.card);
      return;
    }
    const detached = nodes.find((item) => !item.wrapper.isConnected && !item.cardEl.isConnected);
    if (detached) {
      detached.cardEl = card.card;
      detached.info = card;
      insertWrapper(detached.wrapper, card.card);
      return;
    }
    // 这个商品位里已经躺着“我们这个商品”的卡片（React 换节点时会出现），
    // 只把记录指向它，别再插第二张。
    const inline = card.card.querySelector(".cl-search-card");
    if (inline && inline.getAttribute("data-cl-key") === entry.key) {
      const bound = nodes.find((item) => item.wrapper === inline);
      if (bound) {
        bound.cardEl = card.card;
        bound.info = card;
      } else {
        nodes.push({ cardEl: card.card, wrapper: inline, info: card });
      }
      return;
    }
    addMirrorCard(entry, card);
  }

  // 节点里已经有一张“别的商品”的卡片（React 复用商品位时会出现），摘掉它
  function dropForeignWrapper(cardEl, key) {
    const stale = cardEl.querySelector(".cl-search-card");
    if (!stale) return false;
    if (stale.getAttribute("data-cl-key") === key) return false;
    const ownerKey = stale.getAttribute("data-cl-key");
    const owner = ownerKey ? state.cards.get(ownerKey) : null;
    if (owner) owner.nodes = entryNodes(owner).filter((item) => item.wrapper !== stale);
    stale.remove();
    return true;
  }

  function addMirrorCard(entry, card) {
    if (!card || !card.card || !card.card.isConnected) return;
    dropForeignWrapper(card.card, entry.key);
    const wrapper = buildCardWrapper(card);
    if (!wrapper) return;
    insertWrapper(wrapper, card.card);
    entryNodes(entry).push({ cardEl: card.card, wrapper, info: card });
    if (state.intersectObserver) state.intersectObserver.observe(wrapper);
    updateCardUI(entry);
  }

  function repairDetachedCards(currentCards) {
    const currentByKey = new Map(currentCards.map((card) => [card.key, card]));
    for (const [key, entry] of state.cards) {
      entryNodes(entry);
      for (const node of entry.nodes) {
        if (node.wrapper.isConnected) continue;
        const card = currentByKey.get(key);
        if (card && card.card.isConnected) {
          node.cardEl = card.card;
          node.info = card;
          insertWrapper(node.wrapper, card.card);
        }
      }
      entry.nodes = entry.nodes.filter((item) => item.wrapper.isConnected || item.cardEl.isConnected);
    }
  }

  function createCard(card, canEnrich) {
    if (!card || !card.card) return null;
    if (card.card.querySelector(".cl-search-card") && !dropForeignWrapper(card.card, card.key)) return null;
    const wrapper = buildCardWrapper(card);
    if (!wrapper) return null;
    insertWrapper(wrapper, card.card);

    const entry = {
      key: card.key,
      card: card.card,
      wrapper,
      nodes: [{ cardEl: card.card, wrapper, info: card }],
      info: card,
      data: null,
      status: "pending",
      enriching: false,
      enrichAllowed: canEnrich !== false
    };
    updateCardUI(entry);

    if (state.intersectObserver) state.intersectObserver.observe(wrapper);
    if (!state.intersectObserver && state.settings.autoEnrich && entry.enrichAllowed) enqueueCard(entry);
    return entry;
  }

  function buildCardWrapper(card) {
    if (!card || !card.card) return null;
    const wrapper = h("div", "cl-search-card");
    wrapper.setAttribute("data-cl-key", card.key);
    if (isLightTheme()) wrapper.classList.add("cl-light");
    wrapper.innerHTML = `
      <div class="cl-search-head">
        <span class="cl-search-brand"><i></i>Coupang Lens</span>
        <span class="cl-search-flags" data-cl="flags"></span>
        <span class="cl-search-status" data-cl="status">待补全</span>
      </div>
      <div class="cl-search-grid"></div>
      <div class="cl-search-foot">
        <button class="cl-rank-btn" data-cl="trend" type="button">趋势</button>
        <button class="cl-open-link" data-cl="open" type="button">详情</button>
      </div>
    `;

    const grid = wrapper.querySelector(".cl-search-grid");
    const fields = [
      ["seller", "卖家"],
      ["brand", "品牌"],
      ["bigCategoryName", "大分类"],
      ["smallCategoryName", "小分类"],
      ["searchRank", "搜索排名"],
      ["adFlag", "广告位"],
      ["parentSales30d", "父体30天"],
      ["skuSales30d", "SKU 30天"],
      ["price", "价格"],
      ["listedAt", "上架"],
      ["rating", "评分"],
      ["reviewCount", "评论"]
    ];
    for (const [key, label] of fields) {
      const field = h("div", "cl-search-field");
      field.appendChild(h("span", "cl-search-label", label));
      const value = h("b", "cl-search-value", "—");
      value.setAttribute("data-cl", key);
      field.appendChild(value);
      grid.appendChild(field);
    }

    const open = wrapper.querySelector('[data-cl="open"]');
    open.setAttribute("role", "button");
    const trendButton = wrapper.querySelector('[data-cl="trend"]');
    trendButton.setAttribute("role", "button");
    const trendTarget = historyUrl(card);
    if (trendTarget) trendButton.setAttribute("data-link", trendTarget);
    wrapper.addEventListener("click", (event) => {
      const detail = event.target && event.target.closest ? event.target.closest('[data-cl="open"]') : null;
      if (detail) {
        event.preventDefault();
        event.stopPropagation();
        const openUrl = canonicalProductUrl(card);
        if (openUrl) openTarget(openUrl);
        return;
      }
      const target = event.target && event.target.closest ? event.target.closest("[data-link]") : null;
      if (target && target.getAttribute("data-link")) {
        event.preventDefault();
        event.stopPropagation();
        openTarget(target.getAttribute("data-link"));
        return;
      }
      event.preventDefault();
      event.stopPropagation();
    }, true);

    const target = imageInsertionPoint(card.card);
    if (target && target.parentElement) {
      target.insertAdjacentElement("afterend", wrapper);
    } else {
      card.card.prepend(wrapper);
    }

    return wrapper;
  }

  function imageInsertionPoint(card) {
    const image = card.querySelector("img");
    if (!image) return null;
    const figure = image.closest("figure, [class*='productImage'], [class*='ProductImage'], [class*='thumb']");
    if (figure) return figure;
    return image;
  }

  function setCardText(node, value) {
    const text = value == null ? "—" : String(value);
    if (node.textContent !== text) node.textContent = text;
    if (node.title !== text) node.title = text;
  }

  function categoryFor(data, which) {
    const path = data.categoryPath && data.categoryPath.length
      ? data.categoryPath
      : data.pageCategory && data.pageCategory.path
        ? data.pageCategory.path
        : [];
    if (which === "big") return data.bigCategory || path[0] || (data.pageCategory && data.pageCategory.big) || null;
    return (
      data.smallCategory ||
      path[path.length - 1] ||
      (data.pageCategory && data.pageCategory.small) ||
      null
    );
  }

  function categoryUrl(category, bigCategory) {
    if (!category) return null;
    if (bigCategory && category.name) {
      return "https://www.coupang.com/np/search?q=" + encodeURIComponent(category.name);
    }
    if (category.id) return "https://www.coupang.com/np/categories/" + encodeURIComponent(category.id);
    if (category.name) return "https://www.coupang.com/np/search?q=" + encodeURIComponent(category.name);
    return null;
  }

  function reviewUrl(data) {
    const base = data.url || (data.productId ? "https://www.coupang.com/vp/products/" + data.productId : "");
    if (!base) return null;
    return base.split("#")[0] + "#sdpReview";
  }

  function historyUrl(data) {
    const key = data.key || (data.productId + ":" + (data.vendorItemId || ""));
    if (!key) return null;
    // Content scripts cannot reliably open chrome-extension:// URLs; Edge blocks
    // them with ERR_BLOCKED_BY_CLIENT. Use a marker and let the background build
    // the real extension URL.
    return "cl-history:" + encodeURIComponent(key) + "?metric=parentSales30d&period=week";
  }

  function openTarget(url) {
    if (!url) return;
    if (url.startsWith("cl-history:")) {
      const raw = url.slice("cl-history:".length);
      const [key, query] = raw.split("?");
      const params = new URLSearchParams(query || "");
      sendBackground("OPEN_HISTORY", {
        key: decodeURIComponent(key),
        metric: params.get("metric") || "parentSales30d",
        period: params.get("period") || "week"
      }).then((tab) => {
        if (!tab) toast("无法打开趋势页，请从插件弹窗进入");
      });
      return;
    }
    // Extension pages opened from a web page may be blocked by Edge/Chrome.
    if (/^chrome-extension:\/\//i.test(url)) {
      sendBackground("OPEN_TAB", { url }).then((tab) => {
        if (!tab) toast("无法打开扩展页面，请从插件弹窗进入");
      });
      return;
    }
    window.open(url, "_blank", "noopener,noreferrer");
  }

  function setCardLink(node, url) {
    if (!node) return;
    if (url) {
      node.setAttribute("data-link", url);
      node.classList.add("link");
      node.setAttribute("role", "link");
      node.tabIndex = 0;
    } else {
      node.removeAttribute("data-link");
      node.classList.remove("link");
      node.removeAttribute("role");
      node.removeAttribute("tabindex");
    }
  }

  function rankLabel(data) {
    if (!data) return "—";
    if (data.isAd) return "广告位";
    if (data.isPromo) return "推荐模块";
    if (!data.searchRank) return "搜索页查看";
    return "#" + formatNumber(data.searchRank);
  }

  function rankPlace(data) {
    if (!data) return "—";
    if (data.isAd) return "广告";
    if (data.isPromo) return "非搜索结果";
    if (!data.searchRank) return "—";
    if (data.pageRank && Number(data.pageRank) !== Number(data.searchRank)) {
      return "自然位 · 页面第 " + data.pageRank + " 位";
    }
    return "自然位";
  }

  function rankTitle(data) {
    if (!data) return "";
    if (data.isAd) return "Coupang 标为广告位，不占自然排名";
    if (data.isPromo) return "页面插入的特价/推荐模块，不属于搜索结果";
    if (data.searchRank == null) return "";
    const gap = data.pageRank ? Number(data.pageRank) - Number(data.searchRank) : 0;
    return (
      "自然第 " + data.searchRank + " 个结果" +
      (data.pageRank ? " · 页面第 " + data.pageRank + " 位" + (gap > 0 ? "（含 " + gap + " 个广告/推荐位）" : "") : "")
    );
  }

  function updateCardUI(entry) {
    if (!entry) return;
    for (const node of entryNodes(entry)) {
      if (node.wrapper) renderCard(entry, node);
    }
  }

  function setStatusTitle(entry, text) {
    for (const node of entryNodes(entry)) {
      const status = node.wrapper.querySelector('[data-cl="status"]');
      if (status) status.title = text;
    }
  }

  function renderCard(entry, node) {
    if (!entry || !node || !node.wrapper) return;
    const wrapper = node.wrapper;
    // 同一个商品可能在页面里出现多次（广告位 + 自然位），
    // 排名与广告状态属于「这一格」，取这个位置自己的解析结果。
    const position = node.info || entry.info || {};
    const base = entry.data || entry.info || {};
    const data = {
      ...base,
      // 位次与广告状态按「这一格」覆盖，避免同商品的另一张卡片串味
      isAd: Boolean(position.isAd),
      isPromo: Boolean(position.isPromo),
      searchRank: position.searchRank != null ? position.searchRank : null,
      pageRank: position.pageRank != null ? position.pageRank : null
    };
    const status = wrapper.querySelector('[data-cl="status"]');
    if (status) {
      const statusText =
        entry.status === "loading"
          ? "采集中"
          : entry.status === "blocked"
            ? "详情受限"
            : entry.status === "error"
              ? "采集失败"
              : entry.status === "done"
                ? "已补全"
                : entry.enrichAllowed === false
                  ? "仅页面数据"
                  : "待补全";
      if (status.textContent !== statusText) status.textContent = statusText;
      const statusClass = "cl-search-status " + entry.status;
      if (status.className !== statusClass) status.className = statusClass;
    }
    for (const [key] of [
      ["seller"],
      ["brand"],
      ["bigCategoryName"],
      ["smallCategoryName"],
      ["searchRank"],
      ["adFlag"],
      ["parentSales30d"],
      ["skuSales30d"],
      ["price"],
      ["listedAt"],
      ["rating"],
      ["reviewCount"]
    ]) {
      const node = wrapper.querySelector('[data-cl="' + key + '"]');
      if (!node) continue;
      let value = "—";
      let estimated = false;
      let link = null;
      const bigCategory = categoryFor(data, "big");
      const smallCategory = categoryFor(data, "small");
      if (key === "seller") value = data.seller || "—";
      if (key === "brand") value = data.brand || "—";
      if (key === "bigCategoryName") {
        value = bigCategory ? bigCategory.name : "—";
        link = categoryUrl(bigCategory, true);
      }
      if (key === "smallCategoryName") {
        value = smallCategory ? smallCategory.name : "—";
        link = categoryUrl(smallCategory, false);
      }
      if (key === "searchRank") {
        value = data.isAd ? "广告" : data.isPromo ? "推荐位" : data.searchRank ? "#" + formatNumber(data.searchRank) : "—";
        estimated = true;
        link = null;
      }
      if (key === "adFlag") {
        value = data.isAd ? "广告" : data.isPromo ? "推荐模块" : data.searchRank ? "自然" : "—";
        estimated = true;
        link = null;
      }
      if (key === "parentSales30d") {
        const estimates = computeEstimates(data, []);
        value = estimates.parentShort;
        estimated = true;
        link = historyUrl(data);
      }
      if (key === "skuSales30d") {
        const estimates = computeEstimates(data, []);
        if (estimates.skuValue != null && data.skuSales30d == null) {
          data.skuSales30d = estimates.skuValue;
          data.skuSalesBasis = "estimate_option_split";
        }
        value = estimates.skuShort;
        estimated = true;
        link = historyUrl(data);
      }
      if (key === "price") value = formatPrice(data.price);
      if (key === "listedAt") value = data.listedAt ? formatDate(data.listedAt) : "未公开";
      if (key === "rating") {
        value = data.rating != null ? Number(data.rating).toFixed(1) : "—";
        link = reviewUrl(data);
      }
      if (key === "reviewCount") {
        value = data.reviewCount != null ? formatCompact(data.reviewCount) : "—";
        link = reviewUrl(data);
      }
      setCardText(node, value);
      setCardLink(node, link);
      const shouldEstimate = estimated && value !== "—" && value !== "未公开";
      if (node.classList.contains("est") !== shouldEstimate) node.classList.toggle("est", shouldEstimate);
      if (key === "searchRank" || key === "adFlag") node.title = rankTitle(data);
    }

    const flags = wrapper.querySelector('[data-cl="flags"]');
    if (flags) {
      const signature = (data.isAd ? "ad" : data.isPromo ? "promo" : "") + "|" + (data.searchRank || "") + "|" + (data.pageRank || "");
      if (flags.getAttribute("data-sig") !== signature) {
        flags.setAttribute("data-sig", signature);
        flags.textContent = "";
        if (data.isAd) {
          const ad = h("span", "cl-flag ad", "广告");
          ad.title = "Coupang 标注的广告位，不占自然排名";
          flags.appendChild(ad);
        } else if (data.isPromo) {
          const promo = h("span", "cl-flag promo", "推荐位");
          promo.title = "页面插入的特价/推荐模块，不是搜索结果，不占自然排名";
          flags.appendChild(promo);
        } else if (data.searchRank) {
          const rank = h("span", "cl-flag rank", "自然 #" + data.searchRank);
          if (data.pageRank) {
            const gap = Number(data.pageRank) - Number(data.searchRank);
            rank.title = "页面第 " + data.pageRank + " 位" + (gap > 0 ? "（前面有 " + gap + " 个广告/推荐位）" : "");
          }
          flags.appendChild(rank);
        }
      }
    }
  }

  function enqueueCard(entry) {
    if (!entry || entry.enriching || entry.data) return;
    if (state.cardQueue.includes(entry)) return;
    state.cardQueue.push(entry);
    pumpQueue();
  }

  async function pumpQueue() {
    if (document.hidden) return;
    const limit = Math.max(1, Math.min(4, Number(state.settings.concurrency) || DEFAULT_SETTINGS.concurrency));
    while (!document.hidden && state.activeEnrich < limit && state.cardQueue.length) {
      const entry = state.cardQueue.shift();
      if (!entry || entry.data || entry.enriching) continue;
      state.activeEnrich += 1;
      enrichCard(entry)
        .catch(() => {})
        .finally(() => {
          state.activeEnrich -= 1;
          pumpQueue();
        });
      await sleep(1200);
    }
  }

  async function enrichCard(entry) {
    if (!entry || entry.enriching) return;
    entry.enriching = true;
    entry.status = "loading";
    updateCardUI(entry);

    const cacheKey = productCacheKey(entry.info.productId, entry.info.vendorItemId);
    const cached = await storageGet(cacheKey);
    const record = cached[cacheKey];
    if (record && Date.now() - record.ts < (Number(state.settings.cacheHours) || 12) * 3600 * 1000) {
      entry.data = mergeCardData(entry.info, record.data);
      entry.status = "done";
      updateCardUI(entry);
      entry.enriching = false;
      return;
    }

    const cooldown = await storageGet(COOLDOWN_KEY);
    if (Number(cooldown[COOLDOWN_KEY] || 0) > Date.now()) {
      entry.status = "blocked";
      updateCardUI(entry);
      setStatusTitle(entry, "Coupang 详情请求冷却中，冷却结束后滚动到该商品会自动重试");
      entry.enriching = false;
      return;
    }

    try {
      const data = await fetchDetail(entry.info);
      entry.data = mergeCardData(entry.info, data);
      // 同一商品可能既有广告位又有自然位，写库时用自然位那一条的排名
      const naturalNode = entryNodes(entry).find((item) => item.info && !item.info.isAd && !item.info.isPromo);
      if (naturalNode) {
        entry.data.isAd = false;
        entry.data.isPromo = false;
        entry.data.searchRank = naturalNode.info.searchRank;
        entry.data.pageRank = naturalNode.info.pageRank;
      }
      entry.status = "done";
      updateCardUI(entry);
      await storageSet({ [cacheKey]: { ts: Date.now(), data } });
      await storageRemove(COOLDOWN_KEY);
      state.blockedDetailCount = 0;
      await sendBackground("PRODUCT_SAVE", { product: entry.data });
    } catch (error) {
      const message = String(error && error.message ? error.message : error);
      const blocked = /403|access_denied|HTTP 403/i.test(message);
      entry.status = blocked ? "blocked" : "error";
      updateCardUI(entry);
      setStatusTitle(entry, message);
      if (blocked) {
        state.blockedDetailCount += 1;
        if (state.blockedDetailCount >= 3) {
          // Do not hammer Coupang with dozens of requests when it is clearly
          // refusing product-page reads. Auto enrich pauses for 10 minutes and
          // the detail panel still works when the user opens a product page.
          state.settings.autoEnrich = false;
          state.cardQueue.length = 0;
          await storageSet({ [COOLDOWN_KEY]: Date.now() + 10 * 60 * 1000 });
        }
      }
    } finally {
      entry.enriching = false;
    }
  }

  function removeSearchCards() {
    for (const entry of state.cards.values()) {
      for (const node of entryNodes(entry)) {
        if (node.wrapper.parentElement) node.wrapper.remove();
      }
      entry.nodes = [];
    }
    state.cards.clear();
  }

  /* ------------------------------------------------------------------ */
  /* Route lifecycle                                                     */
  /* ------------------------------------------------------------------ */

  function detectRoute() {
    return P.detectPage(location.href, document);
  }

  async function initRoute() {
    const route = detectRoute();
    state.route = route;
    if (route !== "detail") {
      state.detail = null;
      state.detailHistory = [];
      state.recordInfo = null;
      hideNotice();
      removeInlineSku();
    }
    if (route === "detail") {
      if (state.scanTimer) clearTimeout(state.scanTimer);
      if (state.batchButton) state.batchButton.hidden = true;
      removeSearchCards();
      await mountDetail();
      ensureInlineSkuLoop();
      return;
    }
    if (route === "search") {
      hidePanel();
      state.fab.hidden = true;
      if (!state.settings.enabled || !state.settings.showCards) {
        if (state.batchButton) state.batchButton.hidden = true;
        return;
      }
      mountShell();
      ensureBatchButton().hidden = false;
      // Give Coupang's React tree time to hydrate before touching its DOM.
      // Injecting during hydration can cause React error #418 and the cards
      // are then removed by the next render.
      state.searchReadyAt = Date.now() + 2000;
      clearTimeout(state.initialScanTimer);
      state.initialScanTimer = setTimeout(() => {
        if (state.route === "search") scanSearch();
      }, 2050);
      if (!state.intersectObserver) {
        state.intersectObserver = new IntersectionObserver(
          (entries) => {
            for (const item of entries) {
              if (!item.isIntersecting) continue;
              const key = item.target.getAttribute("data-cl-key");
              const entry = state.cards.get(key);
              if (entry && state.settings.autoEnrich && !entry.data && entry.enrichAllowed !== false) {
                enqueueCard(entry);
              }
            }
          },
          { rootMargin: "320px 0px" }
        );
      }
      return;
    }
    hidePanel();
    if (state.fab) state.fab.hidden = true;
    if (state.batchButton) state.batchButton.hidden = true;
  }

  function ensureBatchButton() {
    if (state.batchButton && state.batchButton.isConnected) return state.batchButton;
    const button = document.createElement("button");
    button.type = "button";
    button.className = "cl-batch-btn";
    const dot = document.createElement("span");
    dot.className = "cl-batch-dot";
    button.appendChild(dot);
    button.appendChild(document.createTextNode("记录前100自然排名"));
    button.addEventListener("click", recordTopSearch);
    document.documentElement.appendChild(button);
    state.batchButton = button;
    return button;
  }

  function csvCell(value) {
    const text = value == null ? "" : String(value);
    return /[",\n\r]/.test(text) ? '"' + text.replace(/"/g, '""') + '"' : text;
  }

  function downloadText(filename, text) {
    const blob = new Blob([text], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = filename;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  }

  async function loadSearchResults(target) {
    let previous = 0;
    for (let i = 0; i < 12; i += 1) {
      const count = P.collectSearchCards(document).filter((card) => card.productId && !card.isAd && !card.isPromo).length;
      if (count >= target || (count <= previous && i >= 2)) break;
      previous = count;
      window.scrollTo({ top: document.body.scrollHeight, behavior: "auto" });
      await sleep(900);
    }
    window.scrollTo({ top: 0, behavior: "auto" });
  }

  async function recordTopSearch() {
    if (state.recordingSearch) return;
    const button = state.batchButton;
    let handle = null;
    if (typeof window.showSaveFilePicker === "function") {
      try {
        handle = await window.showSaveFilePicker({
          suggestedName: "coupang-search-top100-" + new Date().toISOString().slice(0, 10) + ".csv",
          types: [{ description: "CSV", accept: { "text/csv": [".csv"] } }]
        });
      } catch (error) {
        if (error && error.name === "AbortError") return;
        handle = null;
      }
    }
    state.recordingSearch = true;
    if (button) {
      button.disabled = true;
      button.textContent = "加载搜索结果…";
    }
    await loadSearchResults(100);
    const cards = P.collectSearchCards(document).filter((card) => card.productId && !card.isAd && !card.isPromo);
    const unique = new Map();
    for (const card of cards) {
      const key = card.key || card.productId + ":" + (card.vendorItemId || "");
      if (!unique.has(key)) unique.set(key, card);
    }
    const top = Array.from(unique.values())
      .sort((a, b) => (Number(a.searchRank) || 999999) - (Number(b.searchRank) || 999999))
      .slice(0, 100);
    if (!top.length) {
      toast("没有识别到自然排名商品，请等搜索页加载完成");
      state.recordingSearch = false;
      if (button) {
        button.disabled = false;
        button.textContent = "记录前100自然排名";
      }
      return;
    }
    if (button) button.textContent = "准备记录…";
    const capturedAt = new Date().toISOString();
    const products = top.map((card) => {
      const entry = state.cards.get(card.key);
      // 补全数据不能盖掉「这一格」的排名（同一商品可能同时在广告位和自然位）
      const data = entry && entry.data
        ? { ...card, ...entry.data, searchRank: card.searchRank, pageRank: card.pageRank, isAd: false, isPromo: false }
        : card;
      return {
        key: data.key || data.productId + ":" + (data.vendorItemId || ""),
        productId: data.productId,
        vendorItemId: data.vendorItemId || "",
        title: data.title,
        image: data.image,
        url: canonicalProductUrl(data),
        trackedUrl: data.trackedUrl || data.url || "",
        price: data.price,
        rating: data.rating,
        reviewCount: data.reviewCount,
        searchRank: data.searchRank || null,
        pageRank: data.pageRank || null,
        isAd: false,
        isPromo: false,
        seller: data.seller || "",
        brand: data.brand || "",
        bigCategoryName: data.bigCategoryName || (data.bigCategory && data.bigCategory.name) || "",
        smallCategoryName: data.smallCategoryName || (data.smallCategory && data.smallCategory.name) || "",
        categoryPathText: data.categoryPathText || "",
        source: "search_top100",
        searchCapturedAt: capturedAt,
        searchQuery: new URLSearchParams(location.search).get("q") || ""
      };
    });
    let saved = 0;
    try {
      for (let i = 0; i < products.length; i += 1) {
        if (button) button.textContent = "记录中 " + (i + 1) + "/" + products.length;
        const result = await sendBackground("PRODUCT_SAVE", { product: products[i] });
        if (result) saved += 1;
      }
      const header = ["自然排名", "页面位次", "商品ID", "SKU/vendorItemId", "标题", "卖家", "品牌", "大分类", "小分类", "价格(KRW)", "评分", "评论数", "商品链接", "采集时间"];
      const lines = [header.map(csvCell).join(",")];
      for (const product of products) {
        lines.push(
          [
            product.searchRank,
            product.pageRank,
            product.productId,
            product.vendorItemId,
            product.title,
            product.seller,
            product.brand,
            product.bigCategoryName,
            product.smallCategoryName,
            product.price,
            product.rating,
            product.reviewCount,
            product.url,
            capturedAt
          ].map(csvCell).join(",")
        );
      }
      const csv = "\ufeff" + lines.join("\r\n");
      const filename = "coupang-search-top100-" + new Date().toISOString().slice(0, 10) + ".csv";
      if (handle) {
        const writable = await handle.createWritable();
        await writable.write(csv);
        await writable.close();
        toast("已记录 " + saved + " 个商品到选品库，CSV 已保存");
      } else {
        downloadText(filename, csv);
        toast("已记录 " + saved + " 个商品到选品库，CSV 已下载");
      }
    } catch (error) {
      toast("记录失败：" + (error && error.message ? error.message : "请重试"));
    } finally {
      state.recordingSearch = false;
      if (button) {
        button.disabled = false;
        button.textContent = "记录前100自然排名";
      }
    }
  }

  function scheduleRouteCheck() {
    if (location.href === state.lastUrl) return;
    state.lastUrl = location.href;
    initRoute();
  }

  function isLensNode(node) {
    if (!node || node.nodeType !== 1) return false;
    if (node.id === HOST_ID) return true;
    return Boolean(node.closest && node.closest(".cl-search-card"));
  }

  function installObservers() {
    if (state.observer) state.observer.disconnect();
    state.observer = new MutationObserver((mutations) => {
      if (state.route !== "search" || !state.settings.showCards || document.hidden) return;
      // Our own card updates are the noisiest source of mutations on a search
      // page; scanning the whole page for them would run dozens of times per
      // second. Only page-side changes matter here.
      let ownMutation = true;
      for (const mutation of mutations) {
        if (!isLensNode(mutation.target)) {
          ownMutation = false;
          break;
        }
      }
      if (ownMutation) return;
      let detached = false;
      for (const entry of state.cards.values()) {
        if (entryNodes(entry).some((node) => !node.wrapper.isConnected)) {
          detached = true;
          break;
        }
      }
      clearTimeout(state.scanTimer);
      state.scanTimer = setTimeout(scanSearch, detached ? 30 : 260);
    });
    state.observer.observe(document.body, { childList: true, subtree: true });

    state.routeTimer = setInterval(scheduleRouteCheck, 900);
    window.addEventListener("popstate", scheduleRouteCheck);

    const originalPushState = history.pushState;
    history.pushState = function () {
      const result = originalPushState.apply(this, arguments);
      setTimeout(scheduleRouteCheck, 60);
      return result;
    };
    const originalReplaceState = history.replaceState;
    history.replaceState = function () {
      const result = originalReplaceState.apply(this, arguments);
      setTimeout(scheduleRouteCheck, 60);
      return result;
    };
  }

  /* ------------------------------------------------------------------ */
  /* Message handler                                                     */
  /* ------------------------------------------------------------------ */

  function onMessage(message, _sender, sendResponse) {
    if (!message || !message.type) return false;
    if (message.type === "PING") {
      sendResponse({
        ok: true,
        data: {
          version: VERSION,
          route: state.route,
          url: location.href,
          cards: state.cards.size,
          hasProduct: Boolean(state.detail),
          title: state.detail ? state.detail.title : ""
        }
      });
      return true;
    }
    if (message.type === "SCAN") {
      if (state.route === "search") scanSearch();
      if (state.route === "detail") refreshDetail();
      sendResponse({ ok: true, data: { route: state.route } });
      return true;
    }
    if (message.type === "OPEN_PANEL") {
      if (state.route === "detail") showPanel();
      sendResponse({ ok: true });
      return true;
    }
    if (message.type === "GET_PRODUCT") {
      sendResponse({ ok: true, data: state.detail ? cleanForExport(state.detail) : null });
      return true;
    }
    return false;
  }

  /* ------------------------------------------------------------------ */
  /* Boot                                                                */
  /* ------------------------------------------------------------------ */

  async function boot() {
    await loadSettings();
    mountShell();
    applyTheme();
    installObservers();
    chrome.runtime.onMessage.addListener(onMessage);
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) pumpQueue();
    });
    initRoute();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot, { once: true });
  } else {
    boot();
  }
})();



























