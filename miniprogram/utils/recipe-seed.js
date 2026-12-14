// utils/recipe-seed.js
//
// 出厂菜谱模板 —— 只在「首次升级老菜单」时跑一次，把内容写进菜品数据的 recipeIntro 字段。
// 写完之后，小程序运行时【完全不读本文件】：菜谱就是菜单数据里一个普通字段，
// 用户在「设置 → 菜谱管理 → 编辑」里可以随便改、清空、重写，新加的菜也能自己写。
// 换句话说，把本文件删掉，已有菜谱一条都不会丢。
//
// 数据模型（每道菜只有这两个菜谱字段，统一、可增删改）：
//   recipeIntro  菜谱内容（多行纯文本，用户在表单里编辑）
//   recipeUrl    外部菜谱链接（用户填，填了就归为「外部做法」）
// 类型判定（互斥，只有一种）：
//   有 recipeUrl            → 外部做法（不管有没有写内容）
//   无链接、有 recipeIntro  → 内置做法
//   两者都没有              → 未填做法
// seeded 是内部标记，跟着菜单数据一起存云端，保证「只导入一次」，用户删菜/清空内容不会被复活。

var SEED = {
  '番茄炒蛋': {
    ingredients: ['番茄 2个', '鸡蛋 3个', '小葱 1根', '盐 1小勺', '糖 半勺', '食用油 适量'],
    steps: [
      '番茄顶部划十字，开水烫 30 秒后去皮，切滚刀块；鸡蛋加少许盐打散。',
      '热锅倒油，油热后倒入蛋液，凝固后划散成大块，盛出备用。',
      '锅内留底油，下番茄块中火翻炒出汁，加盐和糖调味。',
      '倒回鸡蛋翻炒均匀，让蛋块裹上茄汁，撒葱花出锅。'
    ]
  },
  '青椒土豆丝': {
    ingredients: ['土豆 1个', '青椒 1个', '干辣椒 3个', '蒜 2瓣', '白醋 1勺', '盐 1小勺'],
    steps: [
      '土豆去皮切细丝，清水浸泡 5 分钟去淀粉，捞出沥干；青椒切丝。',
      '热锅倒油，爆香蒜片和干辣椒。',
      '下土豆丝大火快炒 2 分钟，沿锅边淋白醋。',
      '加青椒丝、盐炒匀，断生即可出锅（口感要脆）。'
    ]
  },
  '红烧肉': {
    ingredients: ['五花肉 500克', '冰糖 15克', '姜片 3片', '葱段 1段', '八角 1个', '生抽 2勺', '老抽 1勺', '料酒 2勺'],
    steps: [
      '五花肉切 3 厘米方块，冷水下锅加料酒焯水，撇沫捞出洗净。',
      '小火把冰糖炒出琥珀色糖色，立刻下肉块翻炒上色。',
      '加姜片、葱段、八角，烹入料酒，加生抽、老抽炒匀。',
      '加热水没过肉，大火烧开转小火炖 40 分钟。',
      '开盖大火收汁至浓稠亮泽即可。'
    ]
  },
  '莴笋炒肉': {
    ingredients: ['莴笋 1根', '瘦猪肉 150克', '蒜 2瓣', '生抽 1勺', '淀粉 半勺', '盐 适量'],
    steps: [
      '猪肉切薄片，用生抽、淀粉抓匀腌 10 分钟；莴笋去皮切片。',
      '热锅倒油，滑炒肉片至变色盛出。',
      '余油爆香蒜片，下莴笋片大火炒 1 分钟。',
      '倒回肉片，加盐炒匀出锅。'
    ]
  },
  '西红柿鸡蛋汤': {
    ingredients: ['西红柿 1个', '鸡蛋 2个', '小葱 1根', '盐 1小勺', '香油 几滴'],
    steps: [
      '西红柿切小块，鸡蛋打散。',
      '锅中少油炒西红柿出汁，加水烧开煮 2 分钟。',
      '转中小火，缓缓淋入蛋液，凝成蛋花再推散。',
      '加盐调味，撒葱花、滴香油出锅。'
    ]
  },
  '紫菜蛋花汤': {
    ingredients: ['紫菜 1小块', '鸡蛋 2个', '虾皮 1小撮', '盐 1小勺', '香油 几滴', '小葱 1根'],
    steps: [
      '紫菜撕小块，虾皮冲洗；鸡蛋打散。',
      '锅中水烧开，下紫菜和虾皮煮 1 分钟。',
      '转小火淋入蛋液，凝成蛋花。',
      '加盐、香油、葱花出锅。'
    ]
  },
  '米饭': {
    ingredients: ['大米 2杯', '水 适量'],
    steps: ['大米淘洗 2 遍。', '米水比例约 1:1.2，电饭煲标准煮饭模式即可。']
  },
  '葱油拌面': {
    ingredients: ['面条 2份', '小葱 4根', '生抽 2勺', '老抽 1勺', '糖 1小勺', '食用油 3勺'],
    steps: [
      '小葱切段，冷油下锅小火慢炸至焦黄，捞出葱油备用。',
      '生抽、老抽、糖调成酱汁，倒入葱油里略加热。',
      '面条煮熟捞出，拌上葱油酱汁即可。'
    ]
  },
  '凉拌黄瓜': {
    ingredients: ['黄瓜 2根', '蒜 3瓣', '生抽 1勺', '香醋 1勺', '糖 半勺', '香油 适量', '干辣椒 少许'],
    steps: [
      '黄瓜拍裂切段，加盐腌 5 分钟倒掉水分。',
      '加蒜末、生抽、香醋、糖、香油拌匀。',
      '喜欢辣的可加干辣椒段，淋一勺热油激香。'
    ]
  },
  '皮蛋豆腐': {
    ingredients: ['内酯豆腐 1盒', '皮蛋 2个', '生抽 1勺', '香醋 半勺', '香油 适量', '小葱 1根'],
    steps: [
      '豆腐盒底剪小口倒扣出完整豆腐，切厚片摆盘。',
      '皮蛋切小块摆在豆腐上。',
      '生抽、香醋、香油调成汁淋上，撒葱花即可。'
    ]
  },
  '鱼香肉丝': {
    ingredients: ['猪里脊 200克', '黑木耳 几朵', '胡萝卜 半根', '青椒 1个', '郫县豆瓣酱 1勺', '糖 1勺', '醋 1勺', '生抽 1勺', '淀粉 适量'],
    steps: [
      '肉丝用盐、淀粉抓匀腌 10 分钟；木耳、胡萝卜、青椒切丝。',
      '糖、醋、生抽、淀粉加 2 勺水调成鱼香汁。',
      '热油滑炒肉丝变色盛出。',
      '底油炒豆瓣酱出红油，下三丝炒 1 分钟。',
      '倒回肉丝，淋入鱼香汁，大火收匀出锅。'
    ]
  },
  '可乐鸡翅': {
    ingredients: ['鸡翅中 8个', '可乐 1罐', '姜片 3片', '生抽 2勺', '料酒 1勺'],
    steps: [
      '鸡翅两面划两刀，焯水捞出。',
      '少油煎鸡翅至两面金黄，加姜片。',
      '倒入整罐可乐、生抽、料酒，大火烧开。',
      '转中小火煮 15 分钟，大火收汁即可。'
    ]
  },
  '麻婆豆腐': {
    ingredients: ['嫩豆腐 1盒', '猪肉末 100克', '郫县豆瓣酱 1勺', '花椒粉 适量', '蒜末 适量', '生抽 1勺', '淀粉水 适量'],
    steps: [
      '豆腐切块，淡盐水焯 1 分钟捞出。',
      '热油炒肉末至酥香，加豆瓣酱炒出红油，加蒜末。',
      '加水烧开，下豆腐轻推，煮 3 分钟入味。',
      '淋淀粉水勾芡，出锅撒花椒粉和葱花。'
    ]
  },
  '清蒸鲈鱼': {
    ingredients: ['鲈鱼 1条', '姜 1块', '葱 3根', '蒸鱼豉油 2勺', '食用油 2勺', '料酒 1勺'],
    steps: [
      '鱼身两面划刀，抹料酒腌 5 分钟，盘底垫姜片葱段。',
      '水开后上锅大火蒸 8 分钟，关火焖 2 分钟。',
      '倒掉盘中汁水，铺新葱丝姜丝。',
      '淋蒸鱼豉油，烧热油浇在葱丝上激香即成。'
    ]
  },
  '糖醋排骨': {
    ingredients: ['肋排 500克', '糖 2勺', '醋 2勺', '生抽 1勺', '料酒 1勺', '姜片 2片', '白芝麻 少许'],
    steps: [
      '排骨冷水下锅焯水，捞出洗净。',
      '按 1 料酒 : 2 生抽 : 3 糖 : 4 醋 : 5 水调糖醋汁。',
      '煎香姜片下排骨略炒，倒入糖醋汁烧开。',
      '小火焖 25 分钟，大火收汁撒白芝麻。'
    ]
  },
  '宫保鸡丁': {
    ingredients: ['鸡胸肉 250克', '花生米 50克', '干辣椒 8个', '花椒 1小撮', '葱段 1段', '糖 1勺', '醋 1勺', '生抽 1勺', '淀粉 适量'],
    steps: [
      '鸡肉切丁，用盐、淀粉腌 10 分钟。',
      '糖、醋、生抽、淀粉加水调成宫保汁。',
      '冷油下花生米小火炸酥，捞出。',
      '爆香干辣椒和花椒，下鸡丁炒变色。',
      '加葱段，倒宫保汁炒匀，最后放花生米出锅。'
    ]
  },
  '蒜蓉油麦菜': {
    ingredients: ['油麦菜 1把', '蒜 4瓣', '盐 1小勺', '食用油 适量'],
    steps: [
      '油麦菜洗净掰段，蒜切末。',
      '热锅倒油，下一半蒜末爆香。',
      '下油麦菜大火快炒 30 秒，加盐。',
      '撒剩下的蒜末翻两下出锅（要脆嫩）。'
    ]
  },
  '西红柿牛腩': {
    ingredients: ['牛腩 500克', '西红柿 3个', '姜 1块', '洋葱 半个', '生抽 2勺', '料酒 2勺', '冰糖 几颗'],
    steps: [
      '牛腩切块焯水；西红柿去皮切块，洋葱切丝。',
      '热油炒洋葱和一半西红柿出沙。',
      '下牛腩翻炒，加料酒、生抽、冰糖。',
      '加热水没过，小火炖 90 分钟。',
      '加入剩余西红柿再炖 20 分钟，加盐收浓即可。'
    ]
  }
};

// 出厂菜单里新增的 8 道菜。迁移后就是普通菜品，可删可改。
var EXTRA_DISHES = [
  { id: 'd11', name: '鱼香肉丝', category: '家常菜', price: 22, desc: '鱼香下饭', emoji: '🌶️' },
  { id: 'd12', name: '可乐鸡翅', category: '家常菜', price: 24, desc: '甜香软嫩', emoji: '🍗' },
  { id: 'd13', name: '麻婆豆腐', category: '家常菜', price: 16, desc: '麻辣鲜香', emoji: '🥘' },
  { id: 'd14', name: '清蒸鲈鱼', category: '家常菜', price: 38, desc: '鲜嫩清蒸', emoji: '🐟' },
  { id: 'd15', name: '糖醋排骨', category: '家常菜', price: 32, desc: '酸甜开胃', emoji: '🍖' },
  { id: 'd16', name: '宫保鸡丁', category: '家常菜', price: 26, desc: '经典川味', emoji: '🥜' },
  { id: 'd17', name: '蒜蓉油麦菜', category: '家常菜', price: 12, desc: '清爽快炒', emoji: '🌿' },
  { id: 'd18', name: '西红柿牛腩', category: '家常菜', price: 36, desc: '浓香炖煮', emoji: '🫕' }
];

function toText(name) {
  var r = SEED[name];
  if (!r) return '';
  var ing = (r.ingredients || []).join('、');
  var steps = (r.steps || []).map(function (s, i) { return (i + 1) + '. ' + s; }).join('\n');
  return (ing ? '【食材】\n' + ing + '\n\n' : '') + (steps ? '【做法】\n' + steps : '');
}

// 兼容上一版误写进数据的结构化 recipe 对象：转成可编辑文本后删掉旧字段
function fromObject(r) {
  if (!r) return '';
  var ing = (r.ingredients || []).join('、');
  var steps = (r.steps || []).map(function (s, i) { return (i + 1) + '. ' + s; }).join('\n');
  return (ing ? '【食材】\n' + ing + '\n\n' : '') + (steps ? '【做法】\n' + steps : '');
}

// 一次性迁移：只补缺失、绝不覆盖用户已写的内容。
// 判断依据是菜单数据里的 seeded 标记（存在云端，所有设备一致），不是本地缓存状态。
function migrate(menu) {
  var list = (Array.isArray(menu) ? menu : []).slice();
  var changed = false;
  var out = list.map(function (d) {
    var c = Object.assign({}, d);
    if (c.recipe && !c.recipeIntro) { c.recipeIntro = fromObject(c.recipe); changed = true; }
    if ('recipe' in c) { delete c.recipe; changed = true; }
    if ('hasBuiltInRecipe' in c) { delete c.hasBuiltInRecipe; changed = true; }
    return c;
  });

  // 已经导入过 → 只清废弃字段，不碰 recipeUrl / recipeIntro，也不补菜。
  // 用户删掉的菜、清空的内容、自己填的链接都不会被动。
  if (out.some(function (d) { return d.seeded === true; })) {
    return { menu: out, changed: changed, skipped: true };
  }

  out = out.map(function (d) {
    // 旧版「自动补全」塞进来的链接（分类页 / 搜索页 / 门户文章）只在首次升级时清一次，
    // 否则这些菜会被误判成「外部做法」。用户在表单里新填的链接不受影响。
    if (d.recipeUrl) delete d.recipeUrl;
    if (!d.recipeIntro && SEED[d.name]) d.recipeIntro = toText(d.name);
    d.seeded = true;
    return d;
  });
  EXTRA_DISHES.forEach(function (d) {
    if (out.some(function (x) { return x.name === d.name; })) return;
    out.push(Object.assign({}, d, {
      available: true, image: '', recipeUrl: '',
      recipeIntro: toText(d.name), seeded: true
    }));
  });
  return { menu: out, changed: true, skipped: false };
}

// ===== 下面这几点是「运行时」用的纯函数，不依赖 SEED 数据 =====

// 统一的类型判定：有链接就是外部做法，否则有内容就是内置做法，都没有是未填
function kind(d) {
  if (d && String(d.recipeUrl || '').trim()) return 'external';
  if (d && String(d.recipeIntro || '').trim()) return 'builtin';
  return 'none';
}

function kindLabel(d) {
  var k = kind(d);
  return k === 'builtin' ? '✅ 内置做法' : (k === 'external' ? '🔗 外部做法' : '未填做法');
}

function searchUrl(name) {
  return 'https://www.xiachufang.com/search/?keyword=' + encodeURIComponent(name || '家常菜');
}

// 把用户编辑的多行文本拆成渲染行：标题行 / 编号步骤 / 普通行
function splitLines(text) {
  var n = 0;
  return String(text || '').split('\n').map(function (raw) {
    var t = raw.trim();
    if (!t) return null;
    var m = t.match(/^(\d+)[.、)．]\s*(.*)$/);
    if (m) return { id: 'l' + (n++), text: m[2], type: 'step', no: m[1] };
    if (/^【.*】$/.test(t)) return { id: 'l' + (n++), text: t, type: 'head' };
    return { id: 'l' + (n++), text: t.replace(/^[·•\-]\s*/, ''), type: 'plain' };
  }).filter(function (x) { return !!x; });
}

// 点餐页和管理页共用同一个弹层数据结构，避免两处逻辑各写一套
function buildView(d) {
  var k = kind(d);
  var url = String((d && d.recipeUrl) || '').trim();
  var fallback = k === 'none';
  return {
    name: (d && d.name) || '',
    kind: k,
    kindLabel: kindLabel(d),
    lines: splitLines(d && d.recipeIntro),
    url: url || (fallback ? searchUrl(d && d.name) : ''),
    showLink: !!url || fallback,
    isFallback: fallback
  };
}

// 手动「恢复出厂菜谱」时用：只给当前菜单里同名的菜填内容，不新增菜、不覆盖已有内容
function restore(menu) {
  return (Array.isArray(menu) ? menu : []).map(function (d) {
    var c = Object.assign({}, d);
    if (!String(c.recipeIntro || '').trim() && SEED[c.name]) c.recipeIntro = toText(c.name);
    return c;
  });
}

module.exports = {
  EXTRA_DISHES: EXTRA_DISHES,
  SEED: SEED,
  toText: toText,
  migrate: migrate,
  restore: restore,
  kind: kind,
  kindLabel: kindLabel,
  buildView: buildView,
  searchUrl: searchUrl
};
