// server/index.js
// 家庭点餐小程序 · 自托管后端（多租户版）
// 运行：cd server && npm install && npm start  →  http://localhost:3000
// 前端把 utils/cloud.js 的 USE_HTTP 改为 true，API_BASE 改为你的地址即可对接。
//
// 多租户模型：
//   - 每个家庭一条记录（data.families）：名字 + 6 位邀请码 + 今天的厨师/戳一戳/抢厨申请
//   - 成员（data.family.members）带 familyId；老数据没有 familyId → 视为 'home' 老家庭
//   - 订单带 familyId，按家庭过滤；菜单按家庭存储（data.menus[fid]，老菜单归 home）

const express = require('express');
const fs = require('fs');
const path = require('path');

const app = express();
app.use(express.json({ limit: '10mb' }));
// 菜谱内容不在这里：作为菜品数据的 recipeIntro 字段存在 data.json 里，由用户在小程序里编辑。
// recipe-library.js 只在「自动补全菜谱」时生成文本，结果会落库，运行时不读它。
const recipeLib = require('./recipe-library.js');
const recipeSupabase = require('./recipe-supabase.js');
// 图片找源与相关性判定（与云函数同一份逻辑，改一处要 cp 另一处）
const dishImg = require('./dish-image.js');

const DATA_FILE = path.join(__dirname, 'data.json');
const UPLOAD_DIR = path.join(__dirname, 'uploads');

const LEGACY_FID = 'home';

function clean(v, max) {
  return String(v == null ? '' : v).trim().slice(0, max);
}

function todayStr() {
  return new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
}

// 头像上传（自托管版）：前端把图片转 base64 POST 过来，存到 server/uploads/
// 不引入 multer 等新依赖，限制 2MB。返回可直接 <image> 显示的相对地址。
app.post('/api/upload', function (req, res) {
  const body = req.body || {};
  const b64 = clean(body.data, 3 * 1024 * 1024); // ~2MB 图片的 base64
  const ext = ['jpg', 'png', 'jpeg', 'webp'].indexOf(body.ext) >= 0 ? body.ext : 'jpg';
  if (!b64) return res.status(400).json({ error: '没有图片数据' });
  try {
    if (!fs.existsSync(UPLOAD_DIR)) fs.mkdirSync(UPLOAD_DIR);
    const name = Date.now() + '-' + Math.random().toString(36).slice(2, 8) + '.' + ext;
    fs.writeFileSync(path.join(UPLOAD_DIR, name), Buffer.from(b64, 'base64'));
    res.json({ url: '/uploads/' + name });
  } catch (e) {
    res.status(500).json({ error: '保存图片失败' });
  }
});

// 静态托管上传的图片
app.use('/uploads', express.static(UPLOAD_DIR));

// —— 写串行化（#4 修复：避免多设备并发读写 data.json 的丢失更新）——
// Node 单线程下，一次请求里「同步的读-改-写」本身不会被打断；但后台异步补全(菜单图)、
// 家庭状态清理这些写操作发生在响应之后，会和别的写请求交错覆盖数据。
// 用一把全局写锁把所有「非 GET」请求的处理串行化，确保不会互相覆盖。GET 读请求不进锁。
let _writeChain = Promise.resolve();
function withWriteLock(task) {
  const run = _writeChain.then(task);
  _writeChain = run.then(function () { return null; }, function () { return null; });
  return run;
}
app.use(function (req, res, next) {
  if (req.method === 'GET') return next();
  // 把非 GET 请求的处理串行化：task 里调用 next() 会同步执行对应路由的「读-改-写」
  withWriteLock(function () {
    try { next(); }
    catch (e) {
      if (!res.headersSent) res.status(400).json({ error: (e && e.message) || '请求失败' });
    }
  }).catch(function (e) {
    if (!res.headersSent) res.status(500).json({ error: (e && e.message) || '服务器错误' });
  });
});

function readData() {
  try {
    return JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
  } catch (e) {
    return { cart: [], orders: [], family: { members: [], chef: null, pokes: [] }, families: [], menus: {}, messages: [] };
  }
}

function writeData(data) {
  fs.writeFileSync(DATA_FILE, JSON.stringify(data, null, 2));
}

// 与小程序本地模拟菜单保持一致
const DEFAULT_MENU = [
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
const DEFAULT_CATS = ['家常菜', '汤', '主食', '凉菜'];

// ===== 多租户基础 =====

function genInviteCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let s = '';
  for (let i = 0; i < 6; i++) s += chars[Math.floor(Math.random() * chars.length)];
  return s;
}

function uniqueInviteCode(data) {
  const list = data.families || [];
  let code = genInviteCode();
  for (let i = 0; i < 10; i++) {
    if (!list.some(function (f) { return f.inviteCode === code; })) break;
    code = genInviteCode();
  }
  return code;
}

function memberFid(m) { return m.familyId || LEGACY_FID; }
function orderInFamily(o, fid) { return (o.familyId || LEGACY_FID) === fid; }

// 老家庭（home）的下厨/戳一戳状态继续放 data.family；新家庭放 data.families 记录里
function bucketOf(data, fid) {
  if (fid === LEGACY_FID) return ensureFamily(data);
  if (!Array.isArray(data.families)) data.families = [];
  let rec = data.families.find(function (f) { return f.id === fid; });
  if (!rec) {
    rec = { id: fid, name: '我的家', inviteCode: uniqueInviteCode(data), ownerUid: '', createdAt: Date.now(), chef: null, pokes: [], chefRequests: [] };
    data.families.push(rec);
  }
  if (!Array.isArray(rec.pokes)) rec.pokes = [];
  if (!Array.isArray(rec.chefRequests)) rec.chefRequests = [];
  return rec;
}

// 家庭的展示信息（名字 + 邀请码）。home 家庭的信息放 data.family 上，惰性补齐。
function familyInfo(data, fid) {
  if (fid === LEGACY_FID) {
    const f = ensureFamily(data);
    if (!f.name) f.name = '我的家';
    if (!f.inviteCode) f.inviteCode = uniqueInviteCode(data);
    return { id: fid, name: f.name, inviteCode: f.inviteCode };
  }
  const rec = bucketOf(data, fid);
  return { id: fid, name: rec.name || '我的家', inviteCode: rec.inviteCode || '' };
}

function fam_member(data, uid) {
  const fam = ensureFamily(data);
  return fam.members.find(function (m) { return m.uid === uid; }) || null;
}

// 由 uid 解析出所在家庭 id；不在任何家庭返回 ''
function fidOfUid(data, uid) {
  const me = fam_member(data, uid);
  return me ? memberFid(me) : '';
}

function ensureFamily(data) {
  if (!data.family || typeof data.family !== 'object') {
    data.family = { members: [], chef: null, pokes: [], chefRequests: [] };
  }
  if (!Array.isArray(data.family.members)) data.family.members = [];
  if (!Array.isArray(data.family.pokes)) data.family.pokes = [];
  if (!Array.isArray(data.family.chefRequests)) data.family.chefRequests = [];
  return data.family;
}

// 朋友角色只在当天有效：剔除过期的朋友
function purgeExpiredFriends(data) {
  const fam = ensureFamily(data);
  const today = todayStr();
  const before = fam.members.length;
  fam.members = fam.members.filter(function (m) {
    return !(m.roleType === 'friend' && m.friendDate !== today);
  });
  return fam.members.length !== before;
}

// ===== 家庭：创建 / 加入 / 状态 =====

function familyState(data, uid) {
  const me = fam_member(data, uid);
  const fid = me ? memberFid(me) : '';
  const today = todayStr();

  if (!fid) {
    return {
      today: today, me: null, hasProfile: false, isGuest: false,
      members: [], family: null, chef: null, chefRequests: [],
      canRequestChef: false, meRequested: false, pokes: [],
      todayFinished: false, finishedChefNick: '', progress: '', progressIdx: -1
    };
  }

  const bucket = bucketOf(data, fid);
  const allMembers = ensureFamily(data).members
    .filter(function (m) { return memberFid(m) === fid && (m.nick || m.role || m.roleType); })
    .map(function (m) {
      return {
        openid: m.uid,
        nick: m.nick || '未命名',
        role: m.role || '',
        roleType: m.roleType || '',
        avatarUrl: m.avatarUrl || '',
        isMe: m.uid === uid
      };
    });

  const isGuest = !!(me && me.roleType === 'guest');
  // 访客不展示家人列表（隐私）
  const members = isGuest ? [] : allMembers;
  const ownerUid = ownerUidOf(data, fid);
  const isOwner = !isGuest && ownerUid === uid;
  members.forEach(function (m) { m.isOwner = m.openid === ownerUid; });

  const chef = bucket.chef && bucket.chef.date === today && bucket.chef.uid
    ? { openid: bucket.chef.uid, nick: bucket.chef.nick || '有人', isMe: bucket.chef.uid === uid }
    : null;

  const pendingReqs = (bucket.chefRequests || []).filter(function (r) { return r.status === 'pending'; });
  const chefExists = !!(bucket.chef && bucket.chef.date === today && bucket.chef.uid);

  const pokes = bucket.pokes
    .filter(function (p) { return p.toUid === uid && !p.read; })
    .slice(-10)
    .reverse()
    .map(function (p) {
      return { id: p.id, fromNick: p.fromNick || '家人', text: p.text || '戳了戳你', createdAt: p.createdAt };
    });

  const info = familyInfo(data, fid);
  const finished = isFinishedToday(bucket, today);
  const pos = progressPos(bucket, today);
  return {
    today: today,
    me: me ? { nick: me.nick || '', role: me.role || '', roleType: me.roleType || '', avatarUrl: me.avatarUrl || '' } : null,
    hasProfile: !!(me && (me.nick || me.roleType)),
    isGuest: isGuest,
    members: members,
    // 今日终态（订单页「今晚菜品」右侧的辛苦啦、备餐完成卡片）
    todayFinished: finished,
    finishedChefNick: finished ? (bucket.finishedChefNick || '') : '',
    progress: pos.idx >= 0 ? PROGRESS_STEPS[pos.idx] : '',
    progressIdx: pos.idx,
    family: {
      id: fid, name: info.name, inviteCode: isGuest ? '' : info.inviteCode,
      ownerOpenid: isGuest ? '' : ownerUid, isOwner: isOwner
    },
    chef: chef,
    chefRequests: chefExists
      ? pendingReqs.map(function (r) { return { uid: r.uid, openid: r.uid, nick: r.nick, createdAt: r.createdAt }; })
      : [],
    canRequestChef: chefExists && bucket.chef.uid !== uid,
    meRequested: pendingReqs.some(function (r) { return r.uid === uid; }),
    pokes: pokes
  };
}

// 统一的「写入成员」逻辑（创建/加入/更新共用）
function upsertMember(data, uid, nick, role, roleType, familyId, avatarUrl) {
  const fam = ensureFamily(data);
  const friendDate = roleType === 'friend' ? todayStr() : '';
  const cur = fam.members.find(function (m) { return m.uid === uid; });
  if (cur) {
    cur.nick = nick;
    cur.role = role;
    cur.roleType = roleType;
    cur.friendDate = friendDate;
    if (familyId) cur.familyId = familyId;
    if (avatarUrl !== undefined && avatarUrl !== null) cur.avatarUrl = clean(avatarUrl, 300);
    cur.updatedAt = Date.now();
  } else {
    fam.members.push({
      uid: uid, nick: nick, role: role, roleType: roleType, friendDate: friendDate,
      familyId: familyId || LEGACY_FID,
      avatarUrl: clean(avatarUrl || '', 300),
      createdAt: Date.now()
    });
  }
}

function validRoleType(rt) {
  return rt === 'family' || rt === 'friend' || rt === 'guest';
}

// ===== 新功能共用 =====
// 必须一环扣一环：已接单 → 买菜中 → 做饭中 → 出锅，不能挑节点、不能跳级。
const PROGRESS_STEPS = ['已接单', '买菜中', '做饭中', '出锅'];
// 出锅 = 今日终态：订单落「已完成」，不再计入备餐「今日要做的菜」，进度锁定。
const FINISHED_STATUS = '已完成';
const ACTIVE_STATUS = ['已下单', '已接单', '买菜中', '做饭中', '出锅', '做好了', '已特批'];

function isFinishedToday(bucket, today) {
  return !!(bucket && bucket.finishedDate && bucket.finishedDate === today);
}
function progressPos(bucket, today) {
  // progressDate 标记这份进度属于哪一天；出锅后厨师会被清空，不能靠 chef.date 判断
  const p = (bucket && bucket.progressDate === today) ? (bucket.progress || '') : '';
  const idx = PROGRESS_STEPS.indexOf(p);
  return {
    idx: idx,
    next: idx >= 0 && idx < PROGRESS_STEPS.length - 1 ? PROGRESS_STEPS[idx + 1] : '',
    prev: idx > 0 ? PROGRESS_STEPS[idx - 1] : ''
  };
}

// 家庭主：老家庭没记 ownerUid 时，惰性指定最早加入的成员（并落库一次）
function ownerUidOf(data, fid) {
  const fam = ensureFamily(data);
  const members = fam.members.filter(function (m) { return memberFid(m) === fid; })
    .sort(function (a, b) { return (a.createdAt || 0) - (b.createdAt || 0); });
  const rec = fid === LEGACY_FID ? fam : (data.families || []).filter(function (f) { return f.id === fid; })[0];
  if (rec && rec.ownerUid) return rec.ownerUid;
  const owner = members.length ? members[0].uid : '';
  if (rec && owner) rec.ownerUid = owner;
  return owner;
}

function familyMembers(data, fid) {
  return ensureFamily(data).members.filter(function (m) { return memberFid(m) === fid; });
}

function todayActiveOrders(data, fid) {
  const startToday = Date.parse(todayStr() + 'T00:00:00+08:00');
  return (data.orders || []).filter(function (o) {
    return orderInFamily(o, fid) && o.createdAt >= startToday && ACTIVE_STATUS.indexOf(o.status) >= 0;
  });
}

function requireChef(data, uid) {
  const me = fam_member(data, uid);
  if (!me) throw new Error('先设置身份');
  const fid = memberFid(me);
  const bucket = bucketOf(data, fid);
  // 出锅后厨师已清空：先给准确的「今日已完成」提示，别报成「还没人下厨」
  if (isFinishedToday(bucket, todayStr())) throw new Error('今天的饭已经做好啦，进度已锁定');
  if (!bucket.chef || bucket.chef.date !== todayStr() || !bucket.chef.uid) {
    throw new Error('今天还没人下厨，暂时不能操作');
  }
  if (bucket.chef.uid !== uid) throw new Error('只有今天下厨的人才能操作');
  return { me: me, fid: fid, bucket: bucket };
}

// 站内消息（自托管没有微信模板，消息中心一样能及时收到）
function addMessage(data, toUid, title, body, type) {
  if (!toUid) return;
  if (!Array.isArray(data.messages)) data.messages = [];
  data.messages.unshift({
    id: 'M' + Date.now() + Math.random().toString(36).slice(2, 6),
    toUid: toUid, title: clean(title, 30), body: clean(body, 100),
    type: clean(type, 20) || 'info', read: false, createdAt: Date.now()
  });
  if (data.messages.length > 300) data.messages.length = 300;
}

function dishText(items) {
  return (items || []).map(function (it) { return it.name + 'x' + (it.qty || 1); }).join('、');
}

function changeText(op, name, reason, newName, qty) {
  // 改份数：直接说改成几份
  if (op === 'qty') return name + ' 改成 ' + (qty || 1) + ' 份';
  const r = reason ? ('因「' + reason + '」') : '';
  // 带上这次动了几份，避免「只删 1 份」被成员看成整道菜都没了
  const q = qty > 0 ? ('（' + qty + ' 份）') : ' ';
  if (op === 'replace') return name + q + '菜品' + r + (reason ? '被替换成 ' : '已被替换成 ') + newName;
  return name + q + '菜品' + r + (reason ? '被删除' : '已被删除');
}

// 创建家庭
app.post('/api/family/create', function (req, res) {
  const body = req.body || {};
  const uid = clean(body.uid, 64);
  if (!uid) return res.status(400).json({ error: '缺少 uid' });
  const name = clean(body.name, 12) || '我的家';
  const roleType = validRoleType(body.roleType) ? body.roleType : 'family';
  const nick = clean(body.nick, 12);
  if (roleType !== 'guest' && !nick) return res.status(400).json({ error: '先填个称呼' });

  const data = readData();
  const me = fam_member(data, uid);
  if (me && me.familyId && me.familyId !== LEGACY_FID) {
    return res.status(400).json({ error: '你已经在家庭里了' });
  }
  if (!Array.isArray(data.families)) data.families = [];
  const rec = {
    id: 'f' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8),
    name: name,
    inviteCode: uniqueInviteCode(data),
    ownerUid: uid,
    createdAt: Date.now(),
    chef: null, pokes: [], chefRequests: []
  };
  data.families.push(rec);
  upsertMember(data, uid, nick, clean(body.role, 8), roleType, rec.id, body.avatarUrl);
  writeData(data);
  res.json(familyState(data, uid));
});

// 凭邀请码加入家庭
app.post('/api/family/join', function (req, res) {
  const body = req.body || {};
  const uid = clean(body.uid, 64);
  if (!uid) return res.status(400).json({ error: '缺少 uid' });
  const code = clean(body.code, 8).toUpperCase();
  const roleType = validRoleType(body.roleType) ? body.roleType : 'family';
  const nick = clean(body.nick, 12);
  if (roleType !== 'guest' && !nick) return res.status(400).json({ error: '先填个称呼' });
  if (!code) return res.status(400).json({ error: '请输入邀请码' });

  const data = readData();
  if (!Array.isArray(data.families)) data.families = [];
  const rec = data.families.find(function (f) { return f.inviteCode === code; });
  // 老家庭 home 的邀请码在 data.family 上，惰性补齐
  let fid = null;
  if (rec) {
    fid = rec.id;
  } else {
    const info = familyInfo(data, LEGACY_FID);
    if (info.inviteCode === code) fid = LEGACY_FID;
  }
  if (!fid) return res.status(404).json({ error: '邀请码不存在，核对一下' });
  const me = fam_member(data, uid);
  if (me && me.familyId && me.familyId === fid) return res.status(400).json({ error: '你已经在这个家庭里了' });
  upsertMember(data, uid, nick, clean(body.role, 8), roleType, fid, body.avatarUrl);
  writeData(data);
  res.json(familyState(data, uid));
});

// 菜单（按家庭）。GET ?uid= 读取；PUT { uid, menu, categories } 整体覆盖
function menuBucket(data, fid) {
  if (!data.menus || typeof data.menus !== 'object') data.menus = {};
  if (fid === LEGACY_FID && !data.menus[LEGACY_FID] && Array.isArray(data.menu) && data.menu.length) {
    data.menus[LEGACY_FID] = { menu: data.menu, categories: DEFAULT_CATS.slice() }; // 迁移老菜单
  }
  if (!data.menus[fid]) {
    data.menus[fid] = { menu: DEFAULT_MENU.slice(), categories: DEFAULT_CATS.slice() };
  }
  return data.menus[fid];
}

app.get('/api/menu', function (req, res) {
  const data = readData();
  const uid = clean(req.query.uid, 64);
  const fid = fidOfUid(data, uid) || LEGACY_FID;
  const b = menuBucket(data, fid);
  // 菜单就是纯数据：做法存在每道菜的 recipeIntro 里，服务端不拼任何代码常量。
  // 缺图/缺做法由前端节流调用 /api/menu/backfill 渐进补全，这里不再偷偷联网，
  // 避免每读一次菜单就发起一轮图片搜索（与显式补全会重复、还会拖慢响应）。
  res.json({ menu: b.menu, categories: b.categories });
});

app.put('/api/menu', function (req, res) {
  const data = readData();
  const uid = clean((req.body && req.body.uid) || '', 64);
  const me = fam_member(data, uid);
  if (me && me.roleType === 'guest') return res.status(403).json({ error: '访客不能改菜单' });
  const fid = fidOfUid(data, uid) || LEGACY_FID;
  const b = menuBucket(data, fid);
  b.menu = (req.body && req.body.menu) || [];
  if (Array.isArray(req.body && req.body.categories)) b.categories = req.body.categories;
  writeData(data);
  res.json({ menu: b.menu, categories: b.categories });
});

// 购物车（GET 读取 / PUT 整体覆盖）—— 按设备 uid 隔离，多家庭/多设备互不覆盖
app.get('/api/cart', function (req, res) {
  const data = readData();
  const uid = clean((req.query && req.query.uid) || '', 64);
  const carts = data.carts || {};
  if (!carts[uid] && data.cart) carts[uid] = data.cart; // 老数据兼容（home 家庭曾经的全局购物车）
  res.json(carts[uid] || []);
});

app.put('/api/cart', function (req, res) {
  const data = readData();
  const uid = clean((req.body && req.body.uid) || '', 64);
  if (!data.carts || typeof data.carts !== 'object') data.carts = {};
  data.carts[uid] = (req.body && req.body.items) || [];
  writeData(data);
  res.json(data.carts[uid]);
});

// 订单（GET ?uid= 按家庭列表 / POST 下单）
app.get('/api/orders', function (req, res) {
  const data = readData();
  const uid = clean(req.query.uid, 64);
  const fid = uid ? fidOfUid(data, uid) : '';
  const list = (data.orders || []).filter(function (o) {
    return !fid || orderInFamily(o, fid);
  });
  res.json(list);
});

app.post('/api/orders', function (req, res) {
  const data = readData();
  const uid = clean((req.body && req.body.uid) || '', 64);
  // 访客不能直接下单，必须走「申请特批」
  if (uid) {
    const me = fam_member(data, uid);
    if (me && me.roleType === 'guest') return res.status(403).json({ error: '访客不能直接下单，请走「申请特批」' });
  }
  const fid = uid ? fidOfUid(data, uid) : LEGACY_FID;
  if (!fid) return res.status(400).json({ error: '先创建或加入一个家庭' });
  const order = Object.assign(
    { id: 'NO' + Date.now(), createdAt: Date.now(), status: '已下单' },
    req.body,
    { familyId: fid }
  );
  data.orders.unshift(order);
  // 站内消息：下单人自己也收一条（云开发版这里还会发微信服务通知）
  addMessage(data, uid, '点餐成功',
    (order.who || '家人') + '，你点的「' + dishText(order.items || []) + '」已经记下啦', 'success');
  const bucket = bucketOf(data, fid);
  const chefUid = (bucket.chef && bucket.chef.date === todayStr()) ? bucket.chef.uid : '';
  if (chefUid && chefUid !== uid) {
    addMessage(data, chefUid, '有人点餐了',
      (order.who || '家人') + ' 点了 ' + dishText(order.items || []) + '，去备餐确认', 'confirm');
  }
  // 只清当下下单人自己的购物车，不能误清别的设备或家庭的购物车
  if (!data.carts || typeof data.carts !== 'object') data.carts = {};
  if (uid) data.carts[uid] = [];
  writeData(data);
  res.json(order);
});

// —— 访客「申请特批」：订单请求广播给全家，任意家人同意后才进备餐菜单 ——
app.post('/api/orders/guest', function (req, res) {
  const body = req.body || {};
  const uid = clean(body.uid, 64);
  const order = body.order || {};
  const items = (order.items || []).map(function (i) {
    return {
      id: clean(i.id, 40),
      name: clean(i.name, 20),
      price: Number(i.price) || 0,
      qty: Math.max(1, Number(i.qty) || 1),
      emoji: clean(i.emoji, 8),
      image: clean(i.image, 200),
      hidePrice: !!i.hidePrice,
      priceText: clean(i.priceText, 12),
      note: clean(i.note, 50)
    };
  });
  if (!uid) return res.status(400).json({ error: '缺少 uid' });
  const data = readData();
  const me = fam_member(data, uid);
  if (!me || me.roleType !== 'guest') return res.status(403).json({ error: '只有访客才能走申请特批' });
  if (!items.length) return res.status(400).json({ error: '还没点菜呢' });
  // 防重复：还有一条「待特批」没被处理时不能再次提交
  const hasPending = (data.orders || []).some(function (o) { return o.uid === uid && o.status === '待特批'; });
  if (hasPending) return res.status(400).json({ error: '你有一条待特批订单，等家人处理后才能再提交' });
  const rec = {
    id: 'NO' + Date.now() + Math.random().toString(36).slice(2, 5),
    uid: uid,
    familyId: memberFid(me),
    byNick: clean(order.who, 12) || '访客',
    items: items,
    note: clean(order.note, 50),
    total: Number(order.total) || 0,
    status: '待特批',
    createdAt: Date.now()
  };
  data.orders.unshift(rec);
  writeData(data);
  res.json(rec);
});

// 访客查自己是否还有一条「待特批」的订单
app.get('/api/orders/guest/mine', function (req, res) {
  const uid = clean(req.query.uid, 64);
  const data = readData();
  const found = (data.orders || [])
    .filter(function (o) { return o.uid === uid && o.status === '待特批'; })
    .sort(function (a, b) { return b.createdAt - a.createdAt; })[0];
  res.json(found || null);
});

// 家人查「待处理的特批请求」：广播模式，同家庭所有家人可见（排除自己发起的；访客看不到）
app.get('/api/orders/guest/approvals', function (req, res) {
  const uid = clean(req.query.uid, 64);
  const data = readData();
  const me = fam_member(data, uid);
  if (me && me.roleType === 'guest') return res.json([]); // 访客看不到特批处理区
  const fid = me ? memberFid(me) : '';
  const list = (data.orders || [])
    .filter(function (o) { return o.status === '待特批' && o.uid !== uid && (!fid || orderInFamily(o, fid)); })
    .sort(function (a, b) { return b.createdAt - a.createdAt; });
  res.json(list);
});

// 家人接受特批：纳入备餐（状态改为「已特批」）
app.post('/api/orders/guest/approve', function (req, res) {
  const body = req.body || {};
  const uid = clean(body.uid, 64);
  const id = clean(body.id, 64);
  const data = readData();
  const me = fam_member(data, uid);
  if (!me || !me.nick) return res.status(403).json({ error: '先在「设置」里设置身份' });
  if (me.roleType === 'guest') return res.status(403).json({ error: '访客不能处理特批' });
  const fid = memberFid(me);
  const idx = (data.orders || []).findIndex(function (o) { return o.id === id; });
  if (idx < 0) return res.status(404).json({ error: '订单不存在' });
  const o = data.orders[idx];
  if (!orderInFamily(o, fid)) return res.status(403).json({ error: '订单不属于你的家庭' });
  if (o.uid === uid) return res.status(403).json({ error: '这是你自己发起的特批' });
  if (o.status !== '待特批') return res.status(400).json({ error: '这条特批已经被处理过了' });
  o.status = '已特批';
  o.approvedAt = Date.now();
  o.approvedBy = me.nick;
  writeData(data);
  res.json(o);
});

// 家人拒绝特批
app.post('/api/orders/guest/reject', function (req, res) {
  const body = req.body || {};
  const uid = clean(body.uid, 64);
  const id = clean(body.id, 64);
  const data = readData();
  const me = fam_member(data, uid);
  if (!me || !me.nick) return res.status(403).json({ error: '先在「设置」里设置身份' });
  if (me.roleType === 'guest') return res.status(403).json({ error: '访客不能处理特批' });
  const fid = memberFid(me);
  const idx = (data.orders || []).findIndex(function (o) { return o.id === id; });
  if (idx < 0) return res.status(404).json({ error: '订单不存在' });
  const o = data.orders[idx];
  if (!orderInFamily(o, fid)) return res.status(403).json({ error: '订单不属于你的家庭' });
  if (o.uid === uid) return res.status(403).json({ error: '这是你自己发起的特批' });
  if (o.status !== '待特批') return res.status(400).json({ error: '这条特批已经被处理过了' });
  o.status = '已拒绝';
  o.rejectedAt = Date.now();
  writeData(data);
  res.json(o);
});

// ===== 抓取外部菜谱（粘贴链接导入）：提取菜名/头图/简介，头图存到 uploads/ =====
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
        try { next = new (require('url').URL)(next, url).href; } catch (e) { /* 保持原样 */ }
        return resolve(httpGetBuf(next, Object.assign({}, opts, { redirects: redirects + 1 })));
      }
      // 大文件提前掐断：只抓前 maxBytes 字节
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

function extractRecipeMeta(buf, url) {
  const text = buf.toString('utf8');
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
  title = dec(title).replace(/\s*[-|｜].*$/, '').trim();
  intro = dec(intro);
  if (image && image.indexOf('//') === 0) image = 'https:' + image;
  else if (image && image.indexOf('http') !== 0) {
    try { image = new (require('url').URL)(image, url).href; } catch (e) { image = ''; }
  }
  return { title: title, image: image, intro: intro };
}

app.post('/api/recipe/fetch', function (req, res) {
  const body = req.body || {};
  const url = clean(body.url, 500);
  if (url.indexOf('http') !== 0) return res.status(400).json({ error: '请粘贴 http(s) 开头的菜谱链接' });
  httpGetBuf(url).then(function (buf) {
    const meta = extractRecipeMeta(buf, url);
    // 主流菜谱网站（下厨房/豆果/美食天下…）有反爬验证，抓回来的是验证页 → 判定失败
    const BLOCK = ['just a moment', '滑动验证', '滑动解锁', '访问验证', '安全验证', '人机验证', '滑动拼图'];
    if (!meta.title || BLOCK.some(function (w) { return meta.title.toLowerCase().indexOf(w) >= 0; })) {
      return res.status(422).json({ error: '这个网站有反爬验证，抓不到内容。可以先「手动填」菜名，把菜谱链接贴进「菜谱链接」一栏，点餐页仍可复制链接去看。' });
    }
    let image = meta.image;
    const finish = function () {
      res.json({ ok: true, data: { name: meta.title.slice(0, 20), image: image, intro: (meta.intro || '').slice(0, 200), url: url } });
    };
    if (!meta.image) return finish();
    // 头图下载到 uploads/，失败就用原链接
    httpGetBuf(meta.image).then(function (imgBuf) {
      if (imgBuf.length > 0 && imgBuf.length < 360 * 1024) { // 头图只在详情里看，360KB 足够
        try {
          if (!fs.existsSync(UPLOAD_DIR)) fs.mkdirSync(UPLOAD_DIR);
          const extM = meta.image.match(/\.(jpg|jpeg|png|webp)/i);
          const ext = extM ? extM[1].toLowerCase() : 'jpg';
          const name = Date.now() + '-' + Math.random().toString(36).slice(2, 8) + '.' + ext;
          fs.writeFileSync(path.join(UPLOAD_DIR, name), imgBuf);
          const proto = req.headers['x-forwarded-proto'] || req.protocol || 'http';
          image = proto + '://' + (req.headers.host || 'localhost') + '/uploads/' + name;
        } catch (e) { /* 保存失败用原链接 */ }
      }
      finish();
    }).catch(function () { finish(); });
  }).catch(function (e) {
    res.status(502).json({ error: (e && e.message) || '抓取失败' });
  });
});

// 必应图片搜索：按菜名抓原图 URL 列表（必须桌面 UA；页面里 murl 是 HTML 转义形式）
// page 翻批给「换一张」用；关键词带「成品 实拍」减少搜到无关图。
// ===== 找图：多源搜索 + 相关性排序（与云函数保持同一套逻辑）=====
// 只抠必应图片地址、丢掉标题 = 没有相关性判断，必然混进「相关推荐 / 热门」的无关图。
// 现在必应 / 搜狗 / 360 三个源并行，每条带标题，按「标题里有没有这道菜」排序，
// 抓回来再校验图片本体（尺寸 / 长宽比 / 动图 / 体积），挡掉图标、横幅、长图、表情包。
function bingImgUrl(q, page) {
  return 'https://cn.bing.com/images/search?q=' + encodeURIComponent(q) +
    '&form=HDRSC2&first=' + (page * 35 + 1) + '&count=35';
}
function baiduImgUrl(q, offset) {
  // 百度图片的 JSON 接口：搜狗对机房 IP 直接 forbid，所以第二源用百度
  return 'https://image.baidu.com/search/acjson?tn=resultjson_com&ipn=rj&ct=201326592&fp=result' +
    '&word=' + encodeURIComponent(q) + '&pn=' + offset + '&rn=30';
}
function so360ImgUrl(q, offset) {
  return 'https://image.so.com/j?q=' + encodeURIComponent(q) + '&src=srq&sn=' + offset + '&pn=30';
}

async function searchDishImages(name, page, avoid) {
  const p = Math.max(0, Math.min(Number(page) || 0, 8));
  const clean = String(name || '').replace(/\s+/g, ' ').trim().slice(0, 20);
  if (!clean) return [];
  const offset = p * 40;
  const q1 = clean + ' 成品';
  const q2 = clean + ' 家常菜';
  const res = await Promise.all([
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
  ]);
  let all = [].concat(res[0] || [], res[1] || [], res[2] || []);
  if (all.length < 20) {
    const more = await withTimeout(httpGetBuf(bingImgUrl(q2, p), { ua: UA_DESKTOP })
      .then(function (b) { return dishImg.parseBing(b.toString('utf8')); }), 5000, []);
    all = all.concat(more || []);
  }
  return dishImg.rankCandidates(all, clean, avoid || [], 18);
}

function withTimeout(promise, ms, fallback) {
  return Promise.race([
    Promise.resolve(promise).catch(function () { return fallback; }),
    new Promise(function (resolve) { setTimeout(function () { resolve(fallback); }, ms); })
  ]);
}

// 把抓到的图片字节存进 uploads/，返回相对路径（前端拼 API_BASE）
// 先过相关性模块的本体校验：太小/太大/动图/长宽比离谱的一律不收
function saveImageBuf(buf) {
  const chk = dishImg.checkImage(buf);
  if (!chk.ok) return '';
  try {
    if (!fs.existsSync(UPLOAD_DIR)) fs.mkdirSync(UPLOAD_DIR);
    const ext = chk.type === 'png' ? 'png' : (chk.type === 'webp' ? 'webp' : 'jpg');
    const fn = Date.now() + '-' + Math.random().toString(36).slice(2, 8) + '.' + ext;
    fs.writeFileSync(path.join(UPLOAD_DIR, fn), buf);
    return '/uploads/' + fn;
  } catch (e) { return ''; }
}

// 一次并发抓多张候选图，返回候选列表给前端挑；exclude 用于「换一批」去重。
// 顺序 = 相关性从高到低，前端默认选第一张。
async function fetchCandidateImages(name, page, exclude, opts) {
  const o = opts || {};
  const avoid = Array.isArray(exclude) ? exclude : [];
  const ranked = await searchDishImages(name, page, avoid);
  if (!ranked.length) throw new Error('没搜到和「' + name + '」相关的图片，换个菜名或稍后再试');
  const pool = ranked.slice(0, o.max || 12);
  const results = await Promise.all(pool.map(function (c) {
    return withTimeout(httpGetBuf(c.url, { maxBytes: 1240 * 1024 }), 7000, null).then(function (buf) {
      const saved = saveImageBuf(buf);
      if (!saved) return null;
      // 同一张图换个 CDN 参数是不同地址，用内容 md5 再挡一层重复
      const hash = require('crypto').createHash('md5').update(buf).digest('hex');
      return { image: saved, source: c.url, title: c.title, hash: hash };
    }).catch(function () { return null; });
  }));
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
    while ((m = re.exec(t)) !== null && lines.length < 10) lines.push(m[1]);
    return lines;
  });
}

// 常见菜用高质量模板；其它菜用搜索摘要整理。allowSnippets=false 只认模板（后台静默补全用）。
function buildRecipeIntro(name, allowSnippets) {
  // 0) 自建 Supabase 菜谱库优先：用户自己的数据最准（没配环境变量时立刻跳过，不拖慢）
  return recipeSupabase.query(name, { timeoutMs: 4000 }).then(function (sb) {
    if (sb && sb.text) return { text: sb.text, from: 'supabase' };
    const tpl = recipeLib.buildFromTemplate(name);
    if (tpl) return { text: tpl, from: 'template' };
    if (allowSnippets === false) return { text: '', from: '' };
    return withTimeout(searchRecipeSnippets(name), 5500, []).then(function (lines) {
      // 摘要跟菜名不相关就别拼了：宁可空着让用户手动填，也不塞一篇看似通顺的垃圾
      if (!recipeLib.linesRelated(name, lines)) return { text: '', from: '' };
      const text = recipeLib.buildFromLines(name, lines);
      return recipeLib.qualityOK(text) ? { text: text, from: 'search' } : { text: '', from: '' };
    });
  });
}

// 菜品简介：用必应网页搜索摘要（百度百科有安全验证抓不了）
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

// 自动完善：按菜名搜图（存 uploads）+ 抓简介
// 必应跳转链接还原（/ck/a?u=a1<base64> 形式）
function unwrapBingLink(u) {
  if (u.indexOf('bing.com/ck/a') >= 0) {
    const m = u.match(/[?&]u=([^&]+)/);
    if (m) {
      let b = m[1];
      if (b.indexOf('a1') === 0) b = b.slice(2);
      try {
        return Buffer.from(b.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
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
    const SITES = ['xiachufang.com', 'meishichina.com', 'douguo.com', 'meishij.net', 'xiangha.com', 'haochu365.com', 'sohu.com', '163.com', 'toutiao.com'];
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
    let pick = urls.find(isGood) || urls.find(function (u) { return u.indexOf(name) >= 0; })
      || urls.find(function (u) { return SITES.some(function (s) { return u.indexOf(s) >= 0; }); }) || '';
    return pick;
  }).catch(function () { return ''; });
}

// 菜谱数据库（Supabase 自建库）：列表/搜索/筛选 + 筛选项 + 按 id 看做法（只读，key 只在服务端）
app.get('/api/recipe-db/list', function (req, res) {
  const keyword = clean(req.query.keyword, 20);
  const cuisine = clean(req.query.cuisine, 20);
  const book = clean(req.query.book, 60);
  const category = clean(req.query.category, 20);
  const limit = Number(req.query.limit) || 30;
  const offset = Number(req.query.offset) || 0;
  recipeSupabase.list({
    keyword: keyword, cuisine: cuisine, book: book, category: category,
    limit: limit, offset: offset
  }).then(function (r) {
    res.json(r);
  }).catch(function () {
    res.status(502).json({ error: '菜谱库暂时不可用' });
  });
});

app.get('/api/recipe-db/facets', function (req, res) {
  recipeSupabase.facets({ timeoutMs: 6000 }).then(function (f) {
    res.json(f);
  }).catch(function () {
    res.status(502).json({ error: '菜谱库暂时不可用' });
  });
});

app.get('/api/recipe-db/detail', function (req, res) {
  const id = clean(req.query.id, 60);
  if (!id) return res.status(400).json({ error: '缺少菜谱 id' });
  recipeSupabase.get(id).then(function (d) {
    if (!d || !d.text) return res.status(404).json({ error: '这道菜暂时没有做法内容' });
    res.json({
      id: d.id, name: d.name, book: d.book, cuisine: d.cuisine || '',
      category: d.category || '', intro: d.intro || '', page: d.page, text: d.text
    });
  }).catch(function () {
    res.status(502).json({ error: '菜谱库暂时不可用' });
  });
});

// 自动完善：并发抓「多张候选图 + 简介 + 菜谱内容」。
// 绝不返回 recipeUrl —— 有链接就会把菜变成「外部做法」。
app.post('/api/recipe/enrich', function (req, res) {
  const body = req.body || {};
  const name = clean(body.name, 20);
  if (!name) return res.status(400).json({ error: '先填菜名' });
  const out = { image: '', images: [], titles: [], sources: [], intro: '', recipeIntro: '', recipeUrl: '', recipeFrom: '' };
  const tasks = [];
  if (body.withImage !== false) {
    tasks.push(fetchCandidateImages(name, Number(body.page) || 0, body.exclude)
      .then(function (r) { out.images = r.images; out.titles = r.titles || []; out.sources = r.sources; out.image = r.images[0] || ''; })
      .catch(function () {}));
  }
  if (body.withIntro !== false) {
    tasks.push(withTimeout(fetchDishIntro(name), 5500, '')
      .then(function (t) { out.intro = t; }).catch(function () {}));
  }
  if (body.withRecipe !== false) {
    tasks.push(buildRecipeIntro(name, true)
      .then(function (r) { out.recipeIntro = r.text; out.recipeFrom = r.from; })
      .catch(function () {}));
  }
  Promise.all(tasks).then(function () {
    if (!out.image && !out.intro && !out.recipeIntro) {
      const err = body.withImage === false
        ? '没生成出「' + name + '」的做法（这道菜可能太生僻），可以在「编辑」里手动填'
        : '没搜到合适的图和做法，稍后再试或手动传图';
      return res.status(404).json({ error: err });
    }
    res.json({ ok: true, data: out });
  }).catch(function (e) {
    res.status(502).json({ error: (e && e.message) || '自动完善失败' });
  });
});

// 「换一张 / 换一批」：只找图，顺带把已看过的原图排除掉
app.post('/api/recipe/swap-image', function (req, res) {
  const body = req.body || {};
  const name = clean(body.name, 20);
  if (!name) return res.status(400).json({ error: '先填菜名' });
  fetchCandidateImages(name, Number(body.page) || 0, body.exclude).then(function (r) {
    if (!r.images.length) return res.status(404).json({ error: '没搜到更多图片，可以试试手动传图' });
    res.json({ ok: true, data: r });
  }).catch(function (e) {
    res.status(502).json({ error: (e && e.message) || '换图失败' });
  });
});

// 厨师「确认订单」：今天所有已下单/已特批的订单批量置为「已接单」
app.post('/api/orders/confirm', function (req, res) {
  const body = req.body || {};
  const uid = clean(body.uid, 64);
  const data = readData();
  const me = fam_member(data, uid);
  if (!me) return res.status(400).json({ error: '先设置身份' });
  const fid = memberFid(me);
  const bucket = bucketOf(data, fid);
  const today = todayStr();
  if (isFinishedToday(bucket, today)) return res.status(400).json({ error: '今天的饭已经做好啦，不能再确认订单' });
  if (!bucket.chef || bucket.chef.date !== todayStr() || !bucket.chef.uid) {
    return res.status(400).json({ error: '今天还没人下厨，无法确认订单' });
  }
  if (bucket.chef.uid !== uid) return res.status(403).json({ error: '只有今天下厨的人才能确认订单' });
  const pos = progressPos(bucket, today);
  // 已经推进到买菜/做饭时，后下的单直接对齐当前环节，别把全局进度打回去
  const alignStatus = pos.idx >= 0 ? PROGRESS_STEPS[pos.idx] : '已接单';
  const startToday = Date.parse(today + 'T00:00:00+08:00');
  let confirmed = 0;
  (data.orders || []).forEach(function (o) {
    if (!orderInFamily(o, fid)) return;
    if (o.createdAt < startToday) return;
    if (o.status !== '已下单' && o.status !== '已特批') return;
    o.confirmedFrom = o.status;
    o.status = alignStatus;
    o.statusUpdatedAt = Date.now();
    o.confirmedAt = Date.now();
    confirmed++;
    addMessage(data, o.uid, '订单已确认',
      (o.who || '家人') + '，你点的「' + dishText(o.items) + '」厨师已接单', 'confirm');
  });
  if (confirmed > 0 && pos.idx < 0) {
    bucket.progress = '已接单';
    bucket.progressDate = today;
    bucket.progressUpdatedAt = Date.now();
  }
  writeData(data);
  res.json({ ok: true, data: { confirmed: confirmed, progress: confirmed > 0 ? alignStatus : (bucket.progress || '') } });
});

// 修改订单 / 取消订单 / 删除记录（PUT 更新，DELETE 删除；带 uid 校验家庭）
app.put('/api/orders/:id', function (req, res) {
  const data = readData();
  const uid = clean((req.body && req.body.uid) || '', 64);
  const fid = uid ? fidOfUid(data, uid) : '';
  let updated = null;
  data.orders = data.orders.map(function (o) {
    if (o.id !== req.params.id) return o;
    if (fid && !orderInFamily(o, fid)) return o; // 不属于你的家庭，忽略
    const patch = req.body || {};
    // 状态白名单（与云函数一致）
    if (patch.status && ['已下单', '已接单', '买菜中', '做饭中', '出锅', '做好了', '已完成', '已取消', '待特批', '已特批', '已拒绝'].indexOf(patch.status) < 0) {
      return o;
    }
    updated = Object.assign({}, o, patch, { updatedAt: Date.now() });
    if (patch.status === '已取消') updated.cancelledAt = Date.now();
    return updated;
  });
  writeData(data);
  if (!updated) return res.status(404).json({ error: 'order not found' });
  res.json(updated);
});

app.delete('/api/orders/:id', function (req, res) {
  const data = readData();
  const uid = clean(req.query.uid, 64);
  const fid = uid ? fidOfUid(data, uid) : '';
  data.orders = data.orders.filter(function (o) {
    if (o.id !== req.params.id) return true;
    if (fid && !orderInFamily(o, fid)) return true; // 不属于你的家庭，不删
    return false;
  });
  writeData(data);
  res.json({ ok: true });
});

// —— 家庭角色 / 今日厨师 / 戳一戳 ——
app.get('/api/family/state', function (req, res) {
  const data = readData();
  // 朋友只当天有效：拉状态时惰性剔除过期的朋友
  if (purgeExpiredFriends(data)) withWriteLock(function () { writeData(data); });
  res.json(familyState(data, clean(req.query.uid, 64)));
});

app.post('/api/family/profile', function (req, res) {
  const body = req.body || {};
  const uid = clean(body.uid, 64);
  const nick = clean(body.nick, 12);
  const role = clean(body.role, 8);
  const roleType = validRoleType(body.roleType) ? body.roleType : '';
  if (!uid) return res.status(400).json({ error: '缺少 uid' });
  if (roleType !== 'guest' && !nick) return res.status(400).json({ error: '先填个称呼' });

  const data = readData();
  const cur = fam_member(data, uid);
  // 没有家庭的人直接设身份 → 自动建一个私有家庭（避免陌生人共享 home）
  let fid = cur ? memberFid(cur) : '';
  if (!fid) {
    if (!Array.isArray(data.families)) data.families = [];
    const rec = {
      id: 'f' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8),
      name: '我的家', inviteCode: uniqueInviteCode(data), ownerUid: uid,
      createdAt: Date.now(), chef: null, pokes: [], chefRequests: []
    };
    data.families.push(rec);
    fid = rec.id;
  }
  upsertMember(data, uid, nick, role, roleType, fid, body.avatarUrl);
  writeData(data);
  res.json(familyState(data, uid));
});

app.post('/api/family/chef', function (req, res) {
  const body = req.body || {};
  const uid = clean(body.uid, 64);
  const data = readData();
  const me = fam_member(data, uid);
  if (!me || !me.nick) return res.status(400).json({ error: '先在「设置」里填一下你的称呼' });
  if (me.roleType === 'guest') return res.status(403).json({ error: '访客不能下厨' });
  const bucket = bucketOf(data, memberFid(me));
  // 抢占语义：今天已有人掌勺就不许覆盖，改走「抢厨」申请接管。
  // 原来是无条件写 bucket.chef，两个账号先后点，后者会把前者无声顶掉。
  if (bucket.chef && bucket.chef.date === todayStr() && bucket.chef.uid) {
    if (bucket.chef.uid === uid) return res.json(familyState(data, uid)); // 幂等，不重置进度
    return res.status(400).json({
      error: '今天 ' + (bucket.chef.nick || '有人') + ' 已经在做啦，想换人就点「抢厨」申请接管'
    });
  }
  bucket.chef = { uid: uid, nick: me.nick, date: todayStr(), updatedAt: Date.now() };
  bucket.chefRequests = [];
  // 出锅后重新有人掌勺 = 又开一顿，清掉上一轮终态和进度
  bucket.finishedDate = ''; bucket.finishedAt = 0; bucket.finishedChefNick = '';
  bucket.progress = ''; bucket.progressDate = '';
  writeData(data);
  res.json(familyState(data, uid));
});

app.post('/api/family/chef/cancel', function (req, res) {
  const body = req.body || {};
  const uid = clean(body.uid, 64);
  const data = readData();
  const me = fam_member(data, uid);
  if (!me) return res.status(400).json({ error: '先设置身份' });
  const bucket = bucketOf(data, memberFid(me));
  if (bucket.chef && bucket.chef.date === todayStr()) {
    if (bucket.chef.uid !== uid) return res.status(400).json({ error: '只有今天下厨的人能取消' });
    bucket.chef = null;
    bucket.chefRequests = [];
    writeData(data);
  }
  res.json(familyState(data, uid));
});

app.post('/api/family/poke', function (req, res) {
  const body = req.body || {};
  const fromUid = clean(body.fromUid, 64);
  const toUid = clean(body.toUid, 64);
  const msg = clean(body.text, 30) || '想让你做饭';
  if (!toUid) return res.status(400).json({ error: '不知道戳谁' });
  if (toUid === fromUid) return res.status(400).json({ error: '不用戳自己啦' });

  const data = readData();
  const me = fam_member(data, fromUid);
  if (!me || !me.nick) return res.status(400).json({ error: '先在「设置」里填一下你的称呼' });
  const to = fam_member(data, toUid);
  if (!to || memberFid(to) !== memberFid(me)) return res.status(400).json({ error: 'TA 不在你的家庭里' });

  const bucket = bucketOf(data, memberFid(me));
  bucket.pokes.push({
    id: 'p' + Date.now() + Math.random().toString(36).slice(2, 6),
    fromUid: fromUid,
    fromNick: me.nick,
    toUid: toUid,
    text: msg,
    read: false,
    createdAt: Date.now()
  });
  // 只留最近 200 条，别让文件无限长
  if (bucket.pokes.length > 200) bucket.pokes = bucket.pokes.slice(-200);
  writeData(data);
  res.json({ sent: true });
});

app.post('/api/family/pokes/read', function (req, res) {
  const body = req.body || {};
  const uid = clean(body.uid, 64);
  const data = readData();
  const me = fam_member(data, uid);
  if (me) {
    const bucket = bucketOf(data, memberFid(me));
    bucket.pokes.forEach(function (p) {
      if (p.toUid === uid) p.read = true;
    });
    writeData(data);
  }
  res.json(familyState(data, uid));
});

// 抢厨：申请接管今天的厨师位置
app.post('/api/family/chef/request', function (req, res) {
  const body = req.body || {};
  const uid = clean(body.uid, 64);
  const data = readData();
  const me = fam_member(data, uid);
  if (!me || !me.nick) return res.status(400).json({ error: '先在「设置」里填一下你的称呼' });
  const bucket = bucketOf(data, memberFid(me));
  if (!bucket.chef || bucket.chef.date !== todayStr() || !bucket.chef.uid) return res.status(400).json({ error: '今天还没人下厨，没法抢' });
  if (bucket.chef.uid === uid) return res.status(400).json({ error: '你已经是今天的下厨人了' });
  if ((bucket.chefRequests || []).some(function (r) { return r.uid === uid && r.status === 'pending'; })) {
    return res.status(400).json({ error: '你已经申请过了，等 TA 同意' });
  }
  bucket.chefRequests.push({ uid: uid, nick: me.nick, status: 'pending', createdAt: Date.now() });
  writeData(data);
  res.json(familyState(data, uid));
});

// 厨师同意让出：把位置转给申请人，并清空所有抢厨申请
app.post('/api/family/chef/approve', function (req, res) {
  const body = req.body || {};
  const uid = clean(body.uid, 64);
  const openid = clean(body.openid, 64);
  const data = readData();
  const me = fam_member(data, uid);
  if (!me) return res.status(400).json({ error: '先设置身份' });
  const bucket = bucketOf(data, memberFid(me));
  if (!bucket.chef || bucket.chef.date !== todayStr() || !bucket.chef.uid) return res.status(400).json({ error: '今天还没人下厨' });
  if (bucket.chef.uid !== uid) return res.status(400).json({ error: '只有今天下厨的人才能同意让出' });
  const req2 = (bucket.chefRequests || []).find(function (r) { return r.uid === openid && r.status === 'pending'; });
  if (!req2) return res.status(400).json({ error: '这条申请不存在或已处理' });
  bucket.chef = { uid: openid, nick: req2.nick, date: todayStr(), updatedAt: Date.now() };
  bucket.chefRequests = [];
  writeData(data);
  res.json(familyState(data, uid));
});

// 厨师拒绝抢厨申请
app.post('/api/family/chef/reject', function (req, res) {
  const body = req.body || {};
  const uid = clean(body.uid, 64);
  const openid = clean(body.openid, 64);
  const data = readData();
  const me = fam_member(data, uid);
  if (!me) return res.status(400).json({ error: '先设置身份' });
  const bucket = bucketOf(data, memberFid(me));
  if (!bucket.chef || bucket.chef.date !== todayStr() || !bucket.chef.uid) return res.status(400).json({ error: '今天还没人下厨' });
  if (bucket.chef.uid !== uid) return res.status(400).json({ error: '只有今天下厨的人才能处理申请' });
  bucket.chefRequests = (bucket.chefRequests || []).filter(function (r) { return !(r.uid === openid && r.status === 'pending'); });
  writeData(data);
  res.json(familyState(data, uid));
});

// 下单前查「谁也点了同款」（按家庭）
app.post('/api/orders/check-duplicate', function (req, res) {
  const body = req.body || {};
  const uid = clean(body.uid, 64);
  const who = clean(body.who, 12);
  const items = (body.items || []).map(function (i) {
    return { id: clean(i.id, 40), name: clean(i.name, 20) };
  });
  const today = todayStr();
  const startToday = Date.parse(today + 'T00:00:00+08:00');
  const data = readData();
  const fid = uid ? fidOfUid(data, uid) : '';
  const dishWho = {};
  (data.orders || []).forEach(function (o) {
    if (fid && !orderInFamily(o, fid)) return;
    if (o.createdAt < startToday) return;
    if (o.status === '已取消' || o.status === '已拒绝' || o.status === FINISHED_STATUS) return;
    if (who && o.who === who) return; // 自托管无 openid，用昵称近似排除自己
    (o.items || []).forEach(function (it) {
      if (!dishWho[it.id]) dishWho[it.id] = {};
      dishWho[it.id][o.who || '家人'] = true;
    });
  });
  const suggest = items.map(function (it) {
    const whos = dishWho[it.id] ? Object.keys(dishWho[it.id]) : [];
    return { dishId: it.id, dishName: it.name, who: whos };
  }).filter(function (s) { return s.who.length > 0; });
  res.json({ ok: true, data: { suggest: suggest } });
});

// 厨房视角：今日要做的菜 + 全家备注（按家庭）
app.get('/api/kitchen', function (req, res) {
  const uid = clean(req.query.uid, 64);
  const data = readData();
  const me = fam_member(data, uid);
  const fid = me ? memberFid(me) : LEGACY_FID;
  const today = todayStr();
  const startToday = Date.parse(today + 'T00:00:00+08:00');
  const ACTIVE = ['已下单', '已接单', '买菜中', '做饭中', '出锅', '做好了', '已特批'];
  const todays = (data.orders || []).filter(function (o) {
    return orderInFamily(o, fid) && o.createdAt >= startToday && ACTIVE.indexOf(o.status) >= 0;
  });
  // 成员 昵称→头像 映射（用于「谁想吃」的小头像）
  const nickAvatar = {};
  ensureFamily(data).members.forEach(function (m) {
    if (m.nick && m.avatarUrl) nickAvatar[m.nick] = m.avatarUrl;
  });
  const dishMap = {};
  const memberMap = {};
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
      // parts = 这道菜在今日各订单里的每一份，是「编辑今日要做的菜」的最小改动单元
      dishMap[it.id].parts.push({
        orderId: o.id,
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
  // 整体进度阶段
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
  // 菜品图以最新菜单为准，订单里的旧快照不再决定显示
  const menuPic = {};
  (menuBucket(data, fid).menu || []).forEach(function (d) {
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
  const bucket = bucketOf(data, fid);
  const chef = (bucket.chef && bucket.chef.date === today && bucket.chef.uid)
    ? { nick: bucket.chef.nick || '有人', isMe: bucket.chef.uid === uid }
    : null;
  const pos = progressPos(bucket, today);
  const progress = pos.idx >= 0 ? PROGRESS_STEPS[pos.idx] : '';
  const finished = isFinishedToday(bucket, today);
  const waitConfirm = todays.filter(function (o) {
    return o.status === '已下单' || o.status === '已特批';
  }).length;
  res.json({
    ok: true,
    data: {
      chef: chef, dishes: dishes, members: members, count: todays.length,
      stage: stage, stageText: stageText,
      progress: progress, progressIdx: pos.idx,
      waitConfirm: waitConfirm, canManage: !!(chef && chef.isMe && !finished),
      finished: finished,
      finishedChefNick: finished ? (bucket.finishedChefNick || '') : ''
    }
  });
});

// ===================== 新增：编辑今日菜 / 全局进度 / 消息 / 退出家庭 =====================

// 厨师编辑「今日要做的菜」：删除或替换，同步改动所有点了这道菜的订单
app.post('/api/kitchen/edit', function (req, res) {
  const body = req.body || {};
  const uid = clean(body.uid, 64);
  const data = readData();
  const ctx = requireChef(data, uid);
  if (isFinishedToday(ctx.bucket, todayStr())) throw new Error('今天的饭已经做好啦，不能再改菜单');
  const op = body.op === 'replace' ? 'replace' : (body.op === 'qty' ? 'qty' : 'remove');
  const dishId = clean(body.dishId, 40);
  // orderId：只改这一单（同名菜来自不同人的订单时必须分开改）；不传则整道菜一起改
  const onlyOrderId = clean(body.orderId, 64);
  // qty：改份数时是「目标份数」；删除 / 替换时是「这次动其中几份」，不传 = 整行全动
  const wantQty = Math.max(0, Math.min(99, Math.floor(Number(body.qty) || 0)));
  const reason = clean(body.reason, 60);
  const nd = body.newDish || {};
  const newName = clean(nd.name, 20);
  if (!dishId) throw new Error('没选中要改的菜');
  if (op === 'replace' && !newName) throw new Error('没选替换成哪道菜');
  if (op === 'qty' && !wantQty) throw new Error('份数不对，至少 1 份');

  const hits = todayActiveOrders(data, ctx.fid).filter(function (o) {
    if (onlyOrderId && o.id !== onlyOrderId) return false;
    return (o.items || []).some(function (it) { return it.id === dishId; });
  });
  if (!hits.length) throw new Error(onlyOrderId ? '这道菜在那一单里已经没有了，下拉刷新后再试' : '今天的订单里已经没有这道菜了');
  const oldName = (hits[0].items.filter(function (it) { return it.id === dishId; })[0] || {}).name || '这道菜';
  const line = changeText(op, oldName, reason, newName, wantQty);
  const change = {
    type: op, dishId: dishId, dishName: oldName, toName: newName, qty: wantQty, reason: reason,
    text: line, by: ctx.me.nick || '厨师', at: Date.now()
  };
  const newId = clean(nd.id, 40) || ('custom_' + Date.now().toString(36));
  if (op === 'replace' && newId === dishId) throw new Error('替换的菜和原来一样，换一道吧');
  const notified = {};
  hits.forEach(function (o) {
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
        id: newId, name: newName, price: Number(nd.price) || 0, qty: 1,
        emoji: clean(nd.emoji, 8), image: clean(nd.image, 200),
        hidePrice: !!nd.hidePrice, priceText: clean(nd.priceText, 12), note: ''
      };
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
            note: n === q ? clean(it.note, 50) : ''
          }));
        } else {
          addItem(it);
        }
      });
      items = merged;
    }
    o.items = items;
    o.total = items.reduce(function (n, it) { return n + (Number(it.price) || 0) * (it.qty || 1); }, 0);
    o.changes = (o.changes || []).concat([change]);
    o.updatedAt = Date.now();
    if (!items.length) { o.status = '已取消'; o.cancelledAt = Date.now(); }
    if (!notified[o.uid]) {
      notified[o.uid] = true;
      addMessage(data, o.uid, '菜品有调整', line, 'dish');
    }
  });
  writeData(data);
  res.json({ ok: true, data: { affected: hits.length, text: line } });
});

// 厨师推进进度：严格 接单 → 买菜 → 做饭 → 出锅，不能挑、不能跳；出锅后全部锁定
app.post('/api/kitchen/progress', function (req, res) {
  const body = req.body || {};
  const uid = clean(body.uid, 64);
  const data = readData();
  const ctx = requireChef(data, uid);
  const b = ctx.bucket;
  const today = todayStr();
  if (isFinishedToday(b, today)) throw new Error('今天的饭已经做好啦，进度已锁定');
  const pos = progressPos(b, today);
  let target;
  if (body.op === 'rollback') {
    if (pos.idx <= 0) throw new Error('已经在第一个环节了');
    target = pos.prev;
  } else {
    const asked = clean(body.status, 12);
    if (pos.idx < 0) throw new Error('先点「确认订单」，再按顺序推进');
    if (!pos.next) throw new Error('已经是最后一个环节了');
    if (asked !== pos.next) throw new Error('要按顺序来：下一步是「' + pos.next + '」');
    target = pos.next;
  }
  const todays = todayActiveOrders(data, ctx.fid);
  if (!todays.length) throw new Error('今天没有进行中的订单');
  const isFinish = target === '出锅';
  const notified = {};
  todays.forEach(function (o) {
    o.status = isFinish ? FINISHED_STATUS : target;
    o.statusUpdatedAt = Date.now();
    if (isFinish) o.finishedAt = Date.now();
    if (!notified[o.uid]) {
      notified[o.uid] = true;
      addMessage(data, o.uid, isFinish ? '饭做好啦' : ('订单进度：' + target),
        isFinish ? '饭做好啦，快来吃～' : ((o.who || '家人') + '，你的订单已进入「' + target + '」'), 'progress');
    }
  });
  b.progress = target;
  b.progressDate = today;
  b.progressUpdatedAt = Date.now();
  if (isFinish) {
    // 终态：清空今日厨师（顶部变「今天还没人下厨」），记下昵称给「今晚辛苦啦」
    b.finishedDate = today;
    b.finishedAt = Date.now();
    b.finishedChefNick = (b.chef && b.chef.nick) || '厨师';
    b.chef = null;
    b.chefRequests = [];
  }
  writeData(data);
  res.json({ ok: true, data: { progress: target, finished: isFinish, affected: todays.length } });
});

// 取消接单：订单回到「待确认」（出锅后禁止）
app.post('/api/kitchen/cancel-accept', function (req, res) {
  const body = req.body || {};
  const uid = clean(body.uid, 64);
  const data = readData();
  const ctx = requireChef(data, uid);
  if (isFinishedToday(ctx.bucket, todayStr())) throw new Error('今天的饭已经做好啦，不能取消接单');
  const notified = {};
  todayActiveOrders(data, ctx.fid).forEach(function (o) {
    if (o.status === '已取消') return;
    o.status = o.confirmedFrom || '已下单';
    o.statusUpdatedAt = Date.now();
    if (!notified[o.uid]) {
      notified[o.uid] = true;
      addMessage(data, o.uid, '已取消接单', '厨师取消了接单，你的订单回到「待确认」', 'progress');
    }
  });
  ctx.bucket.progress = '';
  ctx.bucket.progressDate = '';
  writeData(data);
  res.json({ ok: true, data: { progress: '' } });
});

// 轻量实时状态：页面停留时轮询这一个接口，变了才去拉全量
app.get('/api/live', function (req, res) {
  const uid = clean(req.query.uid, 64);
  const data = readData();
  const me = fam_member(data, uid);
  const fid = me ? memberFid(me) : LEGACY_FID;
  const bucket = bucketOf(data, fid);
  const today = todayStr();
  const startToday = Date.parse(today + 'T00:00:00+08:00');
  const todays = (data.orders || []).filter(function (o) {
    return orderInFamily(o, fid) && o.createdAt >= startToday;
  });
  let latest = 0;
  const statusList = [];
  todays.forEach(function (o) {
    statusList.push(o.status);
    const t = o.statusUpdatedAt || o.updatedAt || o.createdAt || 0;
    if (t > latest) latest = t;
  });
  const pos = progressPos(bucket, today);
  const unread = (data.messages || []).filter(function (m) { return m.toUid === uid && !m.read; }).length;
  const chef = (bucket.chef && bucket.chef.date === today && bucket.chef.uid)
    ? { nick: bucket.chef.nick || '有人', isMe: bucket.chef.uid === uid }
    : null;
  // 待处理的抢厨申请数：进轮询签名，厨师停在页面上也能马上看到有人申请
  const chefReqCount = (bucket.chefRequests || []).filter(function (r) { return r.status === 'pending'; }).length;
  res.json({
    ok: true,
    data: {
      progress: pos.idx >= 0 ? PROGRESS_STEPS[pos.idx] : '',
      progressIdx: pos.idx,
      finished: isFinishedToday(bucket, today),
      finishedChefNick: isFinishedToday(bucket, today) ? (bucket.finishedChefNick || '') : '',
      chef: chef,
      chefReqCount: chefReqCount,
      orderStamp: todays.length + '|' + statusList.sort().join(',') + '|' + latest,
      progressUpdatedAt: bucket.progressUpdatedAt || 0,
      unread: unread
    }
  });
});

// 微信订阅消息诊断：自托管后端没有 openid，本来就不发微信通知，明确告诉用户
app.get('/api/notify/log', function (req, res) {
  res.json({ ok: true, data: { list: [], note: '自托管模式没有微信 openid，只能用小程序里的消息中心' } });
});

// 站内消息中心
app.get('/api/messages', function (req, res) {
  const data = readData();
  const uid = clean(req.query.uid, 64);
  const list = (data.messages || []).filter(function (m) { return m.toUid === uid; }).slice(0, 30);
  res.json({ ok: true, data: { list: list, unread: list.filter(function (m) { return !m.read; }).length } });
});

app.post('/api/messages/read', function (req, res) {
  const body = req.body || {};
  const uid = clean(body.uid, 64);
  const ids = Array.isArray(body.ids) ? body.ids : [];
  const data = readData();
  (data.messages || []).forEach(function (m) {
    if (m.toUid !== uid) return;
    if (!ids.length || ids.indexOf(m.id) >= 0) m.read = true;
  });
  writeData(data);
  res.json({ ok: true, data: { ok: true } });
});

// 解散家庭的数据清理
function dissolveFamilyData(data, fid) {
  const fam = ensureFamily(data);
  fam.members = fam.members.filter(function (m) { return memberFid(m) !== fid; });
  data.orders = (data.orders || []).filter(function (o) { return !orderInFamily(o, fid); });
  data.families = (data.families || []).filter(function (f) { return f.id !== fid; });
  if (data.menus) delete data.menus[fid];
  if (fid === LEGACY_FID) {
    fam.chef = null; fam.pokes = []; fam.chefRequests = []; fam.ownerUid = '';
    if (data.menu) delete data.menu;
  }
}

// 家庭主管理家人：改称呼 / 角色（本人也能改自己）
app.post('/api/family/member/rename', function (req, res) {
  const body = req.body || {};
  const uid = clean(body.uid, 64);
  const data = readData();
  const me = fam_member(data, uid);
  if (!me) throw new Error('你还没有加入家庭');
  const fid = memberFid(me);
  const target = clean(body.openid, 64);
  if (!target) throw new Error('没选中要改的家人');
  const isSelf = target === uid;
  if (!isSelf && ownerUidOf(data, fid) !== uid) throw new Error('只有家庭主可以改别人的称呼');
  const m = familyMembers(data, fid).filter(function (x) { return x.uid === target; })[0];
  if (!m) throw new Error('这位家人已经不在家庭里了');
  const nick = clean(body.nick, 12);
  if (!nick) throw new Error('称呼不能为空');
  const role = clean(body.role, 12);
  m.nick = nick;
  m.role = role;
  // 改的是今日厨师：房态里的厨师昵称也一起改
  const bucket = bucketOf(data, fid);
  if (bucket.chef && bucket.chef.uid === target) bucket.chef.nick = nick;
  writeData(data);
  res.json({ ok: true, data: familyState(data, uid) });
});

// 家庭主把某位家人移出家庭（不能移除自己，退出请用「离开家庭」）
app.post('/api/family/member/remove', function (req, res) {
  const body = req.body || {};
  const uid = clean(body.uid, 64);
  const data = readData();
  const me = fam_member(data, uid);
  if (!me) throw new Error('你还没有加入家庭');
  const fid = memberFid(me);
  const target = clean(body.openid, 64);
  if (!target) throw new Error('没选中要移除的家人');
  if (target === uid) throw new Error('不能移除自己，想退出请用「离开家庭」');
  if (ownerUidOf(data, fid) !== uid) throw new Error('只有家庭主可以移除家人');
  const fam = ensureFamily(data);
  const m = familyMembers(data, fid).filter(function (x) { return x.uid === target; })[0];
  if (!m) throw new Error('这位家人已经不在家庭里了');
  fam.members = fam.members.filter(function (x) { return !(x.uid === target && memberFid(x) === fid); });
  const bucket = bucketOf(data, fid);
  if (bucket.chef && bucket.chef.uid === target) bucket.chef = null;
  if (Array.isArray(bucket.chefRequests)) {
    bucket.chefRequests = bucket.chefRequests.filter(function (r) { return r.uid !== target; });
  }
  writeData(data);
  res.json({ ok: true, data: familyState(data, uid) });
});

// 离开家庭（家庭主可指定继任，没指定就随机选一位）
app.post('/api/family/leave', function (req, res) {
  const body = req.body || {};
  const uid = clean(body.uid, 64);
  const successor = clean(body.successor, 64);
  const data = readData();
  const me = fam_member(data, uid);
  if (!me) throw new Error('你还没有加入家庭');
  const fid = memberFid(me);
  const fam = ensureFamily(data);
  const ownerUid = ownerUidOf(data, fid);
  const others = familyMembers(data, fid).filter(function (m) { return m.uid !== uid; });
  const rec = fid === LEGACY_FID ? fam : (data.families || []).filter(function (f) { return f.id === fid; })[0];
  const isOwner = ownerUid === uid;
  let nextOwner = '';
  let dissolved = false;
  if (isOwner && others.length) {
    nextOwner = successor && others.some(function (m) { return m.uid === successor; })
      ? successor
      : others[Math.floor(Math.random() * others.length)].uid;
    if (rec) rec.ownerUid = nextOwner;
  } else if (isOwner && !others.length) {
    dissolveFamilyData(data, fid);
    dissolved = true;
  }
  if (!dissolved) {
    const bucket = bucketOf(data, fid);
    if (bucket.chef && bucket.chef.uid === uid) bucket.chef = null;
    fam.members = fam.members.filter(function (m) { return m.uid !== uid; });
  }
  writeData(data);
  res.json(Object.assign({ nextOwner: nextOwner, dissolved: dissolved }, familyState(data, uid)));
});

// 解散家庭（仅家庭主）
app.post('/api/family/dissolve', function (req, res) {
  const body = req.body || {};
  const uid = clean(body.uid, 64);
  const data = readData();
  const me = fam_member(data, uid);
  if (!me) throw new Error('你还没有加入家庭');
  const fid = memberFid(me);
  if (ownerUidOf(data, fid) !== uid) throw new Error('只有家庭主可以解散家庭');
  dissolveFamilyData(data, fid);
  writeData(data);
  res.json(Object.assign({ dissolved: true }, familyState(data, uid)));
});

// 后台渐进补图：一次最多 2 道，写回菜单数据
// 后台渐进补全：一次最多 2 道「缺图或缺菜谱」的菜。
// 只写模板级的高质量菜谱、不覆盖用户已写内容；不写 recipeUrl（否则会变成外部做法）。
app.post('/api/menu/backfill', function (req, res) {
  const body = req.body || {};
  const uid = clean(body.uid, 64);
  const data = readData();
  const me = fam_member(data, uid);
  if (me && me.roleType === 'guest') return res.status(403).json({ error: '访客不能补全菜单' });
  const fid = fidOfUid(data, uid) || LEGACY_FID;
  const b = menuBucket(data, fid);
  const need = (b.menu || []).filter(function (d) {
    return d && (!d.image || !(d.recipeIntro || '').trim());
  });
  if (!need.length) return res.json({ ok: true, data: { filled: 0, recipes: 0, remaining: 0 } });
  // 服务端节流：5 分钟内只跑一次，避免被反复直调刷爆外部请求（前端节流可绕过）
  const BACKFILL_GAP_MS = 5 * 60 * 1000;
  if (b.backfillAt && (Date.now() - b.backfillAt) < BACKFILL_GAP_MS) {
    return res.json({ ok: true, data: { filled: 0, recipes: 0, remaining: 0, throttled: true } });
  }
  b.backfillAt = Date.now();
  writeData(data); // 先落节流戳，补全失败也不会被高频重试
  const batch = need.slice(0, 2);
  let filled = 0;
  let recipes = 0;
  const jobs = batch.map(function (dish) {
    const sub = [];
    if (!dish.image) {
      sub.push(fetchCandidateImages(dish.name, 0, [], { max: 6 })
        .then(function (r) { if (r.images[0]) { dish.image = r.images[0]; filled++; } })
        .catch(function () {}));
    }
    if (!(dish.recipeIntro || '').trim()) {
      sub.push(withTimeout(buildRecipeIntro(dish.name, false), 2500, { text: '' })
        .then(function (r) { if (r && r.text) { dish.recipeIntro = r.text; recipes++; } })
        .catch(function () {}));
    }
    return Promise.all(sub);
  });
  Promise.all(jobs).then(function () {
    return withWriteLock(function () {
      const d2 = readData();
      const b2 = menuBucket(d2, fid);
      (b2.menu || []).forEach(function (x) {
        const hit = batch.filter(function (m) { return m.id === x.id; })[0];
        if (!hit) return;
        if (hit.image && !x.image) x.image = hit.image;
        if (hit.recipeIntro && !(x.recipeIntro || '').trim()) x.recipeIntro = hit.recipeIntro;
      });
      writeData(d2);
    });
  }).then(function () {
    res.json({ ok: true, data: { filled: filled, recipes: recipes, remaining: need.length - batch.length } });
  }).catch(function (e) {
    res.status(502).json({ error: (e && e.message) || '补全失败' });
  });
});

// 统一错误出口：路由里 throw 的业务异常要回 JSON，别把 Express 的 HTML 错误栈丢给小程序
app.use(function (err, req, res, next) {
  if (res.headersSent) return next(err);
  const msg = (err && err.message) || '请求失败';
  console.error('[api]', req.method, req.path, msg);
  res.status(400).json({ error: msg });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, '0.0.0.0', function () {
  console.log('家庭点餐后端已启动: http://localhost:' + PORT);
  console.log('同一 WiFi 下手机可用 http://<本机IP>:' + PORT + ' 访问');
});
