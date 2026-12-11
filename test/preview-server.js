const http = require("http");
const fs = require("fs");
const path = require("path");

const root = path.resolve(__dirname, "..");
const sample = fs
  .readdirSync(root)
  .find((name) => name.toLowerCase().endsWith(".html") && name.includes("쿠팡"));
if (!sample) throw new Error("saved Coupang HTML sample not found");
const sampleDir = path.join(root, path.basename(sample, ".html") + "_files");

const inject = (html) => {
  let output = html;
  if (!/<base\s/i.test(output)) {
    output = output.replace(/<head([^>]*)>/i, '<head$1><base href="/">');
  }

  // The saved page is a live React page. Running its original scripts against a
  // local origin makes Coupang show a maintenance screen, so keep the rendered
  // DOM + JSON-LD, remove the app scripts, and add a small state fixture.
  const ldBlocks = (output.match(/<script[^>]*type="application\/ld\+json"[^>]*>[\s\S]*?<\/script>/gi) || []).join("");
  output = output.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "");
  const statePayload = JSON.stringify(
    {
      socialProofNumUsers: 48481,
      numberOfReviews: 194950,
      seoRatingAverage: 4.8,
      brand: "다우니",
      leafCategoryInfo: {
        categoryId: 498017,
        name: "액체섬유유연제",
        parentsCategoryNames: ["세탁세제", "생활용품", "KAN", "HOME"]
      },
      badgeId: "ROCKET"
    }
  ).replace(/"/g, '\\"');
  const stateScript =
    '<script>self.__next_f = self.__next_f || []; self.__next_f.push([1,"' +
    statePayload +
    ' ' +
    "x".repeat(2200) +
    '"]);</script>';
  output = output.replace(/<\/head>/i, ldBlocks + stateScript + '<link rel="stylesheet" href="/src/content/styles.css"></head>');
  if (output.includes("mock-chrome.js")) return output;
  const scripts = [
    '<script src="/test/mock-chrome.js"></script>',
    '<script src="/src/core/parser.js"></script>',
    '<script src="/src/content/content.js"></script>'
  ].join("");
  output = output.replace(/<\/body>/i, scripts + "</body>");
  return output;
};

const detailHtml = inject(fs.readFileSync(path.join(root, sample), "utf8"));
const cleanDetailHtml = detailHtml.replace(
  /<script src="\/(?:test\/mock-chrome|src\/core\/parser|src\/content\/content)\.js"><\/script>/g,
  ""
);
const searchHtml = inject(fs.readFileSync(path.join(root, "test/fixture-search.html"), "utf8"));
const searchRemoveTestHtml = searchHtml.replace(
  /<\/body>/i,
  '<script>setTimeout(function(){document.querySelectorAll(".cl-search-card").forEach(function(card){card.remove()});},3000);</script></body>'
);
const realSearchFile = fs.readdirSync(root).find((name) => name.includes("kids bike") && name.endsWith(".html"));
const previewCss = fs.readFileSync(path.join(root, "test/preview.css"), "utf8");
const realSearchHtml = realSearchFile
  ? inject(fs.readFileSync(path.join(root, realSearchFile), "utf8"))
      .replace(/<\/head>/i, "<style>" + previewCss + "</style></head>")
      .replace(
        /<\/body>/i,
        '<script>setTimeout(function(){var l=document.querySelector("[class*=ProductList_productList]");if(l){document.body.innerHTML="";document.body.appendChild(l);}var demo=[["쿠팡","나리몽","#128","#12","≈4.8万人","≈1.2万单","2024-03-18"],["쿠팡","YVOLUTION","#342","#8","≈9,200人","≈4,600单","2023-11-02"],["쿠팡","옐로우콘","#56","#4","≈1.2万人","≈3,000单","2022-07-21"]];document.querySelectorAll(".cl-search-card").forEach(function(c,i){var d=demo[i%demo.length];var v=c.querySelectorAll(".cl-search-value");[["seller",d[0]],["brand",d[1]],["bigRank",d[2]],["smallRank",d[3]],["parentSales30d",d[4]],["skuSales30d",d[5]],["listedAt",d[6]]].forEach(function(p){var n=c.querySelector("[data-cl="+p[0]+"]");if(n){n.textContent=p[1];n.classList.add("est");}});var s=c.querySelector("[data-cl=status]");if(s){s.textContent="已补全";s.className="cl-search-status done";}});if(location.search.includes("scroll=1")){var c=document.querySelector(".cl-search-card");if(c)c.scrollIntoView({block:"center"});}},9500);</script></body>'
      )
  : searchHtml;
const cleanRealSearchHtml = realSearchHtml
  .replace(
    /<script src="\/(?:test\/mock-chrome|src\/core\/parser|src\/content\/content)\.js"><\/script>/g,
    ""
  )
  .replace(/<script>setTimeout\(function\(\)\{var l=[\s\S]*?<\/script>/, "");

const mime = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".svg": "image/svg+xml",
  ".woff": "font/woff",
  ".woff2": "font/woff2"
};

function standalonePage(relativePath, baseHref, scriptName) {
  let html = fs.readFileSync(path.join(root, relativePath), "utf8");
  html = html.replace(/<head([^>]*)>/i, '<head$1><base href="' + baseHref + '">');
  const marker = '<script src="' + scriptName + '"></script>';
  return html.replace(
    marker,
    '<script src="/test/mock-chrome.js"></script><script src="' + scriptName + '"></script>'
  );
}

const server = http.createServer((req, res) => {
  const requestUrl = new URL(req.url, "http://127.0.0.1");
  let pathname;
  try {
    pathname = decodeURIComponent(requestUrl.pathname);
  } catch (_error) {
    pathname = requestUrl.pathname;
  }

  if (pathname === "/popup-preview.html") {
    res.writeHead(200, { "Content-Type": mime[".html"] });
    res.end(standalonePage("src/popup/popup.html", "/src/popup/", "popup.js"));
    return;
  }
  if (pathname === "/options-preview.html") {
    res.writeHead(200, { "Content-Type": mime[".html"] });
    res.end(standalonePage("src/options/options.html", "/src/options/", "options.js"));
    return;
  }
  if (pathname === "/history-preview.html") {
    res.writeHead(200, { "Content-Type": mime[".html"] });
    res.end(standalonePage("src/history/history.html", "/src/history/", "history.js"));
    return;
  }
  if (pathname === "/reviews-preview.html") {
    res.writeHead(200, { "Content-Type": mime[".html"] });
    res.end(standalonePage("src/reviews/reviews.html", "/src/reviews/", "reviews.js"));
    return;
  }
  if (pathname === "/library-preview.html") {
    res.writeHead(200, { "Content-Type": mime[".html"] });
    res.end(standalonePage("src/library/library.html", "/src/library/", "library.js"));
    return;
  }
  if (pathname === "/" || pathname === "/np/search") {
    const useReal = requestUrl.searchParams.get("real") === "1";
    const useClean = requestUrl.searchParams.get("clean") === "1";
    const removeTest = requestUrl.searchParams.get("removeTest") === "1";
    res.writeHead(200, { "Content-Type": mime[".html"] });
    res.end(useReal ? (useClean ? cleanRealSearchHtml : realSearchHtml) : (removeTest ? searchRemoveTestHtml : searchHtml));
    return;
  }
  if (pathname === "/vp/products/7026135886") {
    const useClean = requestUrl.searchParams.get("clean") === "1";
    res.writeHead(200, { "Content-Type": mime[".html"] });
    res.end(useClean ? cleanDetailHtml : detailHtml);
    return;
  }
  if (pathname.startsWith("/src/") || pathname.startsWith("/test/") || pathname.startsWith("/icons/")) {
    const file = path.join(root, pathname.replace(/^\//, ""));
    if (fs.existsSync(file) && fs.statSync(file).isFile()) {
      res.writeHead(200, { "Content-Type": mime[path.extname(file).toLowerCase()] || "application/octet-stream" });
      fs.createReadStream(file).pipe(res);
      return;
    }
  }
  if (pathname.includes("_files/")) {
    const basename = path.basename(pathname);
    const file = path.join(sampleDir, basename);
    if (fs.existsSync(file) && fs.statSync(file).isFile()) {
      res.writeHead(200, { "Content-Type": mime[path.extname(file).toLowerCase()] || "application/octet-stream" });
      fs.createReadStream(file).pipe(res);
      return;
    }
  }
  res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
  res.end("not found: " + pathname);
});

const port = Number(process.env.PORT) || 8765;
server.listen(port, "127.0.0.1", () => {
  console.log("PREVIEW http://127.0.0.1:" + port + "/vp/products/7026135886");
  console.log("SEARCH  http://127.0.0.1:" + port + "/np/search?q=test");
});
