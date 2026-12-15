const store = require('../../utils/order-store.js');
const cloud = require('../../utils/cloud.js');
const recipeKit = require('../../utils/recipe-seed.js'); // 只共用「菜谱弹层视图」的纯函数，不读模板数据

// 列表只渲染这几个字段。菜品对象里还有 recipeIntro 全文、images/sources 候选图数组等，
// 全量塞进 visibleDishes 会让 setData 跨线程传大对象（微信单次 setData 超过 256KB 就明显卡）。
// 全量数据保存在 this.allDishes，菜谱弹层 / 加购物车按 id 取，不受影响。
function viewDish(d) {
  return {
    id: d.id,
    name: d.name || '',
    desc: d.desc || '',
    image: d.image || '',
    emoji: d.emoji || '🍽',
    priceLabel: d.priceLabel || '',
    available: d.available !== false
  };
}

Page({
  data: {
    categories: ['全部', '家常菜', '汤', '主食', '凉菜'],
    activeCategory: '全部',
    visibleDishes: [],
    cart: [],
    cartQty: {},
    cartCount: 0,
    cartTotal: 0,
    showMoney: true,
    showSheet: false,
    submitting: false,    // 提交中：挡住连点，同时让按钮文案变成「提交中…」
    note: '',
    who: '',
    openItemNoteId: '',   // 当前展开备注编辑的菜品 id
    itemNoteDraft: '',    // 备注输入框草稿
    editingId: '', // 非空表示正在修改这张订单（提交时更新它，而不是新建）
    familyLine: '', // 顶部「今天谁下厨」那一行
    chefIsMe: false,
    canClaimChef: false,  // 无人下厨且我是家庭成员/朋友 → 显示「今天我下厨」
    canRequestChef: false, // 有人下厨且非我 → 显示「抢厨」
    meRequested: false,   // 我已申请抢厨，等同意
    roleType: 'family',   // 我的角色：family / friend / guest
    // 首次进入弹窗设角色
    showRolePopup: false,
    popupMode: 'create',  // create=创建新家庭 / join=邀请码加入
    popupFamilyName: '',
    popupInvite: '',
    popupRole: 'family',
    popupNick: '',
    popupRoleTag: '',
    guestPending: null,    // 访客是否已有「待特批」订单
    // 菜谱查看弹层
    showRecipe: false,
    recipeView: { name: '', kind: 'none', kindLabel: '', lines: [], url: '', showLink: false, isFallback: false }
  },

  // 家人分享的邀请卡片进来：路径带 ?invite=邀请码，稍后弹出「加入家庭」并预填
  onLoad: function (options) {
    var code = (options && options.invite) ? String(options.invite) : '';
    this._invite = code.trim().toUpperCase();
  },

  onShow: function () {
    var self = this;
    this._visible = true;
    // 首次进入：还没设过角色 → 弹窗引导
    if (!wx.getStorageSync('role_setup_done')) {
      this.setData({ showRolePopup: true, popupRole: store.getMyRole() === 'guest' ? 'guest' : 'family' });
    }
    this.loadMenu();
    this.loadFamily();
    // 停留点餐页也能看到厨师/进度变化（只有状态真变了才刷新一次）
    if (!this._live) {
      var liveSelf = this;
      this._live = cloud.watchLive(function () {
        cloud.invalidate('getState');
        liveSelf.loadFamily();
      });
    }
    this._live.start();

    // 从「我的点单」点“修改”进来的：把该单的菜替换进已点菜品，并带上备注/点单人
    var editing = store.getEditing();
    if (editing) {
      store.clearEditing();
      store.saveCart(editing.items).then(function () {
        self.setData({
          editingId: editing.id,
          note: editing.note || '',
          who: editing.who || ''
        });
        self.loadCart();
      });
      return;
    }
    this.loadCart();
  },

  onHide: function () {
    this._visible = false;
    if (this._backfillTimer) { clearTimeout(this._backfillTimer); this._backfillTimer = null; }
    if (this._live) this._live.stop();
  },
  onUnload: function () {
    this._visible = false;
    if (this._backfillTimer) { clearTimeout(this._backfillTimer); this._backfillTimer = null; }
    if (this._live) this._live.destroy();
  },

  loadMenu: function () {
    var self = this;
    return store.getSettings().then(function (settings) {
      self._settings = settings;
      // 菜单 + 分类一次拿齐（同源），并用读缓存先显后刷
      cloud.refresh(function () { return store.getMenuBundle(); }, 'getMenu', function (data) {
        // 菜谱就是菜品数据里的字段，不再在读页面时拼任何东西
        var menu = (data && data.menu || []).map(function (d) {
          return Object.assign({}, d, { priceLabel: store.priceLabel(d, settings) });
        });
        self.allDishes = menu;
        var cats = ['全部'].concat(data && data.categories || []);
        var active = cats.indexOf(self.data.activeCategory) >= 0 ? self.data.activeCategory : '全部';
        self.setData({ categories: cats });
        self.applyCategory(active);
        self.refreshCartImages();
        self.maybeBackfill(menu);
      }, function () {});
    });
  },

  // 菜单图变了，已点菜品弹层里的图也跟着变（纯本地，无网络）
  refreshCartImages: function () {
    if (!this.data.cart || !this.data.cart.length) return;
    this.setData({ cart: store.withMenuImages(this.data.cart) });
  },

  // 图片加载失败（云存储链接过期 / 网络断）：退回 emoji 占位，别在列表里留一块灰板
  onDishImgError: function (e) {
    var id = e.currentTarget.dataset.id;
    if (!id) return;
    var all = this.allDishes || [];
    for (var i = 0; i < all.length; i++) {
      if (all[i] && all[i].id === id) { all[i].image = ''; break; }
    }
    var hit = false;
    var next = (this.data.visibleDishes || []).map(function (x) {
      if (x && x.id === id && x.image) { hit = true; return Object.assign({}, x, { image: '' }); }
      return x;
    });
    if (hit) this.setData({ visibleDishes: next });
  },

  // 后台静默补全（缺图 / 缺做法）：一次补 2 道、60 秒最多一次，不阻塞页面
  maybeBackfill: function (menu) {
    var self = this;
    if (this._backfillTimer) { clearTimeout(this._backfillTimer); this._backfillTimer = null; }
    var missing = (menu || []).filter(function (d) {
      return d && (!d.image || !(d.recipeIntro || '').trim());
    }).length;
    if (!missing) return;
    var last = 0;
    try { last = wx.getStorageSync('backfill_at') || 0; } catch (e) {}
    if (Date.now() - last < 600000) return; // 10 分钟最多一次，别每次进页面都抢云函数
    // 延后 8 秒：先把页面渲染完、把用户正在用的云函数让出去；离开页面就取消
    this._backfillTimer = setTimeout(function () {
      self._backfillTimer = null;
      if (!self._visible) return;
      try { wx.setStorageSync('backfill_at', Date.now()); } catch (e) {}
      store.backfillMenuImages().then(function (r) {
        if (!self._visible) return;
        if (r && (r.filled || r.recipes)) {
          cloud.invalidate('getMenu');
          self.loadMenu();
        }
      }).catch(function () { /* 静默，下次再试 */ });
    }, 8000);
  },

  goAdmin: function () {
    wx.navigateTo({ url: '/pages/menu-admin/menu-admin' });
  },

  // —— 查看做法：只读菜品数据里的 recipeIntro / recipeUrl，类型判定全端共用一套 ——
  openRecipe: function (e) {
    var id = e.currentTarget.dataset.id;
    var dish = (this.allDishes || []).find(function (d) { return d.id === id; });
    if (!dish) return;
    this.setData({
      showRecipe: true,
      recipeView: recipeKit.buildView(dish)
    });
  },

  closeRecipe: function () {
    this.setData({ showRecipe: false });
  },

  copyRecipeLink: function () {
    var url = this.data.recipeView.url;
    if (!url) return;
    wx.setClipboardData({
      data: url,
      success: function () {
        wx.showToast({ title: '链接已复制', icon: 'success' });
      }
    });
  },

  // 顶部「今天谁下厨」：云端拉一次，失败就引导去家人页配置，不打断点餐
  loadFamily: function () {
    var self = this;
    if (!cloud.available()) {
      self.setData({ familyLine: '家人功能未启用 · 点这里', chefIsMe: false, canClaimChef: false });
      return;
    }
    cloud.refresh(function () { return cloud.call('getState'); }, 'getState', function (st) {
      var line = st && st.chef
        ? '👨‍🍳 今天 ' + st.chef.nick + ' 下厨'
        : (st && st.todayFinished ? '✅ 今天的饭做好啦 · 还没人下厨' : '今天还没人下厨 · 点这里');
      if (st && st.pokes && st.pokes.length) {
        line = '🔔 ' + st.pokes[0].fromNick + ' 戳了你：' + st.pokes[0].text;
      }
      // 我是厨师且有人申请接管：顶行直接提示，点一行就能去「家人」页同意/拒绝。
      // 不提示的话申请人会一直干等，厨师根本不知道有人想接。
      if (st && st.chef && st.chef.isMe && st.chefRequests && st.chefRequests.length) {
        line = '🔔 ' + st.chefRequests[0].nick + ' 想接管下厨 · 点这里处理';
      }
      var roleType = (st && st.me && st.me.roleType) || '';
      if (roleType) store.saveMyRole(roleType);
      var myRole = roleType || store.getMyRole();
      var canClaim = !!(st && !st.chef && (myRole === 'family' || myRole === 'friend') && st.hasProfile);
      var patch = {
        familyLine: line,
        chefIsMe: !!(st && st.chef && st.chef.isMe),
        canClaimChef: canClaim,
        canRequestChef: !!st.canRequestChef && myRole !== 'guest',
        meRequested: !!st.meRequested,
        roleType: myRole
      };
      // 点单人默认填自己的称呼，省得每次手打
      var nick = st && st.me && st.me.nick;
      if (nick && !self.data.who) patch.who = nick;
      self.setData(patch);
      // 分享邀请进来自动弹「凭邀请码加入」，已经加入家庭的话就不打扰
      if (self._invite && st && !st.family) {
        var inviteCode = self._invite;
        self._invite = '';
        self.setData({ showRolePopup: true, popupMode: 'join', popupInvite: inviteCode, popupRole: 'family' });
      }
    }, function () {
      self.setData({ familyLine: '家人功能未连接 · 点这里看怎么开', chefIsMe: false, canClaimChef: false });
    });
  },

  goFamily: function () {
    wx.navigateTo({ url: '/pages/family/family' });
  },

  applyCategory: function (cat) {
    var all = this.allDishes || [];
    var list = cat === '全部' ? all : all.filter(function (d) { return d.category === cat; });
    this.setData({ activeCategory: cat, visibleDishes: list.map(viewDish) });
  },

  switchCategory: function (e) {
    this.applyCategory(e.currentTarget.dataset.cat);
  },

  loadCart: function () {
    var self = this;
    Promise.all([store.getCart(), store.getSettings()]).then(function (res) {
      // 购物车存的是加菜时的快照，显示时统一换成最新菜单图（补了图马上能看见）
      var cart = store.withMenuImages(res[0] || []);
      var settings = res[1];
      var count = 0;
      var total = 0;
      var map = {};
      var items = cart.map(function (it) {
        count += it.qty;
        total += it.price * it.qty;
        map[it.id] = it.qty;
        return Object.assign({}, it, { priceLabel: store.priceLabel(it, settings) });
      });
      self.setData({
        cart: items,
        cartQty: map,
        cartCount: count,
        cartTotal: total,
        showMoney: store.showsMoney(settings, cart)
      });
      // 访客：查自己是否已有「待特批」订单（未同意不能再提交）
      if (self.data.roleType === 'guest') {
        store.getMyGuestOrder().then(function (o) {
          self.setData({ guestPending: o || null });
        }).catch(function () {});
      }
    });
  },

  addToCart: function (e) {
    var id = e.currentTarget.dataset.id;
    var dish = (this.allDishes || []).find(function (d) { return d.id === id; });
    if (!dish) return;
    if (dish.available === false) {
      wx.showToast({ title: '这道菜今天不做', icon: 'none' });
      return;
    }
    var self = this;
    store.addToCart(dish).then(function () {
      self.loadCart();
      wx.showToast({ title: '已加 ' + dish.name, icon: 'none' });
    });
  },

  inc: function (e) {
    var id = e.currentTarget.dataset.id;
    var item = this.data.cart.find(function (it) { return it.id === id; });
    if (!item) return;
    var self = this;
    store.updateQty(id, item.qty + 1).then(function () { self.loadCart(); });
  },

  dec: function (e) {
    var id = e.currentTarget.dataset.id;
    var item = this.data.cart.find(function (it) { return it.id === id; });
    if (!item) return;
    var self = this;
    store.updateQty(id, item.qty - 1).then(function () { self.loadCart(); });
  },

  openSheet: function () {
    this.loadCart();
    this.setData({ showSheet: true });
  },

  closeSheet: function () {
    this.setData({ showSheet: false });
  },

  onNote: function (e) {
    this.setData({ note: e.detail.value });
  },

  onWho: function (e) {
    this.setData({ who: e.detail.value });
  },

  // —— 顶部下厨按钮：今天我下厨 ——
  claimChef: function () {
    var self = this;
    if (this._claiming) return; // 连点保护：抢位请求别发两次
    this._claiming = true;
    // 授权必须放在点击的同步流程里，放 .then() 异步回调里微信会直接拒绝
    cloud.requestSubscribe();
    wx.showLoading({ title: '设置中' });
    cloud.call('setChef').then(function (st) {
      wx.hideLoading();
      self._claiming = false;
      // 后端已经把最新状态返回了，直接写进缓存，省一次 getState 请求
      if (st) cloud.updateCache('getState', st);
      self.loadFamily();
      wx.showToast({ title: '今天你掌勺', icon: 'none' });
    }).catch(function (err) {
      wx.hideLoading();
      self._claiming = false;
      var msg = (err && err.message) || '设置失败';
      // 失败多半是「已经有人下厨了」：立刻重拉状态（按钮马上变成「抢厨」），
      // 并给一个一步到位的接管入口，不用用户自己去别的页面找
      cloud.invalidate('getState');
      self.loadFamily();
      if (msg.indexOf('已经在做') >= 0) {
        wx.showModal({
          title: '今天已经有人下厨',
          content: msg,
          confirmText: '申请接管',
          cancelText: '就算了',
          success: function (r) { if (r.confirm) self.requestChef(); }
        });
        return;
      }
      wx.showToast({ title: msg, icon: 'none' });
    });
  },

  // —— 顶部下厨按钮：抢厨（申请接管） ——
  requestChef: function () {
    var self = this;
    if (this._requesting) return;
    this._requesting = true;
    wx.showLoading({ title: '申请中' });
    cloud.call('requestChef').then(function () {
      wx.hideLoading();
      self._requesting = false;
      cloud.invalidate('getState');
      self.loadFamily();
      wx.showToast({ title: '已申请，等 TA 同意', icon: 'none' });
    }).catch(function (err) {
      wx.hideLoading();
      self._requesting = false;
      cloud.invalidate('getState');
      self.loadFamily();
      wx.showToast({ title: (err && err.message) || '申请失败', icon: 'none' });
    });
  },

  // —— 首次进入：选择身份并保存（多租户：先创建家庭或凭邀请码加入） ——
  choosePopupMode: function (e) {
    this.setData({ popupMode: e.currentTarget.dataset.mode });
  },

  onPopupFamilyName: function (e) {
    this.setData({ popupFamilyName: e.detail.value });
  },

  onPopupInvite: function (e) {
    this.setData({ popupInvite: e.detail.value });
  },

  choosePopupRole: function (e) {
    this.setData({ popupRole: e.currentTarget.dataset.role });
  },

  onPopupNick: function (e) {
    this.setData({ popupNick: e.detail.value });
  },

  onPopupRoleTag: function (e) {
    this.setData({ popupRoleTag: e.currentTarget.dataset.tag });
  },

  confirmPopup: function () {
    var mode = this.data.popupMode;
    var rt = this.data.popupRole;
    var nick = (this.data.popupNick || '').trim();
    if (rt !== 'guest' && !nick) {
      wx.showToast({ title: '先填个称呼', icon: 'none' });
      return;
    }
    var payload = { nick: nick, role: this.data.popupRoleTag || '', roleType: rt };
    if (mode === 'create') {
      payload.name = (this.data.popupFamilyName || '').trim() || '我的家';
    } else {
      payload.code = (this.data.popupInvite || '').trim().toUpperCase();
      if (!payload.code) {
        wx.showToast({ title: '先填邀请码', icon: 'none' });
        return;
      }
    }
    var self = this;
    wx.showLoading({ title: '保存中' });
    var call = mode === 'create' ? store.createFamily(payload) : store.joinFamily(payload);
    call.then(function (st) {
      store.saveMyRole(rt);
      wx.setStorageSync('role_setup_done', true);
      wx.hideLoading();
      self.setData({ showRolePopup: false, popupNick: '', popupRoleTag: '', popupInvite: '', popupFamilyName: '' });
      cloud.invalidate('getState');
      cloud.invalidate('getMenu'); // 每个家庭菜单独立
      self.loadFamily();
      self.loadMenu();
      var fam = st && st.family;
      wx.showToast({
        title: (mode === 'create' ? '家庭已创建' : '已加入 ' + (fam ? fam.name : '家庭')),
        icon: 'none'
      });
      if (mode === 'create' && fam && fam.inviteCode) {
        wx.showModal({
          title: '邀请码：' + fam.inviteCode,
          content: '把这个邀请码告诉家人/朋友，TA 们在首次进入时选择「邀请码加入」即可和你共享菜单与订单。',
          showCancel: false,
          confirmText: '知道了'
        });
      }
    }).catch(function (err) {
      wx.hideLoading();
      wx.showToast({ title: (err && err.message) || '保存失败', icon: 'none' });
    });
  },

  // 稍后再说：标记已看过，默认按家庭成员处理（之后可在「设置」里改）
  closePopup: function () {
    wx.setStorageSync('role_setup_done', true);
    this.setData({ showRolePopup: false });
  },

  // —— 访客：申请特批（广播给全家，任意家人可接受） ——
  submitGuest: function () {
    if (this.data.submitting) return;
    if (this.data.guestPending) {
      wx.showToast({ title: '你有一条待特批订单，暂不能重复提交', icon: 'none' });
      return;
    }
    if (!this.data.cart.length) {
      wx.showToast({ title: '先选点菜吧', icon: 'none' });
      return;
    }
    var self = this;
    var payload = {
      items: this.data.cart,
      note: this.data.note,
      who: this.data.who || '访客',
      total: this.data.cartTotal
    };
    this.setData({ submitting: true });
    wx.showLoading({ title: '提交中' });
    store.submitGuestOrder(payload).then(function () {
      cloud.invalidate('listOrders');
      cloud.invalidate('getKitchen');
      wx.hideLoading();
      wx.showToast({ title: '已发给全家，等家人接受', icon: 'none' });
      self.setData({ showSheet: false, note: '', who: '', openItemNoteId: '', itemNoteDraft: '', submitting: false });
      self.loadCart();
    }).catch(function (err) {
      wx.hideLoading();
      self.setData({ submitting: false });
      wx.showToast({ title: (err && err.message) || '提交失败', icon: 'none' });
    });
  },

  submit: function () {
    // 连点只认第一次：查重要等一次网络，没有这道闸门时手快就会下两单。
    if (this.data.submitting) return;
    // 一次性订阅授权必须在「点击」这次同步调用里发起，放异步回调里微信会拒绝。
    // 授权后厨师确认订单 / 推进进度时，后端才能给你发一条微信服务通知。
    cloud.requestSubscribe();
    if (this.data.roleType === 'guest') {
      // 访客走申请特批，不直接下单
      this.submitGuest();
      return;
    }
    if (!this.data.cart.length) {
      wx.showToast({ title: '先选点菜吧', icon: 'none' });
      return;
    }
    var self = this;
    var payload = {
      items: this.data.cart,
      note: this.data.note,
      who: this.data.who || '家人',
      total: this.data.cartTotal
    };
    // 立刻给按钮一个「正在提交」的状态，别让人以为没点上又点一次
    this.setData({ submitting: true });
    var finish = function () { self.setData({ submitting: false }); };

    // —— 修改模式：更新原订单，订单号不变 ——
    if (this.data.editingId) {
      store.updateOrder(this.data.editingId, payload).then(function () {
        return store.saveCart([]);
      }).then(function () {
        self.setData({ showSheet: false, note: '', who: '', editingId: '', openItemNoteId: '', itemNoteDraft: '' });
        self.loadCart();
        wx.showToast({ title: '修改已保存', icon: 'success' });
        finish();
      }).catch(function (err) {
        wx.showToast({ title: (err && err.message) || '保存失败', icon: 'none' });
        finish();
      });
      return;
    }

    // —— 正常下单：先查「谁也点了同款」，弹个提醒但不阻断（订单可重复提交） ——
    store.checkDuplicate(payload.items, payload.who).then(function (resp) {
      var suggest = (resp && resp.suggest) || [];
      if (suggest && suggest.length) {
        var lines = suggest.map(function (s) {
          return s.who.join('、') + ' 也想吃 ' + s.dishName;
        });
        wx.showModal({
          title: '有人也点了这些',
          content: lines.join('\n'),
          confirmText: '仍然提交',
          cancelText: '再看看',
          success: function (r) { if (r.confirm) self.doSubmit(payload); else finish(); },
          fail: finish
        });
      } else {
        self.doSubmit(payload);
      }
    }).catch(function () {
      // 查重接口异常也不影响下单
      self.doSubmit(payload);
    });
  },

  // 真正提交订单（新单）
  doSubmit: function (payload) {
    var self = this;
    store.submitOrder(payload).then(function () {
      // 订单变了：清掉订单列表/备餐页缓存，下次进入一定拉到最新
      cloud.invalidate('listOrders');
      cloud.invalidate('getKitchen');
      wx.showToast({ title: '下单成功', icon: 'success' });
      self.setData({ showSheet: false, note: '', who: '', openItemNoteId: '', itemNoteDraft: '', submitting: false });
      self.loadCart();
    }).catch(function (err) {
      self.setData({ submitting: false });
      wx.showToast({ title: (err && err.message) || '下单失败，检查云函数', icon: 'none' });
    });
  },

  // 展开 / 收起某道菜的单品备注编辑
  toggleItemNote: function (e) {
    var id = e.currentTarget.dataset.id;
    var item = this.data.cart.find(function (it) { return it.id === id; });
    if (this.data.openItemNoteId === id) {
      this.setData({ openItemNoteId: '', itemNoteDraft: '' });
    } else {
      this.setData({ openItemNoteId: id, itemNoteDraft: item ? (item.note || '') : '' });
    }
  },

  onItemNote: function (e) {
    this.setData({ itemNoteDraft: e.detail.value });
  },

  // 保存某道菜的单品备注
  saveItemNote: function (e) {
    var id = e.currentTarget.dataset.id;
    var self = this;
    store.setCartItemNote(id, this.data.itemNoteDraft).then(function () {
      self.setData({ openItemNoteId: '', itemNoteDraft: '' });
      self.loadCart();
    });
  },

  // 放弃修改：清掉已点菜品，回到正常点餐状态
  cancelEdit: function () {
    var self = this;
    store.saveCart([]).then(function () {
      self.setData({ editingId: '', note: '', who: '', showSheet: false });
      self.loadCart();
      wx.showToast({ title: '已退出修改', icon: 'none' });
    });
  }
});
