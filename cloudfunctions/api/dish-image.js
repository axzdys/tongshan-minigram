// 菜品图片「相关性」工具：换源解析 + 标题打分 + 图片本体校验
// 云函数与自托管各一份，内容必须一致（改一个就 cp 另一个）。
// 纯函数、不联网、不依赖 wx-server-sdk —— 只吃字符串和 Buffer，方便离线单测。

// ---------- 一、归一化与相关性打分 ----------

// 去掉标点/空格/大小写差异，只留中英文数字，便于比较
function norm(s) {
  return String(s == null ? '' : s)
    .replace(/[\s\u3000]+/g, '')
    .replace(/[，。、；：！？（）()【】\[\]《》""''"'’‘·—－\-_/\\|,.;:!?~`@#$%^&*+=<>]+/g, '')
    .toLowerCase();
}

// 硬排除词：出现就一定不是这道菜的实拍（图标、素材、海报、包装…）
var HARD_NEG = [
  '图标', 'logo', '矢量', '素材', '简笔', '卡通', '动漫', '表情包', '表情', '海报', '宣传图',
  '菜单', '价目', '包装', '标签', '贴纸', '壁纸', '字体', '插画', '涂色', '线稿', '手绘',
  'ppt', '模板', '广告', 'banner', 'icon', 'clipart', 'vector', 'watermark', '二维码',
  '菜谱书', '封面', '教程封面', '视频封面', '游戏', '小说', '手游'
];

// 软扣分词：可能是这道菜，但图往往不是成品照（步骤图/食材图/带货图）
var SOFT_NEG = ['步骤', '食材', '配料', '配方', '教程', '视频', '截图', '开箱', '测评'];

// 加分词：成品照的强信号
var POS_PAT = /成品|实拍|出锅|装盘|一盘|家常|美食|菜谱|下厨房|美食杰|好吃|香/;

// 菜名里常见的「做法后缀」，用来生成核心词（红烧肉 → 肉）
var SUFFIX = ['炒蛋', '炒饭', '炒肉', '汤', '粥', '面', '饭', '饼', '包', '卷', '丝', '丁', '块', '片', '丸', '糕', '羹'];

function hardNeg(s) {
  for (var i = 0; i < HARD_NEG.length; i++) if (s.indexOf(HARD_NEG[i]) >= 0) return HARD_NEG[i];
  return '';
}

// 标题与菜名的相关性打分。分数越高越可信：
//   >=100  标题里有完整菜名
//   50~90  标题里有菜名的连续片段（至少 2 个字）
//   <40    基本跑偏，不作为候选
function scoreTitle(title, name) {
  var t = norm(title);
  var n = norm(name);
  if (!n) return 0;
  if (!t) return 0;                      // 平台没给标题：中性，排在命中之后
  var hit = hardNeg(t);
  if (hit) return -999;                  // 图标/素材类直接判死
  var s = 0;
  if (t.indexOf(n) >= 0) {
    s += 100;
  } else {
    var best = 0;
    for (var k = n.length - 1; k >= 2; k--) {
      for (var i = 0; i + k <= n.length; i++) {
        if (t.indexOf(n.substr(i, k)) >= 0) { best = k; break; }
      }
      if (best) break;
    }
    if (best >= 2) s += 30 + best * 10;
  }
  if (s <= 0) return s;                  // 完全不含菜名，别再叠加正负分
  for (var j = 0; j < SOFT_NEG.length; j++) if (t.indexOf(SOFT_NEG[j]) >= 0) s -= 25;
  if (POS_PAT.test(t)) s += 12;
  return s;
}

// 域名偏好：菜谱网站的图基本都是成品照；电商图多是包装/带货白底图
var GOOD_HOST = ['xiachufang', 'meishij', 'douguo', 'xiangha', 'meishichina', 'haochu', 'food', 'sohu', '163.com', 'reddit', 'wikimedia', 'wikipedia'];
var BAD_HOST = ['taobao', 'tmall', '1688', 'jd.com', 'pinduoduo', 'alibaba', 'zhaoshang', 'book', 'dangdang'];

function hostBonus(u) {
  var h = String(u || '').toLowerCase();
  for (var i = 0; i < BAD_HOST.length; i++) if (h.indexOf(BAD_HOST[i]) >= 0) return -35;
  for (var j = 0; j < GOOD_HOST.length; j++) if (h.indexOf(GOOD_HOST[j]) >= 0) return 12;
  return 0;
}

// 图源常给的 200px 缩略图地址 → 换成同站更大的版本，否则会被「最小边」校验挡掉
function upgradeUrl(u) {
  var s = String(u || '');
  // 豆果美食：/upload/caiku/x/200_abc.jpg 这种前缀就是 200px 宽
  s = s.replace(/\/(?:200|280)_/, '/600_');
  return s;
}

// 明显的垃圾图地址（头像/图标/占位图/动图）
function isJunkUrl(u) {
  var s = String(u || '').toLowerCase();
  if (/\.gif($|\?)/.test(s)) return true;
  return /logo|icon|sprite|avatar|emoji|placeholder|loading|blank\.|1x1|pixel|qrcode|erweima|watermark|banner|advert/.test(s);
}

// ---------- 二、三个图源的结果解析 ----------

function decodeEnt(s) {
  return String(s || '')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>').replace(/&amp;/g, '&')
    .replace(/\\u0026/g, '&').replace(/\\\//g, '/');
}

// 必应图片：每条结果是一个 <a class="iusc" m="{...murl...t...}">，
// 属性被 HTML 转义过。按 murl 切窗，在同一个窗里找 t（标题），才能一一对应。
function parseBing(html) {
  var text = String(html || '');
  var out = [];
  var re = /murl&quot;:&quot;(.+?)&quot;/g;
  var m;
  while ((m = re.exec(text)) !== null && out.length < 80) {
    var win = text.slice(m.index, m.index + 1500);
    var tm = win.match(/&quot;t&quot;:&quot;([\s\S]{0,300}?)&quot;/);
    out.push({ url: decodeEnt(m[1]), title: tm ? decodeEnt(tm[1]) : '' });
  }
  if (!out.length) {
    // 有些地区返回未转义的 JSON 片段
    var re2 = /"murl":"([^"]+?)"/g;
    while ((m = re2.exec(text)) !== null && out.length < 80) {
      var w2 = text.slice(m.index, m.index + 1500);
      var t2 = w2.match(/"t":"([\s\S]{0,300}?)"/);
      out.push({ url: decodeEnt(m[1]), title: t2 ? decodeEnt(t2[1]) : '' });
    }
  }
  return out;
}

// 百度图片：https://image.baidu.com/search/acjson?...&word=xx&pn=0&rn=30
// 搜狗不用了：对云函数/机房的 IP 直接返回 {"status":1,"info":"forbid"}。
function parseBaidu(json) {
  var items = (json && json.data) || [];
  return (items || []).map(function (it) {
    if (!it) return null;
    var title = String(it.fromPageTitleEnc || it.fromPageTitle || it.title || '')
      .replace(/<[^>]+>/g, '').replace(/\s+/g, ' ');
    return {
      url: it.middleURL || it.hoverURL || it.thumbURL || '',
      title: decodeEnt(title)
    };
  }).filter(function (x) { return x && x.url; });
}

// 360 图片：https://image.so.com/j?q=xx&src=srq&sn=0&pn=30
function parseSo360(json) {
  var items = (json && (json.list || (json.data && json.data.list))) || [];
  return (items || []).map(function (it) {
    var title = decodeEnt(String(it.title || it.name || '').replace(/<[^>]+>/g, ''));
    return { url: it.img || it.thumb || it.url || '', title: title };
  }).filter(function (x) { return !!x.url; });
}

// ---------- 三、图片本体校验（防止图不对题） ----------

// 从文件头读尺寸：不装依赖，自己认 JPEG / PNG / GIF / WebP
function probeSize(buf) {
  if (!buf || buf.length < 24) return null;
  // PNG：IHDR 里的宽高（大端）
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return { type: 'png', w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
  }
  // GIF
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) {
    return { type: 'gif', w: buf.readUInt16LE(6), h: buf.readUInt16LE(8) };
  }
  // WebP：VP8 / VP8L / VP8X 三种块头
  if (buf.length > 30 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') {
    var fmt = buf.toString('ascii', 12, 16);
    if (fmt === 'VP8 ') return { type: 'webp', w: buf.readUInt16LE(26) & 0x3fff, h: buf.readUInt16LE(28) & 0x3fff };
    if (fmt === 'VP8L') {
      var b = buf.readUInt32LE(21);
      return { type: 'webp', w: (b & 0x3fff) + 1, h: ((b >> 14) & 0x3fff) + 1 };
    }
    if (fmt === 'VP8X') return { type: 'webp', w: buf.readUIntLE(24, 3) + 1, h: buf.readUIntLE(27, 3) + 1 };
    return { type: 'webp', w: 0, h: 0 };
  }
  // JPEG：扫到 SOFn 段取宽高
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    var i = 2;
    while (i < buf.length - 9) {
      if (buf[i] !== 0xff) { i++; continue; }
      var mk = buf[i + 1];
      if (mk === 0xd8 || mk === 0x01 || (mk >= 0xd0 && mk <= 0xd7)) { i += 2; continue; }
      var len = buf.readUInt16BE(i + 2);
      if (!len || len < 2) { i += 2; continue; }
      if (mk >= 0xc0 && mk <= 0xcf && mk !== 0xc4 && mk !== 0xc8 && mk !== 0xcc) {
        return { type: 'jpeg', h: buf.readUInt16BE(i + 5), w: buf.readUInt16BE(i + 7) };
      }
      i += 2 + len;
    }
    return { type: 'jpeg', w: 0, h: 0 };
  }
  return null;
}

var MIN_SIDE = 240;          // 太小的是表情/缩略图
var MAX_SIDE = 5200;         // 太大上传慢
var MIN_BYTES = 12 * 1024;   // 12KB 以下多半是图标/占位
var MAX_BYTES = 360 * 1024; // 360KB：菜单列表里只有 96rpx(≈48px)，1.2MB 原图纯属浪费流量、首屏要等好几秒
var MIN_RATIO = 0.55;        // 太窄太高的长图
var MAX_RATIO = 2.0;         // 超宽横幅

// 返回 { ok, reason, w, h, type }
function checkImage(buf) {
  if (!buf || !buf.length) return { ok: false, reason: '空文件' };
  if (buf.length < MIN_BYTES) return { ok: false, reason: '太小' };
  if (buf.length > MAX_BYTES) return { ok: false, reason: '太大' };
  var sz = probeSize(buf);
  if (!sz || !sz.type) return { ok: false, reason: '不是图片' };
  if (sz.type === 'gif') return { ok: false, reason: '动图' };
  if (!sz.w || !sz.h) return { ok: false, reason: '读不到尺寸' };
  var mn = Math.min(sz.w, sz.h), mx = Math.max(sz.w, sz.h);
  if (mn < MIN_SIDE) return { ok: false, reason: '分辨率太低' };
  if (mx > MAX_SIDE) return { ok: false, reason: '分辨率过高' };
  var ratio = sz.w / sz.h;
  if (ratio > MAX_RATIO || ratio < MIN_RATIO) return { ok: false, reason: '长宽比不对', w: sz.w, h: sz.h };
  return { ok: true, w: sz.w, h: sz.h, type: sz.type };
}

// ---------- 四、候选排序 ----------

var THRESHOLD = 40;

// list: [{url,title}]  avoid: 已展示过的原图地址  need: 要几张
function keyOf(u) {
  return String(u || '').replace(/[?#].*$/, '').replace(/^https?:\/\//, '').toLowerCase();
}

function rankCandidates(list, name, avoid, need) {
  var seen = {};
  // 「换一批」的去重要按 key 比，不能只比完整 URL：
  // 同一张图常带不同的 ?w= / &from= 参数，只比原串会重复出现同一张。
  (avoid || []).forEach(function (u) { seen[keyOf(u)] = 1; });
  var scored = [];
  (list || []).forEach(function (it) {
    var u = upgradeUrl(String((it && it.url) || '').trim().replace(/^\/\//, 'https://'));
    if (!/^https?:\/\//.test(u)) return;
    if (isJunkUrl(u)) return;
    var key = keyOf(u);
    if (seen[key]) return;
    seen[key] = 1;
    var s = scoreTitle(it.title, name) + hostBonus(u);
    scored.push({ url: u, title: it.title || '', score: s });
  });
  // 有命中的排前面；没有命中的只把「平台没给标题」的中性结果放最后兜底。
  // 关键：标题写的是别的东西（分数 0 或负）一律不要——这正是之前「图与菜名无关」的根源。
  var hit = scored.filter(function (x) { return x.score >= THRESHOLD; })
    .sort(function (a, b) { return b.score - a.score; });
  var neutral = scored.filter(function (x) { return x.score === 0 && !norm(x.title); });
  var out = hit.concat(neutral);
  return out.slice(0, need || 12);
}

module.exports = {
  norm: norm,
  scoreTitle: scoreTitle,
  isJunkUrl: isJunkUrl,
  parseBing: parseBing,
  parseBaidu: parseBaidu,
  parseSo360: parseSo360,
  probeSize: probeSize,
  checkImage: checkImage,
  rankCandidates: rankCandidates,
  THRESHOLD: THRESHOLD
};
