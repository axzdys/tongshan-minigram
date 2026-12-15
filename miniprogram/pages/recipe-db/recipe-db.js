const store = require('../../utils/order-store.js');
const cloud = require('../../utils/cloud.js');
const recipeKit = require('../../utils/recipe-seed.js');

Page({
  data: {
    keyword: '',
    items: [],
    total: 0,
    loading: true,
    loadingMore: false,
    hasMore: false,
    error: '',

    // 筛选（菜系 / 书 / 分类）：选项由后端从库里 distinct 拉取，不写死
    cuisineOpts: ['全部'],
    bookOpts: ['全部'],
    categoryOpts: ['全部'],
    cuisineIdx: 0,
    bookIdx: 0,
    categoryIdx: 0,
    filters: { cuisine: '', book: '', category: '' },
    showReset: false,

    // 分类选择（加入菜单用）
    catNames: [],
    catIndex: 0,
    isGuest: false,

    // 看做法弹层
    showRecipe: false,
    recipeView: { name: '', kind: 'none', kindLabel: '', lines: [], url: '', showLink: false, isFallback: false },
    detail: null,
    adding: false
  },

  onLoad: function () {
    this.setData({ isGuest: store.getMyRole() === 'guest' });
    this.loadCategories();
    this.loadFacets();
    this.loadList(true);
  },

  onReachBottom: function () {
    this.loadList(false);
  },

  loadMore: function () {
    this.loadList(false);
  },

  // 分类来自现有菜单（加菜时选分类，不新建分类）
  loadCategories: function () {
    var self = this;
    store.getMenuBundle().then(function (b) {
      var cats = (b && b.categories) || [];
      if (!cats.length) cats = ['家常菜'];
      var idx = cats.indexOf('家常菜');
      self.setData({ catNames: cats, catIndex: idx >= 0 ? idx : 0 });
    }).catch(function () {
      self.setData({ catNames: ['家常菜'], catIndex: 0 });
    });
  },

  // 筛选项：菜系 / 书 / 分类（后端查 distinct 并缓存，导新书会自动多出新选项）
  loadFacets: function () {
    var self = this;
    cloud.call('getRecipeDbFacets').then(function (f) {
      var cs = (f && f.cuisines) || [];
      var bs = (f && f.books) || [];
      var cats = (f && f.categories) || [];
      self.setData({
        cuisineOpts: ['全部'].concat(cs),
        bookOpts: ['全部'].concat(bs),
        categoryOpts: ['全部'].concat(cats)
      });
    }).catch(function () { /* 筛选项拉不到不挡列表 */ });
  },

  refreshFilterState: function () {
    var f = this.data.filters;
    this.setData({ showReset: !!(f.cuisine || f.book || f.category) });
    this.loadList(true);
  },

  onCuisineChange: function (e) {
    var idx = Number(e.detail.value) || 0;
    this.setData({
      cuisineIdx: idx,
      'filters.cuisine': idx > 0 ? (this.data.cuisineOpts[idx] || '') : ''
    });
    this.refreshFilterState();
  },

  onBookChange: function (e) {
    var idx = Number(e.detail.value) || 0;
    this.setData({
      bookIdx: idx,
      'filters.book': idx > 0 ? (this.data.bookOpts[idx] || '') : ''
    });
    this.refreshFilterState();
  },

  onCategoryChange: function (e) {
    var idx = Number(e.detail.value) || 0;
    this.setData({
      categoryIdx: idx,
      'filters.category': idx > 0 ? (this.data.categoryOpts[idx] || '') : ''
    });
    this.refreshFilterState();
  },

  resetFilters: function () {
    this.setData({
      cuisineIdx: 0, bookIdx: 0, categoryIdx: 0,
      filters: { cuisine: '', book: '', category: '' },
      showReset: false
    });
    this.loadList(true);
  },

  onKeyword: function (e) {
    this.setData({ keyword: e.detail.value });
  },

  doSearch: function () {
    wx.hideKeyboard();
    this.loadList(true);
  },

  clearKeyword: function () {
    this.setData({ keyword: '' });
    this.loadList(true);
  },

  retry: function () {
    if (!this.data.catNames.length) this.loadCategories();
    this.loadList(true);
  },

  loadList: function (reset) {
    var self = this;
    if (!reset && (this.data.loadingMore || !this.data.hasMore)) return;
    if (reset) this.setData({ loading: true, error: '', items: [], total: 0, hasMore: false });
    else this.setData({ loadingMore: true });
    var offset = reset ? 0 : this.data.items.length;
    cloud.call('listRecipeDb', {
      keyword: this.data.keyword || '',
      cuisine: this.data.filters.cuisine || '',
      book: this.data.filters.book || '',
      category: this.data.filters.category || '',
      limit: 30,
      offset: offset
    }).then(function (r) {
      var items = (r && r.items) || [];
      var all = reset ? items : self.data.items.concat(items);
      self.setData({
        items: all,
        total: (r && r.total) || all.length,
        hasMore: !!(r && r.hasMore),
        loading: false,
        loadingMore: false
      });
    }).catch(function (err) {
      self.setData({
        loading: false,
        loadingMore: false,
        error: (err && err.message) || '菜谱库加载失败'
      });
    });
  },

  openDetail: function (e) {
    var id = e.currentTarget.dataset.id;
    if (!id) return;
    var self = this;
    wx.showLoading({ title: '加载做法' });
    cloud.call('getRecipeDb', { id: id }).then(function (d) {
      wx.hideLoading();
      self.setData({
        detail: d,
        showRecipe: true,
        recipeView: recipeKit.buildView({ name: d.name, recipeIntro: d.text })
      });
    }).catch(function (err) {
      wx.hideLoading();
      wx.showToast({ title: (err && err.message) || '做法加载失败', icon: 'none' });
    });
  },

  closeRecipe: function () {
    this.setData({ showRecipe: false });
  },

  noop: function () {},

  onCatChange: function (e) {
    this.setData({ catIndex: Number(e.detail.value) || 0 });
  },

  // 加到我的菜单：同名已存在时询问是否更新做法；不存在则新增（价格为 0，之后可在菜单管理改）
  addToMenu: function () {
    if (this.data.adding) return;
    if (this.data.isGuest) {
      wx.showToast({ title: '访客不能改菜单', icon: 'none' });
      return;
    }
    var d = this.data.detail;
    if (!d || !d.text) return;
    var cat = this.data.catNames[this.data.catIndex] || '家常菜';
    var self = this;
    this.setData({ adding: true });
    wx.showLoading({ title: '加入中' });
    store.getMenuBundle().then(function (bundle) {
      var menu = (bundle && bundle.menu) || [];
      var cats = (bundle && bundle.categories) || [];
      var targetName = String(d.name || '').trim();
      var exist = null;
      for (var i = 0; i < menu.length; i++) {
        if (String(menu[i].name || '').trim() === targetName) { exist = menu[i]; break; }
      }
      if (exist) {
        wx.hideLoading();
        return new Promise(function (resolve) {
          wx.showModal({
            title: '菜单里已有「' + d.name + '」',
            content: '要把它的做法更新成菜谱数据库里的版本吗？价格、分类和图片不变。',
            confirmText: '更新做法',
            confirmColor: '#ff6b35',
            success: function (res) {
              if (!res.confirm) return resolve(false);
              wx.showLoading({ title: '更新中' });
              store.updateDish(exist.id, { recipeIntro: d.text }).then(function () {
                wx.hideLoading();
                resolve(true);
              }).catch(function (err) {
                wx.hideLoading();
                wx.showToast({ title: (err && err.message) || '更新失败', icon: 'none' });
                resolve(false);
              });
            }
          });
        });
      }
      var ready = cats.indexOf(cat) >= 0 ? Promise.resolve() : store.addCategory(cat).catch(function () {});
      return ready.then(function () {
        return store.addDish({
          name: d.name,
          category: cat,
          price: 0,
          desc: '',
          emoji: '🍽',
          image: '',
          hidePrice: false,
          priceText: '',
          recipeUrl: '',
          recipeIntro: d.text,
          available: true
        }).then(function () { return true; });
      });
    }).then(function (ok) {
      wx.hideLoading();
      self.setData({ adding: false });
      if (ok === true) {
        cloud.invalidate('getMenu');
        self.setData({ showRecipe: false });
        wx.showToast({ title: '已加到我的菜单', icon: 'success' });
      }
    }).catch(function (err) {
      wx.hideLoading();
      self.setData({ adding: false });
      wx.showToast({ title: (err && err.message) || '加入失败', icon: 'none' });
    });
  }
});
