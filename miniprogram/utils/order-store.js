// utils/order-store.js
// 数据层：本地模拟模式 / 自托管 HTTP 模式 / 云开发模式 三选一
//
// ── Option 3（默认，USE_HTTP = false，USE_CLOUD_* = true）──
// 菜单 + 订单都走云开发：全家共享同一份菜单与订单，菜品图片存云存储。
//
// ── Option 4（自托管，USE_HTTP = true）──
// 把 USE_HTTP 改成 true，并把 API_BASE 改成你的 Cloudflare Tunnel 域名（https），
// 前端即改为请求你家里电脑上跑的 Node 后端（见 server/ 目录）。

const USE_HTTP = false;
const API_BASE = 'https://your-tunnel.example.com'; // 改成你的隧道/自有域名

const cloud = require('./cloud.js');
const recipeSeed = require('./recipe-seed.js'); // 出厂菜谱模板：只在首次迁移时把内容写进菜单数据

// 订单是否走云端（全家共享：厨师能看到所有人点了什么）。
// 没开通云开发、或只想单机用时改成 false。
const USE_CLOUD_ORDERS = true;

// 菜单是否走云端（全家一致：A 加的菜 B 立刻能看到，图片存云存储）。
// 想各手机各一份（不联网也能改菜单）就改成 false。
const USE_CLOUD_MENU = true;

// 本地模拟菜单（云端无菜单时用于云端播种，HTTP/本地模式也用得上）
const MOCK_MENU = [
  { id: 'd1', name: '番茄炒蛋', category: '家常菜', price: 12, desc: '酸甜下饭', emoji: '🍅' },
  { id: 'd2', name: '青椒土豆丝', category: '家常菜', price: 10, desc: '快手下饭', emoji: '🥔' },
  { id: 'd3', name: '红烧肉', category: '家常菜', price: 28, desc: '肥而不腻', emoji: '🥩' },
  { id: 'd4', name: '莴笋炒肉', category: '家常菜', price: 16, desc: '清脆爽口', emoji: '🥬' },
  { id: 'd5', name: '西红柿鸡蛋汤', category: '汤', price: 8, desc: '暖胃开胃', emoji: '🍲' },
  { id: 'd6', name: '紫菜蛋花汤', category: '汤', price: 6, desc: '清淡鲜香', emoji: '🥣' },
  { id: 'd7', name: '米饭', category: '主食', price: 2, desc: '一碗', emoji: '🍚' },
  { id: 'd8', name: '葱油拌面', category: '主食', price: 9, desc: '葱香浓郁', emoji: '🍜' },
  { id: 'd9', name: '凉拌黄瓜', category: '凉菜', price: 7, desc: '爽口解腻', emoji: '🥒' },
  { id: 'd10', name: '皮蛋豆腐', category: '凉菜', price: 11, desc: '清凉一夏', emoji: '🥗' },
  { id: 'd11', name: '鱼香肉丝', category: '家常菜', price: 22, desc: '鱼香下饭', emoji: '🌶️' },
  { id: 'd12', name: '可乐鸡翅', category: '家常菜', price: 24, desc: '甜香软嫩', emoji: '🍗' },
  { id: 'd13', name: '麻婆豆腐', category: '家常菜', price: 16, desc: '麻辣鲜香', emoji: '🥘' },
  { id: 'd14', name: '清蒸鲈鱼', category: '家常菜', price: 38, desc: '鲜嫩清蒸', emoji: '🐟' },
  { id: 'd15', name: '糖醋排骨', category: '家常菜', price: 32, desc: '酸甜开胃', emoji: '🍖' },
  { id: 'd16', name: '宫保鸡丁', category: '家常菜', price: 26, desc: '经典川味', emoji: '🥜' },
  { id: 'd17', name: '蒜蓉油麦菜', category: '家常菜', price: 12, desc: '清爽快炒', emoji: '🌿' },
  { id: 'd18', name: '西红柿牛腩', category: '家常菜', price: 36, desc: '浓香炖煮', emoji: '🫕' }
];

const CART_KEY = 'order_demo_cart';
const ORDERS_KEY = 'order_demo_orders';
const EDITING_KEY = 'order_demo_editing'; // 正在修改的订单（跳转到点餐页时暂存）
const MENU_KEY = 'order_demo_menu';       // 本地兜底菜单缓存
const CAT_KEY = 'order_demo_categories';  // 本地兜底分类缓存
const SETTINGS_KEY = 'order_demo_settings'; // 价格展示方式等偏好

// 价格展示：
//   show   → 显示 ¥价格（默认）
//   hide   → 全部不显示价格
//   custom → 把价格位置换成自定义文案（如“亲亲”“洗一次袜子”）
const DEFAULT_SETTINGS = { priceMode: 'show', priceText: '亲亲' };

// 角色类型（决定能干什么）：
//   family → 家庭成员：能看、能点、能下单、能当厨师
//   friend → 朋友：和家庭成员一样能直接下单（只是身份标签不同，为将来“朋友各自组家庭”留接口）
//   guest  → 访客：能看菜单、能加购物车，但不能下单；必须走「申请特批」发给家人接单
const ROLE_TYPES = [
  { key: 'family', label: '家庭成员' },
  { key: 'friend', label: '朋友' },
  { key: 'guest', label: '访客' }
];

// 本地缓存当前设备的角色类型，避免每次都等云端返回才判断权限（云端返回后会同步更新）
function getMyRole() {
  return wx.getStorageSync('my_role_type') || 'family';
}

function saveMyRole(roleType) {
  var rt = roleType || 'family';
  wx.setStorageSync('my_role_type', rt);
  return rt;
}

// 访客不能直接下单（只能走申请特批）
function canOrder(roleType) {
  return roleType !== 'guest';
}

function clone(obj) {
  return JSON.parse(JSON.stringify(obj));
}

function request(path, method, data) {
  return new Promise(function (resolve, reject) {
    wx.request({
      url: API_BASE + path,
      method: method,
      data: data,
      success: function (res) {
        if (res.statusCode >= 200 && res.statusCode < 300) return resolve(res.data);
        // 自托管后端返回 {error:'...'}（400/403/500 等）时，必须当成失败，
        // 否则前端会把它当成成功结果（例如 submitOrder 拿到 {error} 误以为下单成功）
        var msg = (res.data && res.data.error) || ('服务返回 ' + res.statusCode);
        reject(new Error(msg));
      },
      fail: function (err) { reject(err); }
    });
  });
}

// —— 菜单 ——
function seedMenu() {
  const seeded = recipeSeed.migrate(clone(MOCK_MENU).map(function (d) {
    return Object.assign({ available: true }, d);
  })).menu;
  wx.setStorageSync(MENU_KEY, seeded);
  return seeded;
}

// 归一化：老数据没有 available 字段时，默认上架
function normalizeDish(d) {
  return Object.assign({ available: true, image: '', desc: '', category: '家常菜' }, d, {
    available: d.available !== false
  });
}

// 云端：一次把菜单 + 分类都拿回来
function getMenuCloud() {
  return cloud.call('getMenu').then(function (data) {
    return { menu: (data && data.menu) || [], categories: (data && data.categories) || [] };
  });
}

// 一次性把「出厂模板」写进菜单数据（云端 / 本地都落库）。
// 之后再读菜单就是纯数据，不拼任何代码里的东西；用户改什么就存什么。
// 判断依据是菜单数据里跟随云端走的 seeded 标记，不是本地缓存，所以各设备不会不一致。
var _seedSaving = false;
function serveMenu(list, cats) {
  var r = recipeSeed.migrate((list || []).map(normalizeDish));
  if (!r.changed) return r.menu;
  try { wx.setStorageSync(MENU_KEY, r.menu); } catch (e) {}
  if (!_seedSaving) {
    _seedSaving = true; // 一次启动只写一次，避免多个页面并发重复落库
    var finalCats = (cats && cats.length) ? cats : deriveCategories();
    Promise.resolve().then(function () {
      return saveMenuAndCats(r.menu, finalCats);
    }).catch(function () {
      _seedSaving = false; // 写失败，下次进页面再试
    });
  }
  return r.menu;
}

function getMenu() {
  if (USE_HTTP) {
    return request('/api/menu?uid=' + encodeURIComponent(cloud.deviceUid()), 'GET').then(function (r) {
      return serveMenu((r && r.menu) || r || [], (r && r.categories) || deriveCategories());
    });
  }
  if (USE_CLOUD_MENU) {
    return getMenuCloud().then(function (r) {
      var menu = serveMenu(r.menu, r.categories);
      try { wx.setStorageSync(MENU_KEY, menu); } catch (e) {} // 断网兜底
      return menu;
    });
  }
  const saved = wx.getStorageSync(MENU_KEY);
  const list = saved && saved.length ? saved : seedMenu();
  return Promise.resolve(serveMenu(clone(list), wx.getStorageSync(CAT_KEY)));
}

// 一次拿齐「菜单 + 分类」，避免点餐页/菜单管理页各打一次云函数（同源浪费）
function getMenuBundle() {
  if (USE_HTTP) {
    return request('/api/menu?uid=' + encodeURIComponent(cloud.deviceUid()), 'GET').then(function (r) {
      var cats = (r && r.categories) || deriveCategories();
      return {
        menu: serveMenu((r && r.menu) || r || [], cats),
        categories: cats
      };
    });
  }
  if (USE_CLOUD_MENU) {
    return getMenuCloud().then(function (r) {
      var cats = (r.categories && r.categories.length) ? r.categories : deriveCategories();
      var menu = serveMenu(r.menu, cats);
      try { wx.setStorageSync(MENU_KEY, menu); } catch (e) {} // 断网兜底
      return { menu: menu, categories: cats };
    });
  }
  const menu = wx.getStorageSync(MENU_KEY);
  const list = menu && menu.length ? menu : seedMenu();
  return Promise.resolve({
    menu: serveMenu(clone(list), wx.getStorageSync(CAT_KEY)),
    categories: wx.getStorageSync(CAT_KEY) || deriveCategories()
  });
}

// 菜单 + 分类一起落库（云端一次写，避免并发覆盖）
function saveMenuAndCats(menu, cats) {
  if (USE_HTTP) return request('/api/menu', 'PUT', { uid: cloud.deviceUid(), menu: menu, categories: cats });
  if (USE_CLOUD_MENU) return cloud.call('saveMenu', { menu: menu, categories: cats });
  wx.setStorageSync(MENU_KEY, menu);
  wx.setStorageSync(CAT_KEY, cats);
  return Promise.resolve({ menu: menu, categories: cats });
}

function saveMenu(menu) {
  if (USE_HTTP) return request('/api/menu', 'PUT', { uid: cloud.deviceUid(), menu: menu });
  if (USE_CLOUD_MENU) return getCategories().then(function (cats) { return saveMenuAndCats(menu, cats); });
  wx.setStorageSync(MENU_KEY, menu);
  return Promise.resolve(menu);
}

function saveCategories(cats) {
  if (USE_HTTP) return getMenu().then(function (menu) { return request('/api/menu', 'PUT', { uid: cloud.deviceUid(), menu: menu, categories: cats }); });
  if (USE_CLOUD_MENU) return getMenu().then(function (menu) { return saveMenuAndCats(menu, cats); });
  wx.setStorageSync(CAT_KEY, cats);
  return Promise.resolve(cats);
}

function addDish(dish) {
  return getMenu().then(function (menu) {
    // 新菜也带 seeded 标记：即使用户把老菜全删光，也不会再触发一次出厂导入
    const record = normalizeDish(Object.assign({ id: 'd' + Date.now(), seeded: true }, dish));
    menu.push(record);
    return saveMenu(menu).then(function () { return record; });
  });
}

function updateDish(id, patch) {
  return getMenu().then(function (menu) {
    let updated = null;
    const next = menu.map(function (d) {
      if (d.id !== id) return d;
      updated = Object.assign({}, d, patch);
      return updated;
    });
    return saveMenu(next).then(function () { return updated; });
  });
}

function deleteDish(id) {
  return getMenu().then(function (menu) {
    return saveMenu(menu.filter(function (d) { return d.id !== id; }));
  });
}

// 菜品排序：在指定筛选范围内上移/下移（filterCategory 为 '全部' 或空表示不筛选）
function moveDish(id, dir, filterCategory) {
  return getMenu().then(function (menu) {
    const match = function (d) {
      return !filterCategory || filterCategory === '全部' || d.category === filterCategory;
    };
    const positions = [];
    menu.forEach(function (d, i) { if (match(d)) positions.push(i); });
    const cur = positions.findIndex(function (i) { return menu[i].id === id; });
    const target = cur + dir;
    if (cur < 0 || target < 0 || target >= positions.length) return menu; // 已到顶/到底
    const a = positions[cur];
    const b = positions[target];
    const tmp = menu[a];
    menu[a] = menu[b];
    menu[b] = tmp;
    return saveMenu(menu);
  });
}

function resetMenu() {
  const seeded = recipeSeed.migrate(clone(MOCK_MENU)).menu;
  if (USE_HTTP) return request('/api/menu', 'PUT', { uid: cloud.deviceUid(), menu: seeded });
  if (USE_CLOUD_MENU) return cloud.call('saveMenu', { menu: seeded, categories: deriveCategories() });
  wx.setStorageSync(CAT_KEY, deriveCategories());
  return Promise.resolve(seedMenu());
}

// 手动「重新导入出厂菜谱」：只给内容为空的菜填模板，不覆盖用户写过的、不新增菜
function restoreRecipeSeed() {
  return getMenu().then(function (menu) {
    var next = recipeSeed.restore(menu);
    cloud.invalidate('getMenu');
    return saveMenu(next).then(function () { return next; });
  });
}

// —— 分类 ——
function deriveCategories() {
  const cats = [];
  MOCK_MENU.forEach(function (d) {
    if (cats.indexOf(d.category) < 0) cats.push(d.category);
  });
  return cats;
}

function getCategories() {
  if (USE_HTTP) {
    return request('/api/menu?uid=' + encodeURIComponent(cloud.deviceUid()), 'GET').then(function (r) {
      const menu = (r && r.menu) || r || [];
      // 优先用服务端返回的分类（含没有菜的自定义分类，避免被悄悄删掉，#7）
      const cats = (r && Array.isArray(r.categories)) ? r.categories.slice() : deriveCategories();
      menu.forEach(function (d) {
        if (d.category && cats.indexOf(d.category) < 0) cats.push(d.category);
      });
      return cats;
    });
  }
  if (USE_CLOUD_MENU) return getMenuCloud().then(function (r) { return r.categories; });
  return getMenu().then(function (menu) {
    const saved = wx.getStorageSync(CAT_KEY);
    const cats = saved && saved.length ? saved.slice() : deriveCategories();
    let changed = !(saved && saved.length);
    menu.forEach(function (d) {
      if (d.category && cats.indexOf(d.category) < 0) {
        cats.push(d.category);
        changed = true;
      }
    });
    if (changed) wx.setStorageSync(CAT_KEY, cats);
    return cats;
  });
}

function checkCategoryName(name) {
  const n = (name || '').trim();
  if (!n) throw new Error('分类名不能为空');
  if (n.length > 8) throw new Error('分类名别超过 8 个字');
  if (n === '全部') throw new Error('「全部」是系统保留的，换个名字');
  return n;
}

function addCategory(name) {
  return Promise.resolve().then(function () {
    const n = checkCategoryName(name);
    return Promise.all([getCategories(), getMenu()]).then(function (res) {
      const cats = res[0].slice();
      const menu = res[1];
      if (cats.indexOf(n) >= 0) throw new Error('这个分类已经存在');
      cats.push(n);
      return saveMenuAndCats(menu, cats);
    });
  });
}

// 改名：分类表和该分类下所有菜品一起改，保证不出现“菜品找不到分类”
function renameCategory(oldName, newName) {
  return Promise.resolve().then(function () {
    const n = checkCategoryName(newName);
    return Promise.all([getCategories(), getMenu()]).then(function (res) {
      const cats = res[0].slice();
      const menu = res[1];
      const i = cats.indexOf(oldName);
      if (i < 0) throw new Error('分类不存在');
      if (n !== oldName && cats.indexOf(n) >= 0) throw new Error('新名字已被占用');
      cats[i] = n;
      const nextMenu = menu.map(function (d) {
        return d.category === oldName ? Object.assign({}, d, { category: n }) : d;
      });
      return saveMenuAndCats(nextMenu, cats);
    });
  });
}

// 删除：分类下还有菜就拒绝，避免菜品变成“无分类”
function deleteCategory(name) {
  return Promise.all([getCategories(), getMenu()]).then(function (res) {
    const cats = res[0];
    const menu = res[1];
    const used = menu.filter(function (d) { return d.category === name; }).length;
    if (used > 0) throw new Error('该分类下还有 ' + used + ' 道菜，先移走或删除');
    return saveMenuAndCats(menu, cats.filter(function (c) { return c !== name; }));
  });
}

function moveCategory(name, dir) {
  return Promise.all([getCategories(), getMenu()]).then(function (res) {
    const cats = res[0].slice();
    const menu = res[1];
    const i = cats.indexOf(name);
    const j = i + dir;
    if (i < 0 || j < 0 || j >= cats.length) return cats;
    const tmp = cats[i];
    cats[i] = cats[j];
    cats[j] = tmp;
    return saveMenuAndCats(menu, cats);
  });
}

// —— 价格展示设置 ——
function getSettings() {
  const saved = wx.getStorageSync(SETTINGS_KEY);
  return Promise.resolve(Object.assign({}, DEFAULT_SETTINGS, saved || {}));
}

function saveSettings(patch) {
  return getSettings().then(function (cur) {
    const next = Object.assign({}, cur, patch);
    wx.setStorageSync(SETTINGS_KEY, next);
    return next;
  });
}

// 单道菜该显示的价格文案；返回 '' 表示不显示（隐藏价格）
// 优先级：全局隐藏 > 单品隐藏 > 单品自定义文案 > 全局自定义文案 > ¥价格
function priceLabel(dish, settings) {
  const st = settings || DEFAULT_SETTINGS;
  const d = dish || {};
  if (st.priceMode === 'hide') return '';
  if (d.hidePrice) return '';
  if (d.priceText) return d.priceText;
  if (st.priceMode === 'custom') return (st.priceText || '').trim() || '亲亲';
  return '¥' + d.price;
}

// 是否还应该显示金额（合计、小计）：
// 只有“显示价格”模式、且没有任何单品隐藏/自定义文案时才显示，避免出现「亲亲 ¥0」这种割裂
function showsMoney(settings, items) {
  const st = settings || DEFAULT_SETTINGS;
  if (st.priceMode !== 'show') return false;
  return !(items || []).some(function (it) {
    return it.hidePrice || (it.priceText && it.priceText.trim());
  });
}

// —— 菜品图片 ——
// 云端模式：图片传云存储，返回 cloud:// fileID（各手机都能直接显示）。
// 本地模式：临时路径落到本地用户目录才能长期显示。
function saveDishImageLocal(tempFilePath) {
  return new Promise(function (resolve, reject) {
    const ext = (tempFilePath.match(/\.(\w+)$/) || [null, 'jpg'])[1];
    const target = wx.env.USER_DATA_PATH + '/dish_' + Date.now() + '.' + ext;
    wx.getFileSystemManager().saveFile({
      tempFilePath: tempFilePath,
      filePath: target,
      success: function (res) { resolve(res.savedFilePath || target); },
      fail: function (err) { reject(err); }
    });
  });
}

function saveDishImage(tempFilePath) {
  if (USE_CLOUD_MENU && !USE_HTTP) return cloud.uploadImage(tempFilePath, 'dishes');
  return saveDishImageLocal(tempFilePath);
}

// 删除菜品图片：云端删云存储文件，本地删本地文件，避免越攒越多
function removeDishImage(filePath) {
  if (USE_CLOUD_MENU && !USE_HTTP && filePath && filePath.indexOf('cloud://') === 0) {
    cloud.deleteImage(filePath); // 尽力而为，失败不影响业务
    return;
  }
  if (!filePath || filePath.indexOf(wx.env.USER_DATA_PATH) !== 0) return;
  try {
    wx.getFileSystemManager().unlinkSync(filePath);
  } catch (e) {
    // 文件不存在就算了，不影响业务
  }
}

function getCart() {
  if (USE_HTTP) return request('/api/cart?uid=' + encodeURIComponent(cloud.deviceUid()), 'GET');
  return Promise.resolve(wx.getStorageSync(CART_KEY) || []);
}

function saveCart(cart) {
  if (USE_HTTP) return request('/api/cart', 'PUT', { uid: cloud.deviceUid(), items: cart });
  wx.setStorageSync(CART_KEY, cart);
  return Promise.resolve(cart);
}

function addToCart(dish) {
  return getCart().then(function (cart) {
    const found = cart.find(function (it) { return it.id === dish.id; });
    if (found) {
      found.qty += 1;
    } else {
      cart.push({
        id: dish.id,
        name: dish.name,
        price: dish.price,
        emoji: dish.emoji,
        image: dish.image || '',
        hidePrice: !!dish.hidePrice,
        priceText: dish.priceText || '',
        note: '', // 这道菜的单品备注（购物车里单独填）
        qty: 1
      });
    }
    return saveCart(cart);
  });
}

function updateQty(id, qty) {
  return getCart().then(function (cart) {
    const idx = cart.findIndex(function (it) { return it.id === id; });
    if (idx >= 0) {
      if (qty <= 0) cart.splice(idx, 1);
      else cart[idx].qty = qty;
    }
    return saveCart(cart);
  });
}

function removeFromCart(id) {
  return getCart().then(function (cart) {
    return saveCart(cart.filter(function (it) { return it.id !== id; }));
  });
}

function clearCart() {
  return saveCart([]);
}

// 给购物车里某道菜单独加/改备注（不影响底部的整体备注）
function setCartItemNote(id, note) {
  return getCart().then(function (cart) {
    var item = cart.find(function (it) { return it.id === id; });
    if (item) item.note = note;
    return saveCart(cart);
  });
}

// 下单前查「谁也点了同款」（用于弹提示，不阻断提交）
function checkDuplicate(items, who) {
  if (USE_HTTP) return request('/api/orders/check-duplicate', 'POST', { items: items, who: who });
  return cloud.call('checkDuplicate', { items: items, who: who });
}

// —— 抢厨（申请接管下厨） ——
function requestChef() {
  return cloud.call('requestChef');
}

function approveChefRequest(openid) {
  return cloud.call('approveChefRequest', { openid: openid });
}

function rejectChefRequest(openid) {
  return cloud.call('rejectChefRequest', { openid: openid });
}

// 厨房视角：今日要做的菜 + 全家备注
function getKitchen() {
  return cloud.call('getKitchen');
}

// 厨师「确认订单」：今天所有已下单/已特批的订单批量进入「已接单」，各下单人收到通知
function confirmAllOrders() {
  return cloud.call('confirmAllOrders');
}

function submitOrder(order) {
  if (USE_HTTP) return request('/api/orders', 'POST', Object.assign({ uid: cloud.deviceUid() }, order));

  // 云端：全家人共享，厨师能看到谁点了什么
  if (USE_CLOUD_ORDERS) {
    return cloud.call('submitOrder', { order: order }).then(function (rec) {
      wx.setStorageSync(CART_KEY, []);
      return rec;
    });
  }

  const orders = wx.getStorageSync(ORDERS_KEY) || [];
  const record = Object.assign(
    { id: 'NO' + Date.now(), createdAt: Date.now(), status: '已下单' },
    order
  );
  orders.unshift(record);
  wx.setStorageSync(ORDERS_KEY, orders);
  wx.setStorageSync(CART_KEY, []);
  return Promise.resolve(record);
}

function getOrders() {
  if (USE_HTTP) return request('/api/orders?uid=' + encodeURIComponent(cloud.deviceUid()), 'GET');

  if (USE_CLOUD_ORDERS) {
    return cloud.call('listOrders').then(function (list) {
      return (list || []).map(function (o) {
        return Object.assign({}, o, { id: o.id || o._id });
      });
    });
  }

  return Promise.resolve(wx.getStorageSync(ORDERS_KEY) || []);
}

// 接单状态：只有今天下厨的人能推进「已接单 / 做好了」
function setOrderStatus(id, status) {
  if (USE_HTTP) return request('/api/orders/' + id, 'PUT', { uid: cloud.deviceUid(), status: status });
  return cloud.call('setOrderStatus', { id: id, status: status });
}

// 取消订单：不删除，保留记录并标记「已取消」
function cancelOrder(id) {
  if (USE_HTTP) return request('/api/orders/' + id, 'PUT', { uid: cloud.deviceUid(), status: '已取消' });

  if (USE_CLOUD_ORDERS) return cloud.call('cancelOrder', { id: id });

  var orders = wx.getStorageSync(ORDERS_KEY) || [];
  orders = orders.map(function (o) {
    if (o.id !== id) return o;
    return Object.assign({}, o, { status: '已取消', cancelledAt: Date.now() });
  });
  wx.setStorageSync(ORDERS_KEY, orders);
  return Promise.resolve(orders);
}

// 修改订单：原地更新同一张订单（订单号不变）
function updateOrder(id, patch) {
  if (USE_HTTP) return request('/api/orders/' + id, 'PUT', Object.assign({ uid: cloud.deviceUid() }, patch));

  if (USE_CLOUD_ORDERS) return cloud.call('updateOrder', { id: id, patch: patch });

  var orders = wx.getStorageSync(ORDERS_KEY) || [];
  var updated = null;
  orders = orders.map(function (o) {
    if (o.id !== id) return o;
    updated = Object.assign({}, o, patch, { updatedAt: Date.now() });
    return updated;
  });
  wx.setStorageSync(ORDERS_KEY, orders);
  return Promise.resolve(updated);
}

// 彻底删除一条订单记录（仅用于已取消的订单清理）
function removeOrder(id) {
  if (USE_HTTP) return request('/api/orders/' + id + '?uid=' + encodeURIComponent(cloud.deviceUid()), 'DELETE');

  if (USE_CLOUD_ORDERS) return cloud.call('deleteOrder', { id: id });

  var orders = wx.getStorageSync(ORDERS_KEY) || [];
  orders = orders.filter(function (o) { return o.id !== id; });
  wx.setStorageSync(ORDERS_KEY, orders);
  return Promise.resolve(orders);
}

// 抓取外部菜谱：粘贴菜谱网站链接，返回 { name, image, intro, url }
// 注意：各网站结构/反爬不同，抓不到时引导手动填
function fetchRecipe(url) {
  return cloud.call('fetchRecipe', { url: url });
}

// 自托管返回相对路径 /uploads/..，统一拼成完整地址（image 与候选图列表都要处理）
function fixImagePaths(r) {
  if (!r) return r;
  var fix = function (u) {
    return (u && u.charAt(0) === '/') ? cloud.API_BASE + u : u;
  };
  if (r.image) r.image = fix(r.image);
  if (Array.isArray(r.images)) r.images = r.images.map(fix);
  return r;
}

// 自动完善：多张候选图 + 简介 + 菜谱内容。返回
// { image, images:[], sources:[], intro, recipeIntro, recipeFrom }
// 注意：不含 recipeUrl —— 自动完善绝不能把菜变成「外部做法」。
function enrichDish(name, o) {
  o = o || {};
  return cloud.call('enrichDish', {
    name: name,
    page: o.page || 0,
    exclude: o.exclude || [],
    withRecipe: o.withRecipe !== false,
    withImage: o.withImage !== false,
    withIntro: o.withIntro !== false
  }).then(fixImagePaths);
}

// 「换一张 / 换一批」：只重新找图，exclude 带上已看过的原图地址
function swapDishImages(name, o) {
  o = o || {};
  return cloud.call('swapDishImage', {
    name: name,
    page: o.page || 0,
    exclude: o.exclude || []
  }).then(fixImagePaths);
}

// 文件批量导入：items 来自 utils/menu-import.js 的解析结果。
// mode = 'update'（同名覆盖非空字段，默认）| 'skip'（同名跳过）
// 只补数据，不改用户没提供的字段；新分类自动追加；写完后清菜单缓存。
function importDishes(items, mode) {
  var list = Array.isArray(items) ? items : [];
  var strategy = mode === 'skip' ? 'skip' : 'update';
  return getMenuBundle().then(function (bundle) {
    var menu = (bundle.menu || []).slice();
    var cats = (bundle.categories || []).slice();
    var byName = {};
    menu.forEach(function (d) { byName[String(d.name || '').trim()] = d; });
    var added = 0, updated = 0, skipped = 0, newCats = 0;
    list.forEach(function (item) {
      var name = String(item.name || '').trim();
      if (!name) return;
      var cat = String(item.category || '').trim() || (cats[0] || '家常菜');
      if (cats.indexOf(cat) < 0) { cats.push(cat); newCats++; }
      var hit = byName[name];
      if (hit) {
        if (strategy === 'skip') { skipped++; return; }
        var patch = { category: cat };
        ['desc', 'image', 'recipeIntro', 'recipeUrl', 'emoji', 'priceText'].forEach(function (k) {
          if (item[k] !== undefined && String(item[k]).trim()) patch[k] = item[k];
        });
        if (item.price !== undefined && item.price !== '') patch.price = Number(item.price) || 0;
        Object.assign(hit, patch);
        updated++;
      } else {
        var rec = normalizeDish(Object.assign({
          id: 'd' + Date.now() + Math.random().toString(36).slice(2, 6),
          seeded: true, available: true, emoji: '🍽'
        }, item, { name: name, category: cat }));
        rec.price = Number(item.price) || 0;
        menu.push(rec);
        byName[name] = rec;
        added++;
      }
    });
    return saveMenuAndCats(menu, cats).then(function () {
      cloud.invalidate('getMenu');
      return { added: added, updated: updated, skipped: skipped, newCats: newCats, total: list.length };
    });
  });
}

// —— 头像渲染解析 ——
// avatarUrl 约定：'' 无头像；'emoji:👩' 内置卡通头像；其它视为图片地址（cloud:// 或 https://）
// 返回 { type: 'img'|'emoji'|'none', value }，wxml 据此渲染 <image> 或文字圆
function parseAvatar(url) {
  var u = url || '';
  if (u.indexOf('emoji:') === 0) {
    return { type: 'emoji', value: u.slice(6) };
  }
  if (u) return { type: 'img', value: u };
  return { type: 'none', value: '' };
}

// 内置卡通头像（按家庭角色），选择器用
const BUILTIN_AVATARS = ['👩', '👨', '👧', '👦', '👵', '👴', '👩‍🍳', '👨‍🍳', '🧑', '👱‍♀️', '🧓', '🙋'];

// —— 多租户：创建家庭 / 凭邀请码加入家庭 ——
// payload: { name|code, nick, role, roleType }，成功后返回新的家庭状态
function createFamily(payload) {
  return cloud.call('createFamily', payload);
}

function joinFamily(payload) {
  return cloud.call('joinFamily', payload);
}

// —— 访客「申请特批」：订单请求广播给全家，任意家人在「设置」里接受后才进备餐菜单 ——
// 访客不能直接 submitOrder，必须走这里。后端会拦截：还有「待特批」未处理时不能重复提交。
function submitGuestOrder(order) {
  return cloud.call('submitGuestOrder', { order: order });
}

// 访客查自己是否还有一条「待特批」的订单（未同意则不能再提交）
function getMyGuestOrder() {
  return cloud.call('getMyGuestOrder');
}

// 家人查「谁发给了我特批请求（待我处理）」
function listGuestApprovals() {
  return cloud.call('listGuestApprovals');
}

// 家人接受 / 拒绝一条特批请求
function approveGuestOrder(id) {
  return cloud.call('approveGuestOrder', { id: id });
}

function rejectGuestOrder(id) {
  return cloud.call('rejectGuestOrder', { id: id });
}

// —— 编辑上下文：从「我的点单」点“修改”后，把订单暂存起来给点餐页读取 ——
function setEditing(order) {
  wx.setStorageSync(EDITING_KEY, order);
  return Promise.resolve(order);
}

function getEditing() {
  return wx.getStorageSync(EDITING_KEY) || null;
}

function clearEditing() {
  wx.removeStorageSync(EDITING_KEY);
}

// ===== 最新菜单图片：订单/购物车/备餐都存的是「下单时快照」，显示时统一以菜单为准 =====
// 菜单读路径会把数据写进本地缓存，所以这里是零网络、零延迟的。
function latestMenuMap() {
  var map = {};
  try {
    (wx.getStorageSync(MENU_KEY) || []).forEach(function (d) {
      if (d && d.id) {
        map[d.id] = {
          id: d.id, name: d.name, image: d.image || '', emoji: d.emoji || '🍽',
          price: d.price || 0, category: d.category || '', available: d.available !== false
        };
      }
    });
  } catch (e) { /* 没有缓存就返回空表 */ }
  return map;
}

function menuOptions(excludeId) {
  var map = latestMenuMap();
  return Object.keys(map).map(function (k) { return map[k]; })
    .filter(function (d) { return d.available && d.id !== excludeId; });
}

function withMenuImages(items) {
  var map = latestMenuMap();
  return (items || []).map(function (it) {
    var m = map[it.id];
    return Object.assign({}, it, {
      image: (m && m.image) || it.image || '',
      emoji: (m && m.emoji) || it.emoji || '🍽'
    });
  });
}

// ===== 新增后端能力的前端封装 =====
function editTodayDish(payload) { return cloud.call('editTodayDish', payload || {}); }
// op='rollback' 退回相邻上一环节；不传则按 接单→买菜→做饭→出锅 推进下一环
function setKitchenProgress(status, op) { return cloud.call('setProgress', { status: status || '', op: op || '' }); }
function getLive() { return cloud.call('getLive'); }
function getNotifyLog() { return cloud.call('getNotifyLog'); }
function cancelAccept() { return cloud.call('cancelAccept'); }
function listMessages() { return cloud.call('listMessages'); }
function markMessagesRead(ids) { return cloud.call('markMessagesRead', { ids: ids || [] }); }
function leaveFamily(successor) { return cloud.call('leaveFamily', { successor: successor || '' }); }
function dissolveFamily() { return cloud.call('dissolveFamily'); }
function backfillMenuImages() { return cloud.call('backfillMenuImages'); }

module.exports = {
  USE_HTTP: USE_HTTP,
  API_BASE: API_BASE,
  USE_CLOUD_MENU: USE_CLOUD_MENU,
  ROLE_TYPES: ROLE_TYPES,
  getMyRole: getMyRole,
  saveMyRole: saveMyRole,
  canOrder: canOrder,
  getMenu: getMenu,
  getMenuBundle: getMenuBundle,
  saveMenu: saveMenu,
  restoreRecipeSeed: restoreRecipeSeed,
  addDish: addDish,
  updateDish: updateDish,
  deleteDish: deleteDish,
  moveDish: moveDish,
  resetMenu: resetMenu,
  getCategories: getCategories,
  saveCategories: saveCategories,
  addCategory: addCategory,
  renameCategory: renameCategory,
  deleteCategory: deleteCategory,
  moveCategory: moveCategory,
  getSettings: getSettings,
  saveSettings: saveSettings,
  priceLabel: priceLabel,
  showsMoney: showsMoney,
  saveDishImage: saveDishImage,
  removeDishImage: removeDishImage,
  getCart: getCart,
  saveCart: saveCart,
  addToCart: addToCart,
  updateQty: updateQty,
  removeFromCart: removeFromCart,
  clearCart: clearCart,
  setCartItemNote: setCartItemNote,
  checkDuplicate: checkDuplicate,
  submitGuestOrder: submitGuestOrder,
  createFamily: createFamily,
  joinFamily: joinFamily,
  getMyGuestOrder: getMyGuestOrder,
  listGuestApprovals: listGuestApprovals,
  approveGuestOrder: approveGuestOrder,
  rejectGuestOrder: rejectGuestOrder,
  requestChef: requestChef,
  approveChefRequest: approveChefRequest,
  rejectChefRequest: rejectChefRequest,
  getKitchen: getKitchen,
  confirmAllOrders: confirmAllOrders,
  parseAvatar: parseAvatar,
  BUILTIN_AVATARS: BUILTIN_AVATARS,
  fetchRecipe: fetchRecipe,
  enrichDish: enrichDish,
  swapDishImages: swapDishImages,
  importDishes: importDishes,
  submitOrder: submitOrder,
  getOrders: getOrders,
  setOrderStatus: setOrderStatus,
  cancelOrder: cancelOrder,
  updateOrder: updateOrder,
  removeOrder: removeOrder,
  setEditing: setEditing,
  getEditing: getEditing,
  clearEditing: clearEditing,
  latestMenuMap: latestMenuMap,
  menuOptions: menuOptions,
  withMenuImages: withMenuImages,
  editTodayDish: editTodayDish,
  setKitchenProgress: setKitchenProgress,
  cancelAccept: cancelAccept,
  listMessages: listMessages,
  markMessagesRead: markMessagesRead,
  leaveFamily: leaveFamily,
  dissolveFamily: dissolveFamily,
  backfillMenuImages: backfillMenuImages,
  getLive: getLive,
  getNotifyLog: getNotifyLog
};
