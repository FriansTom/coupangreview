"use strict";

const $ = (id) => document.getElementById(id);
const STOPWORDS = new Set(
  (
    "이 그 저 것 수 등 및 더 좀 잘 안 못 매우 너무 정말 진짜 완전 그냥 다시 또 그리고 하지만 그러나 그래서 때문에 입니다 합니다 해요 합니다 습니다 네요 죠 요 고 서 면 야 까지 부터 에서 으로 로 와 과 도 은 는 이 가 을 를 의 에 한 두 세 개 명 원 점 때 중 전 후 동안 정도 경우 생각 사용 구매 상품 제품 배송 리뷰 후기 느낌 부분 하나 제가 저는 저희 너무너무 아주 많은 있는 없습니다 있습니다 같아요 같습니다 좋아요 좋습니다 만족 빠르고 빠릅니다 진해서 강해서 은은한 괜찮습니다 괜찮아요 무난한 특별히"
  ).split(/\s+/)
);
const CN_STOPWORDS = new Set(
  (
    "的 了 是 在 有 和 与 我 你 他 她 它 我们 你们 他们 这个 那个 这些 那些 一个 一种 非常 真的 感觉 使用 购买 商品 产品 东西 时候 一点 有点 比较 很 都 也 还 会 就 而且 但是 因为 所以 如果 可以 没有 不是 就是 还是 已经 觉得 质量 快递 物流 包装 服务 价格 颜色 大小 尺寸 效果 味道 推荐 满意 喜欢 不错 一般 不好 失望 很好 很快 不会 特别 只是 这次 之后 之前 以后 以前 可能 应该 需要 一次 十分 收到 到货 还有 也不 我的 你的 上有 想象 变得 一些 这种 那种 不会 不能 这个 那个 还是 就是 没有 不是 觉得 比较 非常 真的 可以 应该 需要 已经 还有 而且 但是 因为 所以 如果 时候 东西 商品 产品 使用 购买"
  ).split(/\s+/)
);

const state = {
  products: [],
  product: null,
  reviews: [],
  filter: "all",
  search: "",
  keyword: "",
  translating: false,
  provider: "google",
  displayLang: "zh",
  autoTranslateAttempted: false,
  translationError: "",
  aiConfig: null,
  aiResult: null,
  aiLoading: false
};

function formatNumber(value) {
  if (value == null || !Number.isFinite(Number(value))) return "—";
  return new Intl.NumberFormat("zh-CN").format(Number(value));
}

function formatDate(value) {
  if (!value) return "—";
  return String(value).replace(/-/g, ".");
}

function escapeHtml(value) {
  return String(value == null ? "" : value).replace(/[&<>"']/g, (char) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;"
  }[char]));
}

function toast(message) {
  const node = $("toast");
  node.textContent = message;
  node.classList.add("show");
  clearTimeout(toast._timer);
  toast._timer = setTimeout(() => node.classList.remove("show"), 2600);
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

function productIdOf(product) {
  if (!product) return "";
  return String(product.productId || String(product.key || "").split(":")[0] || "");
}

function productUrl(product) {
  const productId = productIdOf(product);
  if (!productId) return "https://www.coupang.com/";
  const params = new URLSearchParams();
  if (product.vendorItemId) params.set("vendorItemId", product.vendorItemId);
  return (
    "https://www.coupang.com/vp/products/" +
    productId +
    (params.toString() ? "?" + params.toString() : "")
  );
}

function normalizeToken(token, locale) {
  let value = String(token || "").toLowerCase().trim();
  value = value.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
  if (locale === "ko") {
    value = value.replace(
      /(은|는|이|가|을|를|의|에|에서|에게|으로|로|와|과|도|만|보다|처럼|하고|해서|지만|는데|어요|습니다|입니다|니다|네요|죠|요)$/u,
      ""
    );
  }
  if (value.length < 2) return "";
  return value;
}

function tokenize(text, locale) {
  const cleaned = String(text || "")
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/[^\p{L}\p{N}\s]/gu, " ");
  const tokens = [];
  if (typeof Intl !== "undefined" && Intl.Segmenter) {
    try {
      const segmenter = new Intl.Segmenter(locale === "ko" ? "ko" : "zh", { granularity: "word" });
      for (const part of segmenter.segment(cleaned)) {
        if (part.isWordLike) tokens.push(part.segment);
      }
    } catch (_error) {
      tokens.push(...cleaned.split(/\s+/));
    }
  } else {
    tokens.push(...cleaned.split(/\s+/));
  }
  const stopwords = locale === "ko" ? STOPWORDS : CN_STOPWORDS;
  const result = [];
  for (const token of tokens) {
    const value = normalizeToken(token, locale);
    if (!value || stopwords.has(value)) continue;
    if (/^\d+$/.test(value)) continue;
    result.push(value);
  }
  return result;
}

function analysisText(review, preferZh) {
  if (state.displayLang === "ko") {
    return { text: review.content || "", locale: "ko" };
  }
  if (review.translation) return { text: review.translation, locale: "zh" };
  if (preferZh) return null;
  return { text: review.content || "", locale: "ko" };
}

function buildKeywordStats() {
  const all = new Map();
  const good = new Map();
  const bad = new Map();
  const productWords = new Set(tokenize(state.product && state.product.title, "ko"));
  const productWordsZh = new Set(tokenize(state.product && state.product.title, "zh"));
  const preferZh = state.displayLang !== "ko" && state.reviews.some((review) => review.translation);
  const usable = state.reviews.filter((review) => analysisText(review, preferZh));
  const goodTotal = usable.filter((review) => Number(review.rating) >= 4).length;
  const badTotal = usable.filter((review) => Number(review.rating) <= 2).length;

  for (const review of state.reviews) {
    const analysis = analysisText(review, preferZh);
    if (!analysis || !analysis.text) continue;
    const text = analysis.text;
    const locale = analysis.locale;
    const tokens = tokenize(text, locale);
    const unique = new Set(tokens);
    for (const token of unique) {
      if (locale === "ko" && productWords.has(token)) continue;
      if (locale === "zh" && productWordsZh.has(token)) continue;
      addKeyword(all, token, review, text);
      if (Number(review.rating) >= 4) addKeyword(good, token, review, text);
      if (Number(review.rating) <= 2) addKeyword(bad, token, review, text);
    }
  }
  return {
    all: rankKeywords(all, 28),
    good: rankContrast(good, bad, goodTotal, badTotal, 14),
    bad: rankContrast(bad, good, badTotal, goodTotal, 14)
  };
}

function addKeyword(map, token, review, text) {
  let entry = map.get(token);
  if (!entry) {
    entry = { word: token, count: 0, samples: [] };
    map.set(token, entry);
  }
  entry.count += 1;
  if (entry.samples.length < 2 && text) {
    const index = text.toLowerCase().indexOf(token);
    const start = Math.max(0, index - 34);
    const end = Math.min(text.length, index + token.length + 46);
    entry.samples.push((start > 0 ? "…" : "") + text.slice(start, end).replace(/\s+/g, " ") + (end < text.length ? "…" : ""));
  }
}

function rankKeywords(map, limit) {
  return Array.from(map.values())
    .sort((a, b) => b.count - a.count || a.word.localeCompare(b.word))
    .slice(0, limit);
}

function rankContrast(primary, secondary, primaryTotal, secondaryTotal, limit) {
  const rows = Array.from(primary.values()).map((entry) => {
    const other = secondary.get(entry.word);
    const primaryRate = entry.count / Math.max(1, primaryTotal);
    const secondaryRate = (other ? other.count : 0) / Math.max(1, secondaryTotal);
    const lift = primaryRate / (secondaryRate + 0.04);
    return { ...entry, lift, score: entry.count * Math.log(1 + lift) };
  });
  const minimumCount = primaryTotal >= 2 ? 2 : 1;
  let filtered = rows.filter((entry) => entry.count >= minimumCount && entry.lift >= 1.08);
  if (!filtered.length) {
    filtered = rows.filter((entry) => entry.count >= 1 && entry.lift >= 1.08);
  }
  return (filtered.length ? filtered : rows)
    .sort((a, b) => b.score - a.score || b.count - a.count)
    .slice(0, limit);
}

function matches(review) {
  if (state.filter === "good" && !(Number(review.rating) >= 4)) return false;
  if (state.filter === "bad" && !(Number(review.rating) <= 2)) return false;
  const query = state.search.trim().toLowerCase();
  if (state.keyword) {
    const haystack = [review.content, review.translation, review.option, review.seller, review.author]
      .join(" ")
      .toLowerCase();
    if (!haystack.includes(state.keyword.toLowerCase())) return false;
  }
  if (query) {
    const haystack = [review.content, review.translation, review.option, review.seller, review.author]
      .join(" ")
      .toLowerCase();
    if (!haystack.includes(query)) return false;
  }
  return true;
}

function renderSummary() {
  const total = state.reviews.length;
  const ratings = state.reviews.map((review) => Number(review.rating)).filter((value) => Number.isFinite(value));
  const average = ratings.length ? ratings.reduce((sum, value) => sum + value, 0) / ratings.length : null;
  const good = state.reviews.filter((review) => Number(review.rating) >= 4).length;
  const bad = state.reviews.filter((review) => Number(review.rating) <= 2).length;
  const translated = state.reviews.filter((review) => review.translation).length;
  const cards = [
    ["评论总数", formatNumber(total), "本地已保存"],
    ["平均评分", average == null ? "—" : average.toFixed(2), "满分 5"],
    ["好评率", total ? Math.round((good / total) * 100) + "%" : "—", good + " 条 4–5 星"],
    ["差评率", total ? Math.round((bad / total) * 100) + "%" : "—", bad + " 条 1–2 星"],
    ["翻译覆盖", total ? Math.round((translated / total) * 100) + "%" : "—", translated + "/" + total + " 条"]
  ];
  const summary = $("summary");
  summary.textContent = "";
  for (const [label, value, sub] of cards) {
    const card = document.createElement("div");
    card.className = "summary-card";
    const l = document.createElement("div");
    l.className = "summary-label";
    l.textContent = label;
    const v = document.createElement("div");
    v.className = "summary-value";
    v.textContent = value;
    const s = document.createElement("div");
    s.className = "summary-sub";
    s.textContent = sub;
    card.append(l, v, s);
    summary.appendChild(card);
  }
  $("reviewCountHint").textContent = total ? total + " 条评论" : "";
  const stateText = total
    ? state.translating
      ? "正在翻译 " + translated + "/" + total + "…"
      : state.translationError
        ? state.translationError
        : translated
          ? "已翻译 " + translated + "/" + total
          : "尚未翻译"
    : "";
  $("translateState").textContent = stateText;
  $("languageState").textContent = stateText;
}

function renderRatingBars() {
  const counts = [5, 4, 3, 2, 1].map((rating) => ({
    rating,
    count: state.reviews.filter((review) => Math.round(Number(review.rating)) === rating).length
  }));
  const max = Math.max(1, ...counts.map((item) => item.count));
  const total = Math.max(1, state.reviews.length);
  const box = $("ratingBars");
  box.textContent = "";
  for (const item of counts) {
    const row = document.createElement("div");
    row.className = "rating-row";
    const label = document.createElement("span");
    label.textContent = item.rating + " 星";
    const track = document.createElement("div");
    track.className = "rating-track";
    const fill = document.createElement("div");
    fill.className = "rating-fill" + (item.rating <= 2 ? " low" : "");
    fill.style.width = (item.count / max) * 100 + "%";
    track.appendChild(fill);
    const value = document.createElement("span");
    value.textContent = item.count + " 条 · " + Math.round((item.count / total) * 100) + "%";
    row.append(label, track, value);
    box.appendChild(row);
  }
}

function renderKeywords(stats) {
  const allBox = $("allKeywords");
  const translated = state.reviews.filter((review) => review.translation).length;
  $("allKeywordsSub").textContent =
    state.displayLang === "ko"
      ? "全部评论 · 韩语原文 · 按出现该词的评论数排序"
      : translated
        ? "已翻译 " + translated + "/" + state.reviews.length + " 条 · 中文关键词 · 点击筛选"
        : "暂无中文翻译，先显示韩语原文关键词";
  allBox.textContent = "";
  for (const entry of stats.all) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "keyword-chip" + (state.keyword === entry.word ? " active" : "");
    button.textContent = entry.word;
    const count = document.createElement("b");
    count.textContent = entry.count;
    button.appendChild(count);
    button.title = entry.samples.join(" / ");
    button.addEventListener("click", () => {
      state.keyword = state.keyword === entry.word ? "" : entry.word;
      render();
    });
    allBox.appendChild(button);
  }
  renderKeywordList($("goodKeywords"), stats.good);
  renderKeywordList($("badKeywords"), stats.bad);
  $("tableSub").textContent =
    state.displayLang === "ko" ? "韩语原文" : state.displayLang === "zh" ? "中文翻译" : "中文翻译 + 原文";
}

function renderKeywordList(box, entries) {
  box.textContent = "";
  if (!entries.length) {
    const empty = document.createElement("div");
    empty.className = "keyword-samples";
    empty.textContent = "暂无评分足够的评论";
    box.appendChild(empty);
    return;
  }
  for (const entry of entries) {
    const row = document.createElement("div");
    row.className = "keyword-row";
    const left = document.createElement("div");
    const word = document.createElement("div");
    word.className = "keyword-word";
    word.textContent = entry.word;
    const sample = document.createElement("div");
    sample.className = "keyword-samples";
    sample.textContent = entry.samples[0] || "";
    left.append(word, sample);
    const count = document.createElement("span");
    count.className = "keyword-count";
    count.textContent = entry.count + " 条" + (entry.lift ? " · " + entry.lift.toFixed(1) + "x" : "");
    row.append(left, count);
    row.addEventListener("click", () => {
      state.keyword = entry.word;
      render();
    });
    box.appendChild(row);
  }
}

function renderReviews() {
  const list = $("reviewList");
  list.textContent = "";
  const rows = state.reviews.filter(matches);
  if (!rows.length) {
    const empty = document.createElement("div");
    empty.className = "keyword-samples";
    empty.textContent = state.reviews.length ? "没有符合筛选条件的评论" : "";
    list.appendChild(empty);
    return;
  }
  for (const review of rows.slice(0, 100)) {
    const item = document.createElement("article");
    item.className = "review-item";
    const top = document.createElement("div");
    top.className = "review-top";
    const rating = document.createElement("span");
    rating.className = "review-rating" + (Number(review.rating) <= 2 ? " bad" : "");
    rating.textContent = review.rating == null ? "—" : Number(review.rating).toFixed(1) + " ★";
    const date = document.createElement("span");
    date.className = "review-date";
    date.textContent = formatDate(review.date);
    const option = document.createElement("span");
    option.className = "review-option";
    option.textContent = review.option || review.seller || "";
    option.title = option.textContent;
    top.append(rating, date, option);
    item.appendChild(top);

    const showOriginal = state.displayLang !== "zh" || !review.translation;
    if (showOriginal) {
      const original = document.createElement("div");
      original.className = "review-original";
      original.textContent = review.content || "（无文字评论）";
      item.appendChild(original);
    }

    if (state.displayLang !== "ko" && review.translation) {
      const translation = document.createElement("div");
      translation.className = "review-translation";
      translation.textContent = review.translation;
      item.appendChild(translation);
    }

    if ((review.content || "").length > 160 || (review.translation || "").length > 160) {
      const more = document.createElement("button");
      more.type = "button";
      more.className = "review-more";
      more.textContent = "展开全文";
      more.addEventListener("click", () => {
        item.classList.toggle("expanded");
        more.textContent = item.classList.contains("expanded") ? "收起" : "展开全文";
      });
      item.appendChild(more);
    }
    list.appendChild(item);
  }
}

function renderProduct() {
  const product = state.product;
  if (!product) {
    $("productLine").textContent = "未找到商品信息";
    return;
  }
  $("productLine").textContent =
    (product.brand ? "[" + product.brand + "] " : "") +
    (product.title || "商品 " + productIdOf(product)) +
    (product.price ? " · ₩" + formatNumber(product.price) : "");
  const link = productUrl(product);
  $("productLink").href = link;
  $("emptyProductLink").href = link;
}

function render() {
  renderProduct();
  renderSummary();
  renderRatingBars();
  renderKeywords(buildKeywordStats());
  renderReviews();
  $("emptyState").hidden = state.reviews.length > 0;
  $("reviewList").hidden = state.reviews.length === 0;
  $("translateBtn").disabled = state.translating || !state.reviews.length;
  $("translateBtn").textContent = state.translating ? "翻译中…" : "翻译全部";
  $("aiBtn").disabled = state.aiLoading || !state.reviews.length;
  $("exportAiBtn").hidden = !state.aiResult;
  $("exportBtn").disabled = !state.reviews.length;
}

async function loadReviews(product) {
  state.product = product || null;
  state.keyword = "";
  state.search = "";
  state.autoTranslateAttempted = false;
  state.translationError = "";
  state.aiResult = null;
  $("aiResult").textContent =
    "在设置里填写 AI Endpoint、模型和 API Key 后，点「AI 分析」。也可以使用本机 Ollama，免费且不需要 Key。";
  $("exportAiBtn").hidden = true;
  $("searchInput").value = "";
  state.reviews = [];
  const productId = productIdOf(product);
  if (!productId) {
    render();
    return;
  }
  const rows = await send("REVIEWS_LIST", { productId });
  state.reviews = Array.isArray(rows) ? rows : [];
  render();
  maybeAutoTranslate();
}

function maybeAutoTranslate() {
  if (state.displayLang === "ko" || state.autoTranslateAttempted) return;
  if (!state.reviews.some((review) => review.content && !review.translation)) return;
  state.autoTranslateAttempted = true;
  translateAll(true);
}

async function translateAll(auto) {
  if (state.translating) return;
  const pending = state.reviews.filter((review) => review.content && !review.translation);
  if (!pending.length) {
    if (!auto) toast("当前评论已全部翻译");
    return;
  }
  state.translating = true;
  state.translationError = "";
  render();
  let translatedCount = 0;
  try {
    const chunkSize = 8;
    for (let start = 0; start < pending.length; start += chunkSize) {
      const chunk = pending.slice(start, start + chunkSize);
      const texts = chunk.map((review) => review.content);
      const translations = await send("TRANSLATE_TEXTS", {
        texts,
        target: "zh-CN",
        provider: state.provider
      });
      if (!Array.isArray(translations)) throw new Error("翻译服务返回为空");
      const updated = [];
      for (let i = 0; i < chunk.length; i += 1) {
        if (translations[i]) {
          chunk[i].translation = translations[i];
          updated.push(chunk[i]);
          translatedCount += 1;
        }
      }
      if (updated.length) {
        await send("REVIEWS_SAVE", { reviews: updated });
        render();
      } else if (start === 0) {
        throw new Error("翻译服务暂不可用");
      }
    }
    if (translatedCount) {
      toast("已翻译 " + translatedCount + " 条评论");
    } else {
      state.translationError = "翻译失败：检查网络或切换翻译服务";
      toast("翻译服务暂不可用，已保留原文");
    }
  } catch (error) {
    state.translationError = "翻译失败：" + (error.message || "请检查网络或翻译服务");
    toast(state.translationError);
  } finally {
    state.translating = false;
    render();
  }
}

function renderAiResult(result) {
  const box = $("aiResult");
  box.textContent = "";
  const parsed = result && result.parsed;
  if (!parsed) {
    const raw = document.createElement("div");
    raw.className = "ai-empty";
    raw.textContent = result && result.raw ? result.raw : "AI 没有返回可解析的结果";
    box.appendChild(raw);
    return;
  }
  if (parsed.summary) {
    const summary = document.createElement("div");
    summary.className = "ai-summary";
    summary.textContent = parsed.summary;
    box.appendChild(summary);
  }
  const grid = document.createElement("div");
  grid.className = "ai-grid";
  const addPointBlock = (title, points, className) => {
    const block = document.createElement("div");
    block.className = "ai-block " + (className || "");
    const h = document.createElement("h3");
    h.textContent = title;
    block.appendChild(h);
    const list = document.createElement("ul");
    for (const item of points || []) {
      const li = document.createElement("li");
      if (item && typeof item === "object") {
        const b = document.createElement("b");
        b.textContent = item.point || "";
        li.appendChild(b);
        if (item.evidence) li.appendChild(document.createTextNode(" — " + item.evidence));
      } else {
        li.textContent = String(item || "");
      }
      list.appendChild(li);
    }
    block.appendChild(list);
    grid.appendChild(block);
  };
  addPointBlock("好评点", parsed.goodPoints, "good");
  addPointBlock("差评点", parsed.badPoints, "bad");
  if (grid.children.length) box.appendChild(grid);

  const extra = document.createElement("div");
  extra.className = "ai-grid";
  const addListBlock = (title, items) => {
    if (!Array.isArray(items) || !items.length) return;
    const block = document.createElement("div");
    block.className = "ai-block";
    const h = document.createElement("h3");
    h.textContent = title;
    block.appendChild(h);
    const list = document.createElement("ul");
    for (const item of items) {
      const li = document.createElement("li");
      li.textContent = String(item || "");
      list.appendChild(li);
    }
    block.appendChild(list);
    extra.appendChild(block);
  };
  addListBlock("用户需求", parsed.userNeeds);
  addListBlock("改进 / 差异化机会", parsed.opportunities);
  addListBlock("进入风险", parsed.risks);
  if (extra.children.length) box.appendChild(extra);

  if (Array.isArray(parsed.keywords) && parsed.keywords.length) {
    const keywords = document.createElement("div");
    keywords.className = "ai-keywords";
    for (const word of parsed.keywords) {
      const span = document.createElement("span");
      span.textContent = String(word || "");
      keywords.appendChild(span);
    }
    box.appendChild(keywords);
  }
}

async function runAiAnalysis() {
  if (state.aiLoading) return;
  if (!state.reviews.length) {
    toast("没有评论可分析");
    return;
  }
  const config = state.aiConfig || {};
  const endpoint = String(config.endpoint || "").trim();
  const model = String(config.model || "").trim();
  const apiKey = String(config.apiKey || "").trim();
  if (!endpoint || !model) {
    toast("请先在设置里填写 AI Endpoint 和模型");
    return;
  }
  if (!apiKey && !/localhost|127\.0\.0\.1|ollama/i.test(endpoint)) {
    toast("请先在设置里填写 AI API Key");
    return;
  }
  state.aiLoading = true;
  $("aiBtn").disabled = true;
  $("aiBtn").textContent = "AI 分析中…";
  $("aiResult").textContent = "正在调用 AI 分析评论，通常需要 10–60 秒…";
  try {
    const result = await send("AI_ANALYZE", {
      endpoint,
      model,
      apiKey,
      product: state.product,
      reviews: state.reviews
    });
    if (!result) throw new Error("AI 调用失败");
    state.aiResult = result;
    renderAiResult(result);
    $("exportAiBtn").hidden = false;
    toast("AI 分析完成");
  } catch (error) {
    $("aiResult").textContent = "AI 分析失败：" + (error.message || "请检查 Endpoint/Key/网络");
    toast("AI 分析失败");
  } finally {
    state.aiLoading = false;
    $("aiBtn").disabled = false;
    $("aiBtn").textContent = "AI 分析";
  }
}

function exportAiReport() {
  if (!state.aiResult) return;
  const payload = {
    exportedAt: new Date().toISOString(),
    product: state.product,
    reviewCount: state.reviews.length,
    ai: state.aiResult
  };
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = "coupang-ai-review-analysis.json";
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
  toast("已导出 AI 分析报告");
}

function csvEscape(value) {
  const text = value == null ? "" : String(value);
  return /[",\n\r]/.test(text) ? '"' + text.replace(/"/g, '""') + '"' : text;
}

function exportCsv() {
  if (!state.reviews.length) return;
  const headers = ["商品", "商品ID", "评分", "日期", "选项", "卖家", "原文", "中文翻译", "有帮助"];
  const lines = [headers.map(csvEscape).join(",")];
  for (const review of state.reviews.slice().sort((a, b) => String(b.date).localeCompare(String(a.date)))) {
    lines.push(
      [
        state.product ? state.product.title : "",
        productIdOf(state.product),
        review.rating,
        review.date,
        review.option,
        review.seller,
        review.content,
        review.translation,
        review.helpfulCount
      ]
        .map(csvEscape)
        .join(",")
    );
  }
  const blob = new Blob(["\ufeff" + lines.join("\r\n")], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  const title = String((state.product && state.product.title) || productIdOf(state.product) || "reviews")
    .replace(/[\\/:*?"<>|]/g, "_")
    .slice(0, 40);
  anchor.download = "coupang-reviews-" + title + ".csv";
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
  toast("已导出 " + state.reviews.length + " 条评论");
}

function fillProductSelect() {
  const select = $("productSelect");
  select.textContent = "";
  for (const product of state.products) {
    const option = document.createElement("option");
    option.value = product.key;
    option.textContent = (product.brand ? "[" + product.brand + "] " : "") + (product.title || productIdOf(product));
    select.appendChild(option);
  }
  if (state.product) {
    const value = state.product.key || productIdOf(state.product);
    if (Array.from(select.options).some((option) => option.value === value)) select.value = value;
  }
}

function bind() {
  $("langTabs").addEventListener("click", (event) => {
    const button = event.target.closest("[data-lang]");
    if (!button) return;
    state.displayLang = button.getAttribute("data-lang");
    for (const item of $("langTabs").querySelectorAll("button")) item.classList.toggle("active", item === button);
    render();
    maybeAutoTranslate();
  });
  $("ratingTabs").addEventListener("click", (event) => {
    const button = event.target.closest("[data-filter]");
    if (!button) return;
    state.filter = button.getAttribute("data-filter");
    for (const item of $("ratingTabs").querySelectorAll("button")) item.classList.toggle("active", item === button);
    render();
  });
  $("searchInput").addEventListener("input", (event) => {
    state.search = event.target.value;
    render();
  });
  $("translateBtn").addEventListener("click", translateAll);
  $("exportBtn").addEventListener("click", exportCsv);
  $("aiBtn").addEventListener("click", runAiAnalysis);
  $("exportAiBtn").addEventListener("click", exportAiReport);
  $("productSelect").addEventListener("change", async (event) => {
    const product = state.products.find((item) => item.key === event.target.value);
    if (product) await loadReviews(product);
  });
}

async function init() {
  bind();
  const stored = await new Promise((resolve) => {
    chrome.storage.local.get("cl:settings", (result) => resolve((result && result["cl:settings"]) || {}));
  });
  document.documentElement.dataset.theme = stored.theme === "dark" ? "dark" : "light";
  state.provider = stored.translationProvider === "mymemory" ? "mymemory" : "google";
  state.aiConfig = {
    endpoint: stored.aiEndpoint || "https://api.deepseek.com/chat/completions",
    model: stored.aiModel || "deepseek-chat",
    apiKey: stored.aiApiKey || ""
  };
  const params = new URLSearchParams(location.search);
  const key = params.get("key") || "";
  const productId = params.get("productId") || key.split(":")[0] || "";
  const vendorItemId = params.get("vendorItemId") || key.split(":")[1] || "";

  const products = await send("PRODUCT_LIST");
  state.products = Array.isArray(products) ? products : [];
  state.product =
    state.products.find((product) => product.key === key) ||
    state.products.find((product) => String(product.productId) === String(productId)) ||
    (productId ? { key, productId, vendorItemId, title: "商品 " + productId } : null);
  fillProductSelect();
  if (state.product) {
    await loadReviews(state.product);
  } else {
    render();
  }
}

init();
