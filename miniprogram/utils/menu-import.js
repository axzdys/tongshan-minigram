// utils/menu-import.js
// 文件批量导入菜品 + 菜谱：纯解析，不碰存储。
// 支持 4 种格式：JSON / CSV / TSV（表格，推荐）/ TXT（【菜名】分段，适合直接写做法）。
// 输出 { items, errors, format, count }，由 order-store.importDishes 负责落库。

var MAX_TEXT = 1024 * 1024;   // 1MB
var MAX_ROWS = 200;           // 一次最多 200 道，防止一次写爆

var RAW_HEADERS = {
  '菜名': 'name', '菜品': 'name', '名称': 'name', '菜': 'name', 'name': 'name', 'dish': 'name', 'title': 'name',
  '分类': 'category', '类别': 'category', 'category': 'category', 'cat': 'category', 'type': 'category',
  '价格': 'price', '价钱': 'price', '单价': 'price', 'price': 'price',
  '描述': 'desc', '简介': 'desc', '备注': 'desc', 'desc': 'desc', 'description': 'desc',
  '图片': 'image', '图片链接': 'image', '图片地址': 'image', 'image': 'image', 'img': 'image',
  '菜谱内容': 'recipeIntro', '菜谱': 'recipeIntro', '做法': 'recipeIntro',
  '食材步骤': 'recipeIntro', '做法步骤': 'recipeIntro', 'recipe': 'recipeIntro',
  'recipeintro': 'recipeIntro', 'content': 'recipeIntro', 'steps': 'recipeIntro',
  '菜谱链接': 'recipeUrl', '外部链接': 'recipeUrl', '链接': 'recipeUrl', '网址': 'recipeUrl',
  'url': 'recipeUrl', 'recipeurl': 'recipeUrl', 'link': 'recipeUrl',
  '表情': 'emoji', '图标': 'emoji', 'emoji': 'emoji',
  '价格文案': 'priceText', 'pricetext': 'priceText'
};

function normHeader(s) {
  return String(s == null ? '' : s)
    .replace(/^\ufeff/, '').trim().toLowerCase()
    .replace(/[\s_\-–—（）()【】\[\]:：*"']/g, '');
}

var HEADER_MAP = {};
Object.keys(RAW_HEADERS).forEach(function (k) { HEADER_MAP[normHeader(k)] = RAW_HEADERS[k]; });

// 模板文本：小程序里点「复制模板」直接给到剪贴板 / 粘贴框
var TEMPLATE_CSV = [
  '菜名,分类,价格,描述,菜谱内容,菜谱链接',
  '红烧肉,家常菜,28,肥而不腻,"【食材】\n- 五花肉 500克\n- 冰糖 25克\n\n【做法】\n1. 焯水\n2. 炒糖色\n3. 小火炖 50 分钟\n4. 大火收汁",',
  '番茄炒蛋,家常菜,12,,"【食材】\n- 番茄 2个\n- 鸡蛋 3个\n\n【做法】\n1. 炒蛋盛出\n2. 番茄炒出汁\n3. 回锅拌匀",'
].join('\n');

var TEMPLATE_TXT = [
  '【红烧肉】',
  '分类：家常菜',
  '描述：肥而不腻',
  '食材：五花肉 500克、冰糖 25克',
  '做法：',
  '1. 冷水下锅焯水，捞出洗净',
  '2. 小火炒糖色，下肉块上色',
  '3. 加热水没过，小火炖 50 分钟',
  '4. 大火收汁到浓稠',
  '',
  '【番茄炒蛋】',
  '分类：家常菜',
  '食材：番茄 2个、鸡蛋 3个',
  '做法：',
  '1. 鸡蛋打散炒到刚凝固盛出',
  '2. 番茄炒出汁，加盐和糖',
  '3. 倒回鸡蛋翻匀，撒葱花'
].join('\n');

var TEMPLATE_JSON = JSON.stringify([
  { name: '红烧肉', category: '家常菜', price: 28, desc: '肥而不腻', recipeIntro: '【食材】\n- 五花肉 500克\n\n【做法】\n1. 焯水\n2. 炒糖色\n3. 炖 50 分钟' },
  { name: '番茄炒蛋', category: '家常菜', price: 12, recipeIntro: '【食材】\n- 番茄 2个\n- 鸡蛋 3个\n\n【做法】\n1. 炒蛋盛出\n2. 炒番茄出汁\n3. 回锅拌匀' }
], null, 2);

// 标准 CSV 解析：支持引号、字段内逗号、字段内换行、双引号转义
function splitDelimited(text, delim) {
  var rows = [], row = [], field = '', quoted = false, i = 0;
  while (i < text.length) {
    var c = text.charAt(i);
    if (quoted) {
      if (c === '"') {
        if (text.charAt(i + 1) === '"') { field += '"'; i += 2; continue; }
        quoted = false; i++; continue;
      }
      field += c; i++; continue;
    }
    if (c === '"' && field === '') { quoted = true; i++; continue; }
    if (c === delim) { row.push(field); field = ''; i++; continue; }
    if (c === '\n' || c === '\r') {
      if (c === '\r' && text.charAt(i + 1) === '\n') i++;
      row.push(field); rows.push(row); row = []; field = ''; i++; continue;
    }
    field += c; i++;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  return rows.filter(function (r) {
    return r.some(function (cell) { return String(cell).trim() !== ''; });
  });
}

function toRowsFromTable(text, filename) {
  var firstLine = text.split(/\r?\n/).filter(function (l) { return l.trim() !== ''; })[0] || '';
  var delim = (firstLine.indexOf('\t') >= 0 || /\.tsv$/i.test(filename)) ? '\t' : ',';
  var rows = splitDelimited(text, delim);
  if (!rows.length) return { rows: [], format: delim === '\t' ? 'TSV' : 'CSV' };
  var head = rows[0].map(normHeader);
  // 判定表头：第一列必须是「菜名」类，或者至少两列是认识的表头。
  // 只认「任意一列像表头」会把「凉菜,做法」这种第一行数据误吃成表头。
  var knownCount = head.filter(function (h) { return !!HEADER_MAP[h]; }).length;
  var known = HEADER_MAP[head[0]] === 'name' || knownCount >= 2;
  var names = known ? head : ['name', 'category', 'recipeIntro'];
  var body = known ? rows.slice(1) : rows;
  // 手写的表格常把多行做法直接回车换行（没加引号），把这种「续行」并回菜谱内容列
  var recipeIdx = -1;
  names.forEach(function (n, i) {
    if ((HEADER_MAP[n] || n) === 'recipeIntro') recipeIdx = i;
  });
  if (recipeIdx >= 0) {
    var merged = [];
    body.forEach(function (cells) {
      var single = cells.length === 1 ? String(cells[0] || '') : '';
      var looksLikeStep = /^\s*(?:\d+\s*[\.、)]|[-•]|【|食材\s*[:：]|做法\s*[:：]|小贴士)/.test(single);
      if (looksLikeStep && merged.length) {
        var prev = merged[merged.length - 1];
        while (prev.length < names.length) prev.push('');
        prev[recipeIdx] = String(prev[recipeIdx] || '') + '\n' + single.replace(/^\s+/, '');
        return;
      }
      merged.push(cells.slice());
    });
    body = merged;
  }
  var out = body.map(function (cells, idx) {
    var raw = { __row: idx + (known ? 2 : 1) };
    names.forEach(function (key, i) {
      if (!key) return;
      var field = HEADER_MAP[key] || key;
      raw[field] = cells[i] == null ? '' : cells[i];
    });
    return raw;
  });
  return { rows: out, format: delim === '\t' ? 'TSV' : 'CSV' };
}

function toRowsFromTxt(text) {
  var lines = text.replace(/\r\n/g, '\n').split('\n');
  var out = [], cur = null;
  var META = [
    [/^分类\s*[:：]\s*(.*)$/, 'category'],
    [/^类别\s*[:：]\s*(.*)$/, 'category'],
    [/^价格\s*[:：]\s*(.*)$/, 'price'],
    [/^描述\s*[:：]\s*(.*)$/, 'desc'],
    [/^简介\s*[:：]\s*(.*)$/, 'desc'],
    [/^图片\s*[:：]\s*(.*)$/, 'image'],
    [/^链接\s*[:：]\s*(.*)$/, 'recipeUrl'],
    [/^菜谱链接\s*[:：]\s*(.*)$/, 'recipeUrl'],
    [/^价格文案\s*[:：]\s*(.*)$/, 'priceText']
  ];
  // 「做法：」「菜谱：」这类是段落标记，不是正文：冒号后面有内容就只留内容，
  // 没内容就当作「下面几行都是做法」的起头，免得菜谱内容里挂一行孤零零的「做法：」。
  var RECIPE_MARK = /^(做法|菜谱|菜谱内容|步骤|食谱|食材步骤|做法步骤)\s*[:：]\s*(.*)$/;
  lines.forEach(function (line, idx) {
    var m = line.match(/^\s*【(.+?)】\s*$/);
    if (m) {
      cur = { name: m[1], __recipe: [], __row: idx + 1 };
      out.push(cur);
      return;
    }
    if (!cur) return;
    var isMeta = false;
    for (var i = 0; i < META.length; i++) {
      var mm = line.match(META[i][0]);
      if (mm) { cur[META[i][1]] = mm[1].trim(); isMeta = true; break; }
    }
    if (!isMeta) {
      var rm = line.match(RECIPE_MARK);
      if (rm) {
        if (rm[2].trim()) cur.__recipe.push(rm[2].trim());
      } else {
        cur.__recipe.push(line);
      }
    }
  });
  return {
    rows: out.map(function (r) {
      var recipe = r.__recipe.join('\n').replace(/^\n+|\n+$/g, '');
      delete r.__recipe;
      r.recipeIntro = recipe;
      return r;
    }),
    format: 'TXT'
  };
}

function toRowsFromJson(text) {
  var parsed = JSON.parse(text);
  var list = Array.isArray(parsed) ? parsed
    : (Array.isArray(parsed.dishes) ? parsed.dishes
      : (Array.isArray(parsed.menu) ? parsed.menu
        : (Array.isArray(parsed.items) ? parsed.items : [parsed])));
  return {
    rows: list.map(function (obj, i) {
      var raw = { __row: i + 1 };
      Object.keys(obj || {}).forEach(function (k) {
        var f = HEADER_MAP[normHeader(k)] || normHeader(k);
        raw[f] = obj[k];
      });
      return raw;
    }),
    format: 'JSON'
  };
}

function safeUrl(u, allowUpload) {
  var s = String(u == null ? '' : u).trim();
  if (!s) return '';
  if (/^https?:\/\//i.test(s) || /^cloud:\/\//i.test(s)) return s.slice(0, 500);
  if (allowUpload && /^\/uploads\//.test(s)) return s.slice(0, 500);
  return '';
}

function normalizeItem(raw, errors) {
  var row = raw.__row || 0;
  var name = String(raw.name == null ? '' : raw.name).trim().slice(0, 20);
  if (!name) { errors.push('第 ' + row + ' 行：菜名为空，已跳过'); return null; }

  var recipeIntro = String(raw.recipeIntro == null ? '' : raw.recipeIntro)
    .replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim().slice(0, 3000);

  var item = {
    name: name,
    category: String(raw.category == null ? '' : raw.category).trim().slice(0, 12),
    desc: String(raw.desc == null ? '' : raw.desc).trim().slice(0, 60),
    emoji: String(raw.emoji == null ? '' : raw.emoji).trim().slice(0, 4),
    priceText: String(raw.priceText == null ? '' : raw.priceText).trim().slice(0, 20),
    recipeIntro: recipeIntro
  };
  var p = Number(raw.price);
  item.price = (raw.price === '' || raw.price == null || isNaN(p) || p < 0) ? 0 : Math.min(p, 99999);

  if (raw.image != null && String(raw.image).trim()) {
    var img = safeUrl(raw.image, true);
    if (img) item.image = img;
    else errors.push('第 ' + row + ' 行「' + name + '」：图片地址不合法，已忽略');
  }
  if (raw.recipeUrl != null && String(raw.recipeUrl).trim()) {
    var link = safeUrl(raw.recipeUrl, false);
    if (link) item.recipeUrl = link;
    else errors.push('第 ' + row + ' 行「' + name + '」：菜谱链接只能是 http(s) 网址，已忽略');
  }
  return item;
}

// 主入口：parse(text, filename) → { items, errors, format, count }
function parse(text, filename) {
  var s = String(text == null ? '' : text).replace(/^\ufeff/, '');
  var file = String(filename || '');
  if (!s.trim()) throw new Error('文件是空的，或没有读到内容');
  if (s.length > MAX_TEXT) throw new Error('文件超过 1MB，请拆成几个文件导入');

  var trimmed = s.trim();
  var result;
  if (/\.json$/i.test(file) || trimmed.charAt(0) === '[' || trimmed.charAt(0) === '{') {
    try { result = toRowsFromJson(trimmed); }
    catch (e) { throw new Error('JSON 格式不对：' + (e.message || '解析失败')); }
  } else if (/\.txt$/i.test(file) || /^\s*【.+?】/.test(s)) {
    result = toRowsFromTxt(s);
  } else {
    result = toRowsFromTable(s, file);
  }

  if (!result.rows.length) throw new Error('没解析出任何菜品，检查一下格式或表头');
  if (result.rows.length > MAX_ROWS) {
    throw new Error('一次最多导入 ' + MAX_ROWS + ' 道菜（当前 ' + result.rows.length + ' 道），请拆分文件');
  }

  var errors = [];
  var items = [];
  result.rows.forEach(function (raw) {
    var item = normalizeItem(raw, errors);
    if (item) items.push(item);
  });
  if (!items.length) throw new Error('没有有效菜品：' + (errors[0] || '每道菜都要有菜名'));

  return { items: items, errors: errors, format: result.format, count: items.length };
}

module.exports = {
  parse: parse,
  TEMPLATE_CSV: TEMPLATE_CSV,
  TEMPLATE_TXT: TEMPLATE_TXT,
  TEMPLATE_JSON: TEMPLATE_JSON,
  MAX_ROWS: MAX_ROWS
};
