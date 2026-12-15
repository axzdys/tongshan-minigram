// tests/image-compress.test.js
// 场景：上传前大图压缩（wx.compressImage）
//  1) 正常：返回压缩后路径、quality=70
//  2) 压缩失败 / 不支持：回退原图，绝不阻塞上传
//  3) uploadImage / uploadAvatar 两个入口确实上传的是压缩后文件
//  4) 菜品图原图上限已放宽（压缩后上传）
//  5) 反向验证：去掉压缩后，断言必须变红
'use strict';

const fs = require('fs');
const path = require('path');
const Module = require('module');

const ROOT = path.resolve(__dirname, '..');
const COMPRESS = path.join(ROOT, 'miniprogram', 'utils', 'image-compress.js');
const CLOUD = path.join(ROOT, 'miniprogram', 'utils', 'cloud.js');
const MENU_ADMIN = path.join(ROOT, 'miniprogram', 'pages', 'menu-admin', 'menu-admin.js');
const TMP_DIR = path.join(__dirname, '.tmp');

let pass = 0;
let fail = 0;
function ok(cond, name, extra) {
  if (cond) { pass++; console.log('  ✅ ' + name); }
  else { fail++; console.log('  ❌ ' + name + (extra ? '\n       ↳ ' + extra : '')); }
}
function fmt(v) {
  let s;
  try { s = JSON.stringify(v); } catch (e) { s = String(v); }
  return s && s.length > 220 ? s.slice(0, 220) + '…' : s;
}
function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
function cleanTmp() {
  try {
    if (fs.existsSync(TMP_DIR)) {
      for (var n of fs.readdirSync(TMP_DIR)) fs.unlinkSync(path.join(TMP_DIR, n));
      fs.rmdirSync(TMP_DIR);
    }
  } catch (e) { /* 清理失败不影响结论 */ }
}

let compressCalls = [];
let uploadCalls = [];
let storage = {};
let compressMode = 'ok';

function resetWx() {
  compressCalls = [];
  uploadCalls = [];
  storage = {};
  compressMode = 'ok';
  global.wx = {
    getStorageSync: function (k) { return storage[k]; },
    setStorageSync: function (k, v) { storage[k] = v; },
    removeStorageSync: function (k) { delete storage[k]; },
    compressImage: function (o) {
      compressCalls.push({ src: o.src, quality: o.quality });
      if (compressMode === 'ok') {
        return setTimeout(function () { o.success && o.success({ tempFilePath: 'compressed://' + o.src }); }, 0);
      }
      if (compressMode === 'fail') {
        return setTimeout(function () { o.fail && o.fail({ errMsg: 'compress fail' }); }, 0);
      }
      if (compressMode === 'throw') throw new Error('compressImage not supported');
    },
    cloud: {
      init: function () {},
      uploadFile: function (o) {
        uploadCalls.push({ cloudPath: o.cloudPath, filePath: o.filePath });
        setTimeout(function () { o.success && o.success({ fileID: 'cloud://mock/' + o.cloudPath }); }, 0);
      }
    }
  };
}

// 加载 cloud.js（含临时副本）：把 './image-compress.js' 重定向到真文件，避免临时目录找不到相对依赖
function loadCloud(file) {
  const orig = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === './image-compress.js' || request === './image-compress') {
      return orig.call(this, COMPRESS, parent, isMain);
    }
    return orig.apply(this, arguments);
  };
  try {
    delete require.cache[file];
    return require(file);
  } finally {
    Module._load = orig;
  }
}

async function main() {
  console.log('===== 大图压缩（wx.compressImage）=====\n');

  console.log('【1】compressImage 正常：返回压缩后路径，默认 quality=70');
  {
    resetWx();
    const { compressImage } = require(COMPRESS);
    const out = await compressImage('/tmp/big.png');
    ok(out === 'compressed:///tmp/big.png', '返回压缩后的临时路径', out);
    ok(compressCalls.length === 1 && compressCalls[0].src === '/tmp/big.png' && compressCalls[0].quality === 70,
      '以 quality=70 调用 wx.compressImage，src=原图', fmt(compressCalls));
  }

  console.log('\n【2】压缩失败 → 回退原图（不阻塞）');
  {
    resetWx();
    compressMode = 'fail';
    const { compressImage } = require(COMPRESS);
    const out = await compressImage('/tmp/big.png');
    ok(out === '/tmp/big.png', '压缩失败回退原路径', out);
  }

  console.log('\n【3】不支持 compressImage → 回退原图且不抛错');
  {
    resetWx();
    delete global.wx.compressImage;
    const { compressImage } = require(COMPRESS);
    const out = await compressImage('/tmp/big.png');
    ok(out === '/tmp/big.png', '无 compressImage 时回退原路径', out);
    ok(compressCalls.length === 0, '未调用 compressImage', fmt(compressCalls));
  }

  console.log('\n【4】uploadImage（菜品图）上传前先压缩');
  {
    resetWx();
    const cloud = loadCloud(CLOUD);
    const fileID = await cloud.uploadImage('/tmp/dish-big.png', 'dishes');
    ok(compressCalls.length === 1 && compressCalls[0].src === '/tmp/dish-big.png', '调用了压缩，src=原图', fmt(compressCalls));
    ok(uploadCalls.length === 1, '发起了一次上传', fmt(uploadCalls));
    ok(uploadCalls[0] && uploadCalls[0].filePath === 'compressed:///tmp/dish-big.png',
      '上传的是压缩后的临时文件', fmt(uploadCalls[0]));
    ok(!!fileID && fileID.indexOf('cloud://') === 0, '返回云文件 ID', fileID);
  }

  console.log('\n【5】uploadAvatar（云开发模式）同样先压缩');
  {
    resetWx();
    const cloud = loadCloud(CLOUD);
    await cloud.uploadAvatar('/tmp/avatar.jpg');
    ok(compressCalls.length === 1, '头像上传调用了压缩', fmt(compressCalls));
    ok(uploadCalls.length === 1 && uploadCalls[0].filePath === 'compressed:///tmp/avatar.jpg',
      '头像上传的是压缩后文件', fmt(uploadCalls[0]));
  }

  console.log('\n【6】压缩失败时仍上传原图（不被压缩卡死）');
  {
    resetWx();
    compressMode = 'fail';
    const cloud = loadCloud(CLOUD);
    await cloud.uploadImage('/tmp/dish-big.png', 'dishes');
    ok(uploadCalls.length === 1 && uploadCalls[0].filePath === '/tmp/dish-big.png',
      '压缩失败时上传原图', fmt(uploadCalls[0]));
  }

  console.log('\n【7】合同：菜品图原图上限已从 2MB 放宽到 10MB');
  {
    const src = fs.readFileSync(MENU_ADMIN, 'utf8');
    ok(!/>\s*2 \* 1024 \* 1024/.test(src) && />\s*10 \* 1024 \* 1024/.test(src),
      '2MB 硬拦已放宽为 10MB（配合压缩后上传）', '未同时满足「无 2MB / 有 10MB」');
  }

  // ---------- 反向验证 ----------
  console.log('\n【8】反向验证：去掉 uploadImage 的压缩，断言必须变红');
  {
    const src = fs.readFileSync(CLOUD, 'utf8');
    const anchor = 'return imageCompress.compressImage(tempFilePath).then(function (src) {';
    const broken = src.replace(anchor, 'return Promise.resolve(tempFilePath).then(function (src) {');
    ok(broken !== src, '锚点命中：可剥离 uploadImage 的压缩调用');
    if (broken !== src) {
      fs.mkdirSync(TMP_DIR, { recursive: true });
      const f = path.join(TMP_DIR, 'cloud-no-compress.js');
      fs.writeFileSync(f, broken, 'utf8');
      try {
        resetWx();
        const cloud = loadCloud(f);
        await cloud.uploadImage('/tmp/dish-big.png', 'dishes');
        ok(uploadCalls.length === 1 && uploadCalls[0].filePath === '/tmp/dish-big.png',
          '去掉压缩后确实上传原图（证明断言抓得住）', fmt(uploadCalls[0]));
      } finally {
        cleanTmp();
      }
    }
  }

  console.log('\n===== 结果 =====');
  console.log('通过 ' + pass + ' 条 / 失败 ' + fail + ' 条');
  process.exit(fail ? 1 : 0);
}

main().catch(function (e) {
  console.error('测试崩溃（非断言失败）:', (e && e.stack) || e);
  cleanTmp();
  process.exit(2);
});
