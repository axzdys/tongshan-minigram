const cloud = require('./utils/cloud.js');

App({
  globalData: {
    cloudReady: false
  },

  onLaunch: function () {
    // 提前初始化云开发，失败不阻塞使用（本地点餐仍然可用）
    this.globalData.cloudReady = cloud.init();
    // 预热：冷启动一次云函数并写入读缓存，之后切页直接先显，不再白屏等待
    cloud.warmup();
  },

  // 全局 JS 错误留痕：记下出错页面和时间，排查白屏/卡死时不用靠猜
  onError: function (err) {
    try {
      var pages = getCurrentPages();
      var route = pages.length ? pages[pages.length - 1].route : 'app';
      var logs = wx.getStorageSync('wb_error_log') || [];
      logs.unshift({ at: Date.now(), route: route, msg: String(err || '').slice(0, 300) });
      wx.setStorageSync('wb_error_log', logs.slice(0, 10));
    } catch (e) {}
    console.error('[app.onError]', err);
  },

  // 扫到旧预览码、页面改名时回首页，别停在白屏
  onPageNotFound: function (res) {
    console.warn('[app.onPageNotFound]', res && res.path);
    wx.switchTab({ url: '/pages/menu/menu' });
  }
});
