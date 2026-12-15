// cloudfunctions/api/index.js
// 家庭点餐 · 一个云函数搞定「成员 / 今日厨师 / 戳一戳 / 订单 / 菜单 / 接单状态」
// 好处：所有读写走云函数（管理员权限），前端不直接碰数据库，也不用给集合配权限。

const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();
// 菜谱内容不在这里：作为菜品数据的 recipeIntro 字段存在数据库里，由用户在小程序里编辑。
// recipe-library.js 只是「自动补全菜谱」时生成文本的临时工具，结果会落库，运行时不读它。
const recipeLib = require('./recipe-library.js');
const recipeSupabase = require('./recipe-supabase.js');
// 图片找源与相关性判定（标题打分 + 图片本体校验），和自托管共用同一份逻辑
const dishImg = require('./dish-image.js');

const C_MEMBERS = 'members';
const C_STATE = 'family_state';
const C_POKES = 'pokes';
const C_ORDERS = 'orders';
const C_MENU = 'menu';
const C_FAMILIES = 'families';
const C_MESSAGES = 'messages';
const C_NOTIFY = 'notify_log'; // 微信订阅消息发送诊断（用户能在消息中心看到失败原因）

// 厨房进度（确认订单后由厨师统一推进，所有成员订单同步）
// 必须一环扣一环：已接单 → 买菜中 → 做饭中 → 出锅，不能挑节点、不能跳级。
const PROGRESS_STEPS = ['已接单', '买菜中', '做饭中', '出锅'];
// 出锅 = 今日终态：订单落「已完成」，不再计入备餐「今日要做的菜」，进度锁定。
const FINISHED_STATUS = '已完成';
// 备餐/进度统计里算「进行中」的订单状态（不含「已完成」）
const ACTIVE_STATUS = ['已下单', '已接单', '买菜中', '做饭中', '出锅', '做好了', '已特批'];

// 今天是否已经「出锅完成」（用日期字符串判定，避免云函数 UTC 时区问题）
function isFinishedToday(state, today) {
  return !!(state && state.finishedDate && state.finishedDate === today);
}
// 进度校验：返回 { idx, next, prev }，idx=-1 表示还没确认订单
function progressPos(state, today) {
  const p = (state && state.date === today) ? state.progress : '';
  const idx = PROGRESS_STEPS.indexOf(p);
  return {
    idx: idx,
    next: idx >= 0 && idx < PROGRESS_STEPS.length - 1 ? PROGRESS_STEPS[idx + 1] : '',
    prev: idx > 0 ? PROGRESS_STEPS[idx - 1] : ''
  };
}

// 多租户：老数据（没有 familyId 字段）统一视为 'home' 这个老家庭
const LEGACY_FID = 'home';

// —— 微信订阅消息模板 ID（填「模板ID」长串，不是 5870 这种模板编号）——
// 四个模板分别对应四类事件，字段名严格照 mp 后台「详细内容」里的 xxx.DATA 前缀。
// 一次性订阅：点一次「允许」= 每个模板各 1 条额度；一次授权最多 3 个模板（见 cloud.js）。
const TPL = {
  success:  'jX9MAU3Bj3SCione7I1nkzhzuo1voOky4U8RRVbLDVs', // 点餐成功通知 1818
  progress: 'eBMEGtAxxtCrqjqIQzuubwmicOnkPMh78WxvkdFUgSs', // 取号成功通知 5870 → 进度
  cancel:   'BJvo-QVi8r1rGoV2TpuQAVsH7g4xKUr-75TbQcYo8Fs', // 订单取消通知 3201
  ready:    'qA6PZ2lFPEqGkowI41qjerQAd7LHl-n497F0uVlLciY'  // 用餐提醒 3040 → 饭做好
};

let ensured = false;

// 首次调用时自动建集合，省得去控制台手动点（已存在会报错，忽略即可）
async function ensureCollections() {
  if (ensured) return;
  if (typeof db.createCollection === 'function') {
    const names = [C_MEMBERS, C_STATE, C_POKES, C_ORDERS, C_MENU, C_FAMILIES, C_MESSAGES, C_NOTIFY];
    for (let i = 0; i < names.length; i++) {
      try {
        await db.createCollection(names[i]);
      } catch (e) {
        // 集合已存在，正常
      }
    }
  }
  ensured = true;
}

// 集合不存在时（还没建成功）别把整页搞崩，按空处理
function isMissingCollection(e) {
  const msg = (e && (e.errMsg || e.message)) || '';
  return msg.indexOf('collection') >= 0 && msg.indexOf('exist') >= 0;
}

async function safeGet(fn, fallback) {
  try {
    return await fn();
  } catch (e) {
    if (isMissingCollection(e)) return fallback;
    throw e;
  }
}

// 批量任务并行执行：单个失败只跳过它自己，不影响其它，返回成功数。
// 原来在 for 循环里逐个 await，N 个订单 = N 次串行数据库往返 + N 次微信接口，
// 家里人多时「确认订单 / 出锅」会明显卡，甚至逼近云函数 20s 超时。
async function runAll(tasks) {
  const rs = await Promise.all(tasks.map(function (p) {
    return Promise.resolve(p).then(function () { return true; }).catch(function (e) {
      console.log('[runAll] skip:', (e && (e.errMsg || e.message)) || e);
      return false;
    });
  }));
  return rs.filter(function (x) { return !!x; }).length;
}

// 今天零点（北京时间）的时间戳，用于把「只看今天」下推到数据库层，
// 避免每次轮询都把全部历史订单读回来再在内存里过滤。
function todayStart() {
  return Date.parse(todayStr() + 'T00:00:00+08:00');
}

// 只查今天及以后的订单（老数据缺 familyId 的仍在内存里用 orderInFamily 兜）。
// 云端若没给 createdAt 建索引、范围查询报错，自动回退成原来的全表查询，
// 保证「省读额度」这个优化永远不会让功能挂掉。
async function todayOrdersQuery(limit) {
  const n = limit || 1000;
  try {
    return await db.collection(C_ORDERS)
      .where({ createdAt: db.command.gte(todayStart()) })
      .orderBy('createdAt', 'desc')
      .limit(n)
      .get();
  } catch (e) {
    console.log('[todayOrdersQuery] fallback:', (e && (e.errMsg || e.message)) || e);
    return db.collection(C_ORDERS).orderBy('createdAt', 'desc').limit(n).get();
  }
}

// 轮询专用签名：只取「今天订单数 + 最新一条的时间戳」。
// ⚠️ 千万别在这里用 todayOrdersQuery(n) —— 每 3 秒读 n 条文档，
// 光数据库读次数十几分钟就能把免费额度烧光（200 条 × 20 次/分 = 4000 读/分）。
// count 与 limit(1) 各算 1 次读操作，一次轮询总共 1(state)+1(count)+1(最新单)+1(未读) = 4 次。
async function todayOrdersStamp() {
  let count = 0;
  let latest = 0;
  try {
    const c = await db.collection(C_ORDERS).where({ createdAt: db.command.gte(todayStart()) }).count();
    count = c.total || 0;
  } catch (e) { count = 0; }
  try {
    const r = await db.collection(C_ORDERS)
      .where({ createdAt: db.command.gte(todayStart()) })
      .orderBy('createdAt', 'desc')
      .limit(1)
      .get();
    const o = r.data && r.data[0];
    if (o) latest = Math.max(o.statusUpdatedAt || 0, o.updatedAt || 0, o.createdAt || 0);
  } catch (e) { /* 拿不到就用 count 当签名 */ }
  return count + '|' + latest;
}

// 按北京时间取当天日期（云函数默认 UTC）
function todayStr() {
  return new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
}

function text(v, max) {
  return String(v == null ? '' : v).trim().slice(0, max);
}

async function getMember(openid) {
  const r = await safeGet(function () {
    return db.collection(C_MEMBERS).where({ _openid: openid }).limit(1).get();
  }, { data: [] });
  return r.data[0] || null;
}

async function upsertMember(openid, patch) {
  const cur = await getMember(openid);
  if (cur) {
    await db.collection(C_MEMBERS).doc(cur._id).update({
      data: Object.assign({}, patch, { updatedAt: Date.now() })
    });
    return Object.assign({}, cur, patch);
  }
  const doc = Object.assign(
    { _openid: openid, nick: '', role: '', createdAt: Date.now(), updatedAt: Date.now() },
    patch
  );
  const add = await db.collection(C_MEMBERS).add({ data: doc });
  return Object.assign({ _id: add._id }, doc);
}

// 朋友角色只在当天有效：过了当天自动剔除（下次有人用小程序时惰性清理）
async function purgeExpiredFriends() {
  const today = todayStr();
  try {
    const r = await db.collection(C_MEMBERS)
      .where({ roleType: 'friend', friendDate: db.command.neq(today) })
      .limit(50)
      .get();
    for (let i = 0; i < r.data.length; i++) {
      try { await db.collection(C_MEMBERS).doc(r.data[i]._id).remove(); } catch (e) { /* 忽略单条失败 */ }
    }
  } catch (e) { /* 集合还没建好等情况，忽略 */ }
}

// ===== 多租户：家庭（每个朋友可各自组建家庭，数据互不可见） =====

function newId(prefix) {
  return prefix + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

// 6 位邀请码（去掉易混淆的 I/O/0/1）
function genInviteCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let s = '';
  for (let i = 0; i < 6; i++) s += chars[Math.floor(Math.random() * chars.length)];
  return s;
}

// 成员/订单是否属于某家庭（老数据没有 familyId → 属于 home）
function memberInFamily(m, fid) { return (m.familyId || LEGACY_FID) === fid; }
function orderInFamily(o, fid) { return (o.familyId || LEGACY_FID) === fid; }

async function getFamilyDoc(fid) {
  if (!fid) return null;
  try {
    const r = await db.collection(C_FAMILIES).doc(fid).get();
    return r && r.data ? r.data : null;
  } catch (e) {
    return null;
  }
}

// 家庭主：老档案没有 ownerOpenid 时，惰性指定「最早加入的成员」为家庭主（只写一次）
async function fillOwner(fam, fid) {
  if (fam.ownerOpenid) return fam.ownerOpenid;
  const r = await safeGet(function () {
    return db.collection(C_MEMBERS).orderBy('createdAt', 'asc').limit(1000).get();
  }, { data: [] });
  const first = r.data.filter(function (m) { return memberInFamily(m, fid); })[0];
  if (!first) return '';
  try {
    await db.collection(C_FAMILIES).doc(fid).update({ data: { ownerOpenid: first._openid } });
  } catch (e) { /* 并发，忽略 */ }
  fam.ownerOpenid = first._openid;
  return first._openid;
}

// 为老家庭补建档案（首次被新代码访问时），保证邀请码可用
async function ensureFamilyDoc(fid) {
  let f = await getFamilyDoc(fid);
  if (f) { await fillOwner(f, fid); return f; }
  let code = genInviteCode();
  for (let i = 0; i < 5; i++) {
    const dup = await safeGet(function () {
      return db.collection(C_FAMILIES).where({ inviteCode: code }).limit(1).get();
    }, { data: [] });
    if (!dup.data.length) break;
    code = genInviteCode();
  }
  const doc = { _id: fid, name: '我的家', inviteCode: code, createdAt: Date.now() };
  try { await db.collection(C_FAMILIES).add({ data: doc }); } catch (e) { /* 并发时可能已建好 */ }
  await fillOwner(doc, fid);
  return doc;
}

// 取同家庭的全部成员文档（退出/解散/移交时用）
async function familyMembers(fid) {
  const r = await safeGet(function () {
    return db.collection(C_MEMBERS).orderBy('createdAt', 'asc').limit(1000).get();
  }, { data: [] });
  return r.data.filter(function (m) { return memberInFamily(m, fid); });
}

// 今天本家庭「进行中」的订单（多个 action 共用）
async function todayActiveOrders(fid) {
  const startToday = todayStart();
  const r = await safeGet(function () {
    return todayOrdersQuery(1000);
  }, { data: [] });
  return r.data.filter(function (o) {
    return orderInFamily(o, fid) && o.createdAt >= startToday && ACTIVE_STATUS.indexOf(o.status) >= 0;
  });
}

// 必须是「今天下厨的人」才能做的操作
async function requireChef(fid, openid) {
  const state = await getStateDoc(fid);
  if (!state || state.date !== todayStr() || !state.chefOpenid) {
    throw new Error('今天还没人下厨，暂时不能操作');
  }
  if (state.chefOpenid !== openid) throw new Error('只有今天下厨的人才能操作');
  return state;
}

// 菜品改动文案：一次生成，前端只负责显示（保证全员看到的措辞一致）
function changeText(op, name, reason, newName, qty) {
  // 改份数：直接说改成几份
  if (op === 'qty') return name + ' 改成 ' + (qty || 1) + ' 份';
  const r = reason ? ('因「' + reason + '」') : '';
  // 带上这次动了几份，避免「只删 1 份」被成员看成整道菜都没了
  const q = qty > 0 ? ('（' + qty + ' 份）') : ' ';
  if (op === 'replace') return name + q + '菜品' + r + (reason ? '被替换成 ' : '已被替换成 ') + newName;
  return name + q + '菜品' + r + (reason ? '被删除' : '已被删除');
}

// 解散家庭：删家庭档案 + 成员 + 菜单 + 状态 + 订单 + 消息，不留孤儿数据
async function dissolveFamilyData(fid) {
  async function removeWhere(coll, filter) {
    try { await db.collection(coll).where(filter).remove(); } catch (e) { /* 集合空/权限问题，忽略 */ }
  }
  await removeWhere(C_MEMBERS, { familyId: fid });
  if (fid === LEGACY_FID) {
    // 老数据没有 familyId 的成员也属于 home
    await removeWhere(C_MEMBERS, { familyId: db.command.exists(false) });
  }
  await removeWhere(C_ORDERS, { familyId: fid });
  if (fid === LEGACY_FID) await removeWhere(C_ORDERS, { familyId: db.command.exists(false) });
  await removeWhere(C_POKES, { familyId: fid });
  try { await db.collection(C_MENU).doc('menu_' + fid).remove(); } catch (e) { /* 可能本来就没有 */ }
  try { await db.collection(C_STATE).doc(fid).remove(); } catch (e) { /* 可能本来就没有 */ }
  try { await db.collection(C_FAMILIES).doc(fid).remove(); } catch (e) { /* 可能本来就没有 */ }
}

// 创建一个全新家庭
async function createFamilyDoc(name, ownerOpenid) {
  const fid = newId('f');
  let code = genInviteCode();
  for (let i = 0; i < 5; i++) {
    const dup = await safeGet(function () {
      return db.collection(C_FAMILIES).where({ inviteCode: code }).limit(1).get();
    }, { data: [] });
    if (!dup.data.length) break;
    code = genInviteCode();
  }
  const doc = { _id: fid, name: name || '我的家', inviteCode: code, ownerOpenid: ownerOpenid, createdAt: Date.now() };
  await db.collection(C_FAMILIES).add({ data: doc });
  return doc;
}

// 「今天已经有人下厨」的统一错误文案：带上名字，前端能直接提示并引导抢厨
function chefTakenError(state) {
  const nick = (state && state.chefNick) || '有人';
  return new Error('今天 ' + nick + ' 已经在做啦，想换人就点「抢厨」申请接管');
}

async function getStateDoc(fid) {
  if (!fid) return null;
  // 每个"家庭"一份下厨状态；文档 _id = familyId（老家庭 familyId='home'，正好对应老文档 _id 'home'）
  try {
    const r = await db.collection(C_STATE).doc(fid).get();
    return r && r.data ? r.data : null;
  } catch (e) {
    return null;
  }
}

// ===== 默认菜单（首次进「菜单管理」时自动播种到云端，全家一致） =====
const DEFAULT_MENU = [
  { id: 'd1', name: '番茄炒蛋', category: '家常菜', price: 12, desc: '酸甜下饭', emoji: '🍅', available: true },
  { id: 'd2', name: '青椒土豆丝', category: '家常菜', price: 10, desc: '快手下饭', emoji: '🥔', available: true },
  { id: 'd3', name: '红烧肉', category: '家常菜', price: 28, desc: '肥而不腻', emoji: '🥩', available: true },
  { id: 'd4', name: '莴笋炒肉', category: '家常菜', price: 16, desc: '清脆爽口', emoji: '🥬', available: true },
  { id: 'd5', name: '西红柿鸡蛋汤', category: '汤', price: 8, desc: '暖胃开胃', emoji: '🍲', available: true },
  { id: 'd6', name: '紫菜蛋花汤', category: '汤', price: 6, desc: '清淡鲜香', emoji: '🥣', available: true },
  { id: 'd7', name: '米饭', category: '主食', price: 2, desc: '一碗', emoji: '🍚', available: true },
  { id: 'd8', name: '葱油拌面', category: '主食', price: 9, desc: '葱香浓郁', emoji: '🍜', available: true },
  { id: 'd9', name: '凉拌黄瓜', category: '凉菜', price: 7, desc: '爽口解腻', emoji: '🥒', available: true },
  { id: 'd10', name: '皮蛋豆腐', category: '凉菜', price: 11, desc: '清凉一夏', emoji: '🥗', available: true },
  { id: 'd11', name: '鱼香肉丝', category: '家常菜', price: 22, desc: '鱼香下饭', emoji: '🌶️', available: true },
  { id: 'd12', name: '可乐鸡翅', category: '家常菜', price: 24, desc: '甜香软嫩', emoji: '🍗', available: true },
  { id: 'd13', name: '麻婆豆腐', category: '家常菜', price: 16, desc: '麻辣鲜香', emoji: '🥘', available: true },
  { id: 'd14', name: '清蒸鲈鱼', category: '家常菜', price: 38, desc: '鲜嫩清蒸', emoji: '🐟', available: true },
  { id: 'd15', name: '糖醋排骨', category: '家常菜', price: 32, desc: '酸甜开胃', emoji: '🍖', available: true },
  { id: 'd16', name: '宫保鸡丁', category: '家常菜', price: 26, desc: '经典川味', emoji: '🥜', available: true },
  { id: 'd17', name: '蒜蓉油麦菜', category: '家常菜', price: 12, desc: '清爽快炒', emoji: '🌿', available: true },
  { id: 'd18', name: '西红柿牛腩', category: '家常菜', price: 36, desc: '浓香炖煮', emoji: '🫕', available: true }
];
const DEFAULT_CATS = ['家常菜', '汤', '主食', '凉菜'];

async function getMenuDoc(fid) {
  if (!fid) return null;
  // 每个家庭一份菜单：_id = 'menu_' + familyId
  try {
    const r = await db.collection(C_MENU).doc('menu_' + fid).get();
    if (r && r.data) return r.data;
  } catch (e) { /* 不存在继续走兜底 */ }
  // 老数据兜底：home 家庭的老菜单存在 _id 'global' 里 → 读出来并搬到家菜单
  if (fid === LEGACY_FID) {
    try {
      const legacy = await db.collection(C_MENU).doc('global').get();
      if (legacy && legacy.data) {
        const migrated = Object.assign({}, legacy.data, { _id: 'menu_home', familyId: LEGACY_FID });
        try { await db.collection(C_MENU).add({ data: migrated }); } catch (e) { /* 并发 */ }
        return migrated;
      }
    } catch (e) { /* 没有老菜单 */ }
  }
  return null;
}

async function buildState(openid) {
  const me = await getMember(openid);
  const fid = me ? (me.familyId || LEGACY_FID) : '';

  if (!fid) {
    // 还没加入任何家庭：只返回自己的空状态，前端弹窗引导创建/加入
    return {
      today: todayStr(),
      me: null,
      hasProfile: false,
      isGuest: false,
      members: [],
      chef: null,
      chefRequests: [],
      canRequestChef: false,
      meRequested: false,
      pokes: [],
      family: null
    };
  }

  const membersRes = await safeGet(function () {
    return db.collection(C_MEMBERS).orderBy('createdAt', 'asc').limit(1000).get();
  }, { data: [] });

  const members = membersRes.data
    .filter(function (m) { return memberInFamily(m, fid) && (m.nick || m.role || m.roleType); })
    .map(function (m) {
      return {
        openid: m._openid,
        nick: m.nick || '未命名',
        role: m.role || '',
        roleType: m.roleType || '',
        avatarUrl: m.avatarUrl || '',
        isMe: m._openid === openid
      };
    });

  const isGuest = !!(me && me.roleType === 'guest');
  // 访客不展示家人列表（隐私）：访客只看菜单和今日厨师
  const visibleMembers = isGuest ? [] : members;

  const state = await getStateDoc(fid);
  const today = todayStr();
  const chef = state && state.date === today && state.chefOpenid
    ? { openid: state.chefOpenid, nick: state.chefNick || '有人', isMe: state.chefOpenid === openid }
    : null;

  const pendingReqs = (state && state.chefRequests && state.chefRequests.filter(function (r) { return r.status === 'pending'; })) || [];
  const chefExists = !!(state && state.date === today && state.chefOpenid);

  const pokesRes = await safeGet(function () {
    return db.collection(C_POKES)
      .where({ toOpenid: openid, read: false })
      .orderBy('createdAt', 'desc')
      .limit(10)
      .get();
  }, { data: [] });

  // 家庭信息（名字 + 邀请码 + 我是不是家庭主）。老家庭没有档案时惰性补建。访客不给邀请码。
  const famDoc = await ensureFamilyDoc(fid);
  const ownerOpenid = (famDoc && famDoc.ownerOpenid) || '';
  const isOwner = !isGuest && ownerOpenid === openid;
  visibleMembers.forEach(function (m) { m.isOwner = m.openid === ownerOpenid; });
  const family = famDoc
    ? {
        id: fid,
        name: famDoc.name || '我的家',
        inviteCode: isGuest ? '' : (famDoc.inviteCode || ''),
        ownerOpenid: isGuest ? '' : ownerOpenid,
        isOwner: isOwner
      }
    : { id: fid, name: '我的家', inviteCode: '', ownerOpenid: '', isOwner: false };

  const finished = isFinishedToday(state, today);
  const pos = progressPos(state, today);
  return {
    today: today,
    me: me ? { nick: me.nick || '', role: me.role || '', roleType: me.roleType || '', avatarUrl: me.avatarUrl || '' } : null,
    hasProfile: !!(me && (me.nick || me.roleType)),
    isGuest: isGuest,
    members: visibleMembers,
    family: family,
    chef: chef,
    // 今日终态：订单页「今晚菜品」右侧的辛苦啦、备餐完成卡片都靠这几个字段
    todayFinished: finished,
    finishedChefNick: finished ? (state.finishedChefNick || '') : '',
    progress: pos.idx >= 0 ? PROGRESS_STEPS[pos.idx] : '',
    progressIdx: pos.idx,
    chefRequests: chefExists
      ? pendingReqs.map(function (r) { return { openid: r.openid, nick: r.nick, createdAt: r.createdAt }; })
      : [],
    canRequestChef: chefExists && state.chefOpenid !== openid,
    meRequested: pendingReqs.some(function (r) { return r.openid === openid; }),
    pokes: pokesRes.data.map(function (p) {
      return {
        id: p._id,
        fromNick: p.fromNick || '家人',
        text: p.text || '戳了戳你',
        createdAt: p.createdAt
      };
    })
  };
}

function normalizeItems(items) {
  return (Array.isArray(items) ? items : []).map(function (i) {
    return {
      id: text(i.id, 40),
      name: text(i.name, 20),
      price: Number(i.price) || 0,
      qty: Math.max(1, Number(i.qty) || 1),
      emoji: text(i.emoji, 8),
      image: text(i.image, 200),
      hidePrice: !!i.hidePrice,
      priceText: text(i.priceText, 12),
      note: text(i.note, 50) // 这道菜的单品备注（如：少辣、想吃甜的）
    };
  });
}

function dishText(items) {
  return (items || []).map(function (it) { return it.name + 'x' + it.qty; }).join('、');
}

// ===== 菜谱导入：抓取菜谱网页（og 元数据），头图转存云存储 =====
const UA_MOBILE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 16_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.0 Mobile/15E148 Safari/604.1';
const UA_DESKTOP = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';

function httpGetBuf(url, opts) {
  opts = opts || {};
  const redirects = opts.redirects || 0;
  const ua = opts.ua || UA_MOBILE;
  return new Promise(function (resolve, reject) {
    if (redirects > 3) return reject(new Error('重定向次数过多'));
    const mod = url.indexOf('https:') === 0 ? require('https') : require('http');
    const headers = Object.assign({
      'User-Agent': ua,
      'Accept': 'text/html,application/xhtml+xml,image/*,*/*;q=0.8',
      'Accept-Language': 'zh-CN,zh;q=0.9',
      'Accept-Encoding': 'gzip, deflate'
    }, opts.headers || {});
    const r = mod.get(url, { headers: headers }, function (res) {
      // 主动掐断大文件时响应流会抛 error，这里吞掉，别让它冒到云函数进程
      res.on('error', function () {});
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        let next = res.headers.location;
        try { next = require('url').URL && new (require('url').URL)(next, url).href; } catch (e) { /* 保持原样 */ }
        return resolve(httpGetBuf(next, Object.assign({}, opts, { redirects: redirects + 1 })));
      }
      // 大文件提前掐断：只抓前 maxBytes 字节，别为了几张候选图把整个原图拉下来
      const cap = opts.maxBytes || 0;
      const declared = Number(res.headers['content-length'] || 0);
      if (cap && declared && declared > cap) {
        res.destroy();
        return reject(new Error('图片超过体积上限'));
      }
      const chunks = [];
      let got = 0;
      res.on('data', function (c) {
        got += c.length;
        chunks.push(c);
        if (cap && got > cap) { res.destroy(); }
      });
      res.on('end', function () {
        let buf = Buffer.concat(chunks);
        const enc = (res.headers['content-encoding'] || '').toLowerCase();
        try {
          if (enc.indexOf('gzip') >= 0) buf = require('zlib').gunzipSync(buf);
          else if (enc.indexOf('deflate') >= 0) buf = require('zlib').inflateSync(buf);
        } catch (e) { /* 解压失败按原样 */ }
        resolve(buf);
      });
    });
    r.on('error', reject);
    r.setTimeout(8000, function () { r.destroy(); reject(new Error('抓取超时，这个网站可能不响应')); });
  });
}

// ===== 找图：多源搜索 + 相关性排序 =====
// 之前只从必应页面里抠图片地址、把每条结果的标题丢掉，等于不做任何相关性判断，
// 取前 7 张就用 —— 必应里混着「相关推荐 / 热门」和广告位，于是出现图片与菜名毫无关系。
// 现在三个图源并行取（必应 / 搜狗 / 360），每条都带标题，按「标题里有没有这道菜」排序；
// 抓回来后再校验图片本体（尺寸 / 长宽比 / 动图 / 体积），挡掉图标、横幅、长图和表情包。
function bingImgUrl(q, page) {
  return 'https://cn.bing.com/images/search?q=' + encodeURIComponent(q) +
    '&form=HDRSC2&first=' + (page * 35 + 1) + '&count=35';
}
function baiduImgUrl(q, offset) {
  // 百度图片的 JSON 接口：搜狗对云函数 IP 直接 forbid，所以第二源用百度
  return 'https://image.baidu.com/search/acjson?tn=resultjson_com&ipn=rj&ct=201326592&fp=result' +
    '&word=' + encodeURIComponent(q) + '&pn=' + offset + '&rn=30';
}
function so360ImgUrl(q, offset) {
  return 'https://image.so.com/j?q=' + encodeURIComponent(q) + '&src=srq&sn=' + offset + '&pn=30';
}

// 返回 [{url, title, score}]，已按相关性从高到低排好，最多 18 条。
// avoid 是之前已经展示过的原图地址（换一批时去重，按去参数后的 key 比，避免同图不同参）。
async function searchDishImages(name, page, avoid) {
  const p = Math.max(0, Math.min(Number(page) || 0, 8));
  const clean = String(name || '').replace(/\s+/g, ' ').trim().slice(0, 20);
  if (!clean) return [];
  const offset = p * 40;
  // 主关键词带「成品」：要的是端上桌的样子，不是食材摆盘和步骤图
  const q1 = clean + ' 成品';
  const q2 = clean + ' 家常菜';
  const jobs = [
    withTimeout(httpGetBuf(bingImgUrl(q1, p), { ua: UA_DESKTOP }).then(function (b) {
      return dishImg.parseBing(b.toString('utf8'));
    }), 6000, []),
    withTimeout(httpGetBuf(baiduImgUrl(q1, offset), {
      ua: UA_DESKTOP, headers: { Referer: 'https://image.baidu.com/' }
    }).then(function (b) {
      return dishImg.parseBaidu(JSON.parse(b.toString('utf8')));
    }), 6000, []),
    withTimeout(httpGetBuf(so360ImgUrl(q1, offset), {
      ua: UA_DESKTOP, headers: { Referer: 'https://image.so.com/' }
    }).then(function (b) {
      return dishImg.parseSo360(JSON.parse(b.toString('utf8')));
    }), 6000, [])
  ];
  const res = await Promise.all(jobs);
  let all = [].concat(res[0] || [], res[1] || [], res[2] || []);
  // 池子不够时补一路「家常菜」，保证「换一批」还有东西可给
  if (all.length < 20) {
    const more = await withTimeout(httpGetBuf(bingImgUrl(q2, p), { ua: UA_DESKTOP })
      .then(function (b) { return dishImg.parseBing(b.toString('utf8')); }), 5000, []);
    all = all.concat(more || []);
  }
  return dishImg.rankCandidates(all, clean, avoid || [], 18);
}

// 并发超时兜底：网络抓取最多等 ms 毫秒，超时用 fallback，别拖垮整个云函数
function withTimeout(promise, ms, fallback) {
  return Promise.race([
    Promise.resolve(promise).catch(function () { return fallback; }),
    new Promise(function (resolve) { setTimeout(function () { resolve(fallback); }, ms); })
  ]);
}

// 菜品简介：用必应网页搜索摘要（百度百科有安全验证抓不了）
// 取第一条包含菜名的摘要，过滤小说/下载站垃圾结果
function fetchDishIntro(name) {
  const q = encodeURIComponent(name + ' 家常菜 特点');
  const url = 'https://cn.bing.com/search?q=' + q;
  return httpGetBuf(url, { ua: UA_DESKTOP }).then(function (buf) {
    const t = buf.toString('utf8');
    const re = /<p class="b_lineclamp[^"]*"[^>]*>([\s\S]*?)<\/p>/g;
    let m;
    while ((m = re.exec(t)) !== null) {
      const text = m[1].replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
      if (text.length > 20 && text.indexOf(name) >= 0 && !/小说|小说网|下载|免费阅读|电视剧|电影/.test(text)) {
        return text.slice(0, 200);
      }
    }
    return '';
  });
}

// 必应跳转链接还原（/ck/a?u=a1<base64> 形式）
function unwrapBingLink(u) {
  if (u.indexOf('bing.com/ck/a') >= 0) {
    const m = u.match(/[?&]u=([^&]+)/);
    if (m) {
      let b = m[1];
      if (b.indexOf('a1') === 0) b = b.slice(2);
      try {
        return require('buffer').Buffer.from(b.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
      } catch (e) { /* 还原失败用原链接 */ }
    }
  }
  return u;
}

// 找真正的菜谱网页链接：搜索"{菜名} 的做法"，优先"菜谱网站的具体菜谱页"
function searchRecipeUrl(name) {
  const q = encodeURIComponent(name + ' 的做法 菜谱');
  const url = 'https://cn.bing.com/search?q=' + q;
  return httpGetBuf(url, { ua: UA_DESKTOP }).then(function (buf) {
    const t = buf.toString('utf8');
    const SITES = ['xiachufang.com', 'meishichina.com', 'douguo.com', 'meishij.net', 'xiangha.com', 'haochu365.com', 'yescott', 'fanwuba', 'sohu.com', '163.com', 'toutiao.com'];
    const JUNK = ['fanqienovel', 'qimao', 'kuaikan', 'zongheng', '17k.com', 'baidu.com', 'baike.baidu', 'bing.com', 'microsoft'];
    const urls = [];
    const re = /<h2[^>]*><a[^>]+href="(https?:\/\/[^"]+)"/g;
    let m;
    while ((m = re.exec(t)) !== null && urls.length < 10) {
      const u = unwrapBingLink(m[1].replace(/&amp;/g, '&'));
      if (u && !JUNK.some(function (j) { return u.indexOf(j) >= 0; })) urls.push(u);
    }
    if (!urls.length) return '';
    const isGood = function (u) {
      return SITES.some(function (s) { return u.indexOf(s) >= 0; }) &&
        (u.indexOf('/recipe') >= 0 || u.indexOf('caipu') >= 0 || u.indexOf(name) >= 0);
    };
    // 1) 菜谱网站的具体菜谱页 2) 链接里带菜名的 3) 任意菜谱网站页 4) 空（前端用搜索页兜底）
    let pick = urls.find(isGood) || urls.find(function (u) { return u.indexOf(name) >= 0; })
      || urls.find(function (u) { return SITES.some(function (s) { return u.indexOf(s) >= 0; }); }) || '';
    return pick;
  }).catch(function () { return ''; });
}

// 单张图：抓取 → 尺寸/比例/动图/体积校验 → 转存云存储，不合格返回 null
async function tryFetchImage(u) {
  try {
    // 超过上限的图直接掐断连接，不把十几 MB 的原图拉下来再丢掉
    const imgBuf = await httpGetBuf(u, { maxBytes: 1240 * 1024 });
    const chk = dishImg.checkImage(imgBuf);
    if (!chk.ok) return null;
    const ext = chk.type === 'png' ? 'png' : (chk.type === 'webp' ? 'webp' : 'jpg');
    const up = await cloud.uploadFile({
      cloudPath: 'dishes/' + Date.now() + '-' + Math.random().toString(36).slice(2, 8) + '.' + ext,
      fileContent: imgBuf
    });
    return {
      fileID: up.fileID,
      hash: require('crypto').createHash('md5').update(imgBuf).digest('hex')
    };
  } catch (e) { /* 这张不行，换下一张 */ }
  return null;
}

// 一次抓多张候选图（都转存云存储），返回可直接给前端挑选的列表。
// 顺序 = 相关性从高到低，前端默认选第一张；exclude 用于「换一批」去重。
async function fetchCandidateImages(name, page, exclude, opts) {
  const o = opts || {};
  const avoid = Array.isArray(exclude) ? exclude : [];
  const ranked = await searchDishImages(name, page, avoid);
  if (!ranked.length) throw new Error('没搜到和「' + name + '」相关的图片，换个菜名或稍后再试');
  // 多取几个：有些会抓失败、有些会被本体校验挡掉。
  // 后台批量补图时传 max=6 收窄，别让「两道菜并发」逼近云函数 20s 上限。
  const pool = ranked.slice(0, o.max || 12);
  const results = await Promise.all(pool.map(function (c) {
    return withTimeout(tryFetchImage(c.url), 7000, null).then(function (r) {
      return r ? { image: r.fileID, source: c.url, title: c.title, hash: r.hash } : null;
    });
  }));
  // 同一张图在不同 CDN 上是不同地址，用内容 md5 再挡一层重复
  const seen = {};
  const hits = [];
  results.forEach(function (r) {
    if (!r || seen[r.hash]) return;
    seen[r.hash] = 1;
    hits.push(r);
  });
  const top = hits.slice(0, 7);
  return {
    images: top.map(function (x) { return x.image; }),
    sources: top.map(function (x) { return x.source; }),
    titles: top.map(function (x) { return x.title; }),
    page: Number(page) || 0
  };
}

// 搜「食材 + 步骤」摘要，给没有模板的菜拼一份菜谱
function searchRecipeSnippets(name) {
  const q = encodeURIComponent(name + ' 家常做法 食材 步骤');
  const url = 'https://cn.bing.com/search?q=' + q;
  return httpGetBuf(url, { ua: UA_DESKTOP }).then(function (buf) {
    const t = buf.toString('utf8');
    const re = /<p class="b_lineclamp[^"]*"[^>]*>([\s\S]*?)<\/p>/g;
    const lines = [];
    let m;
    while ((m = re.exec(t)) !== null && lines.length < 10) {
      lines.push(m[1]);
    }
    return lines;
  });
}

// 生成菜谱文本：常见菜用高质量模板；其它菜用搜索摘要整理，实在不行就留空（不塞垃圾）。
// allowSnippets=false 只接受模板（后台静默补全用，避免悄悄写进不靠谱的内容）。
async function buildRecipeIntro(name, allowSnippets) {
  // 0) 自建 Supabase 菜谱库优先：用户自己的数据最准（没配环境变量时立刻跳过，不拖慢）
  const sb = await recipeSupabase.query(name, { timeoutMs: 4000 });
  if (sb && sb.text) return { text: sb.text, from: 'supabase' };
  const tpl = recipeLib.buildFromTemplate(name);
  if (tpl) return { text: tpl, from: 'template' };
  if (allowSnippets === false) return { text: '', from: '' };
  const lines = await withTimeout(searchRecipeSnippets(name), 5500, []);
  // 摘要跟菜名不相关就别拼了：宁可空着让用户手动填，也不塞一篇看似通顺的垃圾
  if (!recipeLib.linesRelated(name, lines)) return { text: '', from: '' };
  const text = recipeLib.buildFromLines(name, lines);
  return recipeLib.qualityOK(text) ? { text: text, from: 'search' } : { text: '', from: '' };
}

// 自动完善：一次并发做「搜多张候选图 + 抓简介 + 生成菜谱内容」。
// 注意：绝不返回/写入 recipeUrl —— 一旦有链接，这道菜就会变成「外部做法」。
// 生成的 recipeIntro 会被写进菜品数据落库，用户之后可随意改删，运行时不再依赖代码。
async function enrichDishData(name, o) {
  o = o || {};
  const out = { image: '', images: [], titles: [], sources: [], intro: '', recipeIntro: '', recipeUrl: '', recipeFrom: '' };
  const tasks = [];
  // 只补菜谱时跳过找图/抓简介：搜 12 张图要几秒还烧流量和额度，纯属白等
  if (o.withImage !== false) {
    tasks.push(fetchCandidateImages(name, o.page || 0, o.exclude || [])
      .then(function (r) {
        out.images = r.images; out.titles = r.titles || []; out.sources = r.sources; out.image = r.images[0] || '';
      }).catch(function () {}));
  }
  if (o.withIntro !== false) {
    tasks.push(withTimeout(fetchDishIntro(name), 5500, '')
      .then(function (t) { out.intro = t; }).catch(function () {}));
  }
  if (o.withRecipe !== false) {
    tasks.push(buildRecipeIntro(name, true)
      .then(function (r) { out.recipeIntro = r.text; out.recipeFrom = r.from; })
      .catch(function () {}));
  }
  await Promise.all(tasks);
  return out;
}

function extractRecipeMeta(buf, url) {  const text = buf.toString('utf8');
  function pick(re) { const m = text.match(re); return m ? m[1].trim() : ''; }
  function dec(s) {
    return s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&nbsp;/g, ' ');
  }
  let title = pick(/<meta[^>]+property=["']og:title["'][^>]*content=["']([^"']+)["']/i)
    || pick(/<meta[^>]+content=["']([^"']+)["'][^>]*property=["']og:title["']/i)
    || pick(/<title[^>]*>([^<]+)<\/title>/i);
  let image = pick(/<meta[^>]+property=["']og:image["'][^>]*content=["']([^"']+)["']/i)
    || pick(/<meta[^>]+content=["']([^"']+)["'][^>]*property=["']og:image["']/i);
  let intro = pick(/<meta[^>]+(?:name|property)=["'](?:og:description|description)["'][^>]*content=["']([^"']+)["']/i)
    || pick(/<meta[^>]+content=["']([^"']+)["'][^>]*(?:name|property)=["'](?:og:description|description)["']/i);
  title = dec(title).replace(/\s*[-|｜].*$/, '').trim(); // 去掉"XX菜谱 - 下厨房"尾巴
  intro = dec(intro);
  if (image && image.indexOf('//') === 0) image = 'https:' + image;
  else if (image && image.indexOf('http') !== 0) {
    try { image = new (require('url').URL)(image, url).href; } catch (e) { image = ''; }
  }
  return { title: title, image: image, intro: intro };
}

async function getOrderById(id) {
  try {
    const r = await db.collection(C_ORDERS).doc(id).get();
    return r && r.data ? r.data : null;
  } catch (e) {
    return null;
  }
}

// ===== 订阅消息（真·微信通知）=====
// 微信对字段值校验很严（thing≤20字符、phrase≤5纯汉字、date/time 固定格式），
// 填错整条会被拒（错误码 47003），所以统一在这里清洗。
function safeThing(v, max) {
  max = max || 20;
  var s = String(v == null ? '' : v)
    .replace(/[\x00-\x1f\x7f"\\]/g, ' ')
    .replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!s) return '无';
  return s.length > max ? s.slice(0, max - 1) + '…' : s;
}

function safePhrase(v) {
  var s = String(v == null ? '' : v).replace(/[^\u4e00-\u9fa5]/g, '').slice(0, 5);
  return s || '已更新';
}

function safeName(v) {
  var s = String(v == null ? '' : v).replace(/[^\u4e00-\u9fa5a-zA-Z·\s]/g, '').trim().slice(0, 10);
  return s || '家人';
}

// 云函数按 UTC 跑，统一手动 +8 显示为北京时间
function bj(ts) {
  return new Date(Number(ts || Date.now()) + 8 * 3600 * 1000);
}
function pad(n) { return n < 10 ? '0' + n : '' + n; }
function cnDate(ts) {
  var d = bj(ts);
  return d.getUTCFullYear() + '年' + (d.getUTCMonth() + 1) + '月' + d.getUTCDate() + '日';
}
function cnTime(ts) {
  var d = bj(ts);
  return cnDate(ts) + ' ' + pad(d.getUTCHours()) + ':' + pad(d.getUTCMinutes());
}

// 按模板「详细内容」里的字段名一一对应，返回 { templateId, data }
function tmplPayload(kind, ctx) {
  ctx = ctx || {};
  var dishes = safeThing(ctx.dishes || '');
  var who = safeName(ctx.who || '家人');
  var at = ctx.at || Date.now();
  if (kind === 'success') {
    // 点餐成功通知 1818：time4 点餐时间 / phrase5 订单状态 / thing9 备注 / thing2 点餐内容
    return { templateId: TPL.success, data: {
      time4: { value: cnTime(at) },
      phrase5: { value: safePhrase(ctx.status || '已下单') },
      thing9: { value: safeThing(ctx.note || '等待厨师确认') },
      thing2: { value: dishes }
    } };
  }
  if (kind === 'cancel') {
    // 订单取消通知 3201：thing2 取消原因 / thing6 商品名称 / date7 取消时间
    return { templateId: TPL.cancel, data: {
      thing2: { value: safeThing(ctx.reason || '订单已取消') },
      thing6: { value: dishes },
      date7: { value: cnDate(at) }
    } };
  }
  if (kind === 'ready') {
    // 用餐提醒 3040：date1 用餐时间 / name2 用餐人 / thing3 点餐内容 / thing4 备注 / thing18 用餐地点
    return { templateId: TPL.ready, data: {
      date1: { value: cnDate(at) },
      name2: { value: who },
      thing3: { value: dishes },
      thing4: { value: safeThing(ctx.note || '饭做好啦，快来吃') },
      thing18: { value: safeThing(ctx.place || '家里') }
    } };
  }
  // 取号成功通知 5870：thing3 商家名称 / thing7 备注 / phrase12 排队状态（→ 订单进度）
  return { templateId: TPL.progress, data: {
    thing3: { value: safeThing(ctx.familyName || '我的家') },
    thing7: { value: safeThing(ctx.note || dishes) },
    phrase12: { value: safePhrase(ctx.status || '已接单') }
  } };
}

// 站内消息：不管有没有配微信模板，成员在小程序里一定能看到（消息中心）
async function addMessage(openid, title, body, type) {
  if (!openid) return;
  try {
    await db.collection(C_MESSAGES).add({
      data: {
        toOpenid: openid,
        title: text(title, 30),
        body: text(body, 100),
        type: text(type, 20) || 'info',
        read: false,
        createdAt: Date.now()
      }
    });
  } catch (e) { /* 消息失败不影响主流程 */ }
}

// 微信订阅消息错误码 → 人话（写进诊断，用户能在消息中心一眼看懂）
function notifyErrText(code, raw) {
  const MAP = {
    43101: '这个微信号没有可用额度（未授权或已用完）：授权按微信号各自独立，谁也代替不了谁，需本人在自己手机上点一次「开启微信提醒」并勾「总是保持以上选择」',
    47003: '模板字段不匹配：检查模板 ID 是否属于本小程序，以及每个 xxx.DATA 的字段名和格式',
    40003: '接收者 openid 无效',
    40037: '模板 ID 不正确（不是本小程序已选用的模板）',
    40001: '云函数没有拿到调用凭证，确认 config.json 已声明 subscribeMessage.send 并重新部署',
    41001: '缺少调用凭证，重新部署云函数',
    45009: '接口调用超过限额'
  };
  return MAP[Number(code)] || (raw || '微信接口返回失败');
}

// 每次发微信通知都留痕（成功也记），消息中心里能直接看到为什么没收到
async function logNotify(openid, kind, templateId, ok, e) {
  if (!openid) return;
  const code = e ? (e.errCode || e.code || 0) : 0;
  const raw = e ? String(e.errMsg || e.message || e).slice(0, 160) : '';
  try {
    await db.collection(C_NOTIFY).add({
      data: {
        toOpenid: openid, kind: kind || '', templateId: templateId || '',
        ok: !!ok, errCode: Number(code) || 0,
        errText: ok ? '已送达微信' : notifyErrText(code, raw),
        at: Date.now()
      }
    });
  } catch (_) { /* 诊断写失败不影响主流程 */ }
}

// 通知 = 站内消息（必有） + 微信订阅消息（配了模板 ID 且用户授权过才有）
async function notify(openid, title, who, dishes, extra) {
  if (!openid) return;
  const opt = extra || {};
  // 站内消息无条件写；它和微信发送互不依赖，并行发出省一次串行 DB 往返。
  // 整个 notify 永不向主流程抛错：消息/模板/额度出问题都不能让下单、接单失败。
  const msgTask = addMessage(openid, opt.title || title,
    opt.body || (who + '：' + dishes), opt.type || title).catch(function () {});
  const wxTask = (async function () {
    // 出锅优先用「用餐提醒」，没授权这个模板就自动降级到「进度更新」模板
    const kinds = opt.kind === 'ready' ? ['ready', 'progress'] : [opt.kind || 'progress'];
    for (let i = 0; i < kinds.length; i++) {
      const p = tmplPayload(kinds[i], {
        who: who, dishes: dishes, status: opt.status || title,
        note: opt.note || opt.body || '', reason: opt.reason || '',
        familyName: opt.familyName || '我的家', at: opt.at
      });
      if (!p.templateId) return;
      try {
        await cloud.openapi.subscribeMessage.send({
          touser: openid,
          templateId: p.templateId,
          page: 'pages/orders/orders',
          data: p.data,
          // 必须与「接收者当前打开的版本」一致，否则消息发出去也不会展示
          miniprogramState: MP_STATE,
          lang: 'zh_CN'
        });
        await logNotify(openid, kinds[i], p.templateId, true, null);
        return; // 成功即止，不再降级
      } catch (e) {
        // 没授权 / 模板未配 / 一次性额度用尽 / 字段不合规，都不影响主流程
        console.log('[notify]', kinds[i], 'skip:', (e && (e.errMsg || e.message)) || e);
        await logNotify(openid, kinds[i], p.templateId, false, e);
      }
    }
  })().catch(function () {});
  await Promise.all([msgTask, wxTask]);
}

// 订阅消息的 miniprogram_state：不传默认 formal（正式版），
// 于是「开发版/预览码/体验版」里接口虽然返回成功，用户却一条都看不到。
// 前端每次调用都会带 _env（develop / trial / release），这里换算成微信要的值。
// 注意：这是模块级变量，同一实例的并发调用理论上有极小的串号可能，
// 但测试期全家人扫的是同一个预览码、上线后统一 release，实际不会冲突。
let MP_STATE = 'formal';
function stateFromEnv(env) {
  if (env === 'develop') return 'developer';
  if (env === 'trial') return 'trial';
  return 'formal';
}

exports.main = async function (event) {
  MP_STATE = stateFromEnv(event && event._env);
  const wxContext = cloud.getWXContext();
  const OPENID = wxContext.OPENID;
  const action = event && event.action;

  try {
    await ensureCollections();
    await purgeExpiredFriends();

    // 我是谁 + 我在哪个家庭（多租户的根）
    const ME = await getMember(OPENID);
    const FID = ME ? (ME.familyId || LEGACY_FID) : '';

    // ===== 创建家庭（多租户：每个朋友可各自组建家庭） =====
    if (action === 'createFamily') {
      const name = text(event.name, 12) || '我的家';
      const rt = (event.roleType === 'family' || event.roleType === 'friend' || event.roleType === 'guest') ? event.roleType : 'family';
      const nick = text(event.nick, 12);
      if (rt !== 'guest' && !nick) throw new Error('先填个称呼');
      if (ME && ME.familyId) throw new Error('你已经在「' + (ME.familyId === LEGACY_FID ? '我的家' : '一个家庭') + '」里了');
      const fam = await createFamilyDoc(name, OPENID);
      await upsertMember(OPENID, {
        nick: nick,
        role: text(event.role, 8),
        roleType: rt,
        familyId: fam._id,
        friendDate: rt === 'friend' ? todayStr() : ''
      });
      return { ok: true, data: await buildState(OPENID) };
    }

    // ===== 凭邀请码加入家庭 =====
    if (action === 'joinFamily') {
      const code = text(event.code, 8).toUpperCase();
      const rt = (event.roleType === 'family' || event.roleType === 'friend' || event.roleType === 'guest') ? event.roleType : 'family';
      const nick = text(event.nick, 12);
      if (rt !== 'guest' && !nick) throw new Error('先填个称呼');
      if (!code) throw new Error('请输入邀请码');
      const r = await safeGet(function () {
        return db.collection(C_FAMILIES).where({ inviteCode: code }).limit(1).get();
      }, { data: [] });
      if (!r.data.length) throw new Error('邀请码不存在，核对一下');
      const fam = r.data[0];
      if (ME && ME.familyId && ME.familyId === fam._id) throw new Error('你已经在这个家庭里了');
      await upsertMember(OPENID, {
        nick: nick,
        role: text(event.role, 8),
        roleType: rt,
        familyId: fam._id,
        friendDate: rt === 'friend' ? todayStr() : ''
      });
      return { ok: true, data: await buildState(OPENID) };
    }

    if (action === 'getState') {
      return { ok: true, data: await buildState(OPENID) };
    }

    if (action === 'setProfile') {
      const nick = text(event.nick, 12);
      const role = text(event.role, 8);
      // 角色类型：family（家庭成员，永久）/ friend（朋友，仅当天有效）/ guest（访客）。访客可以不填称呼。
      const rt = event.roleType;
      const roleType = (rt === 'family' || rt === 'friend' || rt === 'guest') ? rt : '';
      if (roleType !== 'guest' && !nick) throw new Error('先填个称呼');
      // 没有家庭的人直接设身份 → 自动给他建一个私有家庭（避免陌生人共享 home）
      let fid = FID;
      if (!fid) {
        const fam = await createFamilyDoc('我的家', OPENID);
        fid = fam._id;
      }
      const patch = {
        nick: nick,
        role: role,
        roleType: roleType,
        familyId: fid,
        // 朋友只在当天有效：过了当天会被自动剔除（purgeExpiredFriends）
        friendDate: roleType === 'friend' ? todayStr() : ''
      };
      // 头像（微信头像 / 自定义头像），云存储 fileID
      if (event.avatarUrl !== undefined) patch.avatarUrl = text(event.avatarUrl, 300);
      await upsertMember(OPENID, patch);
      return { ok: true, data: await buildState(OPENID) };
    }

    // ===== 家庭主管理家人：改称呼 / 角色（本人也能改自己） =====
    if (action === 'renameMember') {
      if (!FID) throw new Error('你还没有加入家庭');
      const target = text(event.openid, 64);
      if (!target) throw new Error('没选中要改的家人');
      const famDoc = await ensureFamilyDoc(FID);
      const isSelf = target === OPENID;
      if (!isSelf && (!famDoc || famDoc.ownerOpenid !== OPENID)) throw new Error('只有家庭主可以改别人的称呼');
      const all = await familyMembers(FID);
      const m = all.filter(function (x) { return x._openid === target; })[0];
      if (!m) throw new Error('这位家人已经不在家庭里了');
      const nick = text(event.nick, 12);
      if (!nick) throw new Error('称呼不能为空');
      const role = text(event.role, 12);
      await db.collection(C_MEMBERS).doc(m._id).update({ data: { nick: nick, role: role, updatedAt: Date.now() } });
      // 改的是今日厨师：房态里的厨师昵称也一起改，备餐页顶部才跟着变
      const state = await getStateDoc(FID);
      if (state && state.chefOpenid === target) {
        await db.collection(C_STATE).doc(FID).update({ data: { chefNick: nick } });
      }
      return { ok: true, data: await buildState(OPENID) };
    }

    // ===== 家庭主把某位家人移出家庭（不能移除自己，退出请用「离开家庭」） =====
    if (action === 'removeMember') {
      if (!FID) throw new Error('你还没有加入家庭');
      const target = text(event.openid, 64);
      if (!target) throw new Error('没选中要移除的家人');
      if (target === OPENID) throw new Error('不能移除自己，想退出请用「离开家庭」');
      const famDoc = await ensureFamilyDoc(FID);
      if (!famDoc || famDoc.ownerOpenid !== OPENID) throw new Error('只有家庭主可以移除家人');
      const all = await familyMembers(FID);
      const m = all.filter(function (x) { return x._openid === target; })[0];
      if (!m) throw new Error('这位家人已经不在家庭里了');
      await db.collection(C_MEMBERS).doc(m._id).remove();
      const state = await getStateDoc(FID);
      if (state) {
        const patch = {};
        // 被移除的是今日厨师：清厨师位，不然备餐页会一直显示一个不在家庭的人
        if (state.chefOpenid === target) { patch.chefOpenid = ''; patch.chefNick = ''; }
        // 待处理的抢厨申请里也清掉这个人
        const reqs = (state.chefRequests || []).filter(function (r) { return r.openid !== target; });
        if (reqs.length !== (state.chefRequests || []).length) patch.chefRequests = reqs;
        if (Object.keys(patch).length) {
          await db.collection(C_STATE).doc(FID).update({ data: Object.assign(patch, { updatedAt: Date.now() }) });
        }
      }
      return { ok: true, data: await buildState(OPENID) };
    }

    // 我今天下厨
    // 这里是「抢占」语义，不是「覆盖」：已有人掌勺时必须拒绝，改走「抢厨」流程。
    // 原实现无条件覆盖 chefOpenid，两个账号先后点就是后者把前者无声顶掉。
    if (action === 'setChef') {
      const me = await getMember(OPENID);
      if (!me || !me.nick) throw new Error('先在「家人」页填一下你的称呼');
      // 访客只能看/加购物车，不能当厨师（否则 requireChef 会把确认订单/推进进度/改今日菜全放行）
      if (me.roleType === 'guest') throw new Error('访客不能下厨');
      const today = todayStr();
      const patch = {
        chefOpenid: OPENID,
        chefNick: me.nick,
        date: today,
        chefRequests: [], // 新厨师上任，清空待处理的抢厨申请
        // 出锅后重新有人掌勺 = 又开一顿，清掉上一轮的终态和进度
        finishedDate: '', finishedAt: 0, finishedChefNick: '',
        progress: '', progressUpdatedAt: Date.now(),
        updatedAt: Date.now()
      };
      const cur = await getStateDoc(FID);
      if (cur && cur.date === today && cur.chefOpenid) {
        // 已经是我：幂等返回。不能重置进度/终态——重复点按钮不该把做饭进度清回第一步
        if (cur.chefOpenid === OPENID) return { ok: true, data: await buildState(OPENID) };
        throw chefTakenError(cur);
      }
      if (!cur) {
        await db.collection(C_STATE).add({ data: Object.assign({ _id: FID }, patch) });
        return { ok: true, data: await buildState(OPENID) };
      }
      // 条件更新（compare-and-set）：两人几乎同时点，只有先写成功的那条能匹配到「空位」，
      // 后到的 updated 为 0，不会覆盖对方。
      const _ = db.command;
      let updated = 0;
      try {
        // ① 跨天 / 上一轮已结束：日期不是今天的文档可以直接接管
        const r1 = await db.collection(C_STATE).where({ _id: FID, date: _.neq(today) }).update({ data: patch });
        updated = (r1 && r1.stats && r1.stats.updated) || 0;
        // ② 同一天的空位（'' 或 null）
        if (!updated) {
          const r2 = await db.collection(C_STATE).where({ _id: FID, date: today, chefOpenid: _.in(['', null]) })
            .update({ data: patch });
          updated = (r2 && r2.stats && r2.stats.updated) || 0;
        }
      } catch (e) { updated = 0; }
      if (!updated) {
        // 条件更新没命中，再确认一次到底是「有人占了」还是「老文档字段形态特殊」
        const again = await getStateDoc(FID);
        if (again && again.date === today) {
          if (again.chefOpenid === OPENID) return { ok: true, data: await buildState(OPENID) };
          if (again.chefOpenid) throw chefTakenError(again);
        }
        await db.collection(C_STATE).doc(cur._id).update({ data: patch });
      }
      return { ok: true, data: await buildState(OPENID) };
    }

    // 取消今天下厨（只有厨师本人能取消）
    if (action === 'clearChef') {
      const cur = await getStateDoc(FID);
      if (!cur || cur.date !== todayStr()) return { ok: true, data: await buildState(OPENID) };
      if (cur.chefOpenid !== OPENID) throw new Error('只有今天下厨的人能取消');
      await db.collection(C_STATE).doc(cur._id).update({
        data: { chefOpenid: '', chefNick: '', chefRequests: [], updatedAt: Date.now() }
      });
      return { ok: true, data: await buildState(OPENID) };
    }

    // 戳一戳
    if (action === 'poke') {
      const to = text(event.toOpenid, 64);
      const msg = text(event.text, 30) || '想让你做饭';
      if (!to) throw new Error('不知道戳谁');
      if (to === OPENID) throw new Error('不用戳自己啦');
      const me = await getMember(OPENID);
      if (!me || !me.nick) throw new Error('先在「家人」页填一下你的称呼');
      const target = await getMember(to);
      // 只能戳同家庭的人
      if (!target || !memberInFamily(target, FID)) throw new Error('TA 不在你的家庭里');
      await db.collection(C_POKES).add({
        data: {
          fromOpenid: OPENID,
          fromNick: me.nick,
          toOpenid: to,
          toNick: target && target.nick ? target.nick : '',
          text: msg,
          read: false,
          createdAt: Date.now()
        }
      });
      return { ok: true, data: { sent: true } };
    }

    // 标记已读
    if (action === 'markPokesRead') {
      await db.collection(C_POKES)
        .where({ toOpenid: OPENID, read: false })
        .update({ data: { read: true, readAt: Date.now() } });
      return { ok: true, data: await buildState(OPENID) };
    }

    // ===== 菜单（全家共享，图片走云存储） =====

    if (action === 'getMenu') {
      let doc = await getMenuDoc(FID);
      if (!doc) {
        const seed = {
          _id: 'menu_' + FID,
          familyId: FID,
          menu: DEFAULT_MENU.slice(),
          categories: DEFAULT_CATS.slice(),
          updatedAt: Date.now(),
          updatedBy: '系统'
        };
        try { await db.collection(C_MENU).add({ data: seed }); } catch (e) { /* 并发时可能已建好 */ }
        return { ok: true, data: { menu: seed.menu, categories: seed.categories } };
      }
      // 菜单就是纯数据：菜谱内容存在每道菜的 recipeIntro 字段里，由用户在小程序里编辑。
      // 云端不再从代码常量拼任何菜谱，避免"代码里写死、用户改不了、各端不一致"。
      return { ok: true, data: { menu: doc.menu || [], categories: doc.categories || [] } };
    }

    if (action === 'saveMenu') {
      const menu = Array.isArray(event.menu) ? event.menu : [];
      const categories = Array.isArray(event.categories) ? event.categories : [];
      for (let i = 0; i < menu.length; i++) {
        if (!menu[i] || !menu[i].id || !menu[i].name) throw new Error('有菜品缺少 id 或 菜名');
      }
      const me = await getMember(OPENID);
      // 菜单是全家的共享数据，访客不能整份覆盖（前端只隐藏入口，不等于拦住）
      if (me && me.roleType === 'guest') throw new Error('访客不能改菜单');
      const patch = {
        menu: menu,
        categories: categories,
        updatedAt: Date.now(),
        updatedBy: (me && me.nick) || '家人'
      };
      const doc = await getMenuDoc(FID);
      if (doc) {
        await db.collection(C_MENU).doc(doc._id).update({ data: patch });
      } else {
        await db.collection(C_MENU).add({ data: Object.assign({ _id: 'menu_' + FID, familyId: FID }, patch) });
      }
      return { ok: true, data: { menu: menu, categories: categories } };
    }

    // ===== 订单（全家共享：厨师能看到所有人点了什么） =====

    if (action === 'submitOrder') {
      if (!FID) throw new Error('先创建或加入一个家庭');
      const me = ME;
      if (me && me.roleType === 'guest') throw new Error('访客不能直接下单，请走「申请特批」');
      const order = event.order || {};
      const items = normalizeItems(order.items);
      if (!items.length) throw new Error('还没点菜呢');
      const doc = {
        _openid: OPENID,
        familyId: FID,
        who: text(order.who, 12) || (me && me.nick) || '家人',
        items: items,
        note: text(order.note, 50),
        total: Number(order.total) || 0,
        status: '已下单',
        createdAt: Date.now()
      };
      const add = await db.collection(C_ORDERS).add({ data: doc });
      const saved = Object.assign({ id: add._id }, doc);
      // 通知：下单人自己刚在点击里做过订阅授权，这条「点餐成功」最该送到微信里。
      // 以前只发给厨师，导致自己下单却一条微信都收不到（只有站内消息）。
      // 两条通知并行发：原来串行要等两轮微信接口，下单按钮会明显卡一下。
      const notifyJobs = [notify(OPENID, '点餐成功', saved.who, dishText(items), {
        title: '点餐成功',
        body: saved.who + '，你点的「' + dishText(items) + '」已经记下啦',
        type: 'success', kind: 'success', status: '已下单',
        note: '等待厨师确认'
      })];
      // 厨师另有其人时再给厨师一条（同一人只发一条，别白耗一次性订阅额度）
      const state = await getStateDoc(FID);
      const chefOpenid = (state && state.chefOpenid && state.date === todayStr()) ? state.chefOpenid : '';
      if (chefOpenid && chefOpenid !== OPENID) {
        notifyJobs.push(notify(chefOpenid, '新订单', saved.who, dishText(items), {
          title: '有人点餐了',
          body: saved.who + ' 点了 ' + dishText(items) + '，去备餐确认',
          type: 'confirm', kind: 'progress', status: '待确认',
          note: '有新订单，去备餐确认'
        }));
      }
      await runAll(notifyJobs);
      return { ok: true, data: saved };
    }

    if (action === 'listOrders') {
      const r = await safeGet(function () {
        return db.collection(C_ORDERS).orderBy('createdAt', 'desc').limit(1000).get();
      }, { data: [] });
      return {
        ok: true,
        data: r.data
          .filter(function (o) { return orderInFamily(o, FID); })
          .map(function (o) {
            return Object.assign({}, o, { id: o._id, isMine: o._openid === OPENID });
          })
      };
    }

    // 改单：只有下单本人能改，且已取消的不能改
    if (action === 'updateOrder') {
      const id = text(event.id, 64);
      const patch = event.patch || {};
      const cur = await getOrderById(id);
      if (!cur) throw new Error('订单不存在');
      if (cur._openid !== OPENID) throw new Error('只能修改自己下的单');
      if (!orderInFamily(cur, FID)) throw new Error('订单不属于你的家庭');
      if (cur.status === '已取消') throw new Error('已取消的订单不能修改');
      if (cur.status === FINISHED_STATUS) throw new Error('今天的饭已经做好啦，订单不能再改');

      const items = normalizeItems(patch.items);
      if (!items.length) throw new Error('至少要留一道菜');
      await db.collection(C_ORDERS).doc(id).update({
        data: {
          items: items,
          note: text(patch.note, 50),
          who: text(patch.who, 12) || cur.who,
          total: Number(patch.total) || 0,
          updatedAt: Date.now()
        }
      });
      return { ok: true, data: await getOrderById(id) };
    }

    if (action === 'cancelOrder') {
      const id = text(event.id, 64);
      const cur = await getOrderById(id);
      if (!cur) throw new Error('订单不存在');
      if (cur._openid !== OPENID) throw new Error('只能取消自己下的单');
      if (!orderInFamily(cur, FID)) throw new Error('订单不属于你的家庭');
      if (cur.status === '已取消') return { ok: true, data: cur };
      if (cur.status === FINISHED_STATUS) throw new Error('今天的饭已经做好啦，订单不能取消');
      await db.collection(C_ORDERS).doc(id).update({
        data: { status: '已取消', cancelledAt: Date.now() }
      });
      return { ok: true, data: await getOrderById(id) };
    }

    if (action === 'deleteOrder') {
      const id = text(event.id, 64);
      const cur = await getOrderById(id);
      if (!cur) return { ok: true, data: { removed: 0 } };
      if (cur._openid !== OPENID) throw new Error('只能删除自己的单');
      if (!orderInFamily(cur, FID)) throw new Error('订单不属于你的家庭');
      if (cur.status !== '已取消') throw new Error('只能删除已取消的订单');
      await db.collection(C_ORDERS).doc(id).remove();
      return { ok: true, data: { removed: 1 } };
    }

    // 旧版「逐单改状态」接口已废弃：进度必须全家人统一、按 接单→买菜→做饭→出锅 顺序推进，
    // 只走 setProgress，避免从这个口子绕过顺序校验。
    if (action === 'setOrderStatus') {
      throw new Error('请在「备餐」里按顺序推进进度');
    }
    if (action === '__legacySetOrderStatus') {
      const id = text(event.id, 64);
      const status = text(event.status, 12);
      const OK = ['已接单', '买菜中', '做饭中', '出锅', '做好了'];
      if (OK.indexOf(status) < 0) throw new Error('不支持的状态: ' + status);
      const state = await getStateDoc(FID);
      if (!state || state.date !== todayStr() || !state.chefOpenid) {
        throw new Error('今天还没人下厨，无法更新订单状态');
      }
      if (state.chefOpenid !== OPENID) {
        throw new Error('只有今天下厨的人才能更新订单状态');
      }
      const cur = await getOrderById(id);
      if (!cur) throw new Error('订单不存在');
      if (!orderInFamily(cur, FID)) throw new Error('订单不属于你的家庭');
      if (cur.status === '已取消') throw new Error('已取消的订单不能更新');
      await db.collection(C_ORDERS).doc(id).update({
        data: { status: status, statusUpdatedAt: Date.now() }
      });
      const updated = await getOrderById(id);
      // 通知点单人：取消走「订单取消通知」，其余走「进度更新」模板
      const isCancel = status === '已取消';
      await notify(cur._openid, status, cur.who, dishText(cur.items), {
        title: isCancel ? '订单已取消' : '订单进度：' + status,
        body: isCancel ? '你的订单已取消' : (cur.who + '，你的订单已进入「' + status + '」'),
        type: isCancel ? 'cancel' : 'progress',
        kind: isCancel ? 'cancel' : 'progress',
        status: status,
        reason: isCancel ? '订单已取消' : '',
        note: isCancel ? '' : dishText(cur.items)
      });
      return { ok: true, data: updated };
    }

    // ===== 厨师「确认订单」：把今天所有已下单/已特批的订单批量置为「已接单」=====
    // 确认后所有成员的订单进入统一进度（接单 → 买菜 → 准备做饭 → 出锅），
    // 每个下单人都会收到一次订阅通知（配置了模板才有）。
    if (action === 'confirmAllOrders') {
      // 终态校验要放在 requireChef 之前：出锅后厨师已被清空，先校验厨师只会报「还没人下厨」
      const pre = await getStateDoc(FID);
      if (isFinishedToday(pre, todayStr())) throw new Error('今天的饭已经做好啦，不能再确认订单');
      const state = await requireChef(FID, OPENID);
      const today = todayStr();
      const pos = progressPos(state, today);
      // 已经推进到买菜/做饭时，后下的单直接对齐当前环节，别把全局进度打回去
      const alignStatus = pos.idx >= 0 ? PROGRESS_STEPS[pos.idx] : '已接单';
      const startToday = todayStart();
      // 只把今天的订单读回来，不再每次扫全部历史
      const ords = await safeGet(function () { return todayOrdersQuery(1000); }, { data: [] });
      const pending = ords.data.filter(function (o) {
        return orderInFamily(o, FID) && o.createdAt >= startToday &&
          (o.status === '已下单' || o.status === '已特批');
      });
      // 每单的「改状态 + 发通知」互不依赖，并行跑；一单失败不影响其他单
      const jobs = pending.map(function (o) {
        return db.collection(C_ORDERS).doc(o._id).update({
          data: {
            status: alignStatus, statusUpdatedAt: Date.now(), confirmedAt: Date.now(),
            confirmedFrom: o.status
          }
        }).then(function () {
          // 告诉下单人：厨师已确认你的订单（站内消息 + 配了模板时的微信服务通知）
          return notify(o._openid, '订单已确认', o.who, dishText(o.items), {
            title: '订单已确认',
            body: o.who + '，你点的「' + dishText(o.items) + '」厨师已接单',
            type: 'confirm', kind: 'progress', status: alignStatus,
            note: dishText(o.items)
          });
        });
      });
      const confirmed = await runAll(jobs);
      // 只有第一轮确认才把全局进度落成「已接单」，已有进度时保持不变
      if (confirmed > 0 && pos.idx < 0) {
        await db.collection(C_STATE).doc(FID).update({
          data: { progress: '已接单', progressUpdatedAt: Date.now() }
        });
      }
      return { ok: true, data: { confirmed: confirmed, progress: confirmed > 0 ? alignStatus : (state.progress || '') } };
    }

    // ===== 厨师编辑「今日要做的菜」：删除 / 替换，并同步到点这道菜的所有订单 =====
    if (action === 'editTodayDish') {
      const pre = await getStateDoc(FID);
      if (isFinishedToday(pre, todayStr())) throw new Error('今天的饭已经做好啦，不能再改菜单');
      await requireChef(FID, OPENID);
      const op = event.op === 'replace' ? 'replace' : (event.op === 'qty' ? 'qty' : 'remove');
      const dishId = text(event.dishId, 40);
      // orderId 指定「只改哪一单」：同名菜来自不同人的订单时必须分开改，
      // 不传则保持旧行为（这道菜的所有订单一起改），兼容老版本前端
      const onlyOrderId = text(event.orderId, 64);
      // qty：改份数时是「目标份数」；删除 / 替换时是「这次动其中几份」，不传 = 整行全动
      const wantQty = Math.max(0, Math.min(99, Math.floor(Number(event.qty) || 0)));
      const reason = text(event.reason, 60);
      const nd = event.newDish || {};
      const newName = text(nd.name, 20);
      if (!dishId) throw new Error('没选中要改的菜');
      if (op === 'replace' && !newName) throw new Error('没选替换成哪道菜');
      if (op === 'qty' && !wantQty) throw new Error('份数不对，至少 1 份');

      const todays = await todayActiveOrders(FID);
      const rowHas = function (o) {
        return (o.items || []).some(function (it) { return it.id === dishId; });
      };
      const hitOrders = todays.filter(function (o) {
        if (onlyOrderId && o._id !== onlyOrderId) return false;
        return rowHas(o);
      });
      if (!hitOrders.length) {
        throw new Error(onlyOrderId ? '这道菜在那一单里已经没有了，下拉刷新后再试' : '今天的订单里已经没有这道菜了');
      }
      const oldName = (hitOrders[0].items.find(function (it) { return it.id === dishId; }) || {}).name || '这道菜';
      const line = changeText(op, oldName, reason, newName, wantQty);
      const change = {
        type: op, dishId: dishId, dishName: oldName, toName: newName, qty: wantQty,
        reason: reason, text: line, by: (ME && ME.nick) || '厨师', at: Date.now()
      };
      const newId = text(nd.id, 40) || ('custom_' + Date.now().toString(36));
      if (op === 'replace' && newId === dishId) throw new Error('替换的菜和原来一样，换一道吧');
      const updates = [];
      const notified = {};
      for (let i = 0; i < hitOrders.length; i++) {
        const o = hitOrders[i];
        let items;
        if (op === 'qty') {
          // 直接把这一单里这道菜的份数设成目标值（加份 / 减份都走这里）
          items = (o.items || []).map(function (it) {
            return it.id === dishId ? Object.assign({}, it, { qty: wantQty }) : it;
          });
        } else if (op === 'remove') {
          // 只删其中几份：剩下的继续留在订单里，删到 0 才移除整行
          items = [];
          (o.items || []).forEach(function (it) {
            if (it.id !== dishId) { items.push(it); return; }
            const q = Math.max(1, Number(it.qty) || 1);
            const n = wantQty ? Math.min(wantQty, q) : q;
            const left = q - n;
            if (left > 0) items.push(Object.assign({}, it, { qty: left }));
          });
        } else {
          const replacement = {
            id: newId,
            name: newName,
            price: Number(nd.price) || 0,
            qty: 1,
            emoji: text(nd.emoji, 8),
            image: text(nd.image, 200),
            hidePrice: !!nd.hidePrice,
            priceText: text(nd.priceText, 12),
            note: ''
          };
          // 按 id 合并，避免「原本就点了替换菜」时同一单出现两行
          const merged = [];
          function addItem(it) {
            const exist = merged.filter(function (x) { return x.id === it.id; })[0];
            if (exist) {
              exist.qty = (exist.qty || 1) + (it.qty || 1);
              if (!exist.note && it.note) exist.note = it.note;
            } else {
              merged.push(Object.assign({}, it));
            }
          }
          (o.items || []).forEach(function (it) {
            if (it.id === dishId) {
              const q = Math.max(1, Number(it.qty) || 1);
              const n = wantQty ? Math.min(wantQty, q) : q;
              // 只换其中几份：原菜保留剩下的份数，新菜加 n 份
              if (q - n > 0) addItem(Object.assign({}, it, { qty: q - n }));
              addItem(Object.assign({}, replacement, {
                qty: n,
                // 整行都换掉时才沿用原备注；只换一部分时备注跟剩下的原菜走
                note: n === q ? text(it.note, 50) : ''
              }));
            } else {
              addItem(it);
            }
          });
          items = merged;
        }
        const total = items.reduce(function (n, it) { return n + (Number(it.price) || 0) * (it.qty || 1); }, 0);
        const patch = {
          items: items,
          total: total,
          changes: (o.changes || []).concat([change]),
          updatedAt: Date.now()
        };
        // 一道菜都不剩：这单标记取消，但变更说明仍保留给成员看
        if (!items.length) {
          patch.status = '已取消';
          patch.cancelledAt = Date.now();
        }
        // 先算好每单的补丁，再一次性并行落库 + 通知，避免逐单串行等待
        updates.push({ o: o, patch: patch });
      }
      const jobs = updates.map(function (u) {
        return db.collection(C_ORDERS).doc(u.o._id).update({ data: u.patch }).then(function () {
          if (notified[u.o._openid]) return;
          notified[u.o._openid] = true;
          return notify(u.o._openid, '菜品有调整', u.o.who, oldName, {
            title: '菜品有调整', body: line, type: 'dish',
            kind: 'progress', status: '菜品调整', note: line
          });
        });
      });
      const affected = await runAll(jobs);
      return { ok: true, data: { affected: affected, text: line } };
    }

    // ===== 厨师管理全局进度：严格 接单 → 买菜 → 做饭 → 出锅，不能挑、不能跳 =====
    // op='rollback' 只退回相邻上一环节；出锅后全部锁定（不可回退、不可取消接单）。
    if (action === 'setProgress') {
      const pre = await getStateDoc(FID);
      if (isFinishedToday(pre, todayStr())) throw new Error('今天的饭已经做好啦，进度已锁定');
      const state = await requireChef(FID, OPENID);
      const today = todayStr();
      const pos = progressPos(state, today);
      const rollback = event.op === 'rollback';
      let target;
      if (rollback) {
        if (pos.idx <= 0) throw new Error('已经在第一个环节了');
        target = pos.prev;
      } else {
        const asked = text(event.status, 12);
        if (pos.idx < 0) throw new Error('先点「确认订单」，再按顺序推进');
        if (!pos.next) throw new Error('已经是最后一个环节了');
        if (asked !== pos.next) throw new Error('要按顺序来：下一步是「' + pos.next + '」');
        target = pos.next;
      }
      const todays = await todayActiveOrders(FID);
      if (!todays.length) throw new Error('今天没有进行中的订单');
      const isFinish = target === '出锅';
      const notified = {};
      // 出锅是今天最重的一次操作：所有订单改终态 + 每人一条通知，并行跑完再写全局状态
      const jobs = todays.map(function (o) {
        const patch = {
          status: isFinish ? FINISHED_STATUS : target,
          statusUpdatedAt: Date.now()
        };
        if (isFinish) patch.finishedAt = Date.now();
        return db.collection(C_ORDERS).doc(o._id).update({ data: patch }).then(function () {
          if (notified[o._openid]) return;
          notified[o._openid] = true; // 同一人只发一条，省一次性订阅额度
          return notify(o._openid, isFinish ? '饭做好啦' : target, o.who, dishText(o.items), {
            title: isFinish ? '饭做好啦' : ('订单进度：' + target),
            body: isFinish ? '饭做好啦，快来吃～' : (o.who + '，你的订单已进入「' + target + '」'),
            type: 'progress',
            kind: isFinish ? 'ready' : 'progress',
            status: isFinish ? '已完成' : target,
            note: isFinish ? '饭做好啦，快来吃' : dishText(o.items)
          });
        });
      });
      await runAll(jobs);
      const sp = { progress: target, progressUpdatedAt: Date.now() };
      if (isFinish) {
        // 终态：清空今日厨师（顶部变「今天还没人下厨」），但记下昵称给订单页「今晚辛苦啦」
        sp.finishedDate = today;
        sp.finishedAt = Date.now();
        sp.finishedChefNick = state.chefNick || (ME && ME.nick) || '厨师';
        sp.chefOpenid = '';
        sp.chefNick = '';
        sp.chefRequests = [];
      }
      await db.collection(C_STATE).doc(FID).update({ data: sp });
      return { ok: true, data: { progress: target, finished: isFinish, affected: todays.length } };
    }

    // 取消接单：退回「待确认」，成员可以重新改单，厨师可再确认一次（出锅后禁止）
    if (action === 'cancelAccept') {
      const pre = await getStateDoc(FID);
      if (isFinishedToday(pre, todayStr())) throw new Error('今天的饭已经做好啦，不能取消接单');
      await requireChef(FID, OPENID);
      const todays = await todayActiveOrders(FID);
      const notified = {};
      const jobs = todays.filter(function (o) { return o.status !== '已取消'; }).map(function (o) {
        return db.collection(C_ORDERS).doc(o._id).update({
          data: { status: o.confirmedFrom || '已下单', statusUpdatedAt: Date.now() }
        }).then(function () {
          if (notified[o._openid]) return;
          notified[o._openid] = true;
          return notify(o._openid, '已取消接单', o.who, dishText(o.items), {
            title: '已取消接单', body: '厨师取消了接单，你的订单回到「待确认」', type: 'progress',
            kind: 'progress', status: '待确认', note: dishText(o.items)
          });
        });
      });
      await runAll(jobs);
      await db.collection(C_STATE).doc(FID).update({
        data: { progress: '', progressUpdatedAt: Date.now() }
      });
      return { ok: true, data: { progress: '' } };
    }

    // ===== 轻量实时状态：页面停留时轮询这一个接口，变了才去拉全量 =====
    // 只查今天订单 + 未读消息数，一次云调用代替三四个全量接口，省额度也不卡。
    if (action === 'getLive') {
      const state = await getStateDoc(FID);
      const today = todayStr();
      // 这是 3 秒打一次的轮询：只查「有没有变化」，不把今天的订单全读回来（见 todayOrdersStamp）
      const stamp = await todayOrdersStamp();
      const pos = progressPos(state, today);
      let unread = 0;
      try {
        const c = await db.collection(C_MESSAGES).where({ toOpenid: OPENID, read: false }).count();
        unread = c.total || 0;
      } catch (e) { /* 集合还没建好 */ }
      const chef = (state && state.date === today && state.chefOpenid)
        ? { nick: state.chefNick || '有人', isMe: state.chefOpenid === OPENID }
        : null;
      // 待处理的抢厨申请数：进轮询签名，厨师停在页面上也能马上看到有人申请
      const chefReqCount = (state && state.date === today && Array.isArray(state.chefRequests))
        ? state.chefRequests.filter(function (r) { return r.status === 'pending'; }).length
        : 0;
      return {
        ok: true,
        data: {
          progress: pos.idx >= 0 ? PROGRESS_STEPS[pos.idx] : '',
          progressIdx: pos.idx,
          finished: isFinishedToday(state, today),
          finishedChefNick: isFinishedToday(state, today) ? (state.finishedChefNick || '') : '',
          chef: chef,
          chefReqCount: chefReqCount,
          orderStamp: stamp,
          progressUpdatedAt: state ? (state.progressUpdatedAt || 0) : 0,
          unread: unread
        }
      };
    }

    // ===== 微信订阅消息发送诊断：为什么只有站内消息、微信没收到 =====
    if (action === 'getNotifyLog') {
      const r = await safeGet(function () {
        return db.collection(C_NOTIFY).where({ toOpenid: OPENID })
          .orderBy('at', 'desc').limit(6).get();
      }, { data: [] });
      return {
        ok: true,
        data: {
          list: r.data.map(function (n) {
            return {
              kind: n.kind || '', ok: !!n.ok, errCode: n.errCode || 0,
              errText: n.errText || '', at: n.at || 0
            };
          })
        }
      };
    }

    // ===== 站内消息中心（没配微信模板也能收到通知） =====
    if (action === 'listMessages') {
      const r = await safeGet(function () {
        return db.collection(C_MESSAGES).where({ toOpenid: OPENID })
          .orderBy('createdAt', 'desc').limit(30).get();
      }, { data: [] });
      const list = r.data.map(function (m) {
        return { id: m._id, title: m.title, body: m.body, type: m.type, read: !!m.read, createdAt: m.createdAt };
      });
      return { ok: true, data: { list: list, unread: list.filter(function (m) { return !m.read; }).length } };
    }

    if (action === 'markMessagesRead') {
      const ids = Array.isArray(event.ids) ? event.ids : [];
      // 30 条已读标记并行写，不再一条一条等
      await runAll(ids.slice(0, 30).map(function (id) {
        return db.collection(C_MESSAGES).doc(text(id, 64)).update({ data: { read: true } });
      }));
      if (!ids.length) {
        try {
          await db.collection(C_MESSAGES).where({ toOpenid: OPENID, read: false })
            .update({ data: { read: true } });
        } catch (e) { /* 忽略 */ }
      }
      return { ok: true, data: { ok: true } };
    }

    // ===== 退出家庭 / 解散家庭 =====
    if (action === 'leaveFamily') {
      if (!FID) throw new Error('你还没有加入家庭');
      const successor = text(event.successor, 64);
      const fam = await ensureFamilyDoc(FID);
      const all = await familyMembers(FID);
      const others = all.filter(function (m) { return m._openid !== OPENID; });
      const isOwner = fam.ownerOpenid === OPENID;
      let nextOwner = '';
      let dissolved = false;
      if (isOwner && others.length) {
        const picked = successor && others.some(function (m) { return m._openid === successor; })
          ? successor
          : others[Math.floor(Math.random() * others.length)]._openid; // 没指定就随机选一位
        await db.collection(C_FAMILIES).doc(FID).update({ data: { ownerOpenid: picked, updatedAt: Date.now() } });
        nextOwner = picked;
      } else if (isOwner && !others.length) {
        // 家里只剩自己：离开即解散，不留空壳家庭
        await dissolveFamilyData(FID);
        dissolved = true;
      }
      if (!dissolved) {
        const state = await getStateDoc(FID);
        if (state && state.chefOpenid === OPENID) {
          await db.collection(C_STATE).doc(FID).update({ data: { chefOpenid: '', chefNick: '' } });
        }
        if (ME) {
          try { await db.collection(C_MEMBERS).doc(ME._id).remove(); } catch (e) { /* 忽略 */ }
        }
      }
      return { ok: true, data: Object.assign({ nextOwner: nextOwner, dissolved: dissolved }, await buildState(OPENID)) };
    }

    if (action === 'dissolveFamily') {
      if (!FID) throw new Error('你还没有加入家庭');
      const fam = await ensureFamilyDoc(FID);
      if (fam.ownerOpenid !== OPENID) throw new Error('只有家庭主可以解散家庭');
      await dissolveFamilyData(FID);
      return { ok: true, data: Object.assign({ dissolved: true }, await buildState(OPENID)) };
    }

    // ===== 抢厨（申请接管下厨） =====
    // 非厨师、且今天已有人下厨时，可以申请；厨师本人同意后转让位置
    if (action === 'requestChef') {
      const me = await getMember(OPENID);
      if (!me || !me.nick) throw new Error('先在「家人」页填一下你的称呼');
      const cur = await getStateDoc(FID);
      if (!cur || cur.date !== todayStr() || !cur.chefOpenid) throw new Error('今天还没人下厨，没法抢');
      if (cur.chefOpenid === OPENID) throw new Error('你已经是今天的下厨人了');
      const reqs = cur.chefRequests || [];
      if (reqs.some(function (r) { return r.openid === OPENID && r.status === 'pending'; })) {
        throw new Error('你已经申请过了，等 TA 同意');
      }
      reqs.push({ openid: OPENID, nick: me.nick, status: 'pending', createdAt: Date.now() });
      await db.collection(C_STATE).doc(cur._id).update({ data: { chefRequests: reqs } });
      return { ok: true, data: await buildState(OPENID) };
    }

    // 厨师同意让出：把下厨位置转给申请人，并清空所有抢厨申请
    if (action === 'approveChefRequest') {
      const openid = text(event.openid, 64);
      if (!openid) throw new Error('不知道同意谁');
      const cur = await getStateDoc(FID);
      if (!cur || cur.date !== todayStr() || !cur.chefOpenid) throw new Error('今天还没人下厨');
      if (cur.chefOpenid !== OPENID) throw new Error('只有今天下厨的人才能同意让出');
      const req = (cur.chefRequests || []).find(function (r) { return r.openid === openid && r.status === 'pending'; });
      if (!req) throw new Error('这条申请不存在或已处理');
      await db.collection(C_STATE).doc(cur._id).update({
        data: {
          chefOpenid: openid,
          chefNick: req.nick,
          chefRequests: [],
          updatedAt: Date.now()
        }
      });
      return { ok: true, data: await buildState(OPENID) };
    }

    // 厨师拒绝抢厨申请
    if (action === 'rejectChefRequest') {
      const openid = text(event.openid, 64);
      const cur = await getStateDoc(FID);
      if (!cur || cur.date !== todayStr() || !cur.chefOpenid) throw new Error('今天还没人下厨');
      if (cur.chefOpenid !== OPENID) throw new Error('只有今天下厨的人才能处理申请');
      const reqs = (cur.chefRequests || []).filter(function (r) { return !(r.openid === openid && r.status === 'pending'); });
      await db.collection(C_STATE).doc(cur._id).update({ data: { chefRequests: reqs } });
      return { ok: true, data: await buildState(OPENID) };
    }

    // ===== 下单前查「谁也点了同款」 =====
    if (action === 'checkDuplicate') {
      const items = normalizeItems(event.items);
      if (!items.length) return { ok: true, data: { suggest: [] } };
      const startToday = todayStart();
      const ords = await safeGet(function () {
        return todayOrdersQuery(1000);
      }, { data: [] });
      // 统计本家庭今天、未取消、且不是本人下的单里，每道菜都被谁点过
      const dishWho = {};
      ords.data.forEach(function (o) {
        if (!orderInFamily(o, FID)) return;
        if (o.createdAt < startToday) return;
        if (o.status === '已取消' || o.status === '已拒绝' || o.status === FINISHED_STATUS) return;
        if (o._openid === OPENID) return; // 不看自己已下的单
        (o.items || []).forEach(function (it) {
          if (!dishWho[it.id]) dishWho[it.id] = {};
          dishWho[it.id][o.who || '家人'] = true;
        });
      });
      const suggest = items.map(function (it) {
        const whos = dishWho[it.id] ? Object.keys(dishWho[it.id]) : [];
        return { dishId: it.id, dishName: it.name, who: whos };
      }).filter(function (s) { return s.who.length > 0; });
      return { ok: true, data: { suggest: suggest } };
    }

    // ===== 厨房视角：今日要做的菜 + 全家备注（按成员） =====
    if (action === 'getKitchen') {
      const state = await getStateDoc(FID);
      const today = todayStr();
      const startToday = todayStart();
      const ords = await safeGet(function () {
        return todayOrdersQuery(1000);
      }, { data: [] });

      // 只统计本家庭今天的、进行中的订单（含访客「已特批」；待特批/已拒绝/已取消不计入）
      const ACTIVE = ['已下单', '已接单', '买菜中', '做饭中', '出锅', '做好了', '已特批'];
      const todays = ords.data.filter(function (o) {
        return orderInFamily(o, FID) && o.createdAt >= startToday && ACTIVE.indexOf(o.status) >= 0;
      });

      // 成员 昵称→头像 映射（用于「谁想吃」的小头像）
      const memRes = await safeGet(function () {
        return db.collection(C_MEMBERS).limit(1000).get();
      }, { data: [] });
      const nickAvatar = {};
      memRes.data.forEach(function (m) {
        if (m.nick && m.avatarUrl) nickAvatar[m.nick] = m.avatarUrl;
      });

      const dishMap = {};   // dishId -> { dishId, name, emoji, totalQty, parts:[{orderId,who,qty,note}], comments:[{who,note}] }
      const memberMap = {}; // who -> { who, orderNote, dishNotes:{dish:note} }
      todays.forEach(function (o) {
        const who = o.who || '家人';
        if (!memberMap[who]) {
          memberMap[who] = { who: who, orderNote: o.note || '', dishNotes: {} };
        } else if (o.note && !memberMap[who].orderNote) {
          memberMap[who].orderNote = o.note;
        }
        (o.items || []).forEach(function (it) {
          if (!dishMap[it.id]) {
            dishMap[it.id] = { dishId: it.id, name: it.name, emoji: it.emoji || '🍽', image: it.image || '', totalQty: 0, parts: [], comments: [] };
          }
          dishMap[it.id].totalQty += (it.qty || 1);
          // parts = 这道菜在今日各订单里的每一份，是「编辑今日要做的菜」的最小改动单元：
          // 同名的菜来自不同人的订单时，必须能分别替换，否则改一份会把另一份一起改掉
          dishMap[it.id].parts.push({
            orderId: o._id,
            who: who,
            qty: it.qty || 1,
            note: it.note || '',
            avatarUrl: nickAvatar[who] || ''
          });
          dishMap[it.id].image = dishMap[it.id].image || it.image || '';
          if (it.note) {
            dishMap[it.id].comments.push({ who: who, note: it.note, avatarUrl: nickAvatar[who] || '' });
            const prev = memberMap[who].dishNotes[it.name];
            memberMap[who].dishNotes[it.name] = prev ? (prev + '；' + it.note) : it.note;
          }
        });
      });

      // 整体进度阶段：取今天订单里最靠后的状态（确认订单后：已接单→买菜中→做饭中→出锅）
      const STAGE_ORDER = ['已下单', '已特批', '已接单', '买菜中', '做饭中', '出锅', '做好了'];
      let stageIdx = -1;
      todays.forEach(function (o) {
        const i = STAGE_ORDER.indexOf(o.status);
        if (i > stageIdx) stageIdx = i;
      });
      const stage = stageIdx >= 0 ? STAGE_ORDER[stageIdx] : '';
      const stageText = { '已下单': '', '已特批': '', '已接单': '已确认订单', '买菜中': '买菜中', '做饭中': '准备做饭中', '出锅': '已出锅', '做好了': '已出锅' }[stage] || '';

      const dishes = Object.keys(dishMap).map(function (k) { return dishMap[k]; })
        .sort(function (a, b) { return b.totalQty - a.totalQty; });
      // 菜品图一律以「最新菜单」为准：订单存的是下单时的快照，后来补的图也要能显示
      const menuDoc = await getMenuDoc(FID);
      const menuPic = {};
      ((menuDoc && menuDoc.menu) || []).forEach(function (d) {
        if (d && d.image) menuPic[d.id] = { image: d.image, emoji: d.emoji || '' };
      });
      dishes.forEach(function (d) {
        const pic = menuPic[d.dishId];
        if (pic) { d.image = pic.image; if (pic.emoji) d.emoji = pic.emoji; }
      });
      const members = Object.keys(memberMap).map(function (k) {
        const m = memberMap[k];
        return {
          who: m.who,
          orderNote: m.orderNote,
          dishNotes: Object.keys(m.dishNotes).map(function (dn) { return { dish: dn, note: m.dishNotes[dn] }; })
        };
      });

      const chef = (state && state.date === today && state.chefOpenid)
        ? { nick: state.chefNick || '有人', isMe: state.chefOpenid === OPENID }
        : null;
      const progress = (state && state.date === today && PROGRESS_STEPS.indexOf(state.progress) >= 0)
        ? state.progress : '';
      const waitConfirm = todays.filter(function (o) {
        return o.status === '已下单' || o.status === '已特批';
      }).length;

      const finished = isFinishedToday(state, today);
      return {
        ok: true,
        data: {
          chef: chef, dishes: dishes, members: members, count: todays.length,
          stage: stage, stageText: stageText,
          progress: progress, progressIdx: PROGRESS_STEPS.indexOf(progress),
          waitConfirm: waitConfirm, canManage: !!(chef && chef.isMe && !finished),
          // 出锅后：今日菜品不再显示，页面改显示「已完成今日菜品」的完成卡片
          finished: finished,
          finishedChefNick: finished ? (state.finishedChefNick || '') : ''
        }
      };
    }

    // ===== 访客「申请特批」 =====
    // 访客不能直接下单，订单请求广播给全家（访客看不到家人列表，也无需挑选接收人）。
    // 任意家庭成员/朋友都可以在「设置」里接受（变「已特批」，进备餐）或拒绝。
    if (action === 'submitGuestOrder') {
      if (!FID) throw new Error('先用邀请码加入一个家庭');
      if (!ME || ME.roleType !== 'guest') throw new Error('只有访客才能走「申请特批」');
      const order = event.order || {};
      const items = normalizeItems(order.items);
      if (!items.length) throw new Error('还没点菜呢');
      // 防重复：还有一条「待特批」没被处理时不能再次提交
      const pending = await safeGet(function () {
        return db.collection(C_ORDERS).where({ _openid: OPENID, status: '待特批' }).limit(1).get();
      }, { data: [] });
      if (pending.data.length) throw new Error('你有一条待特批订单，等家人处理后才能再提交');
      const doc = {
        _openid: OPENID,
        familyId: FID,
        byNick: text(order.who, 12) || '访客',
        items: items,
        note: text(order.note, 50),
        total: Number(order.total) || 0,
        status: '待特批',
        createdAt: Date.now()
      };
      const add = await db.collection(C_ORDERS).add({ data: doc });
      const saved = Object.assign({ id: add._id }, doc);
      return { ok: true, data: saved };
    }

    // 访客查自己是否还有一条「待特批」的订单（未同意则不能再提交）
    if (action === 'getMyGuestOrder') {
      const r = await safeGet(function () {
        return db.collection(C_ORDERS).where({ _openid: OPENID, status: '待特批' }).orderBy('createdAt', 'desc').limit(1).get();
      }, { data: [] });
      const o = r.data[0];
      return { ok: true, data: o ? Object.assign({}, o, { id: o._id }) : null };
    }

    // 家人查「待处理的特批请求」：广播模式，同家庭所有家人都能看到（排除自己发起的）
    if (action === 'listGuestApprovals') {
      if (ME && ME.roleType === 'guest') return { ok: true, data: [] }; // 访客看不到特批处理区
      const r = await safeGet(function () {
        return db.collection(C_ORDERS).where({ status: '待特批' }).orderBy('createdAt', 'desc').limit(20).get();
      }, { data: [] });
      return {
        ok: true,
        data: r.data
          .filter(function (o) { return orderInFamily(o, FID) && o._openid !== OPENID; })
          .map(function (o) { return Object.assign({}, o, { id: o._id }); })
      };
    }

    // 家人接受特批：把订单纳入备餐（状态改为「已特批」，等同已下单）
    if (action === 'approveGuestOrder') {
      const me = ME;
      if (!me || !me.nick) throw new Error('先在「设置」里设置身份');
      if (me.roleType === 'guest') throw new Error('访客不能处理特批');
      const id = text(event.id, 64);
      const cur = await getOrderById(id);
      if (!cur) throw new Error('订单不存在');
      if (!orderInFamily(cur, FID)) throw new Error('订单不属于你的家庭');
      if (cur._openid === OPENID) throw new Error('这是你自己发起的特批');
      if (cur.status !== '待特批') throw new Error('这条特批已经被处理过了');
      await db.collection(C_ORDERS).doc(id).update({
        data: { status: '已特批', approvedAt: Date.now(), approvedBy: me.nick }
      });
      const updated = await getOrderById(id);
      // 通知发起的访客：你的特批被接受了
      await notify(cur._openid, '特批通过', cur.byNick, dishText(cur.items), {
        title: '特批通过', body: '你的点单已通过，厨师会一起做',
        type: 'confirm', kind: 'success', status: '已特批', note: '点单已通过特批'
      });
      return { ok: true, data: updated };
    }

    // 家人拒绝特批
    if (action === 'rejectGuestOrder') {
      const me = ME;
      if (!me || !me.nick) throw new Error('先在「设置」里设置身份');
      if (me.roleType === 'guest') throw new Error('访客不能处理特批');
      const id = text(event.id, 64);
      const cur = await getOrderById(id);
      if (!cur) throw new Error('订单不存在');
      if (!orderInFamily(cur, FID)) throw new Error('订单不属于你的家庭');
      if (cur._openid === OPENID) throw new Error('这是你自己发起的特批');
      if (cur.status !== '待特批') throw new Error('这条特批已经被处理过了');
      await db.collection(C_ORDERS).doc(id).update({
        data: { status: '已拒绝', rejectedAt: Date.now(), rejectedBy: me.nick }
      });
      return { ok: true, data: await getOrderById(id) };
    }

    // ===== 抓取外部菜谱（粘贴链接导入）：提取菜名/头图/简介，头图转存云存储 =====
    // 各菜谱网站结构不一且部分有反爬，这里抓通用 og 元数据；抓不到时前端引导手动补。
    if (action === 'fetchRecipe') {
      const url = text(event.url, 500);
      if (url.indexOf('http') !== 0) throw new Error('请粘贴 http(s) 开头的菜谱链接');
      const buf = await httpGetBuf(url);
      const meta = extractRecipeMeta(buf, url);
      // 主流菜谱网站（下厨房/豆果/美食天下…）有反爬验证，抓回来的是验证页 → 判定失败
      const BLOCK = ['just a moment', '滑动验证', '滑动解锁', '访问验证', '安全验证', '人机验证', '滑动拼图'];
      if (!meta.title || BLOCK.some(function (w) { return meta.title.toLowerCase().indexOf(w) >= 0; })) {
        throw new Error('这个网站有反爬验证，抓不到内容。可以先「手动填」菜名，把菜谱链接贴进「菜谱链接」一栏，点餐页仍可复制链接去看。');
      }
      let image = meta.image;
      if (meta.image) {
        try {
          const imgBuf = await httpGetBuf(meta.image);
          if (imgBuf.length > 0 && imgBuf.length < 360 * 1024) { // 头图只在详情里看，360KB 足够
            const extM = meta.image.match(/\.(jpg|jpeg|png|webp)/i);
            const ext = extM ? extM[1].toLowerCase() : 'jpg';
            const up = await cloud.uploadFile({
              cloudPath: 'recipes/' + Date.now() + '-' + Math.random().toString(36).slice(2, 8) + '.' + ext,
              fileContent: imgBuf
            });
            image = up.fileID;
          }
        } catch (e) { /* 图片抓取失败就用原链接 */ }
      }
      return { ok: true, data: { name: meta.title.slice(0, 20), image: image, intro: (meta.intro || '').slice(0, 200), url: url } };
    }

    // ===== 菜谱数据库（Supabase 自建库）：列表/搜索 + 按 id 看做法 =====
    // 只读；key 只在云函数环境变量里，前端拿不到。
    if (action === 'listRecipeDb') {
      const r = await recipeSupabase.list({
        keyword: text(event.keyword, 20),
        cuisine: text(event.cuisine, 20),
        book: text(event.book, 60),
        category: text(event.category, 20),
        limit: Number(event.limit) || 30,
        offset: Number(event.offset) || 0
      });
      return { ok: true, data: r };
    }
    if (action === 'getRecipeDbFacets') {
      const f = await recipeSupabase.facets({ timeoutMs: 6000 });
      return { ok: true, data: f };
    }
    if (action === 'getRecipeDb') {
      const id = text(event.id, 60);
      if (!id) throw new Error('没选要看的菜');
      const d = await recipeSupabase.get(id, { timeoutMs: 6000 });
      if (!d || !d.text) throw new Error('这道菜暂时没有做法内容');
      return {
        ok: true,
        data: {
          id: d.id, name: d.name, book: d.book, cuisine: d.cuisine || '',
          category: d.category || '', intro: d.intro || '', page: d.page, text: d.text
        }
      };
    }

    // ===== 自动完善菜品：一次拿多张候选图 + 简介 + 菜谱内容（填个名字一键补全） =====
    if (action === 'enrichDish') {
      const name = text(event.name, 20);
      if (!name) throw new Error('先填菜名');
      const data = await enrichDishData(name, {
        page: Number(event.page) || 0,
        exclude: Array.isArray(event.exclude) ? event.exclude.slice(0, 60) : [],
        withRecipe: event.withRecipe !== false,
        withImage: event.withImage !== false,
        withIntro: event.withIntro !== false
      });
      if (!data.image && !data.intro && !data.recipeIntro) {
        if (event.withImage === false) {
          throw new Error('没生成出「' + name + '」的做法（这道菜可能太生僻），可以在「编辑」里手动填');
        }
        throw new Error('没搜到合适的图和做法，稍后再试或手动传图');
      }
      return { ok: true, data: data };
    }

    // 「换一张 / 换一批」：只找图，不重复抓简介和做法，速度更快。
    // exclude 里带上前面看过的原图地址，page 递增后必定换一批完全不同的图。
    if (action === 'swapDishImage') {
      const name = text(event.name, 20);
      if (!name) throw new Error('先填菜名');
      const r = await fetchCandidateImages(
        name,
        Number(event.page) || 0,
        Array.isArray(event.exclude) ? event.exclude.slice(0, 60) : []
      );
      if (!r.images.length) throw new Error('没搜到更多图片，可以试试手动传图');
      return { ok: true, data: r };
    }

    // 后台渐进补全：一次最多 2 道「缺图或缺菜谱」的菜，结果写回菜单数据。
    // 只写模板级的高质量菜谱，不用搜索摘要兜底，避免悄悄塞进不靠谱的内容。
    // 绝不覆盖用户已经写过的 recipeIntro / 已经挑好的图。
    if (action === 'backfillMenuImages') {
      const me = await getMember(OPENID);
      // 补全会联网搜图/抓菜谱并上传云存储，访客不能触发
      if (me && me.roleType === 'guest') throw new Error('访客不能补全菜单');
      const doc = await getMenuDoc(FID);
      const menu = (doc && doc.menu) || [];
      const need = menu.filter(function (d) {
        return d && (!d.image || !(d.recipeIntro || '').trim());
      });
      if (!need.length) return { ok: true, data: { filled: 0, recipes: 0, remaining: 0 } };
      // 服务端节流：5 分钟内只跑一次，避免被反复直调刷爆云函数/外部请求（前端节流可绕过）
      const BACKFILL_GAP_MS = 5 * 60 * 1000;
      if (doc && doc.backfillAt && (Date.now() - doc.backfillAt) < BACKFILL_GAP_MS) {
        return { ok: true, data: { filled: 0, recipes: 0, remaining: 0, throttled: true } };
      }
      try {
        if (doc) await db.collection(C_MENU).doc(doc._id).update({ data: { backfillAt: Date.now() } });
      } catch (e) { /* 写节流戳失败不阻塞补全 */ }
      const batch = need.slice(0, 2);
      let filled = 0;
      let recipes = 0;
      await Promise.all(batch.map(function (d) {
        const jobs = [];
        if (!d.image) {
          jobs.push(fetchCandidateImages(d.name, 0, [], { max: 6 })
            .then(function (r) { if (r.images[0]) { d.image = r.images[0]; filled++; } })
            .catch(function () {}));
        }
        if (!(d.recipeIntro || '').trim()) {
          jobs.push(withTimeout(buildRecipeIntro(d.name, false), 2500, { text: '' })
            .then(function (r) { if (r && r.text) { d.recipeIntro = r.text; recipes++; } })
            .catch(function () {}));
        }
        return Promise.all(jobs);
      }));
      if (filled || recipes) {
        try {
          await db.collection(C_MENU).doc('menu_' + FID).update({
            data: { menu: menu, updatedAt: Date.now() }
          });
        } catch (e) { /* 并发写失败，下次重试 */ }
      }
      return { ok: true, data: { filled: filled, recipes: recipes, remaining: need.length - batch.length } };
    }

    throw new Error('未知操作: ' + action);
  } catch (e) {
    return { ok: false, msg: e.message || '服务开小差了' };
  }
};
