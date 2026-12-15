const store = require('../../utils/order-store.js');
const cloud = require('../../utils/cloud.js');
const recipeKit = require('../../utils/recipe-seed.js');
const menuImport = require('../../utils/menu-import.js');

Page({
  data: {
    dishCount: 0,       // 菜品总数（完整菜品数组放在 this._allDishes，不进 setData）
    dishes: [],          // 当前筛选下展示的菜品（精简字段）
    categories: [],      // [{ name, count }]
    catNames: [],
    filterCats: ['全部'],
    activeCategory: '全部',

    // 价格展示设置
    settings: { priceMode: 'show', priceText: '亲亲' },

    // 菜品表单
    showForm: false,
    catIndex: 0,
    form: { id: '', name: '', price: '', desc: '', category: '', image: '', emoji: '', hidePrice: false, priceText: '', recipeUrl: '', recipeIntro: '' },

    // 从菜谱网站导入
    showImport: false,
    importUrl: '',
    importing: false,

    // 自动完善
    enriching: false,
    fillingRecipeId: '',   // 正在给哪道菜单独补菜谱（行内按钮显示「生成中…」）
    // 补全方式选择：页面内弹层，不依赖系统 ActionSheet（系统弹层容易被忽略/被 loading 挡住）
    fillPicker: { show: false, scope: 'batch', name: '', opts: [], needImage: 0, needRecipe: 0 },

    // 换一张：候选图面板
    showImages: false,
    imagePanel: { name: '', dishId: '', formMode: false, images: [], titles: [], sources: [], page: 0, seen: [], loading: false },

    // 文件批量导入
    showFileImport: false,
    fileImport: { text: '', filename: '', format: '', count: 0, items: [], errors: [], mode: 'update', loading: false },

    // 直接查看内置做法
    showRecipe: false,
    recipeView: { name: '', kind: 'none', kindLabel: '', lines: [], url: '', showLink: false, isFallback: false },

    // 分类表单（新增 / 改名）
    showCatForm: false,
    catForm: { mode: 'add', oldName: '', name: '', fromDish: false }
  },

  onShow: function () {
    this.load();
  },

  load: function () {
    var self = this;
    // 走读缓存：进页面先同步显上次的菜单，不再白等 0.5 秒；后台需要时才刷
    return cloud.refresh(
      function () { return store.getMenuBundle(); },
      'getMenu',
      function (bundle) { self.renderBundle(bundle); },
      function () {}
    );
  },

  // 写操作后调用：清掉菜单缓存再拉，保证不会显示改之前的旧数据
  reload: function () {
    cloud.invalidate('getMenu');
    return this.load();
  },

  renderBundle: function (bundle) {
    var self = this;
    return store.getSettings().then(function (settings) {
      var cats = bundle.categories || [];
      var menu = (bundle.menu || []).map(function (d) {
        return Object.assign({}, d, { kindLabel: recipeKit.kindLabel(d) });
      });
      var counts = {};
      menu.forEach(function (d) {
        counts[d.category] = (counts[d.category] || 0) + 1;
      });
      var filterCats = ['全部'].concat(cats);
      var active = filterCats.indexOf(self.data.activeCategory) >= 0 ? self.data.activeCategory : '全部';
      // 完整菜品（含菜谱正文、候选图）只放实例变量，不参与 setData / 渲染层传输
      self._allDishes = menu;
      self.setData({
        categories: cats.map(function (name) { return { name: name, count: counts[name] || 0 }; }),
        catNames: cats,
        filterCats: filterCats,
        dishCount: menu.length,
        settings: settings
      });
      self.applyFilter(active);
    });
  },

  // ===== 价格展示设置 =====
  onPriceMode: function (e) {
    var mode = e.currentTarget.dataset.mode;
    var self = this;
    store.saveSettings({ priceMode: mode }).then(function (s) {
      self.setData({ settings: s });
      wx.showToast({ title: mode === 'show' ? '已显示价格' : (mode === 'hide' ? '已隐藏价格' : '已换成自定义文案'), icon: 'none' });
    });
  },

  onGlobalPriceText: function (e) {
    this.setData({ 'settings.priceText': e.detail.value });
  },

  // 输入完成时落库
  saveGlobalPriceText: function () {
    var text = (this.data.settings.priceText || '').trim() || '亲亲';
    var self = this;
    store.saveSettings({ priceText: text }).then(function (s) {
      self.setData({ settings: s });
      wx.showToast({ title: '已保存', icon: 'none' });
    });
  },

  applyFilter: function (cat) {
    var all = this._allDishes || [];
    var src = cat === '全部' ? all : all.filter(function (d) { return d.category === cat; });
    // 只传列表真正用到的字段：菜谱正文（可能上千字）、链接、候选图都不进 setData
    var list = src.map(function (d) {
      return {
        id: d.id, name: d.name, category: d.category, price: d.price,
        hidePrice: d.hidePrice, priceText: d.priceText, kindLabel: d.kindLabel,
        desc: d.desc, emoji: d.emoji, image: d.image, available: d.available,
        needRecipe: !String(d.recipeUrl || '').trim() && !String(d.recipeIntro || '').trim()
      };
    });
    this.setData({ activeCategory: cat, dishes: list });
  },

  onFilter: function (e) {
    this.applyFilter(e.currentTarget.dataset.cat);
  },

  // ============ 菜品 ============
  openForm: function () {
    if (!this.data.catNames.length) {
      wx.showToast({ title: '先建一个分类', icon: 'none' });
      this.openAddCat();
      return;
    }
    var cat = this.data.activeCategory !== '全部' ? this.data.activeCategory : this.data.catNames[0];
    this.setData({
      showForm: true,
      catIndex: Math.max(0, this.data.catNames.indexOf(cat)),
      form: {
        id: '', name: '', price: '', desc: '', category: cat,
        image: '', emoji: '', hidePrice: false, priceText: '',
        recipeUrl: '', recipeIntro: ''
      }
    });
  },

  editDish: function (e) {
    var id = e.currentTarget.dataset.id;
    var d = this._allDishes.find(function (x) { return x.id === id; });
    if (!d) return;
    this.setData({
      showForm: true,
      catIndex: Math.max(0, this.data.catNames.indexOf(d.category)),
      form: {
        id: d.id,
        name: d.name,
        price: String(d.price),
        desc: d.desc || '',
        category: d.category,
        image: d.image || '',
        emoji: d.emoji || '',
        hidePrice: d.hidePrice === true,
        priceText: d.priceText || '',
        recipeUrl: d.recipeUrl || '',
        recipeIntro: d.recipeIntro || ''
      }
    });
  },

  closeForm: function () {
    this.setData({ showForm: false });
  },

  onName: function (e) { this.setData({ 'form.name': e.detail.value }); },
  onPrice: function (e) { this.setData({ 'form.price': e.detail.value }); },
  onDesc: function (e) { this.setData({ 'form.desc': e.detail.value }); },
  onRecipeUrl: function (e) { this.setData({ 'form.recipeUrl': e.detail.value }); },

  // 管理页预览做法：和点餐页共用同一套 buildView，判定不会两边不一致
  viewRecipe: function (e) {
    var id = e.currentTarget.dataset.id;
    var d = this._allDishes.find(function (x) { return x.id === id; });
    if (!d) return;
    this.setData({ showRecipe: true, recipeView: recipeKit.buildView(d) });
  },

  // 显式恢复出厂模板：只给「做法内容为空」的菜填空，不覆盖写过的内容、不新增菜
  restoreSeed: function () {
    var self = this;
    wx.showModal({
      title: '重新导入出厂菜谱',
      content: '只给「菜谱内容」为空的菜填回模板，不会覆盖你已经写过的做法，也不会新增菜。继续吗？',
      confirmColor: '#ff6b35',
      success: function (res) {
        if (!res.confirm) return;
        store.restoreRecipeSeed().then(function () {
          return self.reload();
        }).then(function () {
          wx.showToast({ title: '已补全空的做法', icon: 'success' });
        }).catch(function (err) {
          wx.showToast({ title: (err && err.message) || '导入失败', icon: 'none' });
        });
      }
    });
  },

  closeRecipe: function () { this.setData({ showRecipe: false }); },

  copyRecipeLink: function () {
    var url = this.data.recipeView.url;
    if (!url) return;
    wx.setClipboardData({ data: url, success: function () {
      wx.showToast({ title: '链接已复制', icon: 'success' });
    } });
  },
  onRecipeIntro: function (e) { this.setData({ 'form.recipeIntro': e.detail.value }); },

  // ============ 自动完善（多张候选图 + 简介 + 菜谱内容） ============
  // ============ 补全方式选择 ============
  // 两个入口都走这里：菜品卡片头「✨ 补全图 / 菜谱」（批量）、表单「✨ 自动完善」（单道菜）。
  // 用页面内弹层而不是 wx.showActionSheet：位置固定、能显示缺多少、好点也好关。
  openFillPicker: function (scope, name) {
    var all = this._allDishes || [];
    var needImage = 0, needRecipe = 0;
    all.forEach(function (d) {
      if (!d.image) needImage++;
      if (!String(d.recipeUrl || '').trim() && !String(d.recipeIntro || '').trim()) needRecipe++;
    });
    var isBatch = scope === 'batch';
    var opts = [
      { mode: 'image', icon: '🖼', title: '只补图片',
        desc: isBatch ? (needImage + ' 道菜还没图 · 只找图，不写做法') : '只找图，给出多张候选，做法不动' },
      { mode: 'recipe', icon: '📖', title: '只补菜谱',
        desc: isBatch ? (needRecipe + ' 道菜还没做法 · 不联网搜图，几秒就好') : '只把做法写进下面的框，不动已挑好的图' },
      { mode: 'all', icon: '✨', title: '图和菜谱都补',
        desc: isBatch ? '一次把缺的图和做法都补上' : '搜图 + 抓简介 + 写做法' }
    ];
    this.setData({
      fillPicker: {
        show: true, scope: scope, name: name || '',
        opts: opts, needImage: needImage, needRecipe: needRecipe
      }
    });
  },

  closeFillPicker: function () {
    this.setData({ 'fillPicker.show': false });
  },

  onFillPick: function (e) {
    var mode = e.currentTarget.dataset.mode;
    var scope = this.data.fillPicker.scope;
    this.setData({ 'fillPicker.show': false });
    if (scope === 'form') this.runFormFill(mode);
    else this.runAutoFill(mode);
  },

  // 表单里用：填了菜名，先选补全方式再执行
  autoFillForm: function () {
    var name = (this.data.form.name || '').trim();
    if (!name) {
      wx.showToast({ title: '先填菜名再自动完善', icon: 'none' });
      return;
    }
    if (this.data.enriching || this.data.fillingRecipeId) return;
    this.openFillPicker('form', name);
  },

  // 表单里选中某种方式后执行：只填「空着」的字段，绝不覆盖用户写过的内容；
  // 也绝不写 recipeUrl（否则会变成外部做法）。
  runFormFill: function (mode) {
    var name = (this.data.form.name || '').trim();
    if (!name) return;
    if (this.data.enriching) return;
    // 「只补菜谱」走独立路径：带覆盖确认、只写做法框、不碰图片
    if (mode === 'recipe') {
      this.fillFormRecipe();
      return;
    }
    var withImage = mode === 'image' || mode === 'all';
    var withIntro = mode === 'all';
    var withRecipe = mode === 'all';
    var self = this;
    this.setData({ enriching: true });
    wx.showLoading({ title: '补全中…', mask: true });
    store.enrichDish(name, {
      withImage: withImage, withIntro: withIntro, withRecipe: withRecipe
    }).then(function (r) {
      wx.hideLoading();
      self.setData({ enriching: false });
      var patch = {};
      if (r.image) patch['form.image'] = r.image;
      if (r.intro && !(self.data.form.desc || '').trim()) patch['form.desc'] = r.intro.slice(0, 30);
      if (r.recipeIntro && !(self.data.form.recipeIntro || '').trim()) patch['form.recipeIntro'] = r.recipeIntro;
      // 候选图先存进面板：点「换一张」秒开，不必再等一次网络
      patch.imagePanel = {
        name: name, dishId: '', formMode: true,
        images: r.images || (r.image ? [r.image] : []),
        titles: r.titles || [],
        sources: r.sources || [], page: 0,
        seen: (r.sources || []).slice(), loading: false
      };
      self.setData(patch);
      var tip = mode === 'image'
        ? (r.image ? '已补图，可点「换一张」再挑' : '没搜到图')
        : (r.recipeIntro ? '图和做法都补全了' : (r.image ? '已自动补图' : '没搜到内容'));
      wx.showToast({ title: tip, icon: 'none' });
    }).catch(function (err) {
      wx.hideLoading();
      self.setData({ enriching: false });
      wx.showToast({ title: (err && err.message) || '自动完善失败', icon: 'none' });
    });
  },

  // 表单里「只补做法」：不搜图、不抓简介，也不动已经挑好的图，只往菜谱内容框里写
  fillFormRecipe: function () {
    var name = (this.data.form.name || '').trim();
    if (!name) {
      wx.showToast({ title: '先填菜名再补做法', icon: 'none' });
      return;
    }
    if (this.data.enriching || this.data.fillingRecipeId) return;
    var self = this;
    var hasIntro = !!String(this.data.form.recipeIntro || '').trim();
    var hasUrl = !!String(this.data.form.recipeUrl || '').trim();

    var go = function () {
      self.setData({ enriching: true });
      wx.showLoading({ title: '正在生成做法…', mask: true });
      store.enrichDish(name, { withImage: false, withIntro: false, withRecipe: true })
        .then(function (r) {
          wx.hideLoading();
          self.setData({ enriching: false });
          var text = String((r && r.recipeIntro) || '').trim();
          if (!text) {
            wx.showToast({ title: '没生成出合适做法，可手动填写', icon: 'none' });
            return;
          }
          var patch = { 'form.recipeIntro': text };
          if (hasUrl) patch['form.recipeUrl'] = '';   // 有链接会变成外部做法，生成的内容看不见
          self.setData(patch);
          wx.showToast({ title: hasUrl ? '已补做法并清掉链接，记得保存' : '已补做法，记得保存', icon: 'none' });
        })
        .catch(function (err) {
          wx.hideLoading();
          self.setData({ enriching: false });
          wx.showToast({ title: (err && err.message) || '生成失败', icon: 'none' });
        });
    };

    if (hasIntro || hasUrl) {
      wx.showModal({
        title: '重新生成做法？',
        content: hasUrl
          ? '当前填了外部链接，生成的做法不会显示。确认后会清掉链接、改成内置做法。'
          : '会替换框里已经写好的做法内容，且不可撤销。',
        confirmText: '重新生成',
        confirmColor: '#ff6b35',
        success: function (res) { if (res.confirm) go(); }
      });
    } else {
      go();
    }
  },

  // 批量补全：先弹出页面内的三选一（只补图 / 只补菜谱 / 都补），
  // 分开后不必为了补做法而白搜 12 张图
  autoFillMissing: function () {
    if (this.data.enriching) return;
    this.openFillPicker('batch');
  },

  // mode = image | recipe | all
  runAutoFill: function (mode) {
    var self = this;
    var isImage = mode === 'image' || mode === 'all';
    var isRecipe = mode === 'recipe' || mode === 'all';
    var missing = this._allDishes.filter(function (d) {
      // 外部做法（有链接）即使补了 recipeIntro 也不会显示，跳过，别白生成
      var needRecipe = isRecipe && !String(d.recipeUrl || '').trim() && !String(d.recipeIntro || '').trim();
      var needImage = isImage && !d.image;
      return needRecipe || needImage;
    });
    if (!missing.length) {
      wx.showToast({ title: '没有需要补全的菜', icon: 'none' });
      return;
    }
    var list = missing.slice(0, 30); // 一次最多 30 道，防超时
    var modeText = mode === 'image' ? '图片' : (mode === 'recipe' ? '菜谱' : '图片和菜谱');
    wx.showModal({
      title: '自动补全' + modeText,
      content: '共 ' + missing.length + ' 道菜需要补' + modeText + '，自动搜图 / 生成做法。已写过的做法和挑好的图不会被覆盖，一次最多 30 道。开始吗？',
      confirmColor: '#ff6b35',
      success: function (res) {
        if (!res.confirm) return;
        self.setData({ enriching: true });
        wx.showLoading({ title: '0/' + list.length, mask: true });
        var cursor = 0, finished = 0, imgCount = 0, recipeCount = 0;
        var patches = [];
        var runOne = function () {
          if (cursor >= list.length) return Promise.resolve();
          var d = list[cursor++];
          return store.enrichDish(d.name, {
            withImage: isImage,
            withIntro: mode === 'all',
            withRecipe: isRecipe
          }).then(function (r) {
            var item = { name: d.name, category: d.category };
            if (isImage && !d.image && r.image) { item.image = r.image; imgCount++; }
            if (mode === 'all' && !(d.desc || '').trim() && r.intro) item.desc = r.intro.slice(0, 30);
            if (isRecipe && !String(d.recipeUrl || '').trim() && !(d.recipeIntro || '').trim() && r.recipeIntro) {
              item.recipeIntro = r.recipeIntro; recipeCount++;
            }
            if (Object.keys(item).length > 2) patches.push(item);
          }).catch(function () {
            // 单道失败跳过，不影响其它菜
          }).then(function () {
            finished++;
            wx.showLoading({ title: finished + '/' + list.length, mask: true });
            return runOne();
          });
        };
        var workers = [runOne(), runOne()]; // 2 路并发
        Promise.all(workers).then(function () {
          return patches.length ? store.importDishes(patches, 'update') : null;
        }).then(function () {
          wx.hideLoading();
          self.setData({ enriching: false });
          self.reload();
          var tip = mode === 'image' ? ('补图 ' + imgCount + ' 道')
            : (mode === 'recipe' ? ('补做法 ' + recipeCount + ' 道')
              : ('补图 ' + imgCount + ' 道 · 补做法 ' + recipeCount + ' 道'));
          wx.showToast({ title: tip, icon: 'none' });
        }).catch(function (err) {
          wx.hideLoading();
          self.setData({ enriching: false });
          wx.showToast({ title: (err && err.message) || '补全失败', icon: 'none' });
        });
      }
    });
  },

  // 单道菜补菜谱：缺做法时点一下直接生成并落库；已有做法时先确认再替换。
  // 只生成菜谱（withImage:false），不再顺带搜 12 张图 —— 快且不动已经挑好的图。
  fillRecipe: function (e) {
    var id = e.currentTarget.dataset.id;
    var d = (this._allDishes || []).find(function (x) { return x.id === id; });
    if (!d) return;
    if (this.data.fillingRecipeId || this.data.enriching) return;
    var self = this;
    var hasUrl = !!String(d.recipeUrl || '').trim();
    var hasIntro = !!String(d.recipeIntro || '').trim();

    var go = function () {
      self.setData({ fillingRecipeId: id });
      wx.showLoading({ title: '正在生成做法…', mask: true });
      store.enrichDish(d.name, { withImage: false, withIntro: false, withRecipe: true })
        .then(function (r) {
          wx.hideLoading();
          self.setData({ fillingRecipeId: '' });
          var text = String((r && r.recipeIntro) || '').trim();
          if (!text) {
            wx.showToast({ title: '没生成出合适做法，可在「编辑」里手动填', icon: 'none' });
            return null;
          }
          // 外部做法要改成内置做法才看得见生成的内容，必须用户明确同意过才清链接
          var patch = { recipeIntro: text };
          if (hasUrl) patch.recipeUrl = '';
          return store.updateDish(id, patch).then(function () { return self.reload(); }).then(function () {
            wx.showToast({ title: hasUrl ? '已换成内置做法' : '做法已补全', icon: 'success' });
          });
        })
        .catch(function (err) {
          wx.hideLoading();
          self.setData({ fillingRecipeId: '' });
          wx.showToast({ title: (err && err.message) || '生成失败', icon: 'none' });
        });
    };

    if (hasIntro || hasUrl) {
      wx.showModal({
        title: '重新生成「' + d.name + '」的做法？',
        content: hasUrl
          ? '这道菜现在是「外部做法」（带链接），生成的做法不会显示。确认后会清掉链接、改成内置做法。'
          : '会替换当前已写的做法内容，且不可撤销。不满意可以再点一次重新生成。',
        confirmText: '重新生成',
        confirmColor: '#ff6b35',
        success: function (res) { if (res.confirm) go(); }
      });
    } else {
      go();
    }
  },

  // ============ 换一张：候选图面板 ============
  openSwapImages: function (e) {
    var id = e.currentTarget.dataset.id;
    var d = this._allDishes.find(function (x) { return x.id === id; });
    if (!d) return;
    this.setData({
      showImages: true,
      imagePanel: { name: d.name, dishId: id, formMode: false, images: [], titles: [], sources: [], page: 0, seen: [], loading: false }
    });
    this.fetchCandidates(0);
  },

  swapFormImage: function () {
    var name = (this.data.form.name || '').trim();
    if (!name) {
      wx.showToast({ title: '先填菜名再换图', icon: 'none' });
      return;
    }
    var p = this.data.imagePanel;
    // 「自动完善」已经拿过一批候选图，直接复用，点开就有，不用再联网
    if (p.formMode && p.name === name && p.images && p.images.length) {
      this.setData({ showImages: true });
      return;
    }
    this.setData({
      showImages: true,
      imagePanel: { name: name, dishId: '', formMode: true, images: [], titles: [], sources: [], page: 0, seen: [], loading: false }
    });
    this.fetchCandidates(0);
  },

  fetchCandidates: function (page) {
    var self = this;
    if (this.data.imagePanel.loading) return;
    this.setData({ 'imagePanel.loading': true, 'imagePanel.page': page });
    store.swapDishImages(this.data.imagePanel.name, {
      page: page,
      exclude: this.data.imagePanel.seen
    }).then(function (r) {
      var seen = self.data.imagePanel.seen.concat(r.sources || []).slice(-60);
      self.setData({
        'imagePanel.loading': false,
        'imagePanel.images': r.images || [],
        'imagePanel.titles': r.titles || [],
        'imagePanel.sources': r.sources || [],
        'imagePanel.seen': seen
      });
      if (!(r.images || []).length) wx.showToast({ title: '没搜到更多图片', icon: 'none' });
    }).catch(function (err) {
      self.setData({ 'imagePanel.loading': false });
      wx.showToast({ title: (err && err.message) || '换图失败', icon: 'none' });
    });
  },

  nextImageBatch: function () {
    this.fetchCandidates((this.data.imagePanel.page || 0) + 1);
  },

  pickCandidate: function (e) {
    var url = e.currentTarget.dataset.src;
    if (!url) return;
    var p = this.data.imagePanel;
    var self = this;
    if (p.formMode) {
      this.setData({ 'form.image': url, showImages: false });
      wx.showToast({ title: '已换图，记得点保存', icon: 'none' });
      return;
    }
    wx.showLoading({ title: '保存中…', mask: true });
    store.updateDish(p.dishId, { image: url }).then(function () {
      wx.hideLoading();
      self.setData({ showImages: false });
      return self.reload();
    }).then(function () {
      wx.showToast({ title: '已换图', icon: 'success' });
    }).catch(function (err) {
      wx.hideLoading();
      wx.showToast({ title: (err && err.message) || '保存失败', icon: 'none' });
    });
  },

  closeImages: function () { this.setData({ showImages: false }); },

  // ============ 文件批量导入菜品 + 菜谱 ============
  openFileImport: function () {
    this.setData({
      showFileImport: true,
      fileImport: { text: '', filename: '', format: '', count: 0, items: [], errors: [], mode: 'update', loading: false }
    });
  },

  closeFileImport: function () { this.setData({ showFileImport: false }); },

  onImportText: function (e) {
    this.setData({ 'fileImport.text': e.detail.value, 'fileImport.format': '', 'fileImport.count': 0, 'fileImport.items': [], 'fileImport.errors': [] });
  },

  copyImportTemplate: function (e) {
    var kind = (e.currentTarget.dataset.kind) || 'csv';
    var tpl = kind === 'txt' ? menuImport.TEMPLATE_TXT : (kind === 'json' ? menuImport.TEMPLATE_JSON : menuImport.TEMPLATE_CSV);
    var self = this;
    wx.setClipboardData({
      data: tpl,
      success: function () {
        self.setData({ 'fileImport.text': tpl, 'fileImport.filename': 'template.' + kind });
        wx.showToast({ title: '模板已复制，也填进输入框了', icon: 'none' });
      }
    });
  },

  // 从微信聊天里选文件（json / csv / tsv / txt）；开发者工具可用粘贴框代替
  chooseImportFile: function () {
    var self = this;
    if (!wx.chooseMessageFile) {
      wx.showToast({ title: '请用下面的粘贴框，或复制模板', icon: 'none' });
      return;
    }
    wx.chooseMessageFile({
      count: 1,
      type: 'file',
      extension: ['json', 'csv', 'tsv', 'txt'],
      success: function (res) {
        var f = res.tempFiles && res.tempFiles[0];
        if (!f) return;
        var text = '';
        try {
          text = wx.getFileSystemManager().readFileSync(f.path, 'utf8');
        } catch (err) {
          wx.showToast({ title: '读不到这个文件，试试粘贴内容', icon: 'none' });
          return;
        }
        self.setData({ 'fileImport.text': text, 'fileImport.filename': f.name || 'import.txt' });
        self.parseImport();
      },
      fail: function () {}
    });
  },

  parseImport: function () {
    var text = this.data.fileImport.text || '';
    if (!text.trim()) {
      wx.showToast({ title: '先选文件或粘贴内容', icon: 'none' });
      return;
    }
    try {
      var r = menuImport.parse(text, this.data.fileImport.filename);
      this.setData({
        'fileImport.format': r.format,
        'fileImport.count': r.count,
        'fileImport.items': r.items,
        'fileImport.errors': r.errors.slice(0, 5)
      });
      wx.showToast({ title: '解析出 ' + r.count + ' 道菜', icon: 'none' });
    } catch (err) {
      this.setData({ 'fileImport.format': '', 'fileImport.count': 0, 'fileImport.items': [], 'fileImport.errors': [(err && err.message) || '解析失败'] });
      wx.showToast({ title: (err && err.message) || '解析失败', icon: 'none' });
    }
  },

  setImportMode: function (e) {
    this.setData({ 'fileImport.mode': e.currentTarget.dataset.mode });
  },

  confirmImport: function () {
    var fi = this.data.fileImport;
    if (!fi.items.length) {
      wx.showToast({ title: '先点「解析预览」', icon: 'none' });
      return;
    }
    if (fi.loading) return;
    var self = this;
    this.setData({ 'fileImport.loading': true });
    wx.showLoading({ title: '导入中…', mask: true });
    store.importDishes(fi.items, fi.mode).then(function (r) {
      wx.hideLoading();
      self.setData({ showFileImport: false, 'fileImport.loading': false });
      self.reload();
      wx.showModal({
        title: '导入完成',
        content: '新增 ' + r.added + ' 道、更新 ' + r.updated + ' 道、跳过 ' + r.skipped + ' 道，新增分类 ' + r.newCats + ' 个。导入的都是普通数据，随时可以在这里改或删。',
        showCancel: false
      });
    }).catch(function (err) {
      wx.hideLoading();
      self.setData({ 'fileImport.loading': false });
      wx.showToast({ title: (err && err.message) || '导入失败', icon: 'none' });
    });
  },

  // ============ 从菜谱网站导入 ============
  openImport: function () {
    this.setData({ showImport: true, importUrl: '' });
  },

  closeImport: function () {
    this.setData({ showImport: false });
  },

  onImportUrl: function (e) {
    this.setData({ importUrl: e.detail.value });
  },

  doImport: function () {
    var url = (this.data.importUrl || '').trim();
    if (url.indexOf('http') !== 0) {
      wx.showToast({ title: '粘贴 http(s) 开头的菜谱链接', icon: 'none' });
      return;
    }
    if (!this.data.catNames.length) {
      wx.showToast({ title: '先建一个分类', icon: 'none' });
      return;
    }
    var self = this;
    this.setData({ importing: true });
    store.fetchRecipe(url).then(function (r) {
      self.setData({ importing: false, showImport: false });
      var cat = self.data.activeCategory !== '全部' ? self.data.activeCategory : self.data.catNames[0];
      self.setData({
        showForm: true,
        catIndex: Math.max(0, self.data.catNames.indexOf(cat)),
        form: {
          id: '',
          name: (r && r.name) || '',
          price: '',
          desc: (r && r.intro) || '',
          category: cat,
          image: (r && r.image) || '',
          emoji: '🍽',
          hidePrice: false,
          priceText: '',
          recipeUrl: (r && r.url) || url,
          recipeIntro: (r && r.intro) || ''
        }
      });
      wx.showToast({ title: '已导入，检查后保存', icon: 'none' });
    }).catch(function (err) {
      self.setData({ importing: false });
      // 抓取失败也打开表单，让用户手动填
      var cat = self.data.activeCategory !== '全部' ? self.data.activeCategory : self.data.catNames[0];
      wx.showModal({
        title: '抓取失败',
        content: (err && err.message) || '这个网站可能不支持。可以先建菜品，手动贴菜谱链接。',
        showCancel: true,
        cancelText: '取消',
        confirmText: '手动填',
        success: function (res) {
          if (res.confirm) {
            self.setData({
              showForm: true,
              catIndex: Math.max(0, self.data.catNames.indexOf(cat)),
              form: {
                id: '', name: '', price: '', desc: '', category: cat,
                image: '', emoji: '🍽', hidePrice: false, priceText: '',
                recipeUrl: url, recipeIntro: ''
              }
            });
          }
        }
      });
    });
  },

  // 单品隐藏价格
  onHidePrice: function (e) {
    this.setData({ 'form.hidePrice': e.detail.value });
  },

  // 单品自定义价格文案（留空 = 跟随全局）
  onDishPriceText: function (e) {
    this.setData({ 'form.priceText': e.detail.value });
  },

  onCat: function (e) {
    var i = Number(e.detail.value);
    this.setData({ catIndex: i, 'form.category': this.data.catNames[i] });
  },

  // 表单里直接新建分类
  addCatFromForm: function () {
    this.setData({
      showCatForm: true,
      catForm: { mode: 'add', oldName: '', name: '', fromDish: true }
    });
  },

  chooseImage: function () {
    var self = this;
    wx.chooseMedia({
      count: 1,
      mediaType: ['image'],
      sizeType: ['compressed'],
      sourceType: ['album', 'camera'],
      success: function (res) {
        var file = res.tempFiles && res.tempFiles[0];
        if (!file) return;
        // 上传前会 wx.compressImage（quality 70）压小，原图上限放宽到 10MB，大图不再直接被拒
        if (file.size && file.size > 10 * 1024 * 1024) {
          wx.showToast({ title: '图片别超过 10MB', icon: 'none' });
          return;
        }
        store.saveDishImage(file.tempFilePath).then(function (saved) {
          var old = self.data.form.image;
          if (old && old !== saved) store.removeDishImage(old);
          self.setData({ 'form.image': saved });
        }).catch(function () {
          wx.showToast({ title: '图片保存失败，换一张试试', icon: 'none' });
        });
      },
      fail: function () {}
    });
  },

  clearImage: function () {
    var old = this.data.form.image;
    if (old) store.removeDishImage(old);
    this.setData({ 'form.image': '' });
  },

  saveDish: function () {
    var f = this.data.form;
    var name = (f.name || '').trim();
    if (!name) {
      wx.showToast({ title: '先填菜名', icon: 'none' });
      return;
    }
    // 价格可以不填（家庭用通常不看钱），不填按 0 记录
    var priceText = (f.price === '' || f.price === undefined) ? 0 : Number(f.price);
    var price = Number(priceText);
    if (isNaN(price) || price < 0) {
      wx.showToast({ title: '价格填个数字，或留空', icon: 'none' });
      return;
    }
    if (!f.category) {
      wx.showToast({ title: '先选分类', icon: 'none' });
      return;
    }

    var payload = {
      name: name,
      price: price,
      desc: (f.desc || '').trim(),
      category: f.category,
      image: f.image || '',
      emoji: f.emoji || '🍽',
      hidePrice: !!f.hidePrice,
      priceText: (f.priceText || '').trim(),
      recipeUrl: (f.recipeUrl || '').trim(),
      recipeIntro: (f.recipeIntro || '').trim()
    };

    var self = this;
    var isEdit = !!f.id;
    var task = isEdit ? store.updateDish(f.id, payload) : store.addDish(payload);
    task.then(function () {
      self.setData({ showForm: false });
      return self.reload();
    }).then(function () {
      wx.showToast({ title: isEdit ? '已保存' : '已添加', icon: 'success' });
    });
  },

  deleteDish: function (e) {
    var id = e.currentTarget.dataset.id;
    var d = this._allDishes.find(function (x) { return x.id === id; });
    if (!d) return;
    var self = this;
    wx.showModal({
      title: '删除菜品',
      content: '删除「' + d.name + '」？已经下过的订单不受影响。',
      confirmColor: '#fa5151',
      success: function (res) {
        if (!res.confirm) return;
        store.deleteDish(id).then(function () {
          if (d.image) store.removeDishImage(d.image);
          self.reload();
          wx.showToast({ title: '已删除', icon: 'none' });
        });
      }
    });
  },

  // 上架 / 下架（下架后点餐页显示「已下架」、不能点）
  toggleDish: function (e) {
    var id = e.currentTarget.dataset.id;
    var available = e.detail.value;
    var self = this;
    store.updateDish(id, { available: available }).then(function () {
      self.reload();
    });
  },

  moveDish: function (e) {
    var id = e.currentTarget.dataset.id;
    var dir = Number(e.currentTarget.dataset.dir);
    var self = this;
    store.moveDish(id, dir, this.data.activeCategory).then(function () {
      self.reload();
    });
  },

  // ============ 分类 ============
  openAddCat: function () {
    this.setData({
      showCatForm: true,
      catForm: { mode: 'add', oldName: '', name: '', fromDish: false }
    });
  },

  openRenameCat: function (e) {
    var name = e.currentTarget.dataset.name;
    this.setData({
      showCatForm: true,
      catForm: { mode: 'rename', oldName: name, name: name, fromDish: false }
    });
  },

  closeCatForm: function () {
    this.setData({ showCatForm: false });
  },

  onCatName: function (e) {
    this.setData({ 'catForm.name': e.detail.value });
  },

  saveCat: function () {
    var f = this.data.catForm;
    var name = (f.name || '').trim();
    var self = this;
    var task = f.mode === 'rename' ? store.renameCategory(f.oldName, name) : store.addCategory(name);
    task.then(function () {
      self.setData({
        showCatForm: false,
        catForm: { mode: 'add', oldName: '', name: '', fromDish: false }
      });
      return self.reload();
    }).then(function () {
      if (f.fromDish) {
        var idx = self.data.catNames.indexOf(name);
        self.setData({ 'form.category': name, catIndex: idx >= 0 ? idx : 0 });
      }
      wx.showToast({ title: '已保存', icon: 'none' });
    }).catch(function (err) {
      wx.showToast({ title: (err && err.message) || '保存失败', icon: 'none' });
    });
  },

  deleteCat: function (e) {
    var name = e.currentTarget.dataset.name;
    var self = this;
    wx.showModal({
      title: '删除分类',
      content: '删除「' + name + '」？分类下还有菜的话会拒绝删除。',
      confirmColor: '#fa5151',
      success: function (res) {
        if (!res.confirm) return;
        store.deleteCategory(name).then(function () {
          self.reload();
          wx.showToast({ title: '已删除', icon: 'none' });
        }).catch(function (err) {
          wx.showModal({
            title: '删不掉',
            content: (err && err.message) || '该分类下还有菜品',
            showCancel: false
          });
        });
      }
    });
  },

  moveCat: function (e) {
    var name = e.currentTarget.dataset.name;
    var dir = Number(e.currentTarget.dataset.dir);
    var self = this;
    store.moveCategory(name, dir).then(function () {
      self.reload();
    });
  },

  resetMenu: function () {
    var self = this;
    wx.showModal({
      title: '恢复默认菜单',
      content: '会丢弃本机所有菜品、分类和图片改动，确定吗？',
      confirmColor: '#fa5151',
      success: function (res) {
        if (!res.confirm) return;
        store.resetMenu().then(function () {
          self.reload();
          wx.showToast({ title: '已恢复默认', icon: 'none' });
        });
      }
    });
  }
});
