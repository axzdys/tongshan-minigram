// recipe-supabase.js
// 自建 Supabase 菜谱库查询（只读）：给「补菜谱」提供优先来源。
// 这里只做网络查询 + 把一行数据映射成 recipeIntro 文本，不保存数据；
// 查到后由调用方写进菜品数据的 recipeIntro 字段落库，运行时不再依赖 Supabase。
//
// 环境变量：SUPABASE_URL / SUPABASE_ANON_KEY（云函数 / 自托管都在 process.env 里读）。
// 不要用 service_role key —— anon key + 只读 RLS 就够，且只在服务端使用。
//
// 两端（云函数 / 自托管）文件必须保持一致（cp 后 diff）。

var CACHE = {};
var CACHE_TTL = 10 * 60 * 1000;   // 查到：缓存 10 分钟
var NEG_TTL = 2 * 60 * 1000;      // 没查到：2 分钟内不再打（避免后台反复请求）

function envConfig() {
  return {
    url: String(process.env.SUPABASE_URL || '').trim().replace(/\/+$/, ''),
    key: String(process.env.SUPABASE_ANON_KEY || '').trim()
  };
}

function trimCache() {
  var keys = Object.keys(CACHE);
  if (keys.length <= 200) return;
  keys.sort(function (a, b) { return CACHE[a].at - CACHE[b].at; });
  for (var i = 0; i < keys.length - 150; i++) delete CACHE[keys[i]];
}

function pick(row, keys) {
  for (var i = 0; i < keys.length; i++) {
    var v = row[keys[i]];
    if (v !== null && v !== undefined && String(v).trim() !== '') return v;
  }
  return '';
}

function cellText(x) {
  if (x === null || x === undefined) return '';
  if (typeof x === 'string') return x.trim();
  if (typeof x === 'number') return String(x);
  if (typeof x === 'object') {
    // 对象数组：{ name, amount } / { text } / { step }
    var name = x.name || x.ingredient || x.item || x.title || x.text || x.step || '';
    var amount = x.amount || x.qty || x.quantity || x.value || '';
    return String(name + (amount ? ' ' + amount : '')).trim();
  }
  return String(x).trim();
}

// 库里的文本末尾常混有 OCR 残字（如「45盐煎41肉」「品豆腐204“」）：最后一句号后如果只跟几个字符就砍掉
function stripTailJunk(s) {
  var t = String(s === null || s === undefined ? '' : s).trim();
  var m = t.match(/^(.*[。！？!?])[^。！？!?]{1,12}$/);
  return m ? m[1].trim() : t;
}

// 食材：数组直接用；字符串按换行 / 分号 / 句号 / 顿号拆
function splitIngredients(v) {
  if (Array.isArray(v)) return v.map(function (x) { return stripTailJunk(cellText(x)); }).filter(Boolean);
  return String(v === null || v === undefined ? '' : v)
    .split(/[\n；;。、]+/).map(function (s) { return stripTailJunk(s).trim(); }).filter(Boolean);
}

// 步骤：数组直接用；字符串支持换行/分号分隔，也支持 (1)(2)（1）（2） 或 1. 2. 这类行内序号
function splitSteps(v) {
  if (Array.isArray(v)) return v.map(function (x) { return stripTailJunk(cellText(x)); }).filter(Boolean);
  var s = stripTailJunk(String(v === null || v === undefined ? '' : v).trim());
  if (!s) return [];
  var parts = s.split(/[\n；;]+/).map(function (x) { return x.trim(); }).filter(Boolean);
  if (parts.length >= 2) return parts;
  // 括号序号：(1) / （1）；不会误伤「川盐(2克)」这种括号里带字的用量
  var s2 = s.replace(/[（(]\s*(\d{1,2})\s*[)）]\s*/g, '\n$1. ');
  // 普通序号：1. / 1、 / 1)
  s2 = s2.replace(/(^|[\s。])(\d{1,2})[.、)．]\s*/g, '\n$2. ');
  var numbered = s2.split('\n').map(function (x) { return x.trim(); }).filter(Boolean);
  if (numbered.length >= 2) return numbered;
  return parts;
}

// 支持 supabase 行里常见的列名（英文 / 中文都兼容），不同表结构不用改代码
function buildTextFromRow(row) {
  if (!row || typeof row !== 'object') return '';
  // 1) 库里本来就存了整理好的全文（带【食材】/【做法】）直接用
  var whole = pick(row, ['recipe_intro', 'recipeIntro', 'content', 'intro', '做法', 'method_text']);
  if (whole && /【\s*(食材|原料)\s*】/.test(String(whole)) && /【\s*(做法|步骤)\s*】/.test(String(whole))) {
    return String(whole).trim();
  }
  var ings = splitIngredients(pick(row, ['ingredients', 'ingredient', 'material', 'materials', '食材', '原料', '材料', '主料', '配料']));
  var steps = splitSteps(pick(row, ['steps', 'step', 'instructions', 'method', 'process', '做法', '制法', '步骤', '制作方法', '烹饪步骤', 'directions']));
  var tips = pick(row, ['tips', 'tip', 'notes', 'note', '小贴士', '贴士', '提示', '注意事项']);
  if (!steps.length) {
    // 没有可解析步骤：退而求其次用内容字段原文（至少让它能显示）
    return whole ? String(whole).trim() : '';
  }
  var out = [];
  if (ings.length) {
    out.push('【食材】');
    ings.forEach(function (x) { out.push('- ' + x); });
    out.push('');
  }
  out.push('【做法】');
  steps.forEach(function (s, i) {
    var t = String(s).replace(/^\s*(?:第?\s*\d+\s*[步、.．:：)]|[-•])\s*/, '');
    out.push((i + 1) + '. ' + t);
  });
  var tip = tips ? cellText(tips).replace(/\n+/g, ' ').trim() : '';
  if (tip) {
    out.push('');
    out.push('【小贴士】');
    out.push(tip);
  }
  return out.join('\n');
}

// 按菜名精确查一条：GET /rest/v1/recipes?name=eq.<菜名>&select=*&limit=1
// 返回 { text, from }；任何失败（没配环境变量 / 超时 / 非 2xx / 空结果）都返回空，不抛错。
function query(name, opts) {
  opts = opts || {};
  var nm = String(name || '').trim();
  if (!nm) return Promise.resolve({ text: '', from: '' });
  var e = envConfig();
  if (!e.url || !e.key) return Promise.resolve({ text: '', from: '' });

  var now = Date.now();
  var c = CACHE[nm];
  if (c && (now - c.at) < (c.text ? CACHE_TTL : NEG_TTL)) {
    return Promise.resolve({ text: c.text, from: c.text ? 'supabase' : '' });
  }

  var url = e.url + '/rest/v1/recipes?name=eq.' + encodeURIComponent(nm) + '&select=*&limit=1';
  var timeoutMs = opts.timeoutMs || 3000;
  return new Promise(function (resolve) {
    var done = false;
    function finish(text) {
      if (done) return;
      done = true;
      CACHE[nm] = { text: text || '', at: Date.now() };
      trimCache();
      resolve({ text: text || '', from: text ? 'supabase' : '' });
    }
    try {
      var mod = url.indexOf('https:') === 0 ? require('https') : require('http');
      var req = mod.get(url, {
        headers: {
          'apikey': e.key,
          'Authorization': 'Bearer ' + e.key,
          'Accept': 'application/json'
        }
      }, function (res) {
        var chunks = [];
        res.on('data', function (b) { chunks.push(b); });
        res.on('error', function () { finish(''); });
        res.on('end', function () {
          if (res.statusCode < 200 || res.statusCode >= 300) {
            console.log('[supabase] http ' + res.statusCode + ' for ' + nm);
            return finish('');
          }
          try {
            var arr = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            var row = Array.isArray(arr) ? arr[0] : null;
            finish(row ? buildTextFromRow(row) : '');
          } catch (err) {
            console.log('[supabase] bad json for ' + nm);
            finish('');
          }
        });
      });
      req.on('error', function (err) {
        console.log('[supabase] request error for ' + nm + ': ' + ((err && err.message) || ''));
        finish('');
      });
      req.setTimeout(timeoutMs, function () {
        try { req.destroy(); } catch (e) { /* 忽略 */ }
        console.log('[supabase] timeout for ' + nm);
        finish('');
      });
    } catch (err) {
      finish('');
    }
  });
}

function resetCache() { CACHE = {}; FACETS = null; FACETS_AT = 0; }

// ===== 菜谱数据库浏览（设置页「菜谱数据库」）：列表 / 搜索 / 按 id 看做法 =====
// 同样只返回可公开的菜品数据；key 只存在服务端环境变量里。

// 通用 GET：返回 { ok, json, headers }；失败/超时返回 { ok:false }，不抛错
function requestJson(qs, opts) {
  opts = opts || {};
  var e = envConfig();
  if (!e.url || !e.key) return Promise.resolve({ ok: false });
  var timeoutMs = opts.timeoutMs || 6000;
  return new Promise(function (resolve) {
    var done = false;
    function finish(val) { if (done) return; done = true; resolve(val || { ok: false }); }
    try {
      var mod = e.url.indexOf('https:') === 0 ? require('https') : require('http');
      var req = mod.get(e.url + '/rest/v1/recipes?' + qs, {
        headers: {
          'apikey': e.key,
          'Authorization': 'Bearer ' + e.key,
          'Accept': 'application/json',
          'Prefer': 'count=exact'
        }
      }, function (res) {
        var chunks = [];
        res.on('data', function (b) { chunks.push(b); });
        res.on('error', function () { finish({ ok: false }); });
        res.on('end', function () {
          if (res.statusCode < 200 || res.statusCode >= 300) {
            console.log('[supabase] db http ' + res.statusCode);
            return finish({ ok: false });
          }
          try {
            finish({ ok: true, json: JSON.parse(Buffer.concat(chunks).toString('utf8')), headers: res.headers || {} });
          } catch (err) {
            console.log('[supabase] db bad json');
            finish({ ok: false });
          }
        });
      });
      req.on('error', function (err) {
        console.log('[supabase] db request error: ' + ((err && err.message) || ''));
        finish({ ok: false });
      });
      req.setTimeout(timeoutMs, function () {
        try { req.destroy(); } catch (e2) { /* 忽略 */ }
        console.log('[supabase] db timeout');
        finish({ ok: false });
      });
    } catch (err) {
      finish({ ok: false });
    }
  });
}

// 列表 + 搜索 + 筛选：keyword 走 name ilike；cuisine/book/category 走 eq；分页 limit（最多 50）/ offset
// 返回 { items:[{id,name,book,cuisine,category,page}], total, hasMore }
function list(opts) {
  opts = opts || {};
  // 清掉 PostgREST 过滤语法字符，避免关键词把查询搞坏
  var keyword = String(opts.keyword || '').trim().replace(/[%*(),\\]/g, ' ').trim().slice(0, 20);
  var cuisine = String(opts.cuisine || '').trim().slice(0, 20);
  var book = String(opts.book || '').trim().slice(0, 60);
  var category = String(opts.category || '').trim().slice(0, 20);
  var limit = Math.max(1, Math.min(50, Number(opts.limit) || 30));
  var offset = Math.max(0, Number(opts.offset) || 0);
  var qs = 'select=id,name,book,cuisine,category,page&order=id.asc&limit=' + limit + '&offset=' + offset;
  if (keyword) qs += '&name=ilike.*' + encodeURIComponent(keyword) + '*';
  if (cuisine) qs += '&cuisine=eq.' + encodeURIComponent(cuisine);
  if (book) qs += '&book=eq.' + encodeURIComponent(book);
  if (category) qs += '&category=eq.' + encodeURIComponent(category);
  return requestJson(qs, { timeoutMs: opts.timeoutMs || 6000 }).then(function (r) {
    var items = [];
    var total = 0;
    if (r && r.ok && Array.isArray(r.json)) {
      items = r.json.map(function (row) {
        return {
          id: String(row.id == null ? '' : row.id),
          name: String(row.name || ''),
          book: String(row.book || ''),
          cuisine: String(row.cuisine || ''),
          category: String(row.category || ''),
          page: row.page == null ? '' : String(row.page)
        };
      }).filter(function (x) { return x.id && x.name; });
      var h = r.headers || {};
      var cr = String(h['content-range'] || h['Content-Range'] || '');
      var m = cr.match(/\/(\d+)\s*$/);
      if (m) total = Number(m[1]) || 0;
    }
    if (!total) total = items.length;
    return { items: items, total: total, hasMore: (offset + items.length) < total };
  });
}

// 筛选项（菜系 / 书 / 分类）从库里 distinct 后缓存：不写死，导新书自动出现新选项
var FACETS = null;
var FACETS_AT = 0;
function facets(opts) {
  if (FACETS && (Date.now() - FACETS_AT) < CACHE_TTL) return Promise.resolve(FACETS);
  // 217 条小表一次取轻字段；后续增量导入若超过 1000 道再考虑分页/物化视图
  return requestJson('select=cuisine,book,category&order=id.asc&limit=1000', { timeoutMs: (opts && opts.timeoutMs) || 6000 }).then(function (r) {
    var out = { cuisines: [], books: [], categories: [] };
    if (r && r.ok && Array.isArray(r.json)) {
      var seen = {};
      r.json.forEach(function (row) {
        // 用独立标记集合避免不同字段同名互相影响
        var addTo = function (key, arr, v) {
          var s = String(v == null ? '' : v).trim();
          if (!s) return;
          var k = key + '\u0001' + s;
          if (seen[k]) return;
          seen[k] = 1;
          arr.push(s);
        };
        addTo('cuisine', out.cuisines, row.cuisine);
        addTo('book', out.books, row.book);
        addTo('category', out.categories, row.category);
      });
    }
    FACETS = out;
    FACETS_AT = Date.now();
    return out;
  });
}

// 按 id 查单道菜：返回 { id, name, book, cuisine, category, intro, page, text }，text 就是 recipeIntro 格式
function get(id, opts) {
  var rid = String(id || '').trim().replace(/[^A-Za-z0-9_\-]/g, '').slice(0, 60);
  if (!rid) return Promise.resolve({ id: '', name: '', book: '', cuisine: '', category: '', intro: '', page: '', text: '' });
  var ck = 'id:' + rid;
  var c = CACHE[ck];
  if (c && (Date.now() - c.at) < CACHE_TTL) {
    var cached = JSON.parse(c.text);
    return Promise.resolve({
      id: rid, name: cached.name, book: cached.book, cuisine: cached.cuisine || '',
      category: cached.category || '', intro: cached.intro || '', page: cached.page, text: cached.text
    });
  }
  var qs = 'id=eq.' + encodeURIComponent(rid) + '&select=*&limit=1';
  return requestJson(qs, { timeoutMs: (opts && opts.timeoutMs) || 6000 }).then(function (r) {
    var row = (r && r.ok && Array.isArray(r.json)) ? r.json[0] : null;
    if (!row) return { id: rid, name: '', book: '', cuisine: '', category: '', intro: '', page: '', text: '' };
    var out = {
      id: rid,
      name: String(row.name || ''),
      book: String(row.book || ''),
      cuisine: String(row.cuisine || ''),
      category: String(row.category || ''),
      intro: stripTailJunk(String(row.intro || '').trim()),
      page: row.page == null ? '' : String(row.page),
      text: buildTextFromRow(row)
    };
    CACHE[ck] = { text: JSON.stringify({
      name: out.name, book: out.book, cuisine: out.cuisine, category: out.category,
      intro: out.intro, page: out.page, text: out.text
    }), at: Date.now() };
    trimCache();
    return out;
  });
}

module.exports = {
  query: query,
  list: list,
  facets: facets,
  get: get,
  buildTextFromRow: buildTextFromRow,
  resetCache: resetCache
};
