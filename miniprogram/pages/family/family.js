const cloud = require('../../utils/cloud.js');
const store = require('../../utils/order-store.js');

Page({
  data: {
    loading: true,
    error: '',
    members: [],
    familyName: '',
    familyCode: '',
    isOwner: false,
    pokes: [],
    // 离开家庭 / 解散家庭 / 指定下一任家庭主
    showDanger: false,      // 危险操作区默认折叠，点三角才展开
    // 家庭主管理家人：改名 / 移除 / 分享邀请
    showRename: false,
    renameOpenid: '',
    renameOldNick: '',
    renameNick: '',
    renameRole: '',
    renameRoles: ['妈妈', '爸爸', '老婆', '老公', '儿子', '女儿', '弟弟', '妹妹', '爷爷', '奶奶'],
    showTransfer: false,
    transferList: [],
    transferSelected: '',
    transferName: ''
  },

  onShow: function () {
    this.refresh();
    if (!this._live) {
      var self = this;
      this._live = cloud.watchLive(function () {
        cloud.invalidate('getState');
        self.refresh();
      });
    }
    this._live.start();
  },

  onHide: function () { if (this._live) this._live.stop(); },
  onUnload: function () { if (this._live) this._live.destroy(); },

  onPullDownRefresh: function () {
    var self = this;
    this.refresh().then(function () {
      wx.stopPullDownRefresh();
    });
  },

  refresh: function () {
    var self = this;
    this.setData({ loading: true, error: '' });
    return cloud.refresh(function () { return cloud.call('getState'); }, 'getState', function (st) {
      self.applyState(st);
    }, function (err, hadCache) {
      if (!hadCache) self.setData({ loading: false, error: (err && err.message) || '云端连不上' });
    });
  },

  // 把云端状态渲染到页面（供「先显旧缓存 + 后台刷新」复用）
  applyState: function (st) {
    var members = (st.members || []).map(function (m) {
      var av = store.parseAvatar(m.avatarUrl);
      return Object.assign({}, m, {
        initial: (m.nick || '?').slice(0, 1),
        avatarType: av.type,
        avatarValue: av.value
      });
    });
    this.setData({
      loading: false,
      error: '',
      members: members,
      familyName: (st.family && st.family.name) || '',
      familyCode: (st.family && st.family.inviteCode) || '',
      isOwner: !!(st.family && st.family.isOwner),
      pokes: st.pokes || []
    });
  },

  // （「今天我下厨」「取消我下厨」「抢厨」和「戳一戳」已移到「备餐」页，这里只留家人列表与家庭管理）

  readPokes: function () {
    var self = this;
    cloud.call('markPokesRead').then(function (st) {
      cloud.invalidate('getState');
      self.setData({ pokes: (st && st.pokes) || [] });
    }).catch(function () {});
  },

  // ===== 家人管理（家庭主）：改称呼 / 角色、移出家庭、分享邀请 =====
  goProfile: function () {
    wx.navigateTo({ url: '/pages/profile/profile' });
  },

  openRename: function (e) {
    var ds = e.currentTarget.dataset;
    this.setData({
      showRename: true,
      renameOpenid: ds.openid || '',
      renameOldNick: ds.nick || '',
      renameNick: ds.nick || '',
      renameRole: ds.role || ''
    });
  },

  closeRename: function () { this.setData({ showRename: false }); },

  onRenameNick: function (e) { this.setData({ renameNick: e.detail.value }); },

  onRenameRole: function (e) {
    var r = e.currentTarget.dataset.role || '';
    // 再点一次同一个角色 = 取消家庭角色
    this.setData({ renameRole: this.data.renameRole === r ? '' : r });
  },

  saveRename: function () {
    var nick = (this.data.renameNick || '').trim();
    if (!nick) {
      wx.showToast({ title: '称呼不能为空', icon: 'none' });
      return;
    }
    var self = this;
    wx.showLoading({ title: '保存中' });
    cloud.call('renameMember', {
      openid: this.data.renameOpenid,
      nick: nick,
      role: this.data.renameRole || ''
    }).then(function () {
      wx.hideLoading();
      self.setData({ showRename: false });
      cloud.invalidate('getState');
      cloud.invalidate('getKitchen');
      self.refresh();
      wx.showToast({ title: '已改好', icon: 'success' });
    }).catch(function (err) {
      wx.hideLoading();
      wx.showToast({ title: (err && err.message) || '保存失败', icon: 'none' });
    });
  },

  removeMember: function (e) {
    var ds = e.currentTarget.dataset;
    var nick = ds.nick || '这位家人';
    var self = this;
    wx.showModal({
      title: '移除家人',
      content: '把「' + nick + '」移出家庭？移除后 TA 看不到这个家庭的菜单和点单，之后可以重新用邀请码加入。',
      confirmText: '移除',
      confirmColor: '#fa5151',
      success: function (r) {
        if (!r.confirm) return;
        wx.showLoading({ title: '移除中' });
        cloud.call('removeMember', { openid: ds.openid }).then(function () {
          wx.hideLoading();
          cloud.invalidate('getState');
          cloud.invalidate('getKitchen');
          cloud.invalidate('listOrders');
          self.refresh();
          wx.showToast({ title: '已移除', icon: 'none' });
        }).catch(function (err) {
          wx.hideLoading();
          wx.showToast({ title: (err && err.message) || '移除失败', icon: 'none' });
        });
      }
    });
  },

  // 分享卡片带邀请码，对方打开点餐页会直接弹出「加入家庭」并预填邀请码
  onShareAppMessage: function () {
    var code = this.data.familyCode || '';
    return {
      title: (this.data.familyName || '我家') + ' 喊你一起来点菜',
      path: '/pages/menu/menu' + (code ? ('?invite=' + encodeURIComponent(code)) : '')
    };
  },

  // ===== 家庭管理：邀请码 / 离开家庭 / 解散家庭 / 指定下一任家庭主 =====
  toggleDanger: function () {
    this.setData({ showDanger: !this.data.showDanger });
  },

  copyInviteCode: function () {
    if (!this.data.familyCode) return;
    wx.setClipboardData({
      data: this.data.familyCode,
      success: function () { wx.showToast({ title: '邀请码已复制', icon: 'success' }); }
    });
  },

  leaveFamily: function () {
    if (!this.data.familyName) {
      wx.showToast({ title: '你还没有加入家庭', icon: 'none' });
      return;
    }
    var self = this;
    if (!this.data.isOwner) {
      wx.showModal({
        title: '离开家庭',
        content: '离开后将看不到这个家庭的点单和菜单，之后可以再用邀请码加入。',
        confirmText: '确认离开', confirmColor: '#fa5151',
        success: function (r) { if (r.confirm) self.doLeave(''); }
      });
      return;
    }
    var others = (this.data.members || []).filter(function (m) { return !m.isMe; });
    if (!others.length) {
      // 家里只剩自己：离开即解散
      this.requestDissolve('家里只有你一个人，离开后家庭会自动解散，菜单和点单记录会一并清掉且无法恢复。');
      return;
    }
    wx.showModal({
      title: '是否指定成员成为下一任家庭主人？',
      content: '选「是」可以指定任意一位成员；选「否」将由系统随机选一位成员，并直接离开家庭。',
      confirmText: '是', cancelText: '否', confirmColor: '#ff6b35',
      success: function (r) {
        if (r.confirm) {
          self.setData({
            showTransfer: true, transferList: others,
            transferSelected: '', transferName: ''
          });
        } else if (r.cancel) {
          self.doLeave(''); // 否 → 系统随机指派
        }
      }
    });
  },

  dissolveFamily: function () {
    if (!this.data.isOwner) {
      wx.showToast({ title: '只有家庭主可以解散家庭', icon: 'none' });
      return;
    }
    this.requestDissolve('会删除这个家庭的菜单、点单记录、成员和下厨状态，且无法恢复。确定吗？');
  },

  requestDissolve: function (content) {
    var self = this;
    wx.showModal({
      title: '解散家庭',
      content: content,
      confirmText: '确认解散', confirmColor: '#fa5151',
      success: function (r) {
        if (!r.confirm) return;
        wx.showLoading({ title: '处理中' });
        store.dissolveFamily().then(function () {
          wx.hideLoading();
          self.afterFamilyChange('家庭已解散');
        }).catch(function (err) {
          wx.hideLoading();
          wx.showToast({ title: (err && err.message) || '解散失败', icon: 'none' });
        });
      }
    });
  },

  chooseSuccessor: function (e) {
    var id = e.currentTarget.dataset.id;
    var m = (this.data.transferList || []).filter(function (x) { return x.openid === id; })[0];
    this.setData({ transferSelected: id, transferName: m ? m.nick : '' });
  },

  closeTransfer: function () { this.setData({ showTransfer: false }); },

  confirmSuccessor: function () {
    if (!this.data.transferSelected) {
      wx.showToast({ title: '先选一位成员', icon: 'none' });
      return;
    }
    var self = this;
    wx.showModal({
      title: '确定选择此成员为下一任家庭主人',
      content: '确定选择「' + this.data.transferName + '」成为下一任家庭主人吗？点击「是」后你将离开家庭。',
      confirmText: '是', cancelText: '否', confirmColor: '#ff6b35',
      success: function (r) {
        if (r.confirm) self.doLeave(self.data.transferSelected);
        // 点「否」：取消本次确认，弹层保留，可重新选人后再次确认
      }
    });
  },

  doLeave: function (successor) {
    var self = this;
    wx.showLoading({ title: '处理中' });
    store.leaveFamily(successor).then(function (r) {
      wx.hideLoading();
      self.setData({ showTransfer: false });
      self.afterFamilyChange(r && r.dissolved ? '家庭已解散' : '已离开家庭');
    }).catch(function (err) {
      wx.hideLoading();
      wx.showToast({ title: (err && err.message) || '操作失败', icon: 'none' });
    });
  },

  afterFamilyChange: function (title) {
    cloud.invalidate();                       // 清掉所有页面的缓存，避免显示旧家庭数据
    try { wx.removeStorageSync('role_setup_done'); } catch (e) {}
    this.refresh();
    wx.showModal({
      title: title,
      content: '去点餐页可以创建自己的家庭，或用邀请码加入别人的家庭。',
      confirmText: '去点餐页', cancelText: '待会儿',
      success: function (r) { if (r.confirm) wx.switchTab({ url: '/pages/menu/menu' }); }
    });
  },

  goMenu: function () {
    wx.switchTab({ url: '/pages/menu/menu' });
  }
});
