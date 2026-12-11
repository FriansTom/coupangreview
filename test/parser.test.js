const fs = require("fs");
const path = require("path");
const assert = require("assert");
const { JSDOM } = require("jsdom");

const root = path.resolve(__dirname, "..");
const parserSource = fs.readFileSync(path.join(root, "src/core/parser.js"), "utf8");

function load(html, url) {
  const dom = new JSDOM(html, {
    url,
    runScripts: "outside-only",
    pretendToBeVisual: true
  });
  dom.window.eval(parserSource);
  return { dom, parser: dom.window.CoupangLensParser };
}

const sample = fs
  .readdirSync(root)
  .find((name) => name.toLowerCase().endsWith(".html") && name.includes("쿠팡"));

assert(sample, "The saved Coupang detail HTML sample is required");

const detailUrl =
  "https://www.coupang.com/vp/products/7026135886?itemId=22992107728&vendorItemId=71805128377";
const detail = load(fs.readFileSync(path.join(root, sample), "utf8"), detailUrl);
const product = detail.parser.parseDetail(detail.dom.window.document, detailUrl);

assert.strictEqual(product.pageType, "detail");
assert.strictEqual(product.productId, "7026135886");
assert.strictEqual(product.vendorItemId, "71805128377");
assert.strictEqual(product.brand, "다우니");
assert.strictEqual(product.seller, "쿠팡");
assert.strictEqual(product.pageError, null);
assert.strictEqual(product.price, 15990);
assert.strictEqual(product.originalPrice, 23800);
assert.strictEqual(product.parentSales30d, 48481);
assert.strictEqual(product.rating, 4.8);
assert.strictEqual(product.reviewCount, 194950);
assert.strictEqual(product.optionCount, 4);
const reviews = detail.parser.collectReviews(
  detail.dom.window.document,
  product.productId,
  product.vendorItemId
);
assert(reviews.length >= 10);
assert.strictEqual(reviews[0].rating, 5);
assert(reviews[0].date.startsWith("2026-"));
assert(reviews[0].content.length > 20);
assert(reviews[0].id.startsWith(product.productId + ":"));
assert.strictEqual(product.smallCategory.name, "액체섬유유연제");
assert.strictEqual(product.smallCategoryId, "498017");
assert(product.categoryPathText.includes("생활용품"));
assert(product.isRocket);

const searchHtml = fs.readFileSync(path.join(root, "test/fixture-search.html"), "utf8");
const search = load(searchHtml, "https://www.coupang.com/np/search?q=test");
const cards = search.parser.collectSearchCards(search.dom.window.document);
assert.strictEqual(cards.length, 3);
assert.strictEqual(cards[0].productId, "1111111111");
assert.strictEqual(cards[0].vendorItemId, "2222222222");
assert.strictEqual(cards[0].price, 19900);
assert.strictEqual(cards[0].rating, 4.7);
assert.strictEqual(cards[0].reviewCount, 1234);
assert(cards[0].title.includes("테스트 무선 이어폰"));
assert.strictEqual(cards[1].price, 8900);
assert.strictEqual(cards[1].reviewCount, 98);
assert.strictEqual(cards[2].price, 31500);
assert.strictEqual(cards[2].reviewCount, 42);

const ordered = search.parser.extractOrderedProductIds(search.dom.window.document);
assert.strictEqual(ordered.join(","), "1111111111,3333333333,9999999999");
assert.strictEqual(search.parser.detectPage("https://www.coupang.com/np/search?q=test", search.dom.window.document), "search");
assert.strictEqual(detail.parser.detectPage(detailUrl, detail.dom.window.document), "detail");

const realSearchFile = fs
  .readdirSync(root)
  .find((name) => name.includes("kids bike") && name.endsWith(".html"));
if (realSearchFile) {
  const realSearch = load(
    fs.readFileSync(path.join(root, realSearchFile), "utf8"),
    "https://www.coupang.com/np/search?q=kids%20bike"
  );
  const realCards = realSearch.parser.collectSearchCards(realSearch.dom.window.document);
  assert.strictEqual(realCards.length, 60);
  assert.strictEqual(realCards[0].productId, "8849900345");
  assert.strictEqual(realCards[0].price, 169000);
  assert.strictEqual(realCards[0].rating, 4.5);
  assert.strictEqual(realCards[0].reviewCount, 83);
  assert(realCards[0].image.startsWith("https://thumbnail.coupangcdn.com/"));
  assert.strictEqual(realCards[2].price, 135210);
  assert.strictEqual(realCards[2].reviewCount, 551);
  console.log("PASS real search cards:", realCards.length);
}

const bikeFile = fs
  .readdirSync(root)
  .find((name) => name.includes("bike") && !name.includes("kids") && name.endsWith(".html"));
if (bikeFile) {
  const bike = load(
    fs.readFileSync(path.join(root, bikeFile), "utf8"),
    "https://www.coupang.com/np/search?q=bike"
  );
  const bikeCards = bike.parser.collectSearchCards(bike.dom.window.document);
  assert(bikeCards.length >= 60);
  assert.strictEqual(bikeCards[0].isAd, true);
  assert.strictEqual(bikeCards[0].searchRank, null);
  assert.strictEqual(bikeCards[2].isAd, false);
  assert.strictEqual(bikeCards[2].searchRank, 1);
  assert.strictEqual(bikeCards[3].searchRank, 2);

  // 自然排名必须连续：广告位和页面推荐模块都不能占号
  const natural = bikeCards.filter((card) => !card.isAd && !card.isPromo);
  natural.forEach((card, index) => {
    assert.strictEqual(card.searchRank, index + 1, "自然排名应从 1 连续编号，第 " + (index + 1) + " 个是 " + card.searchRank);
  });
  // 广告和推荐位没有自然排名，但保留页面位次
  bikeCards
    .filter((card) => card.isAd || card.isPromo)
    .forEach((card) => assert.strictEqual(card.searchRank, null));
  // 页面位次 - 自然位次 = 前面占位的广告数（页面推荐模块不参与 Coupang 自己的页面编号）
  natural.forEach((card) => {
    if (card.pageRank == null) return;
    const before = bikeCards
      .slice(0, bikeCards.indexOf(card))
      .filter((item) => item.isAd && item.pageRank != null).length;
    assert.strictEqual(card.pageRank - card.searchRank, before, "页面位次与自然位次应能对上广告位数量");
  });
  // 页面插入的「특가 / 함께 본 상품」模块不能被当成搜索结果
  assert(bikeCards.some((card) => card.isPromo), "应识别出页面推荐模块");
  console.log("PASS bike ads/rank badges:", bikeCards.length, "| 自然", natural.length, "| 广告", bikeCards.filter((c) => c.isAd).length, "| 推荐位", bikeCards.filter((c) => c.isPromo).length);
}

console.log("PASS detail:", product.title);
console.log("PASS search cards:", cards.length, "cards");
console.log("PASS ordered ids:", ordered.join(", "));

const blockedHtml = `<!doctype html><html><head><title>쿠팡</title></head><body>
  <h1>요청하신 페이지의 사용권한이 없습니다.</h1>
  <p>쿠팡을 찾아주신 고객님, 입력하신 페이지는 사용권한이 제한된 페이지입니다.</p>
</body></html>`;
const blocked = load(
  blockedHtml,
  "https://www.coupang.com/vp/products/9037361076?itemId=26513425176&vendorItemId=94965273050"
);
const blockedProduct = blocked.parser.parseDetail(blocked.dom.window.document, blocked.dom.window.location.href);
assert.strictEqual(blockedProduct.productId, "9037361076");
assert.strictEqual(blockedProduct.pageError, "access_denied");

console.log("PASS blocked page detection");
console.log("PASS all parser assertions");
