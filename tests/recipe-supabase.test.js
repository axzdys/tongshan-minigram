// 本地测试：Supabase 查询模块 + 自托管补菜谱 E2E（用本地 mock 代替真实 Supabase）
const http = require('http');
const path = require('path');
const { spawn } = require('child_process');

const SERVER_DIR = path.join(__dirname, '..', 'server');

const MOCK_PORT = 3288;
const SRV_PORT = 3196;
const KEY = 'test-anon-key';

const ROWS = {
  '回锅肉': {
    name: '回锅肉',
    ingredients: ['五花肉 300克', '青蒜 2根', '豆瓣酱 1勺'],
    steps: ['整块肉冷水下锅煮熟，晾凉切薄片。', '少油下肉片煸到卷边出油。', '下豆瓣酱炒出红油，放青蒜段大火炒断生。'],
    tips: '肉要煮透再切，片才薄。'
  },
  '麻婆豆腐': {
    name: '麻婆豆腐',
    ingredients: '嫩豆腐 1盒、牛肉末 100克、豆瓣酱 1勺',
    steps: '1. 豆腐切块焯水\n2. 炒香肉末和豆瓣酱\n3. 加水下豆腐，分两次勾芡',
    tips: '推豆腐用锅铲背面，别翻碎'
  }
};

let reqLog = [];

function startMock() {
  return new Promise(function (resolve) {
    const srv = http.createServer(function (req, res) {
      const u = new URL(req.url, 'http://127.0.0.1:' + MOCK_PORT);
      const key = req.headers['apikey'] || '';
      const auth = req.headers['authorization'] || '';
      reqLog.push({ path: u.pathname + u.search, key: key, auth: auth });
      if (key !== KEY || auth !== 'Bearer ' + KEY) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ message: 'No API key found in request' }));
      }
      if (u.pathname !== '/rest/v1/recipes') {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        return res.end('{}');
      }
      const name = decodeURIComponent((u.searchParams.get('name') || '').replace(/^eq\./, ''));
      const respond = function () {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(ROWS[name] ? [ROWS[name]] : []));
      };
      if (name === '慢菜') return setTimeout(respond, 500);
      respond();
    });
    srv.listen(MOCK_PORT, '127.0.0.1', function () { resolve(srv); });
  });
}

function ok(cond, msg) {
  if (!cond) throw new Error('断言失败: ' + msg);
  console.log('  ✔ ' + msg);
}

function post(port, p, body) {
  return new Promise(function (resolve, reject) {
    const s = JSON.stringify(body);
    const req = http.request({
      host: '127.0.0.1', port: port, path: p, method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(s) }
    }, function (res) {
      let t = '';
      res.on('data', function (b) { t += b; });
      res.on('end', function () {
        let j = {};
        try { j = JSON.parse(t); } catch (e) { j = { raw: t.slice(0, 200) }; }
        resolve({ status: res.statusCode, body: j });
      });
    });
    req.on('error', reject);
    req.write(s); req.end();
  });
}

function waitServer(port) {
  return new Promise(function (resolve, reject) {
    let tries = 0;
    (function ping() {
      http.get({ host: '127.0.0.1', port: port, path: '/api/family/state?uid=test' }, function (r) {
        r.resume();
        resolve();
      }).on('error', function () {
        if (++tries > 30) return reject(new Error('自托管服务没起来'));
        setTimeout(ping, 150);
      });
    })();
  });
}

(async function () {
  const mock = await startMock();
  let child = null;
  try {
    process.env.SUPABASE_URL = 'http://127.0.0.1:' + MOCK_PORT + '/';
    process.env.SUPABASE_ANON_KEY = KEY;
    const sb = require(path.join(SERVER_DIR, 'recipe-supabase.js'));

    // 1) 模块：真实查询 + 映射 + 去尾斜杠 + 请求头
    let r = await sb.query('回锅肉');
    ok(r.from === 'supabase' && /【食材】/.test(r.text) && /1\. 整块肉/.test(r.text), '按菜名命中并映射成【食材】/【做法】');
    ok(/五花肉 300克/.test(r.text) && /【小贴士】/.test(r.text), '食材、小贴士都带上');
    const hit = reqLog[0] || {};
    ok(hit.path === '/rest/v1/recipes?name=eq.' + encodeURIComponent('回锅肉') + '&select=*&limit=1', 'URL 参数正确: ' + hit.path);
    ok(hit.key === KEY && hit.auth === 'Bearer ' + KEY, '请求头带 apikey + Authorization Bearer');

    // 2) 缓存：第二次不再打请求
    const n = reqLog.length;
    r = await sb.query('回锅肉');
    ok(r.from === 'supabase' && reqLog.length === n, '命中结果走缓存，不重复请求');

    // 3) 字符串字段 / 单行编号步骤也能解析
    r = await sb.query('麻婆豆腐');
    ok(/1\. 豆腐切块焯水/.test(r.text) && /3\. 加水下豆腐/.test(r.text), '字符串步骤按 1. 2. 3. 拆出编号步骤');
    ok(/- 嫩豆腐 1盒/.test(r.text) && /- 牛肉末 100克/.test(r.text), '顿号分隔的食材字符串拆开');
    ok(/【小贴士】\n推豆腐用锅铲背面/.test(r.text), '小贴士映射');

    // 4) 没这道菜 → 空；且负缓存生效
    r = await sb.query('不存在的菜');
    ok(r.text === '' && r.from === '', '查不到返回空');
    const n2 = reqLog.length;
    r = await sb.query('不存在的菜');
    ok(reqLog.length === n2, '空结果走 2 分钟负缓存');

    // 5) 超时兜底
    r = await sb.query('慢菜', { timeoutMs: 120 });
    ok(r.text === '', '超时返回空，不抛错');

    // 6) 没配环境变量 → 直接跳过（不发请求）
    const n3 = reqLog.length;
    delete process.env.SUPABASE_URL;
    r = await sb.query('回锅肉');
    ok(r.text === '' && reqLog.length === n3, '没配 SUPABASE_URL 时静默跳过');

    // 7) 自托管服务 E2E：只补菜谱
    child = spawn(process.execPath, ['index.js'], {
      cwd: SERVER_DIR,
      env: Object.assign({}, process.env, { PORT: String(SRV_PORT), SUPABASE_URL: 'http://127.0.0.1:' + MOCK_PORT, SUPABASE_ANON_KEY: KEY }),
      stdio: ['ignore', 'pipe', 'pipe']
    });
    child.stderr.on('data', function (d) { process.stderr.write('[srv] ' + d); });
    await waitServer(SRV_PORT);

    let e = await post(SRV_PORT, '/api/recipe/enrich', { name: '回锅肉', withImage: false, withIntro: false, withRecipe: true });
    ok(e.status === 200 && e.body.data && e.body.data.recipeFrom === 'supabase', 'E2E：回锅肉 走 supabase 来源（优先于本地模板）');
    ok(/【做法】/.test(e.body.data.recipeIntro) && /1\. 整块肉/.test(e.body.data.recipeIntro), 'E2E：返回的做法文本正确');

    // 8) mock 里没有、但本地模板有 → 回退模板
    e = await post(SRV_PORT, '/api/recipe/enrich', { name: '番茄炒蛋', withImage: false, withIntro: false, withRecipe: true });
    ok(e.status === 200 && e.body.data && e.body.data.recipeFrom === 'template', 'E2E：Supabase 没命中时回退本地模板');
    ok(/【食材】/.test(e.body.data.recipeIntro), 'E2E：模板做法正常返回');

    console.log('\n全部断言通过 ✔');
  } finally {
    if (child) { try { child.kill(); } catch (e) {} }
    mock.close();
  }
})().catch(function (e) {
  console.error('\n测试失败:', e.message);
  process.exit(1);
});
