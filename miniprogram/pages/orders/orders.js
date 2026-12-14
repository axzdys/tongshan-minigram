const store = require('../../utils/order-store.js');
const cloud = require('../../utils/cloud.js');

// 进度四点：确认订单(已接单) → 买菜 → 准备做饭 → 出锅
const STEPS = ['已下单', '已接单', '买菜中', '做饭中', '出锅'];
// 出锅后订单落「已完成」终态：不再计入备餐，今晚菜品仍展示
const ENDED = ['出锅', '做好了', '已完成', '已取消', '已拒绝'];
const STATUS_CLASS = {
  '待特批': 'pending', '已特批': 'approved', '已拒绝': 'rejected',
  '已取消': 'cancelled', '已下单': 'placed', '已接单': 'accepted',
  '买菜中': 'buying', '做饭中': 'cooking', '出锅': 'done', '做好了': 'done', '已完成': 'done'
};
// 旧状态「做好了」对外统一叫「出锅」
const STATUS_TEXT = { '做好了': '出锅' };

// 统一用北京时间判定「今天」，与服务端 todayStr() 对齐（#9：避免非 UTC+8 时区错位）
function beijingDateStr(ts) {
  return new Date((ts == null ? Date.now() : ts) + 8 * 3600 * 1000).toISOString().slice(0, 10);
}
function sameDay(ts) {
  if (ts == null) return false;
  return beijingDateStr(ts) === beijingDateStr(Date.now());
}

Page({
  data: {
    loading: true,
    empty: true,
    // 分组折叠状态（今日订单默认展开）
    openToday: true,
    openMine: false,
    openOthers: false,
    todayOrders: [],
    mineHistory: [],
    othersOrders: [],
    counts: { today: 0, mine: 0, others: 0 },
    tonight: [],
    hasTonight: false,
    chefIsMe: false,
    unread: 0,
    messages: [],
    showMessages: false,
    // 微信通知诊断默认折叠，想看再点
    showDiag: false,
    // 今日终态 / 微信通知诊断
    todayFinished: false,
    finishedChefNick: '',
    notifyLogs: [],
    notifyNote: '',
    // 这台微信自己的订阅授权状态（每个微信号各自独立，家里其他人看到的会不一样）
    subLabel: '',
    subTone: ''
  },

  onShow: function () {
    this.load();
    // 停留本页也自动更新：进度、别人下的单、消息都会自己刷出来
    if (!this._live) {
      var self = this;
      this._live = cloud.watchLive(function () { self.load({ live: true }); });
    }
    this._live.start();
  },

  onHide: function () { if (this._live) this._live.stop(); },
  onUnload: function () {
    if (this._live) this._live.destroy();
    if (this._renderTimer) { clearTimeout(this._renderTimer); this._renderTimer = null; }
  },

  load: function (opts) {
    var o = (opts && typeof opts === 'object') ? opts : { force: !!opts };
    var rOpts = o.live ? { force: true, silentCache: true } : (o.force ? { force: true } : null);
    var self = this;
    store.getSettings().then(function (settings) {
      self._settings = settings;
      cloud.refresh(function () { return cloud.call('getState'); }, 'getState', function (st) {
        self._state = st || {};
        self._chefIsMe = !!(st && st.chef && st.chef.isMe);
        self.scheduleRender();
      }, function () {}, rOpts);
      cloud.refresh(function () { return store.getOrders(); }, 'listOrders', function (list) {
        self._orders = list;
        self.scheduleRender();
      }, function (err, hadCache) {
        if (!hadCache) {
          self.setData({ loading: false, empty: true });
          wx.showToast({ title: (err && err.message) || '订单加载失败', icon: 'none' });
        }
      }, rOpts);
      // 菜单图映射用本地缓存（latestMenuMap 零网络，备餐页也是这么做的）。
      // 以前每次进订单页都额外打一个 getMenu 云函数，属于重复请求。
      self._menuMap = store.latestMenuMap();
      // 冷启动直接进订单页、本地还没有菜单缓存时，才补拉一次
      if (!o.live && !Object.keys(self._menuMap).length) {
        cloud.refresh(function () { return store.getMenuBundle(); }, 'getMenu', function (bundle) {
          var map = {};
          (bundle && bundle.menu || []).forEach(function (d) { map[d.id] = d; });
          self._menuMap = map;
          self.scheduleRender();
        }, function () {});
      }
      self.loadMessages(rOpts);
      // 微信通知诊断日志只在用户点开消息中心时拉（openMessages 里已调用），
      // 不在每次进页面时白打一个云函数。
    });
  },

  // 微信通知到底发出去没有：把云函数里 subscribeMessage.send 的结果显示出来
  loadNotifyLog: function () {
    var self = this;
    store.getNotifyLog().then(function (r) {
      var p = function (n) { return n < 10 ? '0' + n : '' + n; };
      var KIND = { success: '点餐成功', progress: '进度更新', cancel: '取消通知', ready: '饭做好了' };
      var list = ((r && r.list) || []).map(function (n) {
        var d = new Date(n.at || Date.now());
        return {
          ok: !!n.ok,
          code: n.errCode || 0,
          kindText: KIND[n.kind] || n.kind || '通知',
          text: n.ok ? '微信已送达' : (n.errText || '发送失败'),
          time: p(d.getHours()) + ':' + p(d.getMinutes())
        };
      });
      self.setData({ notifyLogs: list, notifyNote: (r && r.note) || '' });
    }).catch(function () {});
  },

  // 消息中心：确认订单 / 进度变化 / 菜品被改动，都会推一条进来
  loadMessages: function (rOpts) {
    var self = this;
    cloud.refresh(function () { return store.listMessages(); }, 'listMessages', function (r) {
      var p = function (n) { return n < 10 ? '0' + n : '' + n; };
      var list = ((r && r.list) || []).map(function (m) {
        var d = new Date(m.createdAt || Date.now());
        return {
          id: m.id,
          title: m.title || '消息',
          body: m.body || '',
          read: !!m.read,
          icon: m.type === 'dish' ? '🍽' : (m.type === 'progress' ? '🔥' : (m.type === 'confirm' ? '✅' : '🔔')),
          time: (d.getMonth() + 1) + '-' + d.getDate() + ' ' + p(d.getHours()) + ':' + p(d.getMinutes())
        };
      });
      self.setData({ messages: list, unread: (r && r.unread) || 0 });
    }, function () {}, rOpts || null);
  },

  openMessages: function () {
    // 诊断默认收起：它是排查工具，不该一打开就占满半个弹层
    this.setData({ showMessages: true, showDiag: false });
    this.loadNotifyLog();
    this.loadSubStatus();
  },

  // 这台手机上、这个微信号自己的授权状态。用户最容易误解的就是「我开过了，家里人也该收到」——
  // 实际上授权和额度都是按微信号各算各的，必须在每台手机上各自点一次。
  loadSubStatus: function () {
    var self = this;
    var NAMES = { success: '点餐成功', progress: '进度更新', cancel: '取消通知', ready: '饭做好了' };
    var label = function (keys) {
      return keys.map(function (k) { return NAMES[k] || k; }).join(' / ');
    };
    cloud.subStatus().then(function (r) {
      var text = '', tone = 'idle';
      if (!r || !r.supported) {
        text = '查不到这台手机的订阅状态（微信版本较老），点下方按钮开启即可。';
      } else if (!r.mainSwitch) {
        text = '⚠️ 这台微信把小程序的「订阅消息」总开关关掉了：请点右上角 ··· → 设置 → 打开「订阅消息」，再点下方按钮。';
        tone = 'bad';
      } else if (!r.accepted.length) {
        text = '❌ 这台微信还没授权过任何提醒 —— 授权按微信号各自独立，家里每个人都要在自己手机上各自点一次。';
        tone = 'bad';
      } else {
        text = '✅ 这台微信已允许：' + label(r.accepted);
        var rest = r.rejected.concat(r.none);
        if (rest.length) text += '；还没开：' + label(rest);
        tone = 'ok';
      }
      self.setData({ subLabel: text, subTone: tone });
    }).catch(function () {});
  },
  closeMessages: function () { this.setData({ showMessages: false }); },
  toggleDiag: function () { this.setData({ showDiag: !this.data.showDiag }); },

  markRead: function () {
    var self = this;
    store.markMessagesRead([]).then(function () {
      cloud.invalidate('listMessages');
      self.setData({ unread: 0, messages: self.data.messages.map(function (m) { return Object.assign({}, m, { read: true }); }) });
    }).catch(function () {});
  },

  // 微信一次最多授权 3 个模板，第 4 个「饭做好了」单独授权
  enableReadyNotify: function () {
    cloud.requestSubscribe('ready').then(function (r) {
      wx.showToast({
        title: r.granted ? '已开启，出锅时会提醒你' : '没开启：再点一次，弹窗里选「允许」',
        icon: 'none'
      });
    });
  },

  // 重新授权「下单 / 进度 / 取消」三个模板（一次性订阅额度用完后再点一次）
  enableMainNotify: function () {
    cloud.requestSubscribe().then(function (r) {
      if (r.granted) {
        wx.showToast({ title: '已开启 ' + r.accepted.length + ' 类微信提醒', icon: 'none' });
        return;
      }
      // 微信「总是拒绝」之后不会再弹窗，只能去小程序设置里打开，否则用户会一直点没反应
      wx.showModal({
        title: '没开启成功',
        content: '弹窗里要选「允许」，并勾上「总是保持以上选择」。\n如果点了按钮完全不弹窗，说明之前选过「总是拒绝」：点右上角「···」→「设置」→ 打开「订阅消息 / 接收通知」后再回来点一次。',
        showCancel: false,
        confirmText: '知道了'
      });
    });
  },

  goKitchen: function () { wx.switchTab({ url: '/pages/kitchen/kitchen' }); },

  buildOrder: function (o, chefIsMe) {
    var settings = this._settings || {};
    var items = o.items || [];
    var d = new Date(o.createdAt);
    var p = function (n) { return n < 10 ? '0' + n : '' + n; };
    var timeText = (d.getMonth() + 1) + '-' + d.getDate() + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
    var status = o.status || '已下单';
    var isCancelled = status === '已取消' || status === '已拒绝';
    var ended = ENDED.indexOf(status) >= 0;
    // 访客「已特批」等同「已下单」；旧「做好了」等同「出锅」
    var eff = status === '已特批' ? '已下单' : (status === '做好了' ? '出锅' : status);
    var stepIdx = STEPS.indexOf(eff);
    // 老订单快照：菜单里同 id 的菜有新图就用新图（补了菜品图，历史单也跟着显示新图）
    var menuMap = this._menuMap || {};
    if (!Object.keys(menuMap).length) menuMap = store.latestMenuMap();
    var dishes = items.map(function (it) {
      var m = menuMap[it.id];
      return {
        name: it.name,
        note: it.note || '',
        qty: it.qty || 1,
        image: (m && m.image) || it.image || '',
        emoji: (m ? (m.emoji || '🍽') : (it.emoji || '🍽'))
      };
    });
    var qty = items.reduce(function (n, it) { return n + (it.qty || 1); }, 0);
    // 厨师删/换菜后写在订单数据里的变更说明（成员能直接看到原因）
    var changes = (o.changes || []).map(function (c) { return { text: c.text || '' }; })
      .filter(function (c) { return !!c.text; });
    return Object.assign({}, o, {
      whoText: o.who || '家人',
      timeText: timeText,
      dishes: dishes,
      isCancelled: isCancelled,
      ended: ended,
      // 已结束（出锅/取消）的单默认折叠，只露图片，点一下展开
      collapsed: ended,
      open: false,
      statusText: STATUS_TEXT[status] || status,
      statusClass: STATUS_CLASS[status] || '',
      stepIdx: stepIdx,
      showProgress: !isCancelled && !ended && stepIdx >= 1,
      isPendingConfirm: !isCancelled && !ended && stepIdx <= 0,
      changes: changes,
      hasChanges: changes.length > 0,
      editedText: !isCancelled && !!o.updatedAt ? '已修改过' : '',
      moneyText: store.showsMoney(settings, items) ? ('合计 ¥' + o.total) : ('共 ' + qty + ' 份')
    });
  },

  // 合并渲染：getState 和 listOrders 是并行回来的，原来各触发一次全量 setData，
  // 等于白渲染两遍。16ms 内的多次请求合成一次，页面只抖一下。
  scheduleRender: function () {
    var self = this;
    if (this._renderTimer) return;
    this._renderTimer = setTimeout(function () {
      self._renderTimer = null;
      self.renderOrders();
    }, 16);
  },

  renderOrders: function () {
    var self = this;
    var chefIsMe = !!self._chefIsMe;
    var orders = self._orders || [];
    var today = [];
    var mineHistory = [];
    var others = [];
    var tonightMap = {};
    var picMap = self._menuMap || {};
    if (!Object.keys(picMap).length) picMap = store.latestMenuMap();
    var TONIGHT_STATUS = ['已接单', '买菜中', '做饭中', '出锅', '做好了', '已完成'];

    orders.forEach(function (o) {
      var item = self.buildOrder(o, chefIsMe);
      if (o.isMine) {
        if (sameDay(o.createdAt) && !item.isCancelled) {
          today.push(item);
        } else {
          mineHistory.push(item);
        }
      } else if (!item.isCancelled || sameDay(o.createdAt)) {
        others.push(item);
      }
      // 今晚菜品：确认订单后，今天所有单的菜去重（不显示数量/价格/备注）
      if (sameDay(o.createdAt) && TONIGHT_STATUS.indexOf(o.status) >= 0) {
        (o.items || []).forEach(function (it) {
          if (!tonightMap[it.id]) {
            var pic = picMap[it.id];
            tonightMap[it.id] = {
              name: it.name,
              image: (pic && pic.image) || it.image || '',
              emoji: (pic && pic.emoji) || it.emoji || '🍽'
            };
          }
        });
      }
    });

    var tonight = Object.keys(tonightMap).map(function (k) { return tonightMap[k]; });
    var st = self._state || {};
    var payload = {
      loading: false,
      empty: orders.length === 0,
      chefIsMe: chefIsMe,
      todayFinished: !!st.todayFinished,
      finishedChefNick: st.finishedChefNick || '',
      todayOrders: today,
      counts: { today: today.length, mine: mineHistory.length, others: others.length },
      tonight: tonight,
      hasTonight: tonight.length > 0
    };
    // 折叠起来的分组不往渲染层传：用久了历史订单几百条，每次刷新全量 setData 纯属白卡一下。
    // 展开时 toggleMine / toggleOthers 会重新调用本函数把列表补上。
    payload.mineHistory = self.data.openMine ? mineHistory : [];
    payload.othersOrders = self.data.openOthers ? others : [];
    self.setData(payload);
  },

  // —— 分组折叠 ——
  toggleToday: function () { this.setData({ openToday: !this.data.openToday }); },
  // 展开时补列表、收起时清空（折叠态不占渲染层）
  toggleMine: function () {
    var next = !this.data.openMine;
    var self = this;
    this.setData({ openMine: next }, function () { if (self._orders) self.scheduleRender(); });
  },
  toggleOthers: function () {
    var next = !this.data.openOthers;
    var self = this;
    this.setData({ openOthers: next }, function () { if (self._orders) self.scheduleRender(); });
  },

  // 已完成的单：点一下展开 / 收起
  toggleOpen: function (e) {
    var id = e.currentTarget.dataset.id;
    var patch = {};
    ['todayOrders', 'mineHistory', 'othersOrders'].forEach(function (key) {
      var list = this.data[key];
      var idx = -1;
      for (var i = 0; i < list.length; i++) {
        if (list[i].id === id) { idx = i; break; }
      }
      if (idx >= 0) patch[key + '[' + idx + '].open'] = !list[idx].open;
    }, this);
    if (Object.keys(patch).length) this.setData(patch);
  },

  // 进度由厨师在「备餐」统一推进（点进度节点 / 退回 / 取消接单），这里不再逐单标记
  // 再来一单：把菜品追加进「已点菜品」，生成一张新订单
  reorder: function (e) {
    var id = e.currentTarget.dataset.id;
    var order = this.findOrder(id);
    if (!order) return;
    store.getCart().then(function (cart) {
      var map = {};
      cart.forEach(function (it) { map[it.id] = it; });
      order.items.forEach(function (it) {
        if (map[it.id]) {
          map[it.id].qty += it.qty;
        } else {
          cart.push({
            id: it.id,
            name: it.name,
            price: it.price,
            emoji: it.emoji || '🍽',
            image: it.image || '',
            hidePrice: !!it.hidePrice,
            priceText: it.priceText || '',
            qty: it.qty
          });
        }
      });
      return store.saveCart(cart);
    }).then(function () {
      wx.switchTab({ url: '/pages/menu/menu' });
      wx.showToast({ title: '已放回已点菜品', icon: 'none' });
    });
  },

  // 修改：把该订单的菜替换进「已点菜品」，提交时更新这张订单（订单号不变）
  editOrder: function (e) {
    var id = e.currentTarget.dataset.id;
    var order = this.findOrder(id);
    if (!order) return;
    if (order.isCancelled) {
      wx.showToast({ title: '已取消的订单不能修改', icon: 'none' });
      return;
    }
    store.setEditing({
      id: order.id,
      items: order.items,
      note: order.note || '',
      who: order.who || ''
    }).then(function () {
      return store.saveCart(order.items);
    }).then(function () {
      wx.switchTab({ url: '/pages/menu/menu' });
      wx.showToast({ title: '改完点「保存修改」', icon: 'none' });
    });
  },

  // 取消订单：保留记录，标记「已取消」
  cancelOrder: function (e) {
    var id = e.currentTarget.dataset.id;
    var self = this;
    wx.showModal({
      title: '取消订单',
      content: '确定取消这一单吗？取消后仍会保留记录，并标注「已取消」。',
      confirmColor: '#ff6b35',
      success: function (res) {
        if (res.confirm) {
          store.cancelOrder(id).then(function () {
            cloud.invalidate('listOrders');
            cloud.invalidate('getKitchen');
            cloud.invalidate('getState');
            self.load();
            wx.showToast({ title: '已取消', icon: 'none' });
          }).catch(function (err) {
            wx.showToast({ title: (err && err.message) || '取消失败', icon: 'none' });
          });
        }
      }
    });
  },

  // 删除记录：只对已取消的订单开放
  removeOrder: function (e) {
    var id = e.currentTarget.dataset.id;
    var self = this;
    wx.showModal({
      title: '删除记录',
      content: '这条已取消的订单记录将被彻底删除。',
      confirmColor: '#fa5151',
      success: function (res) {
        if (res.confirm) {
          store.removeOrder(id).then(function () {
            cloud.invalidate('listOrders');
            cloud.invalidate('getKitchen');
            cloud.invalidate('getState');
            self.load();
            wx.showToast({ title: '已删除', icon: 'none' });
          }).catch(function (err) {
            wx.showToast({ title: (err && err.message) || '删除失败', icon: 'none' });
          });
        }
      }
    });
  },

  // 在三个分组里找订单原始数据（含 items）
  findOrder: function (id) {
    var lists = [this.data.todayOrders, this.data.mineHistory, this.data.othersOrders];
    for (var i = 0; i < lists.length; i++) {
      var hit = lists[i].find(function (o) { return o.id === id; });
      if (hit) return hit;
    }
    // 折叠的原始单在 _orders 里
    return (this._orders || []).find(function (o) { return o.id === id; });
  }
});
