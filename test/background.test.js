const fs = require("fs");
const path = require("path");
const vm = require("vm");
const assert = require("assert");
const { indexedDB, IDBKeyRange } = require("fake-indexeddb");

let messageListener = null;
let translateCalls = 0;
const chrome = {
  runtime: {
    onInstalled: { addListener: () => {} },
    onMessage: {
      addListener: (listener) => {
        messageListener = listener;
      }
    },
    getManifest: () => ({ version: "0.1.0" })
  },
  storage: {
    local: {
      get: async () => ({}),
      set: async () => {}
    }
  }
};

const context = {
  indexedDB,
  IDBKeyRange,
  chrome,
  console,
  setTimeout,
  clearTimeout,
  Date,
  Promise,
  Error,
  AbortController,
  fetch: async (url) => {
    translateCalls += 1;
    if (String(url).includes("/chat/completions")) {
      return {
        ok: true,
        async json() {
          return {
            choices: [
              {
                message: {
                  content:
                    '{"summary":"测试总结","goodPoints":[{"point":"香味","evidence":"好闻"}],"badPoints":[],"userNeeds":[],"opportunities":[],"risks":[],"keywords":["香味"]}'
                }
              }
            ]
          };
        }
      };
    }
    const q = decodeURIComponent(String(url).split("&q=")[1] || "");
    const translated = q
      .split("\n␟\n")
      .map((text) => "中:" + text)
      .join("\n␟\n");
    return {
      ok: true,
      async json() {
        return { responseData: { translatedText: translated } };
      }
    };
  }
};
vm.createContext(context);
vm.runInContext(
  fs.readFileSync(path.resolve(__dirname, "../src/background.js"), "utf8"),
  context
);
assert(messageListener, "background message listener should be registered");

function send(message) {
  return new Promise((resolve) => {
    messageListener(message, {}, resolve);
  });
}

(async () => {
  const product = {
    key: "123:456",
    productId: "123",
    vendorItemId: "456",
    title: "테스트 상품",
    seller: "쿠팡",
    brand: "테스트브랜드",
    price: 9900,
    reviewCount: 100,
    rating: 4.5,
    parentSales30d: 500,
    url: "https://www.coupang.com/vp/products/123"
  };

  const first = await send({ type: "PRODUCT_SAVE", product });
  assert(first.ok, "first save should succeed");
  assert.strictEqual(first.data.product.firstSeenAt.length, 24);
  assert.strictEqual(first.data.history.length, 1);

  const second = await send({
    type: "PRODUCT_SAVE",
    product: { ...product, price: 8900, reviewCount: 120, parentSales30d: 700 }
  });
  assert(second.ok);
  assert.strictEqual(second.data.product.firstSeenAt, first.data.product.firstSeenAt);
  assert.strictEqual(second.data.product.price, 8900);
  assert.strictEqual(second.data.history.length, 2);

  const stats = await send({ type: "STATS" });
  assert(stats.ok);
  assert.strictEqual(stats.data.total, 1);
  assert.strictEqual(stats.data.today, 1);
  assert.strictEqual(stats.data.brands, 1);
  assert.strictEqual(stats.data.sales30d, 700);

  const list = await send({ type: "PRODUCT_LIST", options: { limit: 10 } });
  assert(list.ok);
  assert.strictEqual(list.data.length, 1);
  assert.strictEqual(list.data[0].title, "테스트 상품");

  const history = await send({ type: "HISTORY", key: "123:456", days: 90 });
  assert(history.ok);
  assert.strictEqual(history.data.length, 2);
  assert.strictEqual(history.data[1].price, 8900);

  const reviewSave = await send({
    type: "REVIEWS_SAVE",
    reviews: [
      { id: "123:r1", productId: "123", rating: 5, date: "2026-10-20", content: "배송이 빨라요", translation: "" },
      { id: "123:r2", productId: "123", rating: 2, date: "2026-10-19", content: "향이 너무 강해요", translation: "" }
    ]
  });
  assert(reviewSave.ok);
  assert.strictEqual(reviewSave.data.total, 2);
  const reviews = await send({ type: "REVIEWS_LIST", productId: "123" });
  assert(reviews.ok);
  assert.strictEqual(reviews.data.length, 2);

  const translated = await send({
    type: "TRANSLATE_TEXTS",
    texts: ["배송이 빨라요", "향이 너무 강해요"],
    target: "zh-CN"
  });
  assert(translated.ok);
  assert.strictEqual(translated.data.length, 2);
  assert(translated.data[0].startsWith("中:"));
  const callsAfterFirst = translateCalls;
  const translatedAgain = await send({
    type: "TRANSLATE_TEXTS",
    texts: ["배송이 빨라요", "향이 너무 강해요"],
    target: "zh-CN"
  });
  assert.strictEqual(translatedAgain.data.join("|"), translated.data.join("|"));
  assert.strictEqual(translateCalls, callsAfterFirst, "translation should be cached");

  const ai = await send({
    type: "AI_ANALYZE",
    endpoint: "https://api.openai.com/v1/chat/completions",
    model: "test-model",
    apiKey: "test-key",
    product: { title: "테스트 상품" },
    reviews: reviews.data
  });
  assert(ai.ok);
  assert.strictEqual(ai.data.parsed.summary, "测试总结");
  assert.strictEqual(ai.data.parsed.keywords[0], "香味");

  const exported = await send({ type: "EXPORT_DATA" });
  assert(exported.ok);
  assert.strictEqual(exported.data.products.length, 1);
  assert.strictEqual(exported.data.snapshots.length, 2);
  assert.strictEqual(exported.data.reviews.length, 2);
  assert.strictEqual(exported.data.meta.app, "coupang-lens");
  assert.strictEqual(exported.data.meta.counts.products, 1);
  assert.strictEqual(exported.data.meta.counts.snapshots, 2);
  assert.strictEqual(exported.data.meta.counts.reviews, 2);
  assert.strictEqual(exported.data.snapshots[0].id, undefined, "snapshot ids are not exported");

  // "该商品已记录" needs a lookup by productId (the vendorItemId is not always known).
  const found = await send({ type: "PRODUCT_FIND", productId: "123" });
  assert(found.ok);
  assert.strictEqual(found.data.key, "123:456");
  const notFound = await send({ type: "PRODUCT_FIND", productId: "999" });
  assert.strictEqual(notFound.data, null);

  // A sparse save (search card without seller/price) must not blank stored fields.
  const sparse = await send({
    type: "PRODUCT_SAVE",
    product: { productId: "123", vendorItemId: "456", title: "테스트 상품", seller: "", brand: "", price: null, rating: null }
  });
  assert(sparse.ok);
  assert.strictEqual(sparse.data.product.seller, "쿠팡", "empty seller must not overwrite");
  assert.strictEqual(sparse.data.product.brand, "테스트브랜드");
  assert.strictEqual(sparse.data.product.price, 8900);
  assert.strictEqual(sparse.data.product.rating, 4.5);

  // Re-importing the same file must not duplicate the trend line.
  const reimport = await send({ type: "IMPORT_DATA", payload: exported.data, options: { mode: "merge" } });
  assert(reimport.ok);
  assert.strictEqual(reimport.data.mode, "merge");
  assert.strictEqual(reimport.data.products.updated, 1);
  assert.strictEqual(reimport.data.snapshots.added, 0);
  assert.strictEqual(reimport.data.snapshots.skipped, 2);
  const afterReimport = await send({ type: "HISTORY", key: "123:456", days: 90 });
  assert.strictEqual(afterReimport.data.length, 2);

  // Replace mode restores a clean copy (new machine workflow).
  const replaced = await send({ type: "IMPORT_DATA", payload: exported.data, options: { mode: "replace" } });
  assert(replaced.ok);
  assert.strictEqual(replaced.data.products.added, 1);
  assert.strictEqual(replaced.data.snapshots.added, 2);
  const afterReplace = await send({ type: "HISTORY", key: "123:456", days: 90 });
  assert.strictEqual(afterReplace.data.length, 2);
  const restoredProduct = await send({ type: "PRODUCT_GET", key: "123:456" });
  assert.strictEqual(restoredProduct.data.title, "테스트 상품");

  // The history page needs per-key snapshot counts and a health report.
  const counts = await send({ type: "SNAPSHOT_COUNTS" });
  assert(counts.ok);
  assert.strictEqual(counts.data["123:456"], 2);
  const diag = await send({ type: "DIAGNOSTICS" });
  assert(diag.ok);
  assert.strictEqual(diag.data.counts.products, 1);
  assert.strictEqual(diag.data.counts.snapshots, 2);
  assert.strictEqual(diag.data.productsWithSnapshots, 1);
  assert.strictEqual(diag.data.productsWithoutSnapshots, 0);
  assert.strictEqual(diag.data.missingFirstSeen, 0);

  // PRODUCT_LIST must not silently truncate a large library (0.6.0 capped at
  // 1000 rows, which made older products vanish from the history page).
  const bulk = {
    products: Array.from({ length: 230 }, (_, index) => ({
      key: "bulk:" + index,
      productId: String(900000 + index),
      title: "bulk " + index
    }))
  };
  const bulkImport = await send({ type: "IMPORT_DATA", payload: bulk, options: { mode: "merge" } });
  assert(bulkImport.ok);
  const allProducts = await send({ type: "PRODUCT_LIST" });
  assert.strictEqual(allProducts.data.length, 231, "PRODUCT_LIST must return the whole library");
  const pagedProducts = await send({ type: "PRODUCT_LIST", options: { limit: 10 } });
  assert.strictEqual(pagedProducts.data.length, 10);

  // No downloads API in this harness: the auto backup must fail soft, not throw.
  const auto = await send({ type: "AUTO_BACKUP", force: true });
  assert(auto.ok);
  assert.strictEqual(auto.data.ok, false);
  const autoStatus = await send({ type: "AUTO_BACKUP_STATUS" });
  assert(autoStatus.ok);
  assert.strictEqual(autoStatus.data, null);

  const cleared = await send({ type: "CLEAR_DATA" });
  assert(cleared.ok);
  const after = await send({ type: "STATS" });
  assert.strictEqual(after.data.total, 0);
  const afterReviews = await send({ type: "REVIEWS_LIST", productId: "123" });
  assert.strictEqual(afterReviews.data.length, 0);

  console.log(
    "PASS background: save, snapshots, stats, list, history, reviews, translation, export, find, sparse-merge, import merge/replace, snapshot counts, diagnostics, uncapped list, clear"
  );
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
