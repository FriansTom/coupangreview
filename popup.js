let allReviews = [];
let reviewFingerprints = new Set(); // ← 新增：用于去重
let isRecording = false;
let logLines = [];
let statistics = {
  totalReviews: 0,
  byRating: {1: 0, 2: 0, 3: 0, 4: 0, 5: 0},
  byDate: {}
};

function appendLog(message) {
  const now = new Date().toLocaleTimeString();
  const line = `[${now}] ${message}`;
  logLines.push(line);
  if (logLines.length > 50) logLines.shift();
  document.getElementById('log').textContent = logLines.join('\n');
}

function updateStatus() {
  const count = allReviews.length;
  document.getElementById('status').textContent = isRecording
    ? `🟢 记录中... 已捕获 ${count} 条`
    : `⏸️ 已暂停 | 共 ${count} 条`;
}

function updateStatisticsDisplay() {
  const statsDiv = document.getElementById('stats');
  if (!statsDiv) return;
  
  let statsHtml = '<h4>📊 统计信息</h4>';
  statsHtml += `<p><strong>总评论数:</strong> ${statistics.totalReviews}</p>`;
  statsHtml += '<p><strong>按评分分布:</strong></p><ul>';
  for (let i = 5; i >= 1; i--) {
    const count = statistics.byRating[i] || 0;
    statsHtml += `<li>${'★'.repeat(i)}: ${count} 条</li>`;
  }
  statsHtml += '</ul>';
  
  statsDiv.innerHTML = statsHtml;
}

function setupButtons() {
  document.getElementById('recordBtn')?.addEventListener('click', () => {
    if (!isRecording) {
      startRecording();
    } else {
      stopRecording();
    }
  });

  document.getElementById('exportBtn')?.addEventListener('click', exportToCSV);
  document.getElementById('clearBtn')?.addEventListener('click', clearAll);
  document.getElementById('filterBtn')?.addEventListener('click', showFilterOptions);
}

function showFilterOptions() {
  const filterDiv = document.getElementById('filterOptions');
  if (filterDiv) {
    filterDiv.style.display = filterDiv.style.display === 'block' ? 'none' : 'block';
  }
}

function startRecording() {
  chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
    const tab = tabs[0];
    if (!tab || !tab.url) {
      appendLog('❌ 无法获取当前页面 URL');
      return;
    }

    if (!tab.url.startsWith('https://www.coupang.com/vp/products/') &&
        !tab.url.match(/^https:\/\/[^\/]+\.coupang\.com\/vp\/products\//)) {
      appendLog('⚠️ 请在 Coupang 商品详情页使用本插件！');
      return;
    }

    isRecording = true;
    updateStatus();
    appendLog('用户点击"开始记录"');

    chrome.tabs.sendMessage(tab.id, { action: 'startObserving' }, (response) => {
      if (chrome.runtime.lastError) {
        appendLog('❌ 页面通信失败: ' + chrome.runtime.lastError.message);
      } else {
        appendLog('✅ 已通知页面开始监听评论');
      }
    });
  });
}

function stopRecording() {
  isRecording = false;
  updateStatus();
  appendLog('用户点击"停止记录"');
}

function exportToCSV() {
  if (allReviews.length === 0) {
    appendLog('⚠️ 无数据可导出');
    return;
  }

  const minRating = parseInt(document.getElementById('minRating')?.value) || 0;
  const maxRating = parseInt(document.getElementById('maxRating')?.value) || 5;
  const keyword = document.getElementById('keywordFilter')?.value.toLowerCase() || '';
  
  const filteredReviews = allReviews.filter(review => {
    const rating = parseInt(review.rating) || 0;
    const content = review.content.toLowerCase();
    return rating >= minRating && 
           rating <= maxRating && 
           (keyword === '' || content.includes(keyword));
  });

  if (filteredReviews.length === 0) {
    appendLog('⚠️ 筛选后无数据可导出');
    return;
  }

  const headers = ['日期', '评分', '选项', '评论标题', '评论内容'];
  const csvRows = [headers.join(',')];

  filteredReviews.forEach(review => {
    const row = [
      review.date || '',
      review.rating || '',
      `"${(review.option || '').replace(/"/g, '""')}"`,
      `"${(review.title || '').replace(/"/g, '""')}"`,
      `"${(review.content || '').replace(/"/g, '""')}"`
    ];
    csvRows.push(row.join(','));
  });

  const blob = new Blob([csvRows.join('\n')], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `coupang_reviews_${new Date().toISOString().slice(0,10)}.csv`;
  a.click();
  URL.revokeObjectURL(url);
  appendLog(`✅ 成功导出 ${filteredReviews.length} 条评论`);
}

function clearAll() {
  allReviews = [];
  reviewFingerprints = new Set(); // ← 清空指纹集
  statistics = {
    totalReviews: 0,
    byRating: {1: 0, 2: 0, 3: 0, 4: 0, 5: 0},
    byDate: {}
  };
  saveToStorage();
  updateStatus();
  updateStatisticsDisplay();
  appendLog('🗑️ 已清空所有记录');
}

function saveToStorage() {
  chrome.storage.local.set({ 
    reviews: allReviews, 
    fingerprints: Array.from(reviewFingerprints), // 可选：持久化指纹（本次暂不存）
    stats: statistics 
  });
}

function restoreFromStorage() {
  chrome.storage.local.get(['reviews', 'stats'], (result) => {
    if (Array.isArray(result.reviews)) {
      allReviews = result.reviews;
      // 注意：指纹不从存储恢复（避免跨会话误判），每次启动清空
      reviewFingerprints = new Set();
      allReviews.forEach(r => {
        const fp = [r.date || '', r.rating || '', r.option || '', r.title || '', r.content || ''].join('||');
        reviewFingerprints.add(fp);
      });
    }
    if (result.stats) {
      statistics = result.stats;
    }
    updateStatus();
    updateStatisticsDisplay();
    appendLog(`💾 从存储恢复 ${allReviews.length} 条记录`);
  });
}

// ====== 关键：带去重的消息接收 ======
chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  if (request.type === 'newReviews' && Array.isArray(request.reviews)) {
    let addedCount = 0;
    const uniqueReviews = [];

    for (const review of request.reviews) {
      const fp = [
        review.date || '',
        review.rating || '',
        review.option || '',
        review.title || '',
        review.content || ''
      ].join('||');

      if (!reviewFingerprints.has(fp)) {
        reviewFingerprints.add(fp);
        uniqueReviews.push(review);
        addedCount++;
      }
    }

    if (uniqueReviews.length > 0) {
      allReviews.push(...uniqueReviews);
      updateStatus();
      saveToStorage();
      appendLog(`📥 收到 ${uniqueReviews.length} 条新评论（过滤重复 ${request.reviews.length - uniqueReviews.length} 条）`);
    } else {
      appendLog(`📥 收到 ${request.reviews.length} 条评论，但全部重复，已忽略`);
    }
  }
  
  if (request.type === 'log' && typeof request.message === 'string') {
    appendLog(`📡 页面日志: ${request.message}`);
  }
  
  if (request.type === 'statisticsUpdate' && request.stats) {
    statistics = request.stats;
    updateStatisticsDisplay();
  }
});

document.addEventListener('DOMContentLoaded', () => {
  restoreFromStorage();
  setupButtons();
  updateStatisticsDisplay();
  appendLog('插件已加载 v1.8.3（含重复过滤）');
});