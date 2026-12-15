// utils/image-compress.js
// 上传前压缩图片：优先 wx.compressImage（基础库 2.4.0+）；
// 不可用 / 失败时一律回退原图，绝不因压缩失败阻塞上传。
// 目的：手动上传的菜品图/头像不再把 1MB+ 原图直接传上云（弱网下首屏/滚动加载慢）。
'use strict';

var DEFAULT_QUALITY = 70;

function canCompress(filePath) {
  return typeof wx !== 'undefined' &&
    typeof wx.compressImage === 'function' &&
    typeof filePath === 'string' &&
    filePath.length > 0;
}

// 返回 Promise<string>：成功 → 压缩后的临时路径；失败/不支持 → 原路径
function compressImage(filePath, opts) {
  var quality = (opts && typeof opts.quality === 'number') ? opts.quality : DEFAULT_QUALITY;
  return new Promise(function (resolve) {
    if (!canCompress(filePath)) return resolve(filePath);
    try {
      wx.compressImage({
        src: filePath,
        quality: quality,
        success: function (res) {
          resolve((res && res.tempFilePath) || filePath);
        },
        fail: function () {
          resolve(filePath);
        }
      });
    } catch (e) {
      resolve(filePath);
    }
  });
}

module.exports = {
  compressImage: compressImage,
  DEFAULT_QUALITY: DEFAULT_QUALITY
};
