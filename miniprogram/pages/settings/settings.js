const store = require('../../utils/order-store.js');
const cloud = require('../../utils/cloud.js');

var ROLE_TEXT = { family: '家庭成员', friend: '朋友', guest: '访客' };

Page({
  data: {
    error: '',
    roleType: 'family',     // family / friend / guest
    roleSummary: '',        // 「家庭成员 · 妈妈」这种一行摘要
    nickInput: '',
    hasProfile: false,
    avatarType: 'none',
    avatarValue: '',
    familyName: '',
    memberCount: 0,
    approvals: []           // 待处理的访客特批
  },

  onShow: function () {
    this.loadAll();
  },

  loadAll: function () {
    var self = this;
    if (!cloud.available()) {
      this.setData({ error: '云端未启用，身份与特批功能暂不可用' });
      return;
    }
    cloud.refresh(function () { return cloud.call('getState'); }, 'getState', function (st) {
      var rt = (st && st.me && st.me.roleType) || store.getMyRole() || 'family';
      if (rt) store.saveMyRole(rt);
      var myAv = store.parseAvatar((st && st.me && st.me.avatarUrl) || '');
      var role = (st && st.me && st.me.role) || '';
      self.setData({
        error: '',
        roleType: rt,
        roleSummary: (ROLE_TEXT[rt] || '家庭成员') + (role ? ' · ' + role : ''),
        nickInput: (st && st.me && st.me.nick) || '',
        avatarType: myAv.type,
        avatarValue: myAv.value,
        familyName: (st && st.family && st.family.name) || '',
        memberCount: (st && st.members && st.members.length) || 0,
        hasProfile: !!st.hasProfile
      });
    }, function () {});
    this.loadApprovals();
  },

  // 待我处理的访客特批：走读缓存，切回设置页先秒显上次结果，10 秒内不重复打云函数
  loadApprovals: function () {
    var self = this;
    cloud.refresh(function () { return store.listGuestApprovals(); }, 'guestApprovals', function (list) {
      var arr = (list || []).map(function (o) {
        var items = o.items || [];
        var dishText = items.map(function (it) { return it.name + (it.note ? '（' + it.note + '）' : '') + 'x' + it.qty; }).join('、');
        var qty = items.reduce(function (n, it) { return n + it.qty; }, 0);
        return {
          id: o.id,
          byNick: o.byNick || '访客',
          dishText: dishText,
          note: o.note || '',
          qty: qty,
          moneyText: (o.total ? ('合计 ¥' + o.total) : ('共 ' + qty + ' 份'))
        };
      });
      self.setData({ approvals: arr });
    }).catch(function () {});
  },

  // 我是谁：进独立页面改头像 / 身份 / 称呼 / 角色
  goProfile: function () {
    wx.navigateTo({ url: '/pages/profile/profile' });
  },

  // 家庭管理：有家庭进家庭页（成员 + 邀请码 + 离开 / 解散），没家庭去点餐页创建或加入
  goFamilyEntry: function () {
    if (this.data.familyName) wx.navigateTo({ url: '/pages/family/family' });
    else wx.switchTab({ url: '/pages/menu/menu' });
  },

  goMenuTab: function () {
    wx.switchTab({ url: '/pages/menu/menu' });
  },

  // 菜单管理（菜品 / 分类 / 导入菜谱）
  goMenuAdmin: function () {
    wx.navigateTo({ url: '/pages/menu-admin/menu-admin' });
  },

  // 菜谱数据库（Supabase 自建库）：看做法并加入我的菜单
  goRecipeDb: function () {
    wx.navigateTo({ url: '/pages/recipe-db/recipe-db' });
  },

  // —— 处理访客特批 ——
  approve: function (e) {
    var id = e.currentTarget.dataset.id;
    var self = this;
    wx.showLoading({ title: '处理中' });
    store.approveGuestOrder(id).then(function () {
      wx.hideLoading();
      cloud.invalidate('listOrders');
      cloud.invalidate('getKitchen');
      cloud.invalidate('getState');
      cloud.invalidate('guestApprovals'); // 列表变了，必须清掉，否则 10 秒内还显示已处理那条
      self.loadApprovals();
      wx.showToast({ title: '已同意，进入备餐', icon: 'none' });
    }).catch(function (err) {
      wx.hideLoading();
      wx.showToast({ title: (err && err.message) || '操作失败', icon: 'none' });
    });
  },

  reject: function (e) {
    var id = e.currentTarget.dataset.id;
    var self = this;
    wx.showLoading({ title: '处理中' });
    store.rejectGuestOrder(id).then(function () {
      wx.hideLoading();
      cloud.invalidate('listOrders');
      cloud.invalidate('getState');
      cloud.invalidate('guestApprovals'); // 同上：清缓存再拉，避免显示已处理的旧条目
      self.loadApprovals();
      wx.showToast({ title: '已拒绝', icon: 'none' });
    }).catch(function (err) {
      wx.hideLoading();
      wx.showToast({ title: (err && err.message) || '操作失败', icon: 'none' });
    });
  }
});
