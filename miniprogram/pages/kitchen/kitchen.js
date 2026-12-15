// 备餐：今日要做的菜（可删/可换）、确认订单、全局进度管理
const store = require('../../utils/order-store.js');
const cloud = require('../../utils/cloud.js');

const STEPS = [
  { key: '已接单', label: '已接单', short: '接单' },
  { key: '买菜中', label: '买菜中', short: '买菜' },
  { key: '做饭中', label: '做饭中', short: '做饭' },
  { key: '出锅', label: '出锅', short: '出锅' }
];

Page({
  data: {
    loading: true,
    chef: null,
    chefIsMe: false,
    canManage: false,
    // 今日厨师操作（从「家庭管理」移到备餐）+ 家人头像戳一戳
    famMe: null,
    famChef: null,
    chefRequests: [],
    canRequestChef: false,
    meRequested: false,
    hasProfile: false,
    pokeMembers: [],
    dishes: [],
    members: [],
    count: 0,
    stageText: '',
    waitConfirm: 0,
    progress: '',
    progressIdx: -1,
    steps: [],
    progressText: '',
    nextLabel: '',
    // 出锅终态：进度锁定、今日菜品收起、厨师清空
    finished: false,
    finishedChefNick: '',

    // 「编辑今日要做的菜」弹层
    showEdit: false,
    // 每一行 = 某一单里的某一份菜（同名菜来自不同人时是分开的几行，可以分别改）
    editRows: [],
    showEditForm: false,
    editOp: 'remove',
    editDishId: '',
    editOrderId: '',
    editDishName: '',
    editTargetText: '',
    editReason: '',
    // 这一行一共几份 / 这次动其中几份（默认全动）
    editQtyMax: 1,
    editQty: 1,
    editPreviewText: '',
    picked: null,
    pickedText: '',
    submitting: false,

    // 选择替换成哪道菜
    showPick: false,
    pickList: [],
    pickKeyword: '',
    customName: ''
  },

  onShow: function () {
    this.load();
    this.loadState();
    // 停留在本页也自动更新进度/订单：只轮询一个轻量接口，状态真变了才拉全量
    if (!this._live) {
      var self = this;
      this._live = cloud.watchLive(function () {
        self.load({ live: true });
        self.loadState();
      });
    }
    this._live.start();
  },

  onHide: function () { if (this._live) this._live.stop(); },
  onUnload: function () {
    if (this._live) this._live.destroy();
    clearTimeout(this._qtyTimer);
  },

  // 厨师身份 + 家人列表（戳一戳用）：走读缓存，只在需要时刷新
  loadState: function () {
    var self = this;
    return cloud.refresh(function () { return cloud.call('getState'); }, 'getState', function (st) {
      self.applyState(st);
    }, function () {});
  },

  applyState: function (st) {
    if (!st) return;
    var members = (st.members || []).map(function (m) {
      var av = store.parseAvatar(m.avatarUrl);
      return Object.assign({}, m, {
        initial: (m.nick || '?').slice(0, 1),
        avatarType: av.type,
        avatarValue: av.value
      });
    });
    this.setData({
      famMe: st.me || null,
      famChef: st.chef || null,
      chefRequests: st.chefRequests || [],
      canRequestChef: !!st.canRequestChef,
      meRequested: !!st.meRequested,
      hasProfile: !!st.hasProfile,
      // 戳一戳只列其他家人，自己不用戳
      pokeMembers: members.filter(function (m) { return !m.isMe; })
    });
  },

  // ===== 今日厨师（原来在家庭管理页，移到这里） =====
  claimChef: function () {
    if (!this.data.hasProfile) {
      wx.showToast({ title: '先在「设置 → 我是谁」里填一下身份', icon: 'none' });
      return;
    }
    if (this.data.famMe && this.data.famMe.roleType === 'guest') {
      wx.showToast({ title: '访客不能当厨师，请在「设置 → 我是谁」里改成家庭成员', icon: 'none' });
      return;
    }
    var self = this;
    // 订阅授权必须在点击同步流程里发起，放异步回调里微信会拒绝
    cloud.requestSubscribe();
    wx.showLoading({ title: '设置中' });
    cloud.call('setChef').then(function () {
      wx.hideLoading();
      cloud.invalidate('getState');
      cloud.invalidate('getKitchen');
      self.loadState();
      self.load(true);
      wx.showToast({ title: '今天你掌勺', icon: 'none' });
    }).catch(function (err) {
      wx.hideLoading();
      cloud.invalidate('getState');
      self.loadState();
      var msg = (err && err.message) || '设置失败';
      if (/已经在做|抢厨|接管/.test(msg)) {
        // 今天已经有人下厨：一键申请接管，不硬抢
        wx.showModal({
          title: '今天已经有人下厨',
          content: msg,
          confirmText: '申请接管',
          cancelText: '算了',
          confirmColor: '#ff6b35',
          success: function (r) { if (r.confirm) self.requestChef(); }
        });
      } else {
        wx.showToast({ title: msg, icon: 'none' });
      }
    });
  },

  cancelChef: function () {
    var self = this;
    cloud.call('clearChef').then(function () {
      cloud.invalidate('getState');
      cloud.invalidate('getKitchen');
      self.loadState();
      self.load(true);
      wx.showToast({ title: '已取消', icon: 'none' });
    }).catch(function (err) {
      wx.showToast({ title: (err && err.message) || '取消失败', icon: 'none' });
    });
  },

  // 抢厨：申请接管今天的厨师位置
  requestChef: function () {
    if (!this.data.hasProfile) {
      wx.showToast({ title: '先在「设置 → 我是谁」里填一下身份', icon: 'none' });
      return;
    }
    if (this.data.famMe && this.data.famMe.roleType === 'guest') {
      wx.showToast({ title: '访客不能抢厨，请在「设置 → 我是谁」里改成家庭成员', icon: 'none' });
      return;
    }
    var self = this;
    wx.showLoading({ title: '申请中' });
    cloud.call('requestChef').then(function () {
      wx.hideLoading();
      cloud.invalidate('getState');
      self.loadState();
      wx.showToast({ title: '已申请，等 TA 同意', icon: 'none' });
    }).catch(function (err) {
      wx.hideLoading();
      // 失败多半是状态已变（别人抢先当上厨师 / 已经有人接过），重拉一次纠正界面
      cloud.invalidate('getState');
      self.loadState();
      wx.showToast({ title: (err && err.message) || '申请失败', icon: 'none' });
    });
  },

  // 厨师同意让出：把位置转给申请人
  approveRequest: function (e) {
    var openid = e.currentTarget.dataset.openid;
    var nick = e.currentTarget.dataset.nick;
    var self = this;
    wx.showModal({
      title: '同意让出下厨',
      content: '把今天下厨的位置交给「' + nick + '」？',
      confirmText: '同意让出',
      success: function (res) {
        if (!res.confirm) return;
        wx.showLoading({ title: '处理中' });
        cloud.call('approveChefRequest', { openid: openid }).then(function () {
          wx.hideLoading();
          cloud.invalidate('getState');
          cloud.invalidate('getKitchen');
          self.loadState();
          self.load(true);
          wx.showToast({ title: '已交给 ' + nick, icon: 'none' });
        }).catch(function (err) {
          wx.hideLoading();
          cloud.invalidate('getState');
          self.loadState();
          wx.showToast({ title: (err && err.message) || '操作失败', icon: 'none' });
        });
      }
    });
  },

  // 厨师拒绝抢厨申请
  rejectRequest: function (e) {
    var openid = e.currentTarget.dataset.openid;
    var self = this;
    wx.showLoading({ title: '处理中' });
    cloud.call('rejectChefRequest', { openid: openid }).then(function () {
      wx.hideLoading();
      cloud.invalidate('getState');
      self.loadState();
      wx.showToast({ title: '已拒绝', icon: 'none' });
    }).catch(function (err) {
      wx.hideLoading();
      cloud.invalidate('getState');
      self.loadState();
      wx.showToast({ title: (err && err.message) || '操作失败', icon: 'none' });
    });
  },

  // 戳一戳家人：点家人头像 → 选一句话 → 发给对方
  pokeMember: function (e) {
    var openid = e.currentTarget.dataset.openid;
    var nick = e.currentTarget.dataset.nick;
    if (!this.data.hasProfile) {
      wx.showToast({ title: '先在「设置 → 我是谁」里填一下身份', icon: 'none' });
      return;
    }
    var items = ['想让你做饭', '今天吃什么', '该买菜啦', '夸夸你今天的菜'];
    wx.showActionSheet({
      itemList: items,
      success: function (res) {
        var text = items[res.tapIndex];
        cloud.call('poke', { toOpenid: openid, text: text }).then(function () {
          wx.showToast({ title: '已戳 ' + (nick || 'TA'), icon: 'none' });
        }).catch(function (err) {
          wx.showToast({ title: (err && err.message) || '发送失败', icon: 'none' });
        });
      }
    });
  },

  load: function (opts) {
    var o = (opts && typeof opts === 'object') ? opts : { force: !!opts };
    var self = this;
    // 有缓存/已有数据就别把页面清空成「加载中」，这是返回时闪一下的根因
    var has = cloud.hasCache('getKitchen') || (this.data.dishes && this.data.dishes.length > 0);
    if (!has && !o.live) this.setData({ loading: true });
    var rOpts = o.live ? { force: true, silentCache: true } : (o.force ? { force: true } : null);
    return cloud.refresh(
      function () { return store.getKitchen(); },
      'getKitchen',
      function (d) { self.render(d); },
      function (err, hadCache) {
        if (!hadCache) {
          self.setData({ loading: false, dishes: [], members: [] });
          wx.showToast({ title: (err && err.message) || '备餐数据加载失败', icon: 'none' });
        }
      },
      rOpts
    );
  },

  // 每个节点都是一枚按钮：已完成=绿、正在进行=橙、未进行=红；出锅完成后全部绿
  buildSteps: function (idx, finished, canManage) {
    return STEPS.map(function (s, i) {
      var state = finished ? 'done' : (i < idx ? 'done' : (i === idx ? 'current' : 'todo'));
      return {
        key: s.key, label: s.label, short: s.short, idx: i,
        state: state,
        on: i <= idx,
        lineOn: i < idx,
        // 只有「紧邻的下一步」可点，前端先挡一道，后端还会再校验一次
        clickable: !finished && canManage && i === idx + 1
      };
    });
  },

  render: function (d) {
    var picMap = store.latestMenuMap();
    var dishes = (d.dishes || []).map(function (dish) {
      var pic = picMap[dish.dishId];
      var comments = (dish.comments || []).map(function (c) {
        var av = store.parseAvatar(c.avatarUrl);
        return {
          who: c.who,
          note: c.note,
          avatarType: av.type,
          avatarValue: av.value,
          initial: (c.who || '?').slice(0, 1)
        };
      });
      return Object.assign({}, dish, {
        image: (pic && pic.image) || dish.image || '',
        emoji: (pic && pic.emoji) || dish.emoji || '🍽',
        comments: comments
      });
    });
    var idx = typeof d.progressIdx === 'number'
      ? d.progressIdx
      : STEPS.map(function (s) { return s.key; }).indexOf(d.progress);
    var finished = !!d.finished;
    var canManage = !!d.canManage;
    var steps = this.buildSteps(idx, finished, canManage);
    var next = (!finished && idx >= 0 && idx < STEPS.length - 1) ? STEPS[idx + 1] : null;
    this.setData({
      loading: false,
      chef: d.chef || null,
      chefIsMe: !!(d.chef && d.chef.isMe),
      canManage: canManage,
      dishes: dishes,
      members: d.members || [],
      count: d.count || 0,
      stageText: d.stageText || '',
      waitConfirm: d.waitConfirm || 0,
      progress: d.progress || '',
      progressIdx: idx,
      steps: steps,
      nextLabel: next ? next.label : '',
      finished: finished,
      finishedChefNick: d.finishedChefNick || '',
      progressText: finished ? '已完成今日菜品' : (idx >= 0 ? STEPS[idx].label : '')
    });
  },

  // ===== 确认订单（独立按钮）=====
  confirmOrders: function () {
    if (this.data.finished) { wx.showToast({ title: '今天的饭已经做好啦', icon: 'none' }); return; }
    // 每次会触发通知的操作都顺手攒一次订阅额度；勾了「总是保持以上选择」后不再弹窗
    cloud.requestSubscribe();
    var self = this;
    wx.showModal({
      title: '确认订单',
      content: '把今天所有订单标记为「已接单」。之后按 接单 → 买菜 → 做饭 → 出锅 一环扣一环推进。',
      confirmText: '确认接单',
      confirmColor: '#ff6b35',
      success: function (res) {
        if (!res.confirm) return;
        wx.showLoading({ title: '确认中' });
        store.confirmAllOrders().then(function (r) {
          wx.hideLoading();
          cloud.invalidate('getKitchen');
          cloud.invalidate('listOrders');
          cloud.invalidate('getState');
          self.load(true);
          wx.showToast({ title: '已确认 ' + ((r && r.confirmed) || 0) + ' 单', icon: 'none' });
        }).catch(function (err) {
          wx.hideLoading();
          wx.showToast({ title: (err && err.message) || '确认失败', icon: 'none' });
        });
      }
    });
  },

  // ===== 全局进度：只能点紧邻的下一个按钮，不能挑、不能跳 =====
  onStepTap: function (e) {
    if (this.data.finished) { wx.showToast({ title: '今日已完成，进度已锁定', icon: 'none' }); return; }
    if (!this.data.canManage) { wx.showToast({ title: '只有今天下厨的人能推进', icon: 'none' }); return; }
    var i = Number(e.currentTarget.dataset.idx);
    var s = this.data.steps[i];
    if (!s) return;
    if (!s.clickable) {
      if (i <= this.data.progressIdx) {
        wx.showToast({ title: '「' + s.label + '」已经完成啦', icon: 'none' });
      } else {
        wx.showToast({ title: '要按顺序来：下一步是「' + this.data.nextLabel + '」', icon: 'none' });
      }
      return;
    }
    // 授权放在点击的同步流程里，微信才认；放异步回调里会被拒绝
    cloud.requestSubscribe();
    var self = this;
    var isFinish = s.key === '出锅';
    wx.showModal({
      title: isFinish ? '确认出锅' : '进度确认',
      content: isFinish
        ? '点了「出锅」今天的菜就全部完成：订单变「已完成」、今日菜品从备餐收起、厨师清空，之后不能再回退，也不能取消接单。确定吗？'
        : '确认进入「' + s.label + '」环节？全员订单会同步更新。',
      confirmText: isFinish ? '确定出锅' : '是',
      cancelText: '否',
      confirmColor: isFinish ? '#07a35a' : '#ff6b35',
      success: function (res) {
        if (res.confirm) self.applyProgress(s.key, '');
      }
    });
  },

  rollback: function () {
    if (this.data.finished) { wx.showToast({ title: '今日已完成，不能回退', icon: 'none' }); return; }
    if (!this.data.canManage || this.data.progressIdx <= 0) {
      wx.showToast({ title: '已经到第一个环节了', icon: 'none' });
      return;
    }
    var self = this;
    wx.showModal({
      title: '退回上一环节',
      content: '只退回相邻的上一个环节，所有人的订单会同步更新。',
      confirmText: '是',
      cancelText: '否',
      confirmColor: '#ff6b35',
      success: function (res) {
        if (res.confirm) self.applyProgress('', '', 'rollback');
      }
    });
  },

  applyProgress: function (status, okText, op) {
    var self = this;
    var isFinish = status === '出锅';
    // 乐观更新：先把按钮颜色画上去，不等网络
    var idx = op === 'rollback'
      ? this.data.progressIdx - 1
      : STEPS.map(function (s) { return s.key; }).indexOf(status);
    this.setData({
      progress: idx >= 0 ? STEPS[idx].key : '',
      progressIdx: idx,
      progressText: idx >= 0 ? STEPS[idx].label : '',
      steps: this.buildSteps(idx, false, this.data.canManage),
      nextLabel: idx >= 0 && idx < STEPS.length - 1 ? STEPS[idx + 1].label : ''
    });
    store.setKitchenProgress(status, op).then(function () {
      cloud.invalidate('listOrders');
      cloud.invalidate('getKitchen');
      cloud.invalidate('getState');
      self.load(true);
      var msg = isFinish ? '今日菜品已全部完成'
        : (op === 'rollback' ? '已退回上一环节' : ('已进入「' + status + '」'));
      wx.showToast({ title: msg, icon: 'none' });
    }).catch(function (err) {
      self.load(true);
      wx.showToast({ title: (err && err.message) || '更新失败', icon: 'none' });
    });
  },

  cancelAccept: function () {
    if (this.data.finished) { wx.showToast({ title: '今日已完成，不能取消接单', icon: 'none' }); return; }
    var self = this;
    wx.showModal({
      title: '取消接单',
      content: '取消后今天的订单回到「待确认」，进度条收起，你可以重新确认一次。',
      confirmText: '取消接单',
      confirmColor: '#fa5151',
      success: function (res) {
        if (!res.confirm) return;
        store.cancelAccept().then(function () {
          cloud.invalidate('getKitchen');
          cloud.invalidate('listOrders');
          cloud.invalidate('getState');
          self.load(true);
          wx.showToast({ title: '已取消接单', icon: 'none' });
        }).catch(function (err) {
          wx.showToast({ title: (err && err.message) || '操作失败', icon: 'none' });
        });
      }
    });
  },

  // ===== 编辑今日要做的菜 =====
  openEdit: function () {
    if (!this.data.canManage) {
      wx.showToast({ title: '只有今天下厨的人能改今日菜单', icon: 'none' });
      return;
    }
    if (!this.data.dishes.length) {
      wx.showToast({ title: '今天还没有人点菜', icon: 'none' });
      return;
    }
    // 直接用页面已有的数据，不跳转、不重新加载 → 点击即开
    // 按「订单 × 菜品」展开成行：把红烧肉改成凉拌黄瓜后会有两行凉拌黄瓜，
    // 每行背后是不同的订单，改其中一行只影响那一份，不会连坐。
    var rows = [];
    this.data.dishes.forEach(function (d) {
      var parts = (d.parts && d.parts.length)
        ? d.parts
        : [{ orderId: '', who: '', qty: d.totalQty || 1, note: '' }];
      parts.forEach(function (p, i) {
        // 份数单独显示（还要能加减），备注跟「谁点的」放一起
        var whoText = (p.who ? p.who + ' 点的' : '今天这一单');
        if (p.note) whoText += ' · ' + p.note;
        var sub = whoText + ((p.qty || 1) > 1 ? ' · ' + (p.qty || 1) + ' 份' : '');
        rows.push({
          key: d.dishId + '@@' + (p.orderId || ('p' + i)),
          dishId: d.dishId,
          orderId: p.orderId || '',
          name: d.name,
          emoji: d.emoji || '🍽',
          image: d.image || '',
          qty: p.qty || 1,
          whoText: whoText,
          sub: sub
        });
      });
    });
    this.setData({ showEdit: true, editRows: rows });
  },

  closeEdit: function () { this.setData({ showEdit: false }); },

  // 在弹层里按 (菜品, 订单) 精确定位到那一行
  findEditRow: function (id, oid) {
    var list = this.data.editRows || [];
    return list.filter(function (r) {
      return r.dishId === id && (r.orderId || '') === (oid || '');
    })[0];
  },

  tapRemove: function (e) {
    var ds = e.currentTarget.dataset;
    var row = this.findEditRow(ds.id, ds.oid);
    if (!row) return;
    var qty = Math.max(1, row.qty || 1);
    var self = this;
    this.setData({
      showEditForm: true, editOp: 'remove',
      editDishId: ds.id, editOrderId: ds.oid || '', editDishName: row.name,
      editTargetText: qty + ' 份 · ' + row.whoText,
      editReason: '', picked: null, pickedText: '',
      editQtyMax: qty, editQty: qty
    }, function () { self.buildPreview(); });
  },

  tapReplace: function (e) {
    var ds = e.currentTarget.dataset;
    var row = this.findEditRow(ds.id, ds.oid);
    if (!row) return;
    var qty = Math.max(1, row.qty || 1);
    // 替换弹层之后还要用这一行的份数上限
    this._pickQtyMax = qty;
    this._allPick = store.menuOptions(ds.id);
    this.setData({
      showPick: true, pickList: this._allPick, pickKeyword: '', customName: '',
      editDishId: ds.id, editOrderId: ds.oid || '', editDishName: row.name,
      editTargetText: qty + ' 份 · ' + row.whoText,
      editQtyMax: qty, editQty: qty
    });
  },

  closePick: function () { this.setData({ showPick: false }); },

  onPickKeyword: function (e) {
    var kw = (e.detail.value || '').trim();
    var all = this._allPick || [];
    this.setData({
      pickKeyword: kw,
      pickList: kw ? all.filter(function (d) { return d.name.indexOf(kw) >= 0; }) : all
    });
  },

  onCustomName: function (e) { this.setData({ customName: e.detail.value }); },

  choosePick: function (e) {
    var id = e.currentTarget.dataset.id;
    var d = (this._allPick || []).filter(function (x) { return x.id === id; })[0];
    if (!d) return;
    this.openEditForm('replace', { id: d.id, name: d.name, price: d.price, emoji: d.emoji, image: d.image });
  },

  useCustomDish: function () {
    var name = (this.data.customName || '').trim();
    if (!name) { wx.showToast({ title: '先写个菜名', icon: 'none' }); return; }
    this.openEditForm('replace', { id: '', name: name, price: 0, emoji: '🍽', image: '' });
  },

  openEditForm: function (op, picked) {
    var self = this;
    var qty = Math.max(1, this._pickQtyMax || 1);
    this.setData({
      showPick: false,
      showEditForm: true,
      editOp: op,
      picked: picked,
      pickedText: picked ? picked.name : '',
      editReason: '',
      editQtyMax: qty,
      editQty: qty
    }, function () { self.buildPreview(); });
  },

  closeEditForm: function () { this.setData({ showEditForm: false }); },
  onReason: function (e) {
    var self = this;
    this.setData({ editReason: e.detail.value }, function () { self.buildPreview(); });
  },

  // 这次动其中几份：1 ~ 这一行的总份数
  decEditQty: function () {
    if (this.data.editQty <= 1) return;
    var self = this;
    this.setData({ editQty: this.data.editQty - 1 }, function () { self.buildPreview(); });
  },

  incEditQty: function () {
    if (this.data.editQty >= this.data.editQtyMax) return;
    var self = this;
    this.setData({ editQty: this.data.editQty + 1 }, function () { self.buildPreview(); });
  },

  buildPreview: function () {
    var d = this.data;
    var n = Math.max(1, d.editQty || 1);
    var q = n > 1 ? (n + ' 份') : '';
    var reason = (d.editReason || '').trim();
    var r = reason ? ('，原因：' + reason) : '';
    var text = d.editOp === 'remove'
      ? ('删除' + q + '「' + d.editDishName + '」' + r)
      : (q + '「' + d.editDishName + '」换成「' + (d.pickedText || '') + '」' + r);
    this.setData({ editPreviewText: text });
  },

  // 行内直接加减份数：连点只提交最终值，避免每一下都发一条变动通知
  changeRowQty: function (e) {
    var ds = e.currentTarget.dataset;
    var delta = Number(ds.delta) || 0;
    var row = this.findEditRow(ds.id, ds.oid);
    if (!row || !delta) return;
    var key = row.key;
    var self = this;
    this._qtyDraft = this._qtyDraft || {};
    var base = this._qtyDraft[key] || row.qty || 1;
    var target = Math.max(1, Math.min(99, base + delta));
    if (target === base) return;
    this._qtyDraft[key] = target;
    // 先本地改数字，点得快也不卡
    var rows = (this.data.editRows || []).map(function (r) {
      return r.key === key ? Object.assign({}, r, { qty: target }) : r;
    });
    this.setData({ editRows: rows });
    clearTimeout(this._qtyTimer);
    this._qtyTimer = setTimeout(function () {
      wx.showLoading({ title: '同步中' });
      store.editTodayDish({ op: 'qty', dishId: ds.id, orderId: ds.oid || '', qty: target })
        .then(function () {
          wx.hideLoading();
          self._qtyDraft = {};
          cloud.invalidate('getKitchen');
          cloud.invalidate('listOrders');
          self.load(true);
        })
        .catch(function (err) {
          wx.hideLoading();
          self._qtyDraft = {};
          wx.showToast({ title: (err && err.message) || '改份数失败', icon: 'none' });
          self.load(true);
        });
    }, 600);
  },

  submitEdit: function () {
    if (this.data.submitting) return;
    var self = this;
    var payload = {
      op: this.data.editOp,
      dishId: this.data.editDishId,
      // 只改这一单的这一份；为空表示整道菜一起改（老逻辑，兜底用）
      orderId: this.data.editOrderId || '',
      // 这次动其中几份（1 ~ 这一行总数）；改份数操作时是目标份数
      qty: Math.max(1, this.data.editQty || 1),
      reason: (this.data.editReason || '').trim(),
      newDish: this.data.picked || null
    };
    this.setData({ submitting: true });
    wx.showLoading({ title: '同步中' });
    store.editTodayDish(payload).then(function (r) {
      wx.hideLoading();
      self.setData({ submitting: false, showEditForm: false, showPick: false, showEdit: false });
      cloud.invalidate('getKitchen');
      cloud.invalidate('listOrders');
      // 不做本地「改一行」的乐观更新：同名菜的份数、合并、整单取消都要服务端重算，
      // 本地猜错反而会显示成错的份数，直接拉一次权威数据
      self.load(true);
      wx.showToast({ title: (r && r.text) || '已同步到成员订单', icon: 'none' });
    }).catch(function (err) {
      wx.hideLoading();
      self.setData({ submitting: false });
      wx.showToast({ title: (err && err.message) || '改动失败', icon: 'none' });
    });
  },

  // 阻止弹层里的点击穿透到页面
  noop: function () {}
});
