// tests/cloud-cache.test.js
// 场景：切页流畅性
//  1) warmup 只预热 getState，不再白打一次 getMenu
//  2) 缓存新鲜期内第二次 refresh 零请求（设置页待特批 10s 内不再等云函数）
//  3) 反向验证：把缓存配置/预热改回病灶形态，断言必须变红
// 只新增测试；不改业务代码。
'use strict';

const fs = require('fs');
const path = require('path');
const Module = require('module');

const ROOT = path.resolve(__dirname, '..');
const CLOUD = path.join(ROOT, 'miniprogram', 'utils', 'cloud.js');
const COMPRESS = path.join(ROOT, 'miniprogram', 'utils', 'image-compress.js');
const SETTINGS = path.join(ROOT, 'miniprogram', 'pages', 'settings', 'settings.js');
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
  return s && s.length > 200 ? s.slice(0, 200) + '…' : s;
}

let storage = {};
let calls = [];
function resetWx() {
  storage = {};
  calls = [];
  global.wx = {
    getStorageSync: function (k) { return storage[k]; },
    setStorageSync: function (k, v) { storage[k] = v; },
    removeStorageSync: function (k) { delete storage[k]; },
    cloud: {
      init: function () {},
      callFunction: function (o) {
        calls.push(o && o.data && o.data.action);
        setTimeout(function () {
          if (o.success) o.success({ result: { ok: true, data: { action: o.data && o.data.action } } });
        }, 0);
      }
    }
  };
}
function loadCloud(file) {
  // cloud.js 顶部有相对依赖 './image-compress.js'；临时副本在 tests/.tmp 下解析不到，
  // 这里统一重定向回真实文件（不改业务代码）。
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
function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
function cleanTmp() {
  try {
    if (fs.existsSync(TMP_DIR)) {
      for (var n of fs.readdirSync(TMP_DIR)) fs.unlinkSync(path.join(TMP_DIR, n));
      fs.rmdirSync(TMP_DIR);
    }
  } catch (e) { /* 清理失败不影响结论 */ }
}

async function main() {
  console.log('===== 切页流畅性：缓存与预热 =====\n');
  const cloudSrc = fs.readFileSync(CLOUD, 'utf8');

  console.log('【1】冷启动预热只打一个轻量接口');
  {
    resetWx();
    const cloud = loadCloud(CLOUD);
    cloud.warmup();
    await sleep(40);
    ok(calls.length === 1 && calls[0] === 'getState',
      'warmup 只发 getState（去掉了白打的 getMenu）', '实际 calls=' + fmt(calls));
  }

  console.log('\n【2】缓存新鲜期内切页零请求');
  {
    resetWx();
    const cloud = loadCloud(CLOUD);
    let n = 0;
    const loader = function () { n++; return Promise.resolve({ x: 1 }); };
    await cloud.refresh(loader, 'getKitchen', function () {}, function () {});
    await cloud.refresh(loader, 'getKitchen', function () {}, function () {});
    ok(n === 1, '8 秒内第二次 refresh 不再调用 loader', 'loader 调用 ' + n + ' 次');
  }

  console.log('\n【3】设置页待特批：10 秒内二次进入零请求');
  {
    resetWx();
    const cloud = loadCloud(CLOUD);
    let m = 0;
    const loader = function () { m++; return Promise.resolve([{ id: 'o1' }]); };
    await cloud.refresh(loader, 'guestApprovals', function () {}, function () {});
    await cloud.refresh(loader, 'guestApprovals', function () {}, function () {});
    ok(m === 1, 'guestApprovals 命中缓存，第二次不打云函数', 'loader 调用 ' + m + ' 次');
  }

  console.log('\n【4】设置页契约（静态）');
  {
    const src = fs.readFileSync(SETTINGS, 'utf8');
    ok(/cloud\.refresh\([\s\S]{0,160}'guestApprovals'/.test(src),
      'loadApprovals 走 cloud.refresh 缓存');
    const inv = (src.match(/invalidate\('guestApprovals'\)/g) || []).length;
    ok(inv >= 2, '批准 / 拒绝后都会 invalidate(guestApprovals)', '实际 ' + inv + ' 处');
  }

  // ---------- 反向验证 ----------
  console.log('\n【5】反向验证：改回病灶形态，断言必须变红');
  {
    // 病灶 A：去掉 CACHE_TTL 里的 guestApprovals → 第二次 refresh 应重新请求
    const brokenA = cloudSrc.replace(/\r?\n\s*guestApprovals:\s*30000[^\n]*/, '');
    ok(brokenA !== cloudSrc, '锚点 A 命中：可剥离 guestApprovals 缓存配置');
    // 病灶 B：warmup 里加回 getMenu → 应发两次请求
    const brokenB = cloudSrc.replace(
      "refresh(function () { return call('getState'); }, 'getState', function () {}, function () {});\n}",
      "refresh(function () { return call('getState'); }, 'getState', function () {}, function () {});\n  refresh(function () { return call('getMenu'); }, 'warmupMenu', function () {}, function () {});\n}"
    );
    ok(brokenB !== cloudSrc, '锚点 B 命中：可把 getMenu 预热加回去');

    if (brokenA !== cloudSrc && brokenB !== cloudSrc) {
      fs.mkdirSync(TMP_DIR, { recursive: true });
      try {
        {
          resetWx();
          const f = path.join(TMP_DIR, 'cloud-no-cache.js');
          fs.writeFileSync(f, brokenA, 'utf8');
          const c = loadCloud(f);
          let m = 0;
          const loader = function () { m++; return Promise.resolve([{ id: 'o1' }]); };
          await c.refresh(loader, 'guestApprovals', function () {}, function () {});
          await c.refresh(loader, 'guestApprovals', function () {}, function () {});
          ok(m === 2, '剥离缓存后第二次确实重新请求（证明断言抓得住）', 'loader ' + m + ' 次');
        }
        {
          resetWx();
          const f = path.join(TMP_DIR, 'cloud-warmup-broken.js');
          fs.writeFileSync(f, brokenB, 'utf8');
          const c = loadCloud(f);
          c.warmup();
          await sleep(40);
          ok(calls.length === 2, '加回 getMenu 后确实发两次请求（证明断言抓得住）', 'calls=' + fmt(calls));
        }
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
