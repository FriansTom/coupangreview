/*
 * Coupang Lens — shared page parser.
 *
 * This file is deliberately dependency-free and is loaded before the content
 * script. It works both on the live page and on HTML fetched by the extension.
 */
(function (global) {
  "use strict";

  const PRODUCT_RE = /\/vp\/products\/(\d+)/;
  const CATEGORY_RE = /\/np\/categories\/(\d+)/;
  const HOME_NAMES = new Set(["쿠팡 홈", "홈", "HOME", "KAN", "쿠팡"]);

  function clean(value) {
    return String(value == null ? "" : value)
      .replace(/\u00a0/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  }

  function toNumber(value) {
    if (value == null || value === "") return null;
    const n = Number(String(value).replace(/[^\d.-]/g, ""));
    return Number.isFinite(n) ? n : null;
  }

  function parseKoreanCount(value) {
    const text = clean(value).replace(/,/g, "");
    if (!text) return null;
    const m = text.match(/(\d+(?:\.\d+)?)\s*(万|만|천|千)?/);
    if (!m) return null;
    const n = Number(m[1]);
    if (!Number.isFinite(n)) return null;
    const unit = m[2];
    if (unit === "万" || unit === "만") return Math.round(n * 10000);
    if (unit === "천" || unit === "千") return Math.round(n * 1000);
    return Math.round(n);
  }

  function escapeRegExp(value) {
    return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }

  function parseProductUrl(url) {
    if (!url) return null;
    try {
      const parsed = new URL(url, global.location ? global.location.href : "https://www.coupang.com/");
      const match = parsed.pathname.match(PRODUCT_RE);
      if (!match) return null;
      const itemId = parsed.searchParams.get("itemId") || "";
      const vendorItemId = parsed.searchParams.get("vendorItemId") || "";
      const cleanUrl = parsed.origin + parsed.pathname;
      return {
        productId: match[1],
        itemId,
        vendorItemId,
        url: cleanUrl,
        trackedUrl: parsed.href,
        key: match[1] + ":" + (vendorItemId || itemId || "")
      };
    } catch (_error) {
      return null;
    }
  }

  function walkJson(value, visitor) {
    if (!value || typeof value !== "object") return;
    if (Array.isArray(value)) {
      for (const item of value) walkJson(item, visitor);
      return;
    }
    visitor(value);
    for (const key of Object.keys(value)) {
      const child = value[key];
      if (child && typeof child === "object") walkJson(child, visitor);
    }
  }

  function jsonLd(doc) {
    const result = { products: [], breadcrumbs: [], itemLists: [] };
    const scripts = doc.querySelectorAll('script[type="application/ld+json"]');
    for (const script of scripts) {
      const raw = script.textContent && script.textContent.trim();
      if (!raw) continue;
      let parsed;
      try {
        parsed = JSON.parse(raw);
      } catch (_error) {
        continue;
      }
      walkJson(parsed, (node) => {
        const type = node["@type"];
        const types = Array.isArray(type) ? type : [type];
        if (types.some((t) => String(t).toLowerCase() === "product")) result.products.push(node);
        if (types.some((t) => String(t).toLowerCase() === "breadcrumblist")) result.breadcrumbs.push(node);
        if (types.some((t) => String(t).toLowerCase() === "itemlist")) result.itemLists.push(node);
      });
    }
    return {
      product: result.products[0] || null,
      breadcrumb: result.breadcrumbs[0] || null,
      products: result.products,
      itemLists: result.itemLists
    };
  }

  function collectSearchItems(doc) {
    const ld = jsonLd(doc);
    const byKey = new Map();
    const byProduct = new Map();
    const add = (item) => {
      if (!item || typeof item !== "object") return;
      const url = item.url || (item.offers && item.offers.url) || "";
      const info = parseProductUrl(url);
      if (!info || !info.productId) return;
      const rating = item.aggregateRating || {};
      const offer = Array.isArray(item.offers) ? item.offers[0] : item.offers;
      const record = {
        productId: info.productId,
        vendorItemId: info.vendorItemId,
        name: clean(item.name),
        image: Array.isArray(item.image) ? item.image[0] : item.image,
        price: offer ? toNumber(offer.price) : null,
        rating: toNumber(rating.ratingValue),
        reviewCount: toNumber(rating.reviewCount != null ? rating.reviewCount : rating.ratingCount)
      };
      byKey.set(info.key, record);
      if (!byProduct.has(info.productId)) byProduct.set(info.productId, record);
    };

    for (const list of ld.itemLists) {
      if (!Array.isArray(list.itemListElement)) continue;
      for (const entry of list.itemListElement) add(entry && entry.item);
    }
    for (const item of ld.products) add(item);
    return { byKey, byProduct };
  }

  function decodeEscapedText(raw) {
    if (!raw) return "";
    return String(raw)
      .replace(/\\u([0-9a-fA-F]{4})/g, (_m, hex) => String.fromCharCode(parseInt(hex, 16)))
      .replace(/\\n/g, "\n")
      .replace(/\\t/g, "\t")
      .replace(/\\\//g, "/")
      .replace(/\\"/g, '"');
  }

  function stateText(doc) {
    let best = "";
    const scripts = doc.querySelectorAll("script");
    for (const script of scripts) {
      const text = script.textContent || "";
      if (text.length < 2000) continue;
      if (
        text.includes("socialProofNumUsers") ||
        text.includes("self.__next_f") ||
        text.includes("PRODUCT_DETAIL_SOCIAL_PROOF")
      ) {
        if (text.length > best.length) best = text;
      }
    }
    return decodeEscapedText(best);
  }

  function regexString(state, key) {
    if (!state) return null;
    const re = new RegExp('"' + escapeRegExp(key) + '"\\s*:\\s*"((?:\\\\.|[^"\\\\])*)"');
    const match = state.match(re);
    if (!match) return null;
    const raw = match[1];
    try {
      return JSON.parse('"' + raw.replace(/\n/g, "\\n") + '"');
    } catch (_error) {
      return clean(raw.replace(/\\"/g, '"'));
    }
  }

  function regexNumber(state, key) {
    if (!state) return null;
    const re = new RegExp('"' + escapeRegExp(key) + '"\\s*:\\s*"?([\\d,.]+)"?');
    const match = state.match(re);
    return match ? toNumber(match[1]) : null;
  }

  function regexBool(state, key) {
    if (!state) return null;
    const re = new RegExp('"' + escapeRegExp(key) + '"\\s*:\\s*(true|false)');
    const match = state.match(re);
    return match ? match[1] === "true" : null;
  }

  function extractJsonValue(state, key) {
    if (!state) return null;
    const marker = '"' + key + '"';
    let index = state.indexOf(marker);
    while (index !== -1) {
      let cursor = index + marker.length;
      while (cursor < state.length && /\s/.test(state[cursor])) cursor += 1;
      if (state[cursor] !== ":" && state[cursor] !== undefined) {
        index = state.indexOf(marker, index + marker.length);
        continue;
      }
      cursor += 1;
      while (cursor < state.length && /\s/.test(state[cursor])) cursor += 1;
      const first = state[cursor];
      if (first !== "{" && first !== "[") {
        index = state.indexOf(marker, index + marker.length);
        continue;
      }
      const end = findMatchingBracket(state, cursor);
      if (end === -1) return null;
      const slice = state.slice(cursor, end + 1);
      try {
        return JSON.parse(slice);
      } catch (_error) {
        return null;
      }
    }
    return null;
  }

  function findMatchingBracket(text, start) {
    const opening = text[start];
    const closing = opening === "{" ? "}" : "]";
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < text.length; i += 1) {
      const ch = text[i];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === "\\") {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }
      if (ch === '"') {
        inString = true;
        continue;
      }
      if (ch === opening) depth += 1;
      else if (ch === closing) {
        depth -= 1;
        if (depth === 0) return i;
      }
    }
    return -1;
  }

  function firstTextNode(element) {
    if (!element) return "";
    for (const node of element.childNodes) {
      if (node.nodeType === 3) {
        const value = clean(node.textContent);
        if (value) return value;
      }
    }
    return "";
  }

  function labelledValue(doc, labels) {
    const wanted = new Set(labels.map((label) => clean(label)));
    const nodes = doc.querySelectorAll("th, dt, td, li, p, div, span, strong");
    for (const node of nodes) {
      if (!wanted.has(clean(node.textContent))) continue;
      const parent = node.parentElement;
      const candidates = [node.nextElementSibling, parent && parent.nextElementSibling];
      for (const candidate of candidates) {
        if (!candidate) continue;
        const lead = firstTextNode(candidate);
        const value = clean(lead || candidate.textContent);
        if (value && !wanted.has(value)) {
          return value.replace(/\s*\d{2,4}-\d{3,4}-\d{4}.*$/, "").trim();
        }
      }
    }
    return "";
  }

  function findDateString(text) {
    if (!text) return null;
    const value = clean(text);
    let match = value.match(/(20\d{2})\s*[.\-/년]\s*(\d{1,2})\s*[.\-/월]\s*(\d{1,2})\s*일?/);
    if (!match) {
      match = value.match(/(20\d{2})(\d{2})(\d{2})/);
      if (match) return match[1] + "-" + match[2] + "-" + match[3];
      return null;
    }
    const month = String(match[2]).padStart(2, "0");
    const day = String(match[3]).padStart(2, "0");
    return match[1] + "-" + month + "-" + day;
  }

  function parseCategoryBreadcrumb(breadcrumb) {
    if (!breadcrumb || !Array.isArray(breadcrumb.itemListElement)) return [];
    const items = breadcrumb.itemListElement
      .slice()
      .sort((a, b) => (Number(a.position) || 0) - (Number(b.position) || 0));
    const path = [];
    for (const item of items) {
      const name = clean(item.name || (item.item && item.item.name));
      if (!name || HOME_NAMES.has(name)) continue;
      let id = null;
      const url = typeof item.item === "string" ? item.item : item.item && item.item["@id"];
      if (url) {
        const match = String(url).match(CATEGORY_RE);
        if (match) id = match[1];
      }
      path.push({ name, id });
    }
    return path;
  }

  function categoryFromState(state) {
    const leaf = extractJsonValue(state, "leafCategoryInfo");
    if (!leaf || !leaf.name) return [];
    const parents = Array.isArray(leaf.parentsCategoryNames)
      ? leaf.parentsCategoryNames.filter((name) => !HOME_NAMES.has(clean(name)))
      : [];
    const ordered = parents.slice().reverse().map((name) => ({ name: clean(name), id: null }));
    ordered.push({ name: clean(leaf.name), id: leaf.categoryId ? String(leaf.categoryId) : null });
    return ordered;
  }

  function collectPageCategory(doc) {
    const ld = jsonLd(doc);
    let path = parseCategoryBreadcrumb(ld.breadcrumb);
    if (!path.length) {
      const scopes = doc.querySelectorAll(
        ".breadcrumb, [class*='breadcrumb'], [class*='Breadcrumb']"
      );
      for (const scope of scopes) {
        const anchors = Array.from(scope.querySelectorAll('a[href*="/np/categories/"]'));
        if (anchors.length < 1) continue;
        const next = [];
        for (const anchor of anchors) {
          const name = clean(anchor.textContent);
          if (!name || HOME_NAMES.has(name)) continue;
          const idMatch = anchor.href.match(CATEGORY_RE);
          next.push({ name, id: idMatch ? idMatch[1] : null });
        }
        if (next.length) {
          path = next;
          break;
        }
      }
    }

    const url = global.location && global.location.pathname ? global.location.pathname : "";
    const urlId = (url.match(CATEGORY_RE) || [])[1] || null;
    if (path.length && urlId && !path[path.length - 1].id) {
      path[path.length - 1].id = urlId;
    }
    if (!path.length && urlId) {
      const title =
        clean((doc.querySelector("h1") || {}).textContent) ||
        clean((doc.querySelector('meta[property="og:title"]') || {}).content);
      if (title) path = [{ name: title, id: urlId }];
    }
    return path;
  }

  function sellerFromDom(doc) {
    const labels = ["판매자", "판매자명", "셀러"];
    const nodes = doc.querySelectorAll("th, dt, strong, span, p, div");
    for (const node of nodes) {
      const label = clean(node.textContent);
      if (!labels.includes(label)) continue;
      const parent = node.parentElement;
      const candidates = [node.nextElementSibling, parent && parent.nextElementSibling];
      for (const candidate of candidates) {
        if (!candidate) continue;
        const lead = firstTextNode(candidate);
        let value = clean(lead || candidate.textContent);
        if (!value || labels.includes(value)) continue;
        value = value.replace(/^(판매자\s*정보\s*[:：]?\s*)/, "");
        value = value.replace(/\s*\d{2,4}-\d{3,4}-\d{4}.*$/, "").trim();
        if (value && value !== "판매자") return value;
      }
    }
    return "";
  }

  function isRocketPage(doc, state) {
    if (state && /"badgeId"\s*:\s*"ROCKET"/.test(state)) return true;
    if (state && /"deliveryType"\s*:\s*"ROCKET/.test(state)) return true;
    const text = clean(doc.body && doc.body.textContent);
    return /로켓배송|로켓프레시|ROCKET/.test(text) && text.length < 200000;
  }

  function optionCountFromDom(doc) {
    const tabs = doc.querySelectorAll(".tab-selector__tab");
    const listOptions = doc.querySelectorAll(".option-table-list__option");
    if (tabs.length > 1) {
      return tabs.length * Math.max(1, listOptions.length);
    }

    const tableOptions = doc.querySelectorAll(
      ".option-table-list__option, [class*='optionTable'] [role='option'], [class*='option-table'] [role='option']"
    );
    if (tableOptions.length > 1) return tableOptions.length;

    const selectOptions = doc.querySelectorAll("select option");
    let count = 0;
    for (const option of selectOptions) {
      const value = clean(option.textContent);
      if (value && !/선택|옵션을|please/i.test(value)) count += 1;
    }
    if (count > 0) return count;

    const candidates = doc.querySelectorAll(
      '[role="option"], [class*="optionItem"], [class*="option-item"], [class*="OptionItem"]'
    );
    const names = new Set();
    for (const node of candidates) {
      const text = clean(node.textContent);
      if (!text || text.length > 120) continue;
      if (!/\d/.test(text) && !/개|ml|L|색상|사이즈/.test(text)) continue;
      names.add(text);
    }
    return names.size || null;
  }

  function optionCountFromState(state) {
    const list = extractJsonValue(state, "optionList");
    if (!Array.isArray(list)) return null;
    const ids = new Set();
    walkJson(list, (node) => {
      if (node.itemBasicInfo && node.itemBasicInfo.vendorItemId) {
        ids.add(String(node.itemBasicInfo.vendorItemId));
      }
    });
    return ids.size || null;
  }

  /* Option list (size / colour / bundle) straight from the page state. Coupang
     only renders the collapsed trigger in the DOM until the buyer opens the
     dropdown, so the state copy is the only complete source. */
  function optionItemsFromState(state) {
    const list = extractJsonValue(state, "optionList");
    if (!Array.isArray(list)) return [];
    const items = [];
    const seen = new Set();
    for (const node of list) {
      if (!node || typeof node !== "object") continue;
      const basic = node.itemBasicInfo || {};
      const name = clean(node.optionItemName || basic.itemName || node.optionName || "");
      const vendorItemId = String(node.vendorItemId || basic.vendorItemId || "");
      if (!name && !vendorItemId) continue;
      const id = vendorItemId || name;
      if (seen.has(id)) continue;
      seen.add(id);
      items.push({
        name: name || "옵션 " + (items.length + 1),
        vendorItemId,
        soldOut: Boolean(node.soldOut),
        selected: Boolean(node.selected || node.defaultShow),
        price: null
      });
    }
    return items;
  }

  function optionItemsFromDom(doc) {
    const nodes = doc.querySelectorAll(".option-table-list__option");
    const items = [];
    for (const node of nodes) {
      const nameNode = node.querySelector(".option-table-list__option-name");
      const name = clean(nameNode && nameNode.textContent);
      if (!name) continue;
      const priceNode = node.querySelector(".option-table-list__option-price span");
      const priceDigits = clean(priceNode && priceNode.textContent).replace(/[^\d]/g, "");
      items.push({
        name,
        vendorItemId: "",
        soldOut: /sold\s*-?\s*out|품절/i.test(String(node.className || "") + " " + clean(node.textContent).slice(0, 40)),
        selected: /option--selected/.test(String(node.className || "")),
        price: priceDigits ? Number(priceDigits) : null
      });
    }
    return items;
  }

  /* 有的商品用一个 tab 切换规格（1L / 1.05L / 2L / 4L），此时 optionList 只
     包含当前 tab 的条目。tab 文本本身就是一维 SKU 分组。 */
  function optionGroupsFromDom(doc) {
    const tabs = doc.querySelectorAll(".tab-selector__tab");
    if (tabs.length < 2) return [];
    const items = [];
    for (const tab of tabs) {
      const name = clean(tab.textContent);
      if (!name || name.length > 40) continue;
      items.push({
        name,
        vendorItemId: "",
        soldOut: false,
        selected: /selected|active/i.test(String(tab.className || "")),
        price: null
      });
    }
    return items;
  }

  function findPriceFromDom(doc) {
    const selectors = [
      ".total-price strong",
      ".prod-sale-price",
      ".price-value",
      '[class*="priceValue"]',
      '[class*="salePrice"]',
      '[class*="finalPrice"]',
      '[class*="price-value"]'
    ];
    for (const selector of selectors) {
      const nodes = doc.querySelectorAll(selector);
      for (const node of nodes) {
        const value = toNumber(clean(node.textContent));
        if (value && value > 0) return value;
      }
    }
    const bodyText = clean(doc.body && doc.body.textContent);
    const match = bodyText.match(/(?:판매가|쿠팡판매가|총 상품금액)\s*([\d,]{3,9})\s*원/);
    return match ? toNumber(match[1]) : null;
  }

  function findRatingFromDom(doc) {
    const selectors = ['em.rating', '[class*="ratingStar"]', '[class*="rating-star"]', '[aria-label*="평점"]'];
    for (const selector of selectors) {
      for (const node of doc.querySelectorAll(selector)) {
        const text = clean(node.getAttribute("aria-label") || node.textContent);
        const match = text.match(/([0-5](?:\.\d)?)\s*(?:점|만족|$)/);
        if (match) return toNumber(match[1]);
      }
    }
    const bodyText = clean(doc.body && doc.body.textContent);
    const match = bodyText.match(/별점\s*([0-5](?:\.\d)?)\s*점/);
    return match ? toNumber(match[1]) : null;
  }

  function findReviewCountFromDom(doc) {
    const selectors = [
      ".rating-count-txt",
      ".rating-total-count",
      '[class*="reviewCount"]',
      '[class*="ratingCount"]'
    ];
    for (const selector of selectors) {
      for (const node of doc.querySelectorAll(selector)) {
        const value = toNumber(clean(node.textContent));
        if (value != null) return value;
      }
    }
    const bodyText = clean(doc.body && doc.body.textContent);
    const match = bodyText.match(/([\d,]{1,12})\s*개\s*(?:상품평|리뷰)/);
    return match ? toNumber(match[1]) : null;
  }

  function findListingDate(doc, state) {
    const labels = ["판매시작일", "최초 판매일", "최초판매일", "상품등록일", "등록일", "출시일", "판매 개시일"];
    const value = labelledValue(doc, labels);
    const date = findDateString(value);
    if (date) return date;

    for (const key of ["salesStartDate", "firstSaleDate", "saleStartDate", "registrationDate", "displayDate"]) {
      const raw = regexString(state, key);
      const parsed = findDateString(raw);
      if (parsed) return parsed;
    }
    return null;
  }

  function priceOfOffer(offer) {
    if (!offer) return null;
    const offers = Array.isArray(offer) ? offer : [offer];
    for (const item of offers) {
      const price = toNumber(item && item.price);
      if (price != null) return { offer: item, price };
    }
    return null;
  }

  function parseDetail(doc, url) {
    const urlInfo = parseProductUrl(url) || {};
    const ld = jsonLd(doc);
    const product = ld.product || {};
    const state = stateText(doc);
    const skuParts = clean(product.sku).split("-").filter(Boolean);
    const productId = urlInfo.productId || skuParts[0] || String(regexNumber(state, "productId") || "");
    const itemId = urlInfo.itemId || skuParts[1] || String(regexNumber(state, "itemId") || "");
    const vendorItemId = urlInfo.vendorItemId || String(regexNumber(state, "vendorItemId") || "");

    let categoryPath = parseCategoryBreadcrumb(ld.breadcrumb);
    if (!categoryPath.length) categoryPath = categoryFromState(state);

    const brandObject = product.brand;
    const brand =
      (brandObject && typeof brandObject === "object" ? clean(brandObject.name) : clean(brandObject)) ||
      clean(regexString(state, "brand")) ||
      "";

    const offerInfo = priceOfOffer(product.offers);
    const offer = offerInfo && offerInfo.offer;
    const price = (offerInfo && offerInfo.price) || findPriceFromDom(doc);
    const originalPrice = toNumber(
      offer && offer.priceSpecification && offer.priceSpecification.price
    );

    const ratingObject = product.aggregateRating || {};
    const rating =
      toNumber(ratingObject.ratingValue) ??
      toNumber(regexNumber(state, "seoRatingAverage")) ??
      findRatingFromDom(doc);

    const reviewCount =
      toNumber(ratingObject.ratingCount) ??
      toNumber(regexNumber(state, "numberOfReviews")) ??
      findReviewCountFromDom(doc);

    const socialProofNumUsers = regexNumber(state, "socialProofNumUsers");
    const socialProofText =
      clean((doc.body && doc.body.textContent) || "").match(
        /한 달간\s*([\d,.]+)\s*(?:만|천)?\s*명\s*이상\s*구매했어요/
      )?.[0] || "";
    const socialProofDomCount = socialProofText
      ? parseKoreanCount(socialProofText.replace("한 달간", "").replace("구매했어요", ""))
      : null;

    const sellerFromState = regexString(state, "vendorName");
    const sellerDom = sellerFromDom(doc);
    const rocket = isRocketPage(doc, state);
    const seller = sellerDom || sellerFromState || (rocket ? "쿠팡 (로켓배송)" : "");

    const optionCount = optionCountFromDom(doc) || optionCountFromState(state);
    let options = optionItemsFromState(state);
    if (options.length < 2) {
      const domOptions = optionItemsFromDom(doc);
      if (domOptions.length > options.length) options = domOptions;
    }
    if (options.length < 2) {
      const groups = optionGroupsFromDom(doc);
      if (groups.length > 1) options = groups;
    }
    const bigCategory = categoryPath[0] || null;
    const smallCategory = categoryPath[categoryPath.length - 1] || null;
    const listedAt = findListingDate(doc, state);

    const title =
      clean(product.name) ||
      clean((doc.querySelector("h1, h2.prod-buy-header__title, .prod-buy-header__title") || {}).textContent) ||
      clean((doc.querySelector('meta[property="og:title"]') || {}).content) ||
      "";

    const image =
      (Array.isArray(product.image) ? product.image[0] : product.image) ||
      (doc.querySelector('meta[property="og:image"]') || {}).content ||
      "";
    const canonicalParams = new URLSearchParams();
    if (itemId) canonicalParams.set("itemId", itemId);
    if (vendorItemId) canonicalParams.set("vendorItemId", vendorItemId);
    const canonicalUrl =
      "https://www.coupang.com/vp/products/" +
      productId +
      (canonicalParams.toString() ? "?" + canonicalParams.toString() : "");

    const bodyText = clean(doc.body && doc.body.textContent);
    const pageError =
      /사용권한이\s*없습니다|권한이\s*없습니다|Access\s+Denied|You\s+don't\s+have\s+permission|요청하신\s+페이지/i.test(
        bodyText
      ) && !product.name && !/socialProofNumUsers|"@type"\s*:\s*"Product"/.test(state)
        ? "access_denied"
        : null;

    return {
      pageType: "detail",
      pageError,
      key: productId + ":" + (vendorItemId || itemId),
      productId,
      itemId,
      vendorItemId,
      url: canonicalUrl,
      trackedUrl: urlInfo.trackedUrl || url,
      title,
      image,
      price,
      originalPrice,
      currency: "KRW",
      seller: clean(seller),
      brand: clean(brand),
      categoryPath,
      categoryPathText: categoryPath.map((item) => item.name).join(" > "),
      categoryId: smallCategory ? smallCategory.id : null,
      bigCategory,
      smallCategory,
      bigCategoryName: bigCategory ? bigCategory.name : "",
      smallCategoryName: smallCategory ? smallCategory.name : "",
      bigCategoryId: bigCategory ? bigCategory.id : null,
      smallCategoryId: smallCategory ? smallCategory.id : null,
      bigRank: null,
      smallRank: null,
      parentSales30d: socialProofNumUsers || socialProofDomCount || null,
      parentSalesBasis: socialProofNumUsers ? "coupang_purchase_nudge" : socialProofDomCount ? "coupang_badge_floor" : null,
      skuSales30d: null,
      skuSalesBasis: null,
      listedAt,
      listingBasis: listedAt ? "page" : null,
      rating: rating != null && rating > 0 ? rating : null,
      reviewCount,
      optionCount,
      options,
      isRocket: rocket,
      socialProofText,
      extractedAt: new Date().toISOString(),
      raw: {
        hasJsonLd: Boolean(ld.product),
        hasState: Boolean(state)
      }
    };
  }

  function findCard(anchor) {
    let node = anchor;
    let best = null;
    for (let depth = 0; depth < 9 && node && node !== node.ownerDocument.body; depth += 1) {
      const links = Array.from(node.querySelectorAll('a[href*="/vp/products/"]'));
      const ids = new Set();
      for (const link of links) {
        const info = parseProductUrl(link.href);
        if (info) ids.add(info.productId);
      }
      if (ids.size > 1) break;
      const images = node.querySelectorAll("img");
      const textValue = clean(node.textContent);
      if (ids.size === 1 && images.length > 0 && textValue.length >= 8) {
        best = node;
      }
      node = node.parentElement;
    }
    return best;
  }

  function findCardTitle(card, anchor, image) {
    const candidates = [
      image && clean(image.getAttribute("alt")),
      clean(anchor.getAttribute("title")),
      clean(anchor.getAttribute("aria-label")),
      clean((card.querySelector('[class*="name"], [class*="title"], .name') || {}).textContent)
    ];
    for (const value of candidates) {
      if (value && value.length >= 3 && !/^(이미지|상품|product)$/i.test(value)) return value;
    }
    return "";
  }

  function findCardPrice(card) {
    const directSelectors = [
      ".price-value",
      '[class*="priceValue"]',
      '[class*="salePrice"]',
      '[class*="finalPrice"]',
      '[class*="price-value"]'
    ];
    for (const selector of directSelectors) {
      for (const node of card.querySelectorAll(selector)) {
        const textValue = clean(node.textContent);
        if (!/[\d,]{3,}/.test(textValue) || textValue.length > 40) continue;
        if (/할인|배송|쿠폰|적립|개월|무이자/.test(textValue)) continue;
        const match = textValue.match(/([\d,]{3,9})\s*원?/);
        if (match) {
          const value = toNumber(match[1]);
          if (value && value <= 100000000) return value;
        }
      }
    }

    const priceArea = card.querySelector('[class*="PriceArea"], [class*="priceArea"], [class*="price-area"]');
    if (priceArea) {
      const leaves = Array.from(priceArea.querySelectorAll("*")).filter((node) => {
        if (node.children.length > 0) return false;
        const textValue = clean(node.textContent);
        if (!/^[\d,]{3,9}\s*원$/.test(textValue)) return false;
        if (node.closest("del, s")) return false;
        return true;
      });
      const preferred = leaves.filter((node) =>
        /(?:red|sale|final|price-value|discount)/i.test(String(node.className || ""))
      );
      const pool = preferred.length ? preferred : leaves;
      if (pool.length) {
        const value = toNumber(pool[0].textContent);
        if (value && value <= 100000000) return value;
      }
    }

    const textValue = clean(card.textContent);
    const matches = Array.from(textValue.matchAll(/([\d,]{3,9})\s*원/g)).filter((match) => {
      const start = Math.max(0, match.index - 8);
      const context = textValue.slice(start, match.index + match[0].length + 8);
      return !/적립|할인|배송|쿠폰/.test(context);
    });
    if (!matches.length) return null;
    return toNumber(matches[0][1]);
  }

  function findCardRating(card) {
    const selectors = ['em.rating', '[class*="rating"]', '[aria-label*="평점"]'];
    for (const selector of selectors) {
      for (const node of card.querySelectorAll(selector)) {
        const textValue = clean(node.getAttribute("aria-label") || node.textContent);
        const match = textValue.match(/([0-5](?:\.\d)?)\s*(?:점|$|\s)/);
        if (match) return toNumber(match[1]);
      }
    }
    for (const node of card.querySelectorAll("[aria-label]")) {
      const label = clean(node.getAttribute("aria-label"));
      if (/^[0-5](?:\.\d)?$/.test(label)) return toNumber(label);
    }
    return null;
  }

  function findCardReviewCount(card) {
    const selectors = [".rating-total-count", ".rating-count-txt", '[class*="reviewCount"]', '[class*="ratingCount"]'];
    for (const selector of selectors) {
      for (const node of card.querySelectorAll(selector)) {
        const value = toNumber(clean(node.textContent));
        if (value != null) return value;
      }
    }
    const textValue = clean(card.textContent);
    const paren = textValue.match(/\(([\d,]{1,12})\)/);
    if (paren) return toNumber(paren[1]);
    const korean = textValue.match(/([\d,]{1,12})\s*개/);
    return korean ? toNumber(korean[1]) : null;
  }

  // 商品链接自带 Coupang 自己的位次参数：rank=0,1,2…（含广告位，从 0 开始）。
  // sourceType 还标了这一格到底是什么：
  //   search                 → 搜索结果
  //   srp_product_ads 等含 ad → 广告位
  //   sdw_* / srp_also_viewed_item / home_section_* / gm_crm_* → 页面插入的推荐模块
  // 只有搜索结果才该占自然排名序号，广告和推荐模块不能占。
  const AD_SOURCE_RE = /(?:^|_)(?:ad|ads|advert|advertisement|sponsored)(?:_|$)/i;

  function parseSearchMeta(url) {
    const meta = { pageRank: null, sourceType: "" };
    if (!url) return meta;
    const raw = String(url);
    const queryIndex = raw.indexOf("?");
    if (queryIndex < 0) return meta;
    try {
      const params = new URLSearchParams(raw.slice(queryIndex + 1).split("#")[0]);
      meta.sourceType = String(params.get("sourceType") || "").trim();
      const searchSlot = params.get("searchRank");
      const rankSlot = params.get("rank");
      const slot = /^\d+$/.test(String(searchSlot)) ? searchSlot : /^\d+$/.test(String(rankSlot)) ? rankSlot : null;
      if (slot != null) meta.pageRank = Number(slot) + 1;
    } catch (_error) {
      // Ignore malformed product URLs.
    }
    return meta;
  }

  function hasAdLabel(root) {
    if (!root || !root.querySelectorAll) return false;
    for (const node of root.querySelectorAll("span, div, em, b, i, strong")) {
      if (node.children.length > 0) continue;
      const text = clean(node.textContent);
      if (text === "광고" || text === "AD" || text === "Sponsored") return true;
    }
    return false;
  }

  // 广告标记可能贴着卡片外框（例如页脚一行「광고 + ⓘ」），
  // 所以除了卡片本身，还要看这一格商品容器。
  function isAdCard(card, unit, sourceType) {
    if (AD_SOURCE_RE.test(sourceType)) return true;
    if (hasAdLabel(card)) return true;
    if (unit && unit !== card && hasAdLabel(unit)) return true;
    const text = clean((unit || card).textContent);
    return /(?:^|\s)(?:광고|AD|Sponsored)\s*$/i.test(text);
  }

  // 带 sourceType 但不是 search 的，都是页面插入的模块（推荐位 / 타임딜 / 함께 본 상품），
  // 它们既不是广告也不是搜索结果，不该占自然排名序号。
  function isPromoSource(sourceType) {
    const value = String(sourceType || "").trim().toLowerCase();
    if (!value) return false;
    return value !== "search";
  }

  function findSearchScope(doc) {
    if (!doc) return null;
    const selectors = [
      '[class*="ProductList_productList"]',
      ".search-product-list",
      "#productList",
      "main"
    ];
    let best = null;
    let bestCount = 0;
    for (const selector of selectors) {
      for (const node of doc.querySelectorAll(selector)) {
        const units = node.querySelectorAll('li[class*="ProductUnit_productUnit"]').length;
        const anchors = node.querySelectorAll('a[href*="/vp/products/"]').length;
        const count = units || anchors;
        const isProductList = /ProductList|search-product-list|productList/.test(String(node.className || ""));
        const score = count + (isProductList ? 1000 : 0);
        if (count >= 4 && score > bestCount) {
          best = node;
          bestCount = score;
        }
      }
    }
    return best || doc;
  }

  function collectSearchCards(doc) {
    const scope = findSearchScope(doc);
    const anchors = Array.from(scope.querySelectorAll('a[href*="/vp/products/"]'));
    const ldItems = collectSearchItems(doc);
    const pageCategory = collectPageCategory(doc);
    const pageBig = pageCategory[0] || null;
    const pageSmall = pageCategory[pageCategory.length - 1] || null;
    const byAnchor = new Map();
    const results = [];
    const seenCards = new Set();

    for (const anchor of anchors) {
      if (anchor.closest("header, footer, nav")) continue;
      const info = parseProductUrl(anchor.href);
      if (!info) continue;
      const card = findCard(anchor);
      if (!card || seenCards.has(card)) continue;
      if (byAnchor.has(card)) continue;
      byAnchor.set(card, true);
      seenCards.add(card);
      const meta = parseSearchMeta(anchor.getAttribute("href") || anchor.href);
      // 只在这一格只装了这一个商品时才把 <li> 当成外层容器，避免串味
      const liUnit = anchor.closest("li");
      const unit = liUnit && liUnit.querySelectorAll('a[href*="/vp/products/"]').length <= 4 ? liUnit : card;
      const image = card.querySelector("img");
      const ldItem = ldItems.byKey.get(info.key) || ldItems.byProduct.get(info.productId) || null;
      const imageUrl =
        (ldItem && ldItem.image) ||
        (image && (image.currentSrc || image.src || image.getAttribute("data-src"))) ||
        "";
      const title = (ldItem && ldItem.name) || findCardTitle(card, anchor, image);
      const cardText = clean(card.textContent);
      if (!title && !/원/.test(cardText)) continue;
      results.push({
        key: info.key,
        productId: info.productId,
        itemId: info.itemId,
        vendorItemId: info.vendorItemId,
        url: info.url,
        trackedUrl: info.trackedUrl,
        title,
        image: imageUrl,
        price: (ldItem && ldItem.price) || findCardPrice(card),
        rating: (ldItem && ldItem.rating) || findCardRating(card),
        reviewCount: (ldItem && ldItem.reviewCount) || findCardReviewCount(card),
        seller: "",
        brand: "",
        categoryPath: [],
        categoryPathText: "",
        pageCategory: {
          path: pageCategory,
          big: pageBig,
          small: pageSmall
        },
        bigCategory: pageBig,
        smallCategory: pageSmall,
        bigCategoryName: pageBig ? pageBig.name : "",
        smallCategoryName: pageSmall ? pageSmall.name : "",
        searchRank: null,
        pageRank: meta.pageRank,
        sourceType: meta.sourceType,
        isAd: isAdCard(card, unit, meta.sourceType),
        isPromo: false,
        bigRank: null,
        smallRank: null,
        parentSales30d: null,
        skuSales30d: null,
        listedAt: null,
        optionCount: null,
        isRocket: /로켓배송|로켓프레시/.test(cardText),
        cardText,
        card
      });
    }
    const isSearchPath = Boolean(global.location && /\/np\/search/.test(global.location.pathname));

    // 先按 sourceType 把「推荐/特价模块」挑出来。若整页没有任何一格被认成搜索结果
    // （页面改版换了 sourceType 取值），就放弃这个判断，避免把整页都标成推荐位。
    for (const result of results) {
      result.isPromo = !result.isAd && isPromoSource(result.sourceType);
    }
    const searchLike = results.filter((result) => !result.isAd && !result.isPromo);
    if (!searchLike.length) {
      for (const result of results) result.isPromo = false;
    }

    let organicIndex = 0;
    for (const result of results) {
      // 广告位和页面推荐模块都不占自然排名序号
      if (result.isAd || result.isPromo) {
        result.searchRank = null;
        continue;
      }
      organicIndex += 1;
      if (isSearchPath) result.searchRank = organicIndex;
    }
    return results;
  }

  function extractOrderedProductIds(doc) {
    const scope = findSearchScope(doc);
    const ordered = [];
    const seen = new Set();

    function consider(container, link) {
      if (!container) return;
      const textValue = clean(container.textContent);
      if (/(?:^|\s)(?:광고|AD|Sponsored)(?:\s|$)/i.test(textValue)) return;
      if (textValue.length < 5) return;
      const info = parseProductUrl(link.href);
      if (!info || seen.has(info.productId)) return;
      seen.add(info.productId);
      ordered.push(info.productId);
    }

    const listItems = Array.from(scope.querySelectorAll("li")).filter((li) => {
      return li.querySelector('a[href*="/vp/products/"]') && li.querySelector("img");
    });
    for (const li of listItems) {
      const link = li.querySelector('a[href*="/vp/products/"]');
      consider(li, link);
    }
    if (ordered.length >= 5) return ordered;

    const anchors = Array.from(scope.querySelectorAll('a[href*="/vp/products/"]'));
    for (const link of anchors) {
      if (link.closest("header, footer, nav")) continue;
      const textValue = clean(link.textContent);
      if (!textValue && !link.querySelector("img")) continue;
      const container = link.closest("li, [class*='product'], [class*='Product']") || link;
      consider(container, link);
    }
    return ordered;
  }

  function detectPage(url, doc) {
    const parsed = parseProductUrl(url);
    if (parsed && /\/vp\/products\//.test(new URL(url).pathname)) return "detail";
    if (/\/(np\/search|np\/categories|np\/products\/brand-shop|np\/events|np\/discover)/.test(url)) return "search";
    if (doc && doc.querySelector('.search-product, [class*="ProductUnit"], [class*="productUnit"]')) return "search";
    return "other";
  }

  function parseReviewArticle(article, productId, vendorItemId) {
    const text = clean(article.textContent);
    const idNode = article.querySelector("[data-review-id]");
    const reviewId = idNode ? idNode.getAttribute("data-review-id") : "";
    const contentNode = Array.from(article.querySelectorAll('span[translate="no"]')).sort(
      (a, b) => b.textContent.length - a.textContent.length
    )[0];
    const content = contentNode ? clean(contentNode.textContent) : "";
    const fullStars = article.querySelectorAll('i[class*="bg-full-star"]').length;
    const halfStars = article.querySelectorAll('i[class*="bg-half-star"]').length;
    let rating = null;
    if (fullStars || halfStars) rating = Math.min(5, fullStars + (halfStars ? 0.5 : 0));
    if (rating == null) {
      const label = article.querySelector('[aria-label*="별점"], [aria-label*="rating"]');
      const labelMatch = label && clean(label.getAttribute("aria-label")).match(/([0-5](?:\.\d)?)/);
      if (labelMatch) rating = toNumber(labelMatch[1]);
    }
    const dateMatch = text.match(/(20\d{2})[.\-/]\s*(\d{1,2})[.\-/]\s*(\d{1,2})/);
    const date = dateMatch
      ? dateMatch[1] + "-" + String(dateMatch[2]).padStart(2, "0") + "-" + String(dateMatch[3]).padStart(2, "0")
      : "";

    let seller = "";
    let option = "";
    let author = "";
    let helpfulCount = 0;
    const divs = Array.from(article.querySelectorAll("div"));
    for (const div of divs) {
      const value = clean(div.textContent);
      if (!seller && /^판매자\s*:/.test(value)) seller = value.replace(/^판매자\s*:\s*/, "");
      if (!option && /line-clamp-\[1\]/.test(String(div.className || "")) && value.length < 160) {
        option = value;
      }
    }
    const authorNode = article.querySelector('span[class*="twc-text-[16px]"]');
    if (authorNode) author = clean(authorNode.textContent).replace(/\s+/g, " ");
    if (idNode) helpfulCount = toNumber(idNode.getAttribute("data-count")) || 0;

    return {
      id: String(productId) + ":" + (reviewId || String(article.textContent.length) + "-" + date + "-" + (content || "").slice(0, 20)),
      reviewId: reviewId || "",
      productId: String(productId || ""),
      vendorItemId: String(vendorItemId || ""),
      rating,
      date,
      author,
      seller,
      option,
      content,
      translation: "",
      helpfulCount,
      source: "dom",
      fetchedAt: new Date().toISOString()
    };
  }

  function collectReviews(doc, productId, vendorItemId) {
    const root = doc.querySelector("#sdpReview");
    if (!root) return [];
    const articles = Array.from(root.querySelectorAll("article")).filter((article) => {
      return (
        article.querySelector("[data-review-id]") ||
        article.querySelector('span[translate="no"]') ||
        article.querySelectorAll('i[class*="bg-full-star"]').length > 0
      );
    });
    const seen = new Set();
    const reviews = [];
    for (const article of articles) {
      const review = parseReviewArticle(article, productId, vendorItemId);
      if (!review.content && review.rating == null) continue;
      if (seen.has(review.id)) continue;
      seen.add(review.id);
      reviews.push(review);
    }
    return reviews;
  }

  global.CoupangLensParser = {
    clean,
    toNumber,
    parseKoreanCount,
    parseProductUrl,
    parseDetail,
    collectSearchCards,
    collectReviews,
    extractOrderedProductIds,
    detectPage,
    findDateString
  };
})(typeof window !== "undefined" ? window : globalThis);
