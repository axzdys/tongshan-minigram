const cloud = require('../../utils/cloud.js');
const store = require('../../utils/order-store.js');

Page({
  data: {
    loading: true,
    error: '',
    me: null,
    hasProfile: false,
    members: [],
    chef: null,
    chefRequests: [],
    canRequestChef: false,
    meRequested: false,
    familyName: '',
    familyCode: '',
    isOwner: false,
    pokes: [],
    // 离开家庭 / 解散家庭 / 指定下一任家庭主
    showDanger: false,      // 危险操作区默认折叠，点三角才展开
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
      me: st.me,
      hasProfile: !!st.hasProfile,
      members: members,
      familyName: (st.family && st.family.name) || '',
      familyCode: (st.family && st.family.inviteCode) || '',
      isOwner: !!(st.family && st.family.isOwner),
      chef: st.chef,
      chefRequests: st.chefRequests || [],
      canRequestChef: !!st.canRequestChef,
      meRequested: !!st.meRequested,
      pokes: st.pokes || []
    });
  },

  claimChef: function () {
    if (!this.data.hasProfile) {
      wx.showToast({ title: '先在「设置 → 我是谁」里填一下身份', icon: 'none' });
      return;
    }
    if (this.data.me && this.data.me.roleType === 'guest') {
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
      self.refresh();
      wx.showToast({ title: '今天你掌勺', icon: 'none' });
    }).catch(function (err) {
      wx.hideLoading();
      wx.showToast({ title: (err && err.message) || '设置失败', icon: 'none' });
    });
  },

  cancelChef: function () {
    var self = this;
    cloud.call('clearChef').then(function () {
      cloud.invalidate('getState');
      self.refresh();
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
    if (this.data.me && this.data.me.roleType === 'guest') {
      wx.showToast({ title: '访客不能抢厨，请在「设置 → 我是谁」里改成家庭成员', icon: 'none' });
      return;
    }
    var self = this;
    wx.showLoading({ title: '申请中' });
    cloud.call('requestChef').then(function () {
      wx.hideLoading();
      cloud.invalidate('getState');
      self.refresh();
      wx.showToast({ title: '已申请，等 TA 同意', icon: 'none' });
    }).catch(function (err) {
      wx.hideLoading();
      // 失败多半是状态已变（别人抢先当上厨师 / 已经有人接过），重拉一次纠正界面
      cloud.invalidate('getState');
      self.refresh();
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
          self.refresh();
          wx.showToast({ title: '已交给 ' + nick, icon: 'none' });
        }).catch(function (err) {
          wx.hideLoading();
          cloud.invalidate('getState');
          self.refresh();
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
      self.refresh();
      wx.showToast({ title: '已拒绝', icon: 'none' });
    }).catch(function (err) {
      wx.hideLoading();
      cloud.invalidate('getState');
      self.refresh();
      wx.showToast({ title: (err && err.message) || '操作失败', icon: 'none' });
    });
  },

  // 戳一戳：先选一句话，再发给对方
  pokeMember: function (e) {
    var openid = e.currentTarget.dataset.openid;
    var nick = e.currentTarget.dataset.nick;
    if (!this.data.hasProfile) {
      wx.showToast({ title: '先在「设置 → 我是谁」里填一下身份', icon: 'none' });
      return;
    }
    var self = this;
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

  readPokes: function () {
    var self = this;
    cloud.call('markPokesRead').then(function (st) {
      cloud.invalidate('getState');
      self.setData({ pokes: (st && st.pokes) || [] });
    }).catch(function () {});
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
