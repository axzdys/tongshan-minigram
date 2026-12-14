// server/bot/gateway.js
// 聊天机器人统一网关：把「一句话」翻译成对家庭点餐后端的调用。
//
// 设计要点：
//   1. 渠道无关。QQ / 微信 / 企业微信进来的是同一种 { text, uid, nick, reply } 结构。
//   2. 意图优先走规则（零成本、零延迟、不花钱），规则搞不定再交给 LLM。
//   3. 所有动作最终都落到 server/index.js 已有的 API 上，不重复造业务逻辑。
//
// 用法：
//   const { handleMessage } = require('./bot/gateway');
//   const res = await handleMessage({ text, uid, nick, channel });
//   await reply(res.text);

const http = require('http');

const API_BASE = process.env.ORDER_API_BASE || 'http://127.0.0.1:' + (process.env.PORT || 3000);

// —— 调自己的后端 API（走 http，避免和 express 抢端口）——
function callApi(path, method, body) {
  return new Promise(function (resolve, reject) {
    const url = new URL(API_BASE + path);
    const payload = body ? JSON.stringify(body) : null;
    const req = http.request({
      hostname: url.hostname,
      port: url.port,
      path: url.pathname + url.search,
      method: method || 'GET',
      headers: payload
        ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }
        : {},
    }, function (r) {
      let raw = '';
      r.on('data', function (c) { raw += c; });
      r.on('end', function () {
        try { resolve(JSON.parse(raw)); }
        catch (e) { reject(new Error('后端返回不是 JSON: ' + raw.slice(0, 120))); }
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

// ============ 意图识别（规则层）============
// 顺序有意义：先匹配最具体的，再退化到通用。

const RULES = [
  {
    name: 'kitchen',
    // 今天谁做菜 / 厨房还有啥 / 备餐
    test: /(厨房|备餐|今天.*(谁|菜)|谁做菜|还剩什么|做.*什么菜|今天吃)/,
    run: async function (ctx) {
      const r = await callApi('/api/kitchen?uid=' + encodeURIComponent(ctx.uid), 'GET');
      const d = r && r.data;
      if (!d || !d.dishes || !d.dishes.length) return '今天还没有人下单 🍳\n\n发「菜单」看看今天能点什么。';
      const lines = d.dishes.slice(0, 12).map(function (x) {
        return '· ' + x.name + ' × ' + x.totalQty;
      });
      const head = d.stageText ? '【' + d.stageText + '】' : '【今日备餐】';
      const who = d.members && d.members.length
        ? '\n\n👥 ' + d.members.map(function (m) { return m.who; }).join('、') + ' 点了单'
        : '';
      return head + '\n' + lines.join('\n') + who;
    },
  },
  {
    name: 'menu',
    // 菜单 / 有什么菜 / 能点什么
    test: /(菜单|有什么菜|能点啥|能点什么|菜谱|做点啥)/,
    run: async function (ctx) {
      const r = await callApi('/api/menu?uid=' + encodeURIComponent(ctx.uid), 'GET');
      const menu = (r && r.menu) || [];
      if (!menu.length) return '菜单还是空的，先去小程序里加几道菜吧。';
      const cats = (r && r.categories) || [];
      const byCat = {};
      menu.forEach(function (d) {
        const c = d.category || d.cat || '其他';
        (byCat[c] = byCat[c] || []).push(d.name);
      });
      const parts = cats.length ? cats : Object.keys(byCat);
      const body = parts.map(function (c) {
        const list = byCat[c] || [];
        if (!list.length) return '';
        return '【' + c + '】\n' + list.map(function (n) { return '· ' + n; }).join('  ');
      }).filter(Boolean).join('\n\n');
      return '📖 今日菜单\n\n' + body + '\n\n直接发菜名就能下单，比如「红烧肉 2份 少放糖」';
    },
  },
  {
    name: 'chef',
    // 我来做 / 我今天负责 / 抢厨
    test: /(我来(做|掌勺|当厨)|我(今天)?(当|做)厨|今天我做饭|接单|抢厨|我接)/,
    run: async function (ctx) {
      const r = await callApi('/api/family/chef', 'POST', { uid: ctx.uid });
      if (r && r.error) return '😢 ' + r.error;
      return '👨‍🍳 好的，今天你掌勺！\n\n去看看今天谁点了吧：「今天谁做菜」';
    },
  },
  {
    name: 'orders',
    // 我点了什么 / 我的点单
    test: /(我(点|要)了?什么|我的点单|我点了啥|我的订单)/,
    run: async function (ctx) {
      const r = await callApi('/api/orders?uid=' + encodeURIComponent(ctx.uid), 'GET');
      const list = Array.isArray(r) ? r : [];
      const mine = list.filter(function (o) { return o.uid === ctx.uid; });
      if (!mine.length) return '你今天还没下单呢 🍽\n\n发「菜单」看看能点什么。';
      const latest = mine[0];
      const items = (latest.items || []).map(function (i) {
        return '· ' + i.name + ' × ' + (i.qty || 1) + (i.note ? '（' + i.note + '）' : '');
      }).join('\n');
      return '🧾 你的点单（' + latest.status + '）\n' + items;
    },
  },
  {
    name: 'help',
    test: /(帮助|怎么用|能干嘛|help|功能|菜单列表)/,
    run: async function () {
      return [
        '👋 我是家庭点餐助手，能听懂这些话：',
        '',
        '· 「菜单」/「有什么菜」 → 看看今天能点什么',
        '· 「红烧肉 2份」 → 直接下单',
        '· 「今天谁做菜」 → 今日备餐进度',
        '· 「我来做」 → 认领今日厨师',
        '· 「我点了什么」 → 查自己的订单',
        '',
        '加菜时可以说「红烧肉 2份 少放糖」这样的备注。',
      ].join('\n');
    },
  },
];

// ============ 下单意图：解析「菜名 + 数量 + 备注」============
// 规则：把一句话拆成若干个菜品条目。
//   "红烧肉 2份"                →  [{name:'红烧肉',qty:2,note:''}]
//   "红烧肉2份 番茄炒蛋1份"      →  [{name:'红烧肉',qty:2},{name:'番茄炒蛋',qty:1}]
//   "鱼香肉丝少放辣"             →  [{name:'鱼香肉丝',qty:1,note:'少放辣'}]
//   "红烧肉 不要糖"              →  [{name:'红烧肉',qty:1,note:'不要糖'}]

// 数量单位：份/个/只/碗/盘/瓶/斤/棵/头/条
const UNIT_RE = '(?:份|个|只|碗|盘|瓶|斤|棵|头|条|杯|片|根|块)';
// 中文数字
const CN_NUM = { '一': 1, '两': 2, '俩': 2, '二': 2, '三': 3, '四': 4, '五': 5, '六': 6, '七': 7, '八': 8, '九': 9, '十': 10 };
function toNum(s) {
  if (!s) return 0;
  if (/^\d+$/.test(s)) return parseInt(s, 10);
  return CN_NUM[s] || 0;
}

// 备注模式：结尾的「不要辣」「少放糖」「多点盐」「不辣」等
const NOTE_PATTERNS = [
  /(不要|不加|别放|免)\s*([一-龥]{1,2})$/,
  /(少放|多放|加点|多加|少加|少留|多留|加)\s*([一-龥]{1,2})$/,
  /(不辣|微辣|特辣|变态辣|少盐|多盐|少糖|不甜|加糖|清淡|别太咸|不要太咸)$/,
];

// 尝试从 token 尾部剥离备注
// 返回 {name, note}：name 为空表示整块都是备注
function extractNote(token) {
  for (const re of NOTE_PATTERNS) {
    const m = token.match(re);
    if (m) {
      const note = m[0].trim();
      const name = token.slice(0, token.length - note.length).trim();
      // 剥离后名字空了 → 整块都是备注，不再尝试后续模式
      return { name: name, note: note };
    }
  }
  return null;
}

function parseDishList(text) {
  let s = String(text || '').trim();
  // 去掉开头的客套话
  s = s.replace(/^(我要|我想吃|想吃|来一份|来|帮我点|帮我|点一份|点)\s*/, '');

  const parts = s.split(/[\s,，、+＋和跟]+/).filter(Boolean);
  const items = [];
  let pendingQty = 0;   // 前面出现过光秃秃的数量词，如「2份 红烧肉」
  let pendingNote = ''; // 前面出现过光秃秃的备注

  parts.forEach(function (raw) {
    if (!raw) return;
    let token = raw;
    let qty = 0;
    let note = '';

    // 1) 拆出备注
    const nn = extractNote(token);
    if (nn) {
      if (nn.name) {
        // 「鱼香肉丝少放辣」：菜名 + 备注
        token = nn.name;
        note = nn.note;
      } else {
        // 整块都是备注：中文里修饰前面那道菜，优先回填给上一条
        const prev = items[items.length - 1];
        if (prev) {
          prev.note = prev.note ? prev.note + '，' + nn.note : nn.note;
        } else {
          pendingNote = nn.note;
        }
        return;
      }
    }

    // 2) 拆出数量：尾部「红烧肉2份」/ 头部「2份红烧肉」
    let m = token.match(new RegExp('^(.+?)(\\d+|' + Object.keys(CN_NUM).join('|') + ')\\s*' + UNIT_RE + '$'));
    if (m) {
      token = m[1].trim();
      qty = toNum(m[2]);
    } else {
      m = token.match(new RegExp('^(\\d+|' + Object.keys(CN_NUM).join('|') + ')\\s*' + UNIT_RE + '?(.*)$'));
      if (m && m[2] && m[2].trim()) {
        qty = toNum(m[1]);
        token = m[2].trim();
      } else if (m && !m[2]) {
        // 整块只有数量（split 把它单独切出来了）：「红烧肉 2份」
        const prev = items[items.length - 1];
        if (prev) {
          // 数量跟在菜名后面 → 修饰前一道菜
          prev.qty = toNum(m[1]) || prev.qty;
          return;
        }
        // 没有前菜 → 留给下一道菜（「2份 红烧肉」）
        pendingQty = toNum(m[1]);
        return;
      }
    }

    if (!token) {
      if (qty) pendingQty = qty;
      if (note) pendingNote = note;
      return;
    }

    items.push({
      name: token.trim(),
      qty: qty || pendingQty || 1,
      note: note || pendingNote,
    });
    pendingQty = 0;
    pendingNote = '';
  });
  return items;
}

// 从菜单里匹配菜名（支持模糊：包含即可）
function matchMenu(menu, wanted) {
  const lower = wanted.toLowerCase();
  let hit = menu.find(function (d) { return d.name === wanted; });
  if (hit) return hit;
  hit = menu.find(function (d) { return d.name.toLowerCase() === lower; });
  if (hit) return hit;
  hit = menu.find(function (d) { return d.name.indexOf(wanted) >= 0 || wanted.indexOf(d.name) >= 0; });
  return hit || null;
}

async function tryOrder(ctx) {
  const mr = await callApi('/api/menu?uid=' + encodeURIComponent(ctx.uid), 'GET');
  const menu = (mr && mr.menu) || [];
  if (!menu.length) return null;

  const parsed = parseDishList(ctx.text);
  if (!parsed.length) return null;

  const matched = [];
  const missing = [];
  parsed.forEach(function (p) {
    const hit = matchMenu(menu, p.name);
    if (hit) matched.push({ dish: hit, qty: p.qty, note: p.note });
    else missing.push(p.name);
  });

  // 一个都没匹配上 → 不是下单意图
  if (!matched.length) return null;

  const items = matched.map(function (x) {
    return {
      id: x.dish.id, name: x.dish.name, price: x.dish.price,
      qty: x.qty, emoji: x.dish.emoji || '🍽', image: x.dish.image || '',
      hidePrice: !!x.dish.hidePrice, priceText: x.dish.priceText || '',
      note: x.note || '',
    };
  });
  const total = items.reduce(function (s, i) { return s + (Number(i.price) || 0) * i.qty; }, 0);
  const order = { who: ctx.nick || '家人', items: items, note: '', total: total };

  const r = await callApi('/api/orders', 'POST', { uid: ctx.uid, who: order.who, items: items, note: '', total: total });
  if (r && r.error) return '😢 下单失败：' + r.error;

  const names = items.map(function (i) { return i.name + ' × ' + i.qty; }).join('、');
  let out = '✅ 已下单：' + names + '\n\n今天一共 ' + items.length + ' 道菜，等大厨开工吧 👨‍🍳';
  if (missing.length) out += '\n\n（没在菜单里找到：' + missing.join('、') + '）';
  return out;
}

// ============ LLM 兜底（可选）============
// 没配 LLM_BASE / LLM_KEY 就不启用，规则层已能覆盖大部分日常用法。
const LLM_BASE = process.env.LLM_BASE || '';
const LLM_KEY = process.env.LLM_KEY || '';
const LLM_MODEL = process.env.LLM_MODEL || 'gpt-4o-mini';

async function llmFallback(ctx) {
  if (!LLM_BASE || !LLM_KEY) {
    return '🤔 我还没听懂。可以试试：\n· 「菜单」\n· 「今天谁做菜」\n· 「红烧肉 2份」\n· 发「帮助」看完整用法';
  }
  const prompt = [
    '你是「家庭点餐」微信/QQ 机器人的语言理解模块。',
    '把用户这句话转成 JSON，只输出 JSON，不要解释。',
    '格式：{"intent":"order|kitchen|menu|chef|orders|chat","items":[{"name":"菜名","qty":2,"note":"备注"}]}',
    'intent 为 order 时 items 填解析出的菜品；其他 intent 时 items 为空数组。',
    '用户消息：' + ctx.text,
  ].join('\n');
  try {
    const r = await fetch(LLM_BASE.replace(/\/$/, '') + '/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + LLM_KEY },
      body: JSON.stringify({
        model: LLM_MODEL, temperature: 0,
        messages: [{ role: 'user', content: prompt }],
      }),
    });
    const j = await r.json();
    const raw = (j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content) || '';
    const obj = JSON.parse(raw.replace(/```json|```/g, '').trim());
    if (obj.intent === 'order' && Array.isArray(obj.items) && obj.items.length) {
      const saved = ctx.text;
      ctx.text = obj.items.map(function (i) {
        return i.name + ' ' + (i.qty || 1) + (i.note ? ' ' + i.note : '');
      }).join(' ');
      const out = await tryOrder(ctx);
      ctx.text = saved;
      return out;
    }
    if (obj.intent === 'kitchen') return (await RULES[0].run(ctx));
    if (obj.intent === 'menu') return (await RULES[1].run(ctx));
    if (obj.intent === 'chef') return (await RULES[2].run(ctx));
    if (obj.intent === 'orders') return (await RULES[4].run(ctx));
    return '🤖 ' + (LLM_MODEL) + ' 收到啦，但还没学会这个。你可以说「帮助」。';
  } catch (e) {
    return '🤔 我还没听懂。可以试试：\n· 「菜单」\n· 「今天谁做菜」\n· 「红烧肉 2份」';
  }
}

// ============ 主入口 ===========
async function handleMessage(ctx) {
  const text = String(ctx.text || '').trim();
  if (!text) return { text: '' };

  ctx.text = text;

  // 1. 规则意图
  for (const rule of RULES) {
    if (rule.test.test(text)) {
      try { return { text: await rule.run(ctx) }; }
      catch (e) { return { text: '😢 出错了：' + (e.message || e) }; }
    }
  }

  // 2. 下单意图（需要拿菜单才能判断）
  try {
    const ordered = await tryOrder(ctx);
    if (ordered) return { text: ordered };
  } catch (e) { /* 落到 LLM */ }

  // 3. LLM 兜底
  return { text: await llmFallback(ctx) };
}

module.exports = { handleMessage, callApi, parseDishList };
