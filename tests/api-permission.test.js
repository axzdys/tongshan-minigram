// tests/api-permission.test.js
// 场景：云函数权限边界（访客越权链 / 菜单写 / 后台补全）
// 断言口径：ok() 累加 fail；exit code 非 0 即有「需求未做」。
// 测试范围：只跑本文件（单独测试纪律）。
//
// 说明：本文件只新增测试，不修改 miniprogram/cloudfunctions/server 任何业务代码。
// 反向验证用「源码补丁副本」写到 tests/.tmp/ 并在 finally 删除，用于证明断言抓得住。
'use strict';

const fs = require('fs');
const path = require('path');
const Module = require('module');
const { makeDb, makeCloudStub } = require('./wx-cloud-stub.js');

const ROOT = path.resolve(__dirname, '..');
const API_DIR = path.join(ROOT, 'cloudfunctions', 'api');
const API_FILE = path.join(API_DIR, 'index.js');
const TMP_DIR = path.join(__dirname, '.tmp');

let pass = 0;
let fail = 0;
function ok(cond, name, extra) {
  if (cond) {
    pass++;
    console.log('  ✅ ' + name);
  } else {
    fail++;
    console.log('  ❌ ' + name + (extra ? '\n       ↳ ' + extra : ''));
  }
}
function fmt(v) {
  let s;
  try { s = JSON.stringify(v); } catch (e) { s = String(v); }
  return s && s.length > 260 ? s.slice(0, 260) + '…' : s;
}
function beijingDate() {
  return new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
}

// 每次独立 db + 独立 cloud，加载真云函数源码（依赖重定向到真实文件）
const ctxRef = { openid: '' };
function loadApi(seed, apiFile) {
  const db = makeDb(seed);
  const cloud = makeCloudStub(db, ctxRef);
  const file = apiFile || API_FILE;
  const origLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === 'wx-server-sdk') return cloud;
    if (request === './recipe-library.js' || request === './recipe-library') {
      return origLoad.call(this, path.join(API_DIR, 'recipe-library.js'), parent, isMain);
    }
    if (request === './dish-image.js' || request === './dish-image') {
      return origLoad.call(this, path.join(API_DIR, 'dish-image.js'), parent, isMain);
    }
    return origLoad.apply(this, arguments);
  };
  try {
    delete require.cache[file];
    const api = require(file);
    return { api, db };
  } finally {
    Module._load = origLoad;
  }
}

function baseSeed(opts) {
  const o = opts || {};
  const today = beijingDate();
  return {
    members: [
      { _id: 'm_fam', _openid: 'fam1', nick: '老爸', role: '', roleType: 'family', familyId: 'f1', createdAt: 1 },
      { _id: 'm_guest', _openid: 'guest1', nick: '小客', role: '', roleType: 'guest', familyId: 'f1', createdAt: 2 }
    ],
    family_state: [
      { _id: 'f1', date: today, chefOpenid: o.chefOpenid || '', chefNick: o.chefNick || '', chefRequests: [], progress: '', progressUpdatedAt: 0 }
    ],
    menu: [
      {
        _id: 'menu_f1',
        familyId: 'f1',
        // needBackfill=false 时所有菜齐全，避免 backfill 用例触发真实联网
        menu: o.needBackfill
          ? [{ id: 'd1', name: '番茄炒蛋', category: '家常菜' }]
          : [{ id: 'd1', name: '番茄炒蛋', category: '家常菜', image: 'cloud://x/1.png', recipeIntro: '打蛋下锅' }],
        categories: ['家常菜'],
        updatedAt: 1
      }
    ],
    orders: [],
    families: [{ _id: 'f1', name: '测试家', inviteCode: 'ABC123', ownerOpenid: 'fam1' }],
    pokes: [],
    messages: [],
    notify_log: []
  };
}

function cleanTmp() {
  try {
    if (fs.existsSync(TMP_DIR)) {
      for (const n of fs.readdirSync(TMP_DIR)) fs.unlinkSync(path.join(TMP_DIR, n));
      fs.rmdirSync(TMP_DIR);
    }
  } catch (e) { /* 清理失败不影响结论 */ }
}

// 源码补丁：把三处缺失校验补上（只写临时副本，不改业务文件）
function patchSource(src) {
  let s = src.replace(/\r\n/g, '\n');
  const before = s;

  const a1 = "if (action === 'setChef') {\n      const me = await getMember(OPENID);\n      if (!me || !me.nick) throw new Error('先在「家人」页填一下你的称呼');";
  const b1 = a1 + "\n      if (me.roleType === 'guest') throw new Error('访客不能下厨');";
  s = s.replace(a1, b1);

  const a2 = "      const me = await getMember(OPENID);\n      const patch = {\n        menu: menu,\n        categories: categories,";
  const b2 = "      const me = await getMember(OPENID);\n      if (me && me.roleType === 'guest') throw new Error('访客不能改菜单');\n      const patch = {\n        menu: menu,\n        categories: categories,";
  s = s.replace(a2, b2);

  const a3 = "    if (action === 'backfillMenuImages') {\n      const doc = await getMenuDoc(FID);";
  const b3 = "    if (action === 'backfillMenuImages') {\n      const _me = await getMember(OPENID);\n      if (_me && _me.roleType === 'guest') throw new Error('访客不能补全菜单');\n      const doc = await getMenuDoc(FID);";
  s = s.replace(a3, b3);

  return { src: s, anchored: [a1, a2, a3].every((a) => before.indexOf(a) >= 0) && s !== before };
}

async function main() {
  const today = beijingDate();
  console.log('===== 云函数权限边界测试 =====');
  console.log('今天(北京时间): ' + today + '\n');

  // ---------- 正向对照（应当绿，证明桩与断言能跑通） ----------
  console.log('【正向对照】家人 setChef 应成功');
  {
    const { api, db } = loadApi(baseSeed());
    ctxRef.openid = 'fam1';
    const r = await api.main({ action: 'setChef' });
    const st = db._dump().family_state.find((x) => x._id === 'f1');
    ok(r && r.ok === true, '家人 setChef 返回成功', fmt(r));
    ok(!!st && st.chefOpenid === 'fam1', '今日厨师 = fam1', fmt(st && st.chefOpenid));
  }

  console.log('\n【正向对照】访客 submitOrder 应被拒（已有防线）');
  {
    const { api } = loadApi(baseSeed());
    ctxRef.openid = 'guest1';
    const r = await api.main({ action: 'submitOrder', order: { items: [{ id: 'd1', qty: 1 }], who: '小客', total: 12 } });
    ok(r && r.ok === false, '访客直接下单被拒', fmt(r));
    ok(!!(r && r.msg && r.msg.indexOf('访客') >= 0), '提示语指向「访客不能直接下单」', fmt(r && r.msg));
  }

  console.log('\n【正向对照】非厨师 setProgress 应被拒（已有防线）');
  {
    const { api } = loadApi(baseSeed({ chefOpenid: 'fam1', chefNick: '老爸' }));
    ctxRef.openid = 'guest1';
    const r = await api.main({ action: 'setProgress', status: '买菜中' });
    ok(r && r.ok === false, '非厨师推进进度被拒', fmt(r));
    ok(!!(r && r.msg && r.msg.indexOf('下厨') >= 0), '提示语指向「只有下厨的人能操作」', fmt(r && r.msg));
  }

  // ---------- 待定需求：以下「红」= 权限门缺失 ----------
  console.log('\n【缺陷验证】访客 setChef 应被拒（期望红 = 目前没拦）');
  {
    const { api, db } = loadApi(baseSeed());
    ctxRef.openid = 'guest1';
    const r = await api.main({ action: 'setChef' });
    const st = db._dump().family_state.find((x) => x._id === 'f1');
    ok(r && r.ok === false, '访客 setChef 被拒', '实际返回 ' + fmt(r));
    ok(!(st && st.chefOpenid === 'guest1'), '访客未成为今日厨师', '实际 chefOpenid=' + fmt(st && st.chefOpenid));
  }

  console.log('\n【缺陷验证】访客 saveMenu 应被拒且菜单不变（期望红）');
  {
    const { api, db } = loadApi(baseSeed());
    ctxRef.openid = 'guest1';
    const r = await api.main({ action: 'saveMenu', menu: [], categories: [] });
    const doc = db._dump().menu.find((x) => x._id === 'menu_f1');
    ok(r && r.ok === false, '访客 saveMenu 被拒', '实际返回 ' + fmt(r));
    ok(!!doc && Array.isArray(doc.menu) && doc.menu.length === 1, '全家菜单未被访客清空', '实际菜单条数=' + (doc && doc.menu && doc.menu.length));
  }

  console.log('\n【缺陷验证】访客 backfillMenuImages 应被拒（期望红）');
  {
    const { api } = loadApi(baseSeed());
    ctxRef.openid = 'guest1';
    const r = await api.main({ action: 'backfillMenuImages' });
    ok(r && r.ok === false, '访客触发后台补全被拒', '实际返回 ' + fmt(r));
  }

  // ---------- 反向验证：补上校验后，上述「缺陷验证」必须转绿 ----------
  console.log('\n【反向验证】给临时副本补上三处校验，缺陷用例如应变绿');
  {
    const src = fs.readFileSync(API_FILE, 'utf8');
    const p = patchSource(src);
    ok(p.anchored, '三个补丁锚点均命中（源码形态符合预期）', '锚点失配则反向验证无效');
    if (p.anchored) {
      fs.mkdirSync(TMP_DIR, { recursive: true });
      const tmpFile = path.join(TMP_DIR, 'api-fixed.js');
      fs.writeFileSync(tmpFile, p.src, 'utf8');
      try {
        {
          const { api, db } = loadApi(baseSeed(), tmpFile);
          ctxRef.openid = 'guest1';
          const r = await api.main({ action: 'setChef' });
          const st = db._dump().family_state.find((x) => x._id === 'f1');
          ok(r && r.ok === false, '补丁后：访客 setChef 被拒（应绿）', fmt(r));
          ok(!(st && st.chefOpenid === 'guest1'), '补丁后：访客未成为今日厨师（应绿）', 'chefOpenid=' + fmt(st && st.chefOpenid));
        }
        {
          const { api, db } = loadApi(baseSeed(), tmpFile);
          ctxRef.openid = 'guest1';
          const r = await api.main({ action: 'saveMenu', menu: [], categories: [] });
          const doc = db._dump().menu.find((x) => x._id === 'menu_f1');
          ok(r && r.ok === false, '补丁后：访客 saveMenu 被拒（应绿）', fmt(r));
          ok(!!doc && Array.isArray(doc.menu) && doc.menu.length === 1, '补丁后：菜单未被清空（应绿）', '条数=' + (doc && doc.menu && doc.menu.length));
        }
        {
          const { api } = loadApi(baseSeed(), tmpFile);
          ctxRef.openid = 'guest1';
          const r = await api.main({ action: 'backfillMenuImages' });
          ok(r && r.ok === false, '补丁后：访客补全被拒（应绿）', fmt(r));
        }
      } finally {
        cleanTmp();
      }
    }
  }

  console.log('\n===== 结果 =====');
  console.log('通过 ' + pass + ' 条 / 失败 ' + fail + ' 条');
  if (fail > 0) console.log('失败项即「需求未做」：上方 ❌ 已标出位置与现象。');
  process.exit(fail ? 1 : 0);
}

main().catch(function (e) {
  console.error('测试崩溃（非断言失败）:', (e && e.stack) || e);
  cleanTmp();
  process.exit(2);
});
