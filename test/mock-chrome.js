/* Minimal chrome.* mock for the local preview harness only. */
(function () {
  const SETTINGS_KEY = "cl:settings";
  const settings = {
    enabled: true,
    showPanel: true,
    showCards: true,
    autoEnrich: true,
    autoRank: true,
    maxCards: 60,
    concurrency: 2,
    cacheHours: 12,
    rankDepth: 3,
    probeFirstReview: true,
    reviewRate: 1.5
  };

  const store = {
    [SETTINGS_KEY]: settings
  };

  globalThis.chrome = {
    runtime: {
      id: "preview",
      getManifest: () => ({ version: "0.1.0" }),
      sendMessage: async (message) => {
        if (message.type === "PRODUCT_SAVE") {
          return { ok: true, data: { product: message.product, history: [] } };
        }
        if (message.type === "PRODUCT_LIST") {
          return {
            ok: true,
            data: [
              {
                productId: "7026135886",
                vendorItemId: "71805128377",
                title: "다우니 초고농축 호텔 컬렉션 섬유유연제 미스티크 본품, 1.05L, 3개",
                brand: "다우니",
                seller: "쿠팡",
                price: 15990,
                parentSales30d: 48481,
                rating: 4.8,
                image: "/icons/icon128.png",
                url: "https://www.coupang.com/vp/products/7026135886",
                firstSeenAt: new Date().toISOString()
              },
              {
                productId: "7352650304",
                vendorItemId: "86051581748",
                title: "옐로우콘 아동용 데크 네발 보조 바퀴 자전거, 퍼플",
                brand: "옐로우콘",
                seller: "쿠팡",
                price: 135210,
                parentSales30d: 12000,
                rating: 4,
                image: "/icons/icon128.png",
                url: "https://www.coupang.com/vp/products/7352650304",
                firstSeenAt: new Date().toISOString()
              }
            ]
          };
        }
        if (message.type === "STATS") {
          return { ok: true, data: { total: 2, today: 2, brands: 2, sales30d: 60481 } };
        }
        if (message.type === "HISTORY") {
          const now = Date.now();
          const rows = [];
          for (let i = 11; i >= 0; i -= 1) {
            const ts = now - i * 30 * 86400000;
            rows.push({
              ts,
              price: 15990 + (i % 3) * 1000,
              originalPrice: 23800,
              reviewCount: 194950 - i * 1200,
              rating: 4.8,
              parentSales30d: 48481 - i * 1500,
              smallRank: 12 + i
            });
          }
          return { ok: true, data: rows };
        }
        if (message.type === "REVIEWS_LIST") {
          return {
            ok: true,
            data: [
              {
                id: "7026135886:1",
                productId: "7026135886",
                rating: 5,
                date: "2026-10-20",
                option: "1.05L, 3개",
                seller: "쿠팡(주)",
                content: "배송이 빠르고 향이 오래가요. 세탁 후 옷에서 은은한 향이 나서 만족합니다. 향이 너무 강하지 않아서 좋아요.",
                translation: "配送很快，香味持久。洗后衣服上有淡淡的香味，很满意。香味不会太浓，很好。",
                helpfulCount: 3
              },
              {
                id: "7026135886:2",
                productId: "7026135886",
                rating: 5,
                date: "2026-10-19",
                option: "1.05L, 3개",
                seller: "쿠팡(주)",
                content: "가성비가 좋고 용량이 넉넉해서 오래 사용할 수 있어요. 향도 고급스럽고 세탁 후 부드러움이 좋습니다.",
                translation: "性价比很好，容量充足，可以用很久。香味也很高级，洗后衣物很柔软。",
                helpfulCount: 2
              },
              {
                id: "7026135886:3",
                productId: "7026135886",
                rating: 4,
                date: "2026-10-18",
                option: "1.05L, 3개",
                seller: "쿠팡(주)",
                content: "향은 좋은데 생각보다 진해서 조금만 사용해야 할 것 같아요. 건조 후에는 은은해집니다.",
                translation: "香味不错，但比想象中浓，需要少用一点。干燥后会变得淡一些。",
                helpfulCount: 1
              },
              {
                id: "7026135886:4",
                productId: "7026135886",
                rating: 2,
                date: "2026-10-17",
                option: "1.05L, 3개",
                seller: "쿠팡(주)",
                content: "배송은 빨랐지만 향이 너무 강해서 머리가 아팠어요. 향에 민감한 분은 비추천합니다.",
                translation: "配送很快，但香味太浓，闻了头痛。对香味敏感的人不推荐。",
                helpfulCount: 5
              },
              {
                id: "7026135886:5",
                productId: "7026135886",
                rating: 1,
                date: "2026-10-16",
                option: "1.05L, 3개",
                seller: "쿠팡(주)",
                content: "용기 뚜껑이 파손되어 왔고 향도 제 취향이 아니었습니다. 교환은 번거로웠어요.",
                translation: "瓶盖破损到货，香味也不合我的喜好。换货很麻烦。",
                helpfulCount: 4
              },
              {
                id: "7026135886:6",
                productId: "7026135886",
                rating: 3,
                date: "2026-10-15",
                option: "1.05L, 3개",
                seller: "쿠팡(주)",
                content: "무난한 향이고 세탁 후 부드러움은 괜찮습니다. 특별히 좋거나 나쁘지 않아요.",
                translation: "香味中规中矩，洗后柔软度还可以。没有特别好或不好。",
                helpfulCount: 0
              }
            ]
          };
        }
        if (message.type === "REVIEWS_SAVE") {
          return { ok: true, data: { saved: message.reviews ? message.reviews.length : 0, total: message.reviews ? message.reviews.length : 0 } };
        }
        if (message.type === "TRANSLATE_TEXTS") {
          return { ok: true, data: (message.texts || []).map((text) => "中文翻译：" + text.slice(0, 30)) };
        }
        if (message.type === "EXPORT_DATA") {
          return { ok: true, data: { products: [] } };
        }
        return { ok: true, data: {} };
      },
      onMessage: { addListener: () => {} },
      openOptionsPage: () => {}
    },
    storage: {
      local: {
        get: (keys, callback) => {
          const result = {};
          if (typeof keys === "string") {
            if (Object.prototype.hasOwnProperty.call(store, keys)) result[keys] = store[keys];
          } else if (Array.isArray(keys)) {
            for (const key of keys) if (Object.prototype.hasOwnProperty.call(store, key)) result[key] = store[key];
          } else if (keys && typeof keys === "object") {
            for (const key of Object.keys(keys)) {
              result[key] = Object.prototype.hasOwnProperty.call(store, key) ? store[key] : keys[key];
            }
          }
          setTimeout(() => callback(result), 0);
        },
        set: (values, callback) => {
          Object.assign(store, values);
          if (callback) setTimeout(callback, 0);
        },
        remove: (keys, callback) => {
          if (Array.isArray(keys)) keys.forEach((key) => delete store[key]);
          else delete store[keys];
          if (callback) setTimeout(callback, 0);
        }
      },
      onChanged: { addListener: () => {} }
    },
    tabs: {
      query: async () => [
        {
          id: 1,
          url: "https://www.coupang.com/vp/products/7026135886",
          title: "Coupang"
        }
      ],
      sendMessage: async (id, message) => {
        if (message && message.type === "PING") {
          return { ok: true, data: { route: "detail", title: "다우니 초고농축 호텔 컬렉션 섬유유연제" } };
        }
        return { ok: true, data: {} };
      },
      create: async () => null
    }
  };
})();
