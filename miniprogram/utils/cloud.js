// utils/cloud.js
// 家人功能（角色 / 今日厨师 / 戳一戳）的数据出口。两种后端二选一：
//
//  A. 云开发（默认，USE_HTTP = false）→ 走云函数 `api`
//  B. 自托管（USE_HTTP = true）→ 走 server/ 里的 Node 接口，零成本，不用买云开发
//
// 自托管模式：小程序端没有 openid，用每台手机本地生成的 uid 当身份。
// 体验版可用 http://<局域网IP>:3000（开发者工具已设 urlCheck:false）。

const imageCompress = require('./image-compress.js');

const USE_HTTP = false;
const API_BASE = 'http://192.168.1.100:3000'; // 自托管时改成你电脑/服务器的地址

let inited = false;
let initError = '';

// 只有一个云开发环境时留空即可（自动用默认环境）；
// 以后建了多个环境，把环境 ID（如 cloud1-xxxx）填进来。
const ENV_ID = '';

// 微信订阅消息模板 ID（真·通知）。填的是「模板ID」那一长串，不是 5870 这种模板编号。
// 个人主体只能用「一次性订阅」：点一次「允许」= 每个模板各攒 1 条额度，用完要再授权。
// 微信限制：一次 requestSubscribeMessage 最多传 3 个 tmplIds，所以 4 个模板拆成主组 + 附加组。
const TPL = {
  success:  'jX9MAU3Bj3SCione7I1nkzhzuo1voOky4U8RRVbLDVs', // 点餐成功通知（编号1818）
  progress: 'eBMEGtAxxtCrqjqIQzuubwmicOnkPMh78WxvkdFUgSs', // 取号成功通知（编号5870）→ 订单进度
  cancel:   'BJvo-QVi8r1rGoV2TpuQAVsH7g4xKUr-75TbQcYo8Fs', // 订单取消通知（编号3201）
  ready:    'qA6PZ2lFPEqGkowI41qjerQAd7LHl-n497F0uVlLciY'  // 用餐提醒（编号3040）→ 饭做好了
};
const SUB_MAIN = [TPL.success, TPL.progress, TPL.cancel];
const SUB_READY = [TPL.ready];

function available() {
  if (USE_HTTP) return true;
  return typeof wx !== 'undefined' && !!wx.cloud;
}

function init() {
  if (USE_HTTP) return true;
  if (inited) return true;
  if (!available()) {
    initError = '这个微信版本不支持云开发，升级微信再试';
    return false;
  }
  try {
    wx.cloud.init(ENV_ID ? { env: ENV_ID, traceUser: true } : { traceUser: true });
    inited = true;
    return true;
  } catch (e) {
    initError = (e && e.message) || '云开发初始化失败';
    return false;
  }
}

// —— 自托管模式的设备身份 ——
function deviceUid() {
  var uid = wx.getStorageSync('family_uid');
  if (!uid) {
    uid = 'u' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
    wx.setStorageSync('family_uid', uid);
  }
  return uid;
}

function http(method, path, data) {
  return new Promise(function (resolve, reject) {
    wx.request({
      url: API_BASE + path,
      method: method,
      data: data,
      // 电脑上的后端没开 / 卡住时别让用户干等 60 秒（基础库版本要求以官方文档核实）
      timeout: 12000,
      success: function (res) {
        if (res.statusCode >= 200 && res.statusCode < 300) return resolve(res.data);
        var body = res.data;
        var msg = (body && body.error) || ('服务返回 ' + res.statusCode);
        reject(new Error(String(msg).slice(0, 80)));
      },
      fail: function (err) {
        var em = (err && err.errMsg) || '';
        if (em.indexOf('timeout') >= 0) {
          return reject(new Error('服务响应超时，看看电脑上的后端是不是还开着'));
        }
        reject(new Error('连不上自建服务（' + API_BASE + '）：' + (em || '检查地址和网络')));
      }
    });
  });
}

function httpCall(action, data) {
  var d = data || {};
  var uid = deviceUid();
  if (action === 'getState') return http('GET', '/api/family/state?uid=' + encodeURIComponent(uid));
  if (action === 'setProfile') return http('POST', '/api/family/profile', { uid: uid, nick: d.nick, role: d.role, roleType: d.roleType, avatarUrl: d.avatarUrl });
  if (action === 'setChef') return http('POST', '/api/family/chef', { uid: uid });
  if (action === 'clearChef') return http('POST', '/api/family/chef/cancel', { uid: uid });
  if (action === 'poke') return http('POST', '/api/family/poke', { fromUid: uid, toUid: d.toOpenid, text: d.text });
  if (action === 'markPokesRead') return http('POST', '/api/family/pokes/read', { uid: uid });
  if (action === 'requestChef') return http('POST', '/api/family/chef/request', { uid: uid });
  if (action === 'approveChefRequest') return http('POST', '/api/family/chef/approve', { uid: uid, openid: d.openid });
  if (action === 'rejectChefRequest') return http('POST', '/api/family/chef/reject', { uid: uid, openid: d.openid });
  if (action === 'checkDuplicate') return http('POST', '/api/orders/check-duplicate', { uid: uid, items: d.items, who: d.who });
  if (action === 'getKitchen') return http('GET', '/api/kitchen?uid=' + encodeURIComponent(uid));
  if (action === 'confirmAllOrders') return http('POST', '/api/orders/confirm', { uid: uid });
  // —— 编辑今日菜 / 全局进度 / 消息 / 家庭退出 ——（与云函数 action 一一对应）
  if (action === 'editTodayDish') return http('POST', '/api/kitchen/edit', Object.assign({ uid: uid }, d));
  if (action === 'setProgress') return http('POST', '/api/kitchen/progress', { uid: uid, status: d.status, op: d.op || '' });
  if (action === 'cancelAccept') return http('POST', '/api/kitchen/cancel-accept', { uid: uid });
  if (action === 'getLive') return http('GET', '/api/live?uid=' + encodeURIComponent(uid));
  if (action === 'getNotifyLog') return http('GET', '/api/notify/log?uid=' + encodeURIComponent(uid));
  if (action === 'listMessages') return http('GET', '/api/messages?uid=' + encodeURIComponent(uid));
  if (action === 'markMessagesRead') return http('POST', '/api/messages/read', { uid: uid, ids: d.ids });
  if (action === 'leaveFamily') return http('POST', '/api/family/leave', { uid: uid, successor: d.successor });
  if (action === 'dissolveFamily') return http('POST', '/api/family/dissolve', { uid: uid });
  // 家庭主管理家人：改称呼 / 角色、移出家庭
  if (action === 'renameMember') return http('POST', '/api/family/member/rename', { uid: uid, openid: d.openid, nick: d.nick, role: d.role });
  if (action === 'removeMember') return http('POST', '/api/family/member/remove', { uid: uid, openid: d.openid });
  if (action === 'backfillMenuImages') return http('POST', '/api/menu/backfill', { uid: uid });
  if (action === 'fetchRecipe') return http('POST', '/api/recipe/fetch', { url: d.url });
  // 菜谱数据库（Supabase 自建库，只读）：列表/搜索/筛选 + 筛选项 + 按 id 看做法
  if (action === 'listRecipeDb') return http('GET', '/api/recipe-db/list?keyword=' + encodeURIComponent(d.keyword || '') + '&cuisine=' + encodeURIComponent(d.cuisine || '') + '&book=' + encodeURIComponent(d.book || '') + '&category=' + encodeURIComponent(d.category || '') + '&limit=' + (Number(d.limit) || 30) + '&offset=' + (Number(d.offset) || 0));
  if (action === 'getRecipeDbFacets') return http('GET', '/api/recipe-db/facets');
  if (action === 'getRecipeDb') return http('GET', '/api/recipe-db/detail?id=' + encodeURIComponent(d.id || ''));
  if (action === 'enrichDish') return http('POST', '/api/recipe/enrich', {
    name: d.name, page: d.page || 0, exclude: d.exclude || [],
    withRecipe: d.withRecipe !== false,
    withImage: d.withImage !== false,
    withIntro: d.withIntro !== false
  });
  if (action === 'swapDishImage') return http('POST', '/api/recipe/swap-image', {
    name: d.name, page: d.page || 0, exclude: d.exclude || []
  });
  // —— 多租户：创建家庭 / 凭邀请码加入 ——
  if (action === 'createFamily') return http('POST', '/api/family/create', { uid: uid, name: d.name, nick: d.nick, role: d.role, roleType: d.roleType });
  if (action === 'joinFamily') return http('POST', '/api/family/join', { uid: uid, code: d.code, nick: d.nick, role: d.role, roleType: d.roleType });
  // —— 访客「申请特批」：把订单请求发给某个家人，对方同意才进备餐 ——
  if (action === 'submitGuestOrder') return http('POST', '/api/orders/guest', Object.assign({ uid: uid }, d));
  if (action === 'getMyGuestOrder') return http('GET', '/api/orders/guest/mine?uid=' + encodeURIComponent(uid));
  if (action === 'listGuestApprovals') return http('GET', '/api/orders/guest/approvals?uid=' + encodeURIComponent(uid));
  if (action === 'approveGuestOrder') return http('POST', '/api/orders/guest/approve', { uid: uid, id: d.id });
  if (action === 'rejectGuestOrder') return http('POST', '/api/orders/guest/reject', { uid: uid, id: d.id });
  return Promise.reject(new Error('不支持的操作: ' + action));
}

// 当前小程序版本：develop（开发者工具/预览码）/ trial（体验版）/ release（正式版）。
// 订阅消息下发要带 miniprogram_state，否则开发版/体验版里接口成功但用户收不到。
function envVersion() {
  try {
    var info = wx.getAccountInfoSync && wx.getAccountInfoSync();
    return (info && info.miniProgram && info.miniProgram.envVersion) || 'release';
  } catch (e) { return 'release'; }
}

function callCloud(action, data) {
  return new Promise(function (resolve, reject) {
    if (!init()) return reject(new Error(initError));
    wx.cloud.callFunction({
      name: 'api',
      data: Object.assign({ action: action, _env: envVersion() }, data || {}),
      success: function (res) {
        var r = res.result || {};
        if (r.ok === false) return reject(new Error(r.msg || '操作失败'));
        resolve(r.data);
      },
      fail: function (err) {
        var msg = (err && err.errMsg) || '';
        if (msg.indexOf('FunctionName') >= 0 || msg.indexOf('not found') >= 0 || msg.indexOf('-501000') >= 0) {
          reject(new Error('云函数还没部署：右键 cloudfunctions/api → 上传并部署（云端安装依赖）'));
        } else if (msg.indexOf('-501005') >= 0 || msg.indexOf('env not exists') >= 0 || msg.indexOf('invalid env') >= 0) {
          reject(new Error('环境 ID 不对：把云开发控制台里的「环境ID」填到 utils/cloud.js 的 ENV_ID'));
        } else if (msg.indexOf('multiple') >= 0 || msg.indexOf('多个环境') >= 0) {
          reject(new Error('你有多个云环境：把要用的「环境ID」填到 utils/cloud.js 的 ENV_ID'));
        } else if (msg.indexOf('Cloud API') >= 0 || msg.indexOf('env') >= 0 || msg.indexOf('resource') >= 0) {
          reject(new Error('云开发环境还没开通：点开发者工具左上角「云开发」创建环境'));
        } else {
          reject(new Error(msg || '云端请求失败'));
        }
      }
    });
  });
}

function call(action, data) {
  return USE_HTTP ? httpCall(action, data) : callCloud(action, data);
}

// —— 读缓存：先显缓存（含持久化），再按需后台刷新 ——
// CACHE_TTL：缓存最长可显示时间；FRESH_GAP：这段时间内视为新鲜，直接秒显且不再发请求。
// 这样「返回备餐 / 进出菜单管理」不会每次都等一次云函数，也不会白屏闪一下。
const _cache = {};
const _inflight = {};
const _lastSig = {};
const CACHE_PREFIX = 'wb_cache_';
const CACHE_TTL = {
  getState: 60000,
  getMenu: 120000,      // 菜单不常变
  getKitchen: 60000,
  listOrders: 60000,
  listMessages: 30000,
  guestApprovals: 30000 // 待我处理的访客特批（设置页，别每次切页都等一次云函数）
};
// 新鲜期：这段时间内切页直接秒显缓存、零请求。
// 原来 1.5~4s 太短，用户看两眼再切页就重新打一轮云函数，体感就是「卡一下」。
// 实时性由 watchLive(8s 轮询 getLive) 兜底，写操作后 invalidate 仍会强制拉最新。
const FRESH_GAP = {
  getState: 8000,
  getMenu: 15000,
  getKitchen: 8000,
  listOrders: 8000,
  listMessages: 10000,
  guestApprovals: 10000
};

function readPersist(key) {
  try { return wx.getStorageSync(CACHE_PREFIX + key) || null; } catch (e) { return null; }
}
function writePersist(key, data) {
  try { wx.setStorageSync(CACHE_PREFIX + key, { data: data, ts: Date.now() }); } catch (e) { /* 空间满就算了 */ }
}
function sig(d) {
  try { return JSON.stringify(d); } catch (e) { return String(Math.random()); }
}
function peekCache(key) {
  var c = _cache[key];
  if (!c) { c = readPersist(key); if (c) _cache[key] = c; }
  if (c && CACHE_TTL[key] && (Date.now() - c.ts) < CACHE_TTL[key]) return c;
  return null;
}
function writeCache(key, data) {
  if (!CACHE_TTL[key]) return data;
  _cache[key] = { data: data, ts: Date.now() };
  writePersist(key, data);
  delete _lastSig[key];
  return data;
}

// loader: 返回 Promise 的函数；cacheKey: 缓存键；onData(data)；onErr(err, hadCache)
// opts.force 强制刷新；opts.silentCache 连缓存都不重复渲染（轮询用：只有数据真变了才 setData）
function refresh(loader, cacheKey, onData, onErr, opts) {
  var o = opts || {};
  var cached = cacheKey ? peekCache(cacheKey) : null;
  var hadCache = !!cached;
  var prevSig = null;
  if (cached) {
    prevSig = sig(cached.data);
    if (cacheKey) _lastSig[cacheKey] = prevSig;
    if (!o.silentCache) { try { onData(cached.data); } catch (e) {} }
  } else if (cacheKey) {
    delete _lastSig[cacheKey];
  }
  // 刚拉过就别再拉：切页返回时同步秒显，零网络、零等待
  if (cached && !o.force && (Date.now() - cached.ts) < (FRESH_GAP[cacheKey] || 0)) {
    return Promise.resolve(cached.data);
  }
  // 同一个 key 已有请求在飞：复用它，不重复打云函数
  if (cacheKey && _inflight[cacheKey]) {
    return _inflight[cacheKey].then(function (d) {
      if (!o.silentCache || prevSig !== sig(d)) { try { onData(d); } catch (e) {} }
      return d;
    }).catch(function (err) {
      if (onErr) onErr(err, hadCache);
      throw err;
    });
  }
  var p = Promise.resolve().then(loader).then(function (d) {
    var newSig = sig(d);
    if (cacheKey) { writeCache(cacheKey, d); _lastSig[cacheKey] = newSig; }
    // 数据和刚显示过的缓存一样 → 不再 setData，轮询时零渲染
    if (!cacheKey || prevSig !== newSig) { try { onData(d); } catch (e) {} }
    return d;
  }).catch(function (err) {
    if (onErr) onErr(err, hadCache);
    throw err;
  });
  function done(v, isErr) {
    if (cacheKey && _inflight[cacheKey] === wrapped) delete _inflight[cacheKey];
    if (isErr) throw v;
    return v;
  }
  var wrapped = p.then(function (d) { return done(d, false); }, function (e) { return done(e, true); });
  if (cacheKey) _inflight[cacheKey] = wrapped;
  return wrapped;
}

// 写操作后清缓存（含持久化），保证下次一定拉到最新
function invalidate(key) {
  var keys = key ? [key] : Object.keys(CACHE_TTL);
  keys.forEach(function (k) {
    delete _cache[k];
    delete _lastSig[k];
    try { wx.removeStorageSync(CACHE_PREFIX + k); } catch (e) {}
  });
}
// 页面用来判断「有没有可秒显的数据」，避免无条件 loading 闪屏
function hasCache(key) { return !!peekCache(key); }
// 乐观更新：写操作成功后直接把新数据塞进缓存，返回时无需再等网络
function updateCache(key, data) { return writeCache(key, data); }

// 启动预热：冷启动一次云函数并写入缓存，之后切页直接先显，不再白屏等待
function warmup() {
  if (!available()) return;
  // 只预热身份/厨师状态（getState）。菜单不在这里预热：
  // 冷启动首屏就是点餐页，它会自己拉 getMenuBundle；
  // 而原来的 'warmupMenu' 不在 CACHE_TTL 里，writeCache 会直接丢弃 —— 等于白打一个云函数，
  // 还和首屏的请求抢同一个云函数实例，体感就是「进页面卡一下」。去掉它零损失。
  refresh(function () { return call('getState'); }, 'getState', function () {}, function () {});
}

// 上传图片到云存储（菜单菜品图）。返回 fileID（形如 cloud://...），各手机都能直接 <image src> 显示。
// 上传前先压缩（失败自动回退原图），避免把 1MB+ 原图直接传上云。
function uploadImage(tempFilePath, folder) {
  return imageCompress.compressImage(tempFilePath).then(function (src) {
    return new Promise(function (resolve, reject) {
      if (!available()) return reject(new Error('云开发未初始化'));
      var ext = (tempFilePath.match(/\.(\w+)$/) || [null, 'jpg'])[1];
      var cloudPath = (folder || 'images') + '/' + Date.now() + '-' + Math.random().toString(36).slice(2, 8) + '.' + ext;
      wx.cloud.uploadFile({
        cloudPath: cloudPath,
        filePath: src,
        success: function (res) { resolve(res.fileID); },
        fail: function (err) { reject(err); }
      });
    });
  });
}

// 上传头像。两种后端都支持：
//   云开发 → 云存储（返回 cloud:// fileID）
//   自托管 → 图片转 base64 POST 到 /api/upload（返回 http 域名地址）
function uploadAvatar(tempFilePath) {
  // 云开发模式走 uploadImage（内部已压缩）
  if (!USE_HTTP) return uploadImage(tempFilePath, 'avatars');
  // 自托管：先压缩再 base64 POST（server 上传体上限有限，压缩后更稳）
  return imageCompress.compressImage(tempFilePath).then(function (src) {
    return new Promise(function (resolve, reject) {
      var fs = wx.getFileSystemManager();
      fs.readFile({
        filePath: src,
        encoding: 'base64',
        success: function (r) {
          var ext = (tempFilePath.match(/\.(\w+)$/) || [null, 'jpg'])[1].toLowerCase();
          wx.request({
            url: API_BASE + '/api/upload',
            method: 'POST',
            data: { data: r.data, ext: ext },
            success: function (res) {
              if (res.statusCode >= 200 && res.statusCode < 300 && res.data && res.data.url) {
                resolve(API_BASE + res.data.url);
              } else {
                reject(new Error((res.data && res.data.error) || '头像上传失败'));
              }
            },
            fail: function () { reject(new Error('头像上传失败：连不上服务')); }
          });
        },
        fail: function () { reject(new Error('读取头像文件失败')); }
      });
    });
  });
}

// 删除云存储文件（换图 / 删菜时清掉旧的，避免越攒越多）
function deleteImage(fileID) {
  return new Promise(function (resolve) {
    if (!available() || !fileID) return resolve(false);
    wx.cloud.deleteFile({
      fileList: [fileID],
      success: function () { resolve(true); },
      fail: function () { resolve(false); }
    });
  });
}

// 申请订阅消息授权（一次性订阅）。必须在「点击」的同步调用里发起，放异步回调里微信会拒绝。
// kind='ready' 只请求「用餐提醒」1 个模板；默认请求主组 3 个（微信一次最多 3 个）。
// 这台手机上、这个微信号自己的订阅授权状态（每个微信号各自独立）
// 用途：让用户一眼看出「是这台没授权」还是「别的问题」——家里其他人在自己手机上看会不一样。
function subStatus() {
  return new Promise(function (resolve) {
    var empty = { mainSwitch: true, accepted: [], rejected: [], none: [], supported: false };
    if (typeof wx === 'undefined' || typeof wx.getSetting !== 'function') return resolve(empty);
    wx.getSetting({
      withSubscriptions: true,
      success: function (res) {
        var box = (res && res.subscriptionsSetting) || {};
        var items = box.items || {};
        var out = { mainSwitch: box.mainSwitch !== false, accepted: [], rejected: [], none: [], supported: true };
        Object.keys(TPL).forEach(function (k) {
          if (!TPL[k]) return;
          var st = items[TPL[k]];
          if (st === 'accept') out.accepted.push(k);
          else if (st === 'reject' || st === 'ban') out.rejected.push(k);
          else out.none.push(k);
        });
        resolve(out);
      },
      fail: function () { resolve(empty); }
    });
  });
}

function requestSubscribe(kind) {
  return new Promise(function (resolve) {
    var empty = { granted: false, accepted: [], rejected: [], banned: [] };
    if (typeof wx === 'undefined' || typeof wx.requestSubscribeMessage !== 'function') {
      return resolve(empty);
    }
    var ids = (kind === 'ready' ? SUB_READY : SUB_MAIN).filter(function (x) { return !!x; });
    if (!ids.length) return resolve(empty);
    wx.requestSubscribeMessage({
      tmplIds: ids,
      success: function (res) {
        // 只要接口调通不算授权成功：必须逐个看模板是 accept / reject / ban。
        // 以前一律返回 granted:true，用户点了「取消」还以为开好了，结果一条微信都收不到。
        var r = res || {};
        var accepted = ids.filter(function (id) { return r[id] === 'accept'; });
        var rejected = ids.filter(function (id) { return r[id] === 'reject'; });
        var banned = ids.filter(function (id) { return r[id] === 'ban'; });
        try {
          wx.setStorageSync('wb_sub_last', {
            at: Date.now(), accepted: accepted, banned: banned,
            always: !!(r.itemSettings || r.mainSwitch)
          });
        } catch (e) {}
        resolve({ granted: accepted.length > 0, accepted: accepted, rejected: rejected, banned: banned, res: r });
      },
      fail: function (e) { resolve({ granted: false, accepted: [], rejected: [], banned: [], err: e }); }
    });
  });
}

// 页面停留时的「实时」刷新：只打 getLive 一个轻量接口，状态签名变了才通知页面拉全量。
// 页面 onShow 里 start()、onHide/onUnload 里 stop()，不切页面也能看到别人推进的进度。
//
// 间隔说明（这是「别人操作我多久能看到」的唯一决定因素，不是云函数有多慢）：
//   活跃期 3s  —— 其他人在这个页面上看到「谁当厨师 / 进度推进」最多等 3 秒，接近即时
//   静默期 10s —— 连续 3 分钟全无变化且用户没操作，说明大家都没在动，降频省云函数调用
//   一旦有任何变化（或切页回来 start）立刻回到 3s
// 真正 0 延迟只能靠服务端推送（云开发数据库 watch），代价是前端要直连数据库、
// 重写安全规则，且实时推送按连接计费；家庭场景 3 秒足够，不做这套。
function watchLive(onChange, opts) {
  var interval = (opts && opts.interval) || 3000;
  var idleInterval = (opts && opts.idleInterval) || 10000;
  var idleAfter = (opts && opts.idleAfter) || 180000;
  var curInterval = interval;
  var timer = null;
  var bootTimer = null;
  var lastSig = '';
  var lastChangeAt = Date.now();
  var stopped = false;
  var running = false;
  var flying = false;
  function restart() {
    if (!running) return;
    if (timer) { clearInterval(timer); timer = null; }
    timer = setInterval(tick, curInterval);
  }
  function tick() {
    // running 挡住 stop 之后残留的那一次 tick，切到后台不会再偷打云函数
    if (stopped || !running || flying) return;
    flying = true;
    return call('getLive').then(function (d) {
      flying = false;
      if (stopped) return;
      var s = '';
      try { s = JSON.stringify(d || {}); } catch (e) { s = String(Date.now()); }
      // 第一次只记基线，不触发重复渲染（onShow 已经拉过一次全量）
      if (lastSig && s !== lastSig) {
        lastChangeAt = Date.now();
        if (curInterval !== interval) { curInterval = interval; restart(); } // 有变化立刻回高频
        try { onChange(d); } catch (e) {}
      } else if (curInterval === interval && Date.now() - lastChangeAt > idleAfter) {
        curInterval = idleInterval;
        restart();
      }
      lastSig = s;
    }).catch(function () { flying = false; });
  }
  return {
    start: function () {
      if (stopped || timer) return;
      running = true;
      curInterval = interval;
      // 不在 onShow 的瞬间打云函数：页面自己刚拉过全量，第一次 tick 只是建立基线，
      // 立刻打会和页面的请求抢云函数实例，就是「切页卡一下」的来源之一。延后 0.8s。
      if (bootTimer) { clearTimeout(bootTimer); bootTimer = null; }
      bootTimer = setTimeout(function () { bootTimer = null; tick(); }, 800);
      timer = setInterval(tick, curInterval);
    },
    stop: function () {
      running = false;
      if (timer) { clearInterval(timer); timer = null; }
      if (bootTimer) { clearTimeout(bootTimer); bootTimer = null; }
    },
    destroy: function () {
      stopped = true; running = false;
      if (timer) { clearInterval(timer); timer = null; }
      if (bootTimer) { clearTimeout(bootTimer); bootTimer = null; }
    }
  };
}

module.exports = {
  USE_HTTP: USE_HTTP,
  API_BASE: API_BASE,
  TPL: TPL,
  SUB_MAIN: SUB_MAIN,
  subStatus: subStatus,
  envVersion: envVersion,
  SUB_READY: SUB_READY,
  deviceUid: deviceUid,
  available: available,
  init: init,
  call: call,
  refresh: refresh,
  invalidate: invalidate,
  hasCache: hasCache,
  updateCache: updateCache,
  warmup: warmup,
  uploadImage: uploadImage,
  uploadAvatar: uploadAvatar,
  deleteImage: deleteImage,
  requestSubscribe: requestSubscribe,
  watchLive: watchLive
};
