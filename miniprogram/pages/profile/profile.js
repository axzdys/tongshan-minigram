const store = require('../../utils/order-store.js');
const cloud = require('../../utils/cloud.js');

Page({
  data: {
    error: '',
    roleType: 'family',   // family / friend / guest
    nickInput: '',
    roleInput: '',
    roles: ['妈妈', '爸爸', '老婆', '老公', '儿子', '女儿', '弟弟', '妹妹', '爷爷', '奶奶', '朋友'],
    hasProfile: false,
    avatarUrl: '',        // 我的头像（'emoji:👩' 内置卡通 / 图片地址）
    avatarType: 'none',   // none / emoji / img
    avatarValue: '',
    showAvatarPicker: false,
    builtinAvatars: store.BUILTIN_AVATARS
  },

  onShow: function () {
    this.load();
  },

  load: function () {
    var self = this;
    if (!cloud.available()) {
      this.setData({ error: '云端未启用，身份设置暂不可用' });
      return;
    }
    return cloud.refresh(function () { return cloud.call('getState'); }, 'getState', function (st) {
      var rt = (st && st.me && st.me.roleType) || store.getMyRole() || 'family';
      store.saveMyRole(rt);
      var av = store.parseAvatar((st && st.me && st.me.avatarUrl) || '');
      self.setData({
        error: '',
        roleType: rt,
        nickInput: (st && st.me && st.me.nick) || '',
        roleInput: (st && st.me && st.me.role) || '',
        avatarUrl: (st && st.me && st.me.avatarUrl) || '',
        avatarType: av.type,
        avatarValue: av.value,
        hasProfile: !!st.hasProfile
      });
    }, function () {});
  },

  chooseRole: function (e) {
    this.setData({ roleType: e.currentTarget.dataset.role });
  },

  onNick: function (e) {
    this.setData({ nickInput: e.detail.value });
  },

  onRole: function (e) {
    this.setData({ roleInput: e.currentTarget.dataset.role });
  },

  // —— 头像：点圆圈弹出选择器（内置卡通 / 微信头像 / 相册） ——
  openAvatarPicker: function () {
    this.setData({ showAvatarPicker: true });
  },

  closeAvatarPicker: function () {
    this.setData({ showAvatarPicker: false });
  },

  // 内置卡通头像
  chooseBuiltin: function (e) {
    var emoji = e.currentTarget.dataset.emoji;
    this.setData({ avatarUrl: 'emoji:' + emoji, avatarType: 'emoji', avatarValue: emoji, showAvatarPicker: false });
    this.saveProfile(true);
  },

  // 微信头像（微信官方「头像填写能力」，可一键用微信头像）
  onChooseAvatar: function (e) {
    var tmp = e.detail && e.detail.avatarUrl;
    if (!tmp) return;
    this.uploadAvatarFile(tmp);
  },

  // 相册 / 拍照
  chooseAlbum: function () {
    var self = this;
    wx.chooseMedia({
      count: 1,
      mediaType: ['image'],
      sourceType: ['album', 'camera'],
      success: function (res) {
        if (res.tempFiles && res.tempFiles[0]) {
          self.uploadAvatarFile(res.tempFiles[0].tempFilePath);
        }
      }
    });
  },

  uploadAvatarFile: function (tmp) {
    var self = this;
    wx.showLoading({ title: '上传头像中' });
    cloud.uploadAvatar(tmp).then(function (url) {
      wx.hideLoading();
      self.setData({ avatarUrl: url, avatarType: 'img', avatarValue: url, showAvatarPicker: false });
      // 选完头像立即随身份一起保存，家人列表马上能看见
      self.saveProfile(true);
    }).catch(function (err) {
      wx.hideLoading();
      wx.showToast({ title: (err && err.message) || '头像上传失败', icon: 'none' });
    });
  },

  saveProfile: function (silent) {
    // bindtap 会把事件对象传进来：只有显式传 true 才算静默（内部选完头像自动保存时用）
    var isSilent = silent === true;
    var rt = this.data.roleType;
    var nick = (this.data.nickInput || '').trim();
    if (rt !== 'guest' && !nick) {
      wx.showToast({ title: '先填个称呼', icon: 'none' });
      return;
    }
    var self = this;
    if (!isSilent) wx.showLoading({ title: '保存中' });
    var payload = { nick: nick, role: this.data.roleInput || '', roleType: rt };
    // 头像：只在设置过头像后才带上，避免把云端已存头像覆盖为空
    if (this.data.avatarUrl) payload.avatarUrl = this.data.avatarUrl;
    cloud.call('setProfile', payload).then(function () {
      store.saveMyRole(rt);
      wx.hideLoading();
      cloud.invalidate('getState');
      self.setData({ hasProfile: true });
      if (!isSilent) {
        wx.showToast({ title: '已保存', icon: 'success' });
        setTimeout(function () { wx.navigateBack(); }, 500);
      }
    }).catch(function (err) {
      wx.hideLoading();
      // 无论是否静默，失败都要提示（否则像「点了没反应」）
      wx.showToast({ title: (err && err.message) || '保存失败', icon: 'none' });
    });
  }
});
