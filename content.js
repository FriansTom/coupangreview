// content.js v1.8.2 - 稳定兼容版
function sendLog(message) {
  chrome.runtime.sendMessage({ type: 'log', message });
}

let observer = null;
let isObserving = false;

// ====== 新增：安全提取文本内容 ======
function safeGetText(el) {
  return el ? el.textContent.trim().replace(/\s+/g, ' ') : '';
}

// ====== 核心：提取单条评论（带防御） ======
function extractReviewFromArticle(article) {
  try {
    // --- 日期 ---
    const dateElem = article.querySelector(
      ':scope > div:first-child div.twc-text-\\[14px\\]\\/\\[15px\\].twc-text-bluegray-700'
    );
    const date = safeGetText(dateElem);

    // --- 评分 ---
    const starIcons = article.querySelectorAll(':scope > div:first-child .twc-bg-full-star');
    const rating = starIcons.length.toString();

    // --- 选项（SKU）- 合并为单字段 ---
    const option = safeGetText(article.children[1]);

    // --- 评论标题 + 内容（智能分离）---
    let title = '';
    let content = '';

    // 尝试获取第4个div（新版结构）
    const contentDiv = article.querySelector(':scope > div:nth-child(4)');
    
    if (contentDiv) {
      // 提取所有直接文本节点（忽略br等）
      const directTexts = Array.from(contentDiv.childNodes)
        .filter(node => node.nodeType === Node.TEXT_NODE)
        .map(node => node.textContent.trim())
        .filter(text => text !== '');

      if (directTexts.length > 0) {
        const firstLine = directTexts[0];
        // 启发式判断：短文本（≤30字符）且不含句号/换行 → 视为标题
        if (firstLine.length <= 30 && !/[.。!?！？\n]/.test(firstLine)) {
          title = firstLine;
          content = directTexts.slice(1).join(' ');
        } else {
          content = directTexts.join(' ');
        }
      }
    }

    // --- 降级方案：如果没拿到内容，尝试旧选择器 ---
    if (!content) {
      const fallbackSpan = article.querySelector('span[translate="no"]');
      content = safeGetText(fallbackSpan);
    }

    // 至少要有内容或标题
    if (title || content) {
      return { date, rating, option, title, content };
    }
  } catch (e) {
    sendLog('⚠️ 解析某条评论时异常: ' + e.message);
  }
  return null;
}

// ====== 提取所有评论 ======
function extractReviews() {
  const articles = document.querySelectorAll('article.twc-border-b-\\[1px\\]');
  sendLog(`监听页面中共有 ${articles.length} 个评论容器`);

  const newReviews = [];
  for (const article of articles) {
    const review = extractReviewFromArticle(article);
    if (review) newReviews.push(review);
  }

  if (newReviews.length > 0) {
    sendLog(`✅ 成功提取 ${newReviews.length} 条有效评论`);
    chrome.runtime.sendMessage({ type: 'newReviews', reviews: newReviews });
    updateStatistics(newReviews);
  } else {
    sendLog('ℹ️ 未提取到有效评论');
  }

  return newReviews.length;
}

// ====== 统计更新（简化版）======
function updateStatistics(reviews) {
  const stats = { totalReviews: reviews.length, byRating: {1:0,2:0,3:0,4:0,5:0} };
  reviews.forEach(r => {
    const rate = parseInt(r.rating);
    if (rate >= 1 && rate <= 5) stats.byRating[rate]++;
  });
  chrome.runtime.sendMessage({ type: 'statisticsUpdate', stats });
}

// ====== 开始监听 DOM 变化 ======
function startObserving() {
  if (isObserving) return;
  isObserving = true;
  sendLog('监听页面评论区域变化...');

  extractReviews(); // 立即抓一次

  observer = new MutationObserver(() => {
    extractReviews();
  });

  const target = document.body || document.documentElement;
  if (target) {
    observer.observe(target, { childList: true, subtree: true });
  }
}

// ====== 停止监听 ======
function stopObserving() {
  if (observer) {
    observer.disconnect();
    observer = null;
  }
  isObserving = false;
  sendLog('监听页面已停止');
}

// ====== 消息接收 ======
chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  if (request.action === 'startObserving') {
    startObserving();
  } else if (request.action === 'stopObserving') {
    stopObserving();
  }
});

// ====== 初始化日志 ======
console.log('[Coupang Review Helper] content.js v1.8.2 loaded on:', window.location.href);
sendLog('监听页面已注入');