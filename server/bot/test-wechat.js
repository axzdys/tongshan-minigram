// server/bot/test-wechat.js
// 微信回调链路联调：模拟微信服务器发来的 GET 验证请求 + POST 消息请求。
// 运行：node bot/test-wechat.js
// 不需要真实的 AppID/AppSecret（只测到「解析 + 调用后端」这一步）

const crypto = require('crypto');
const http = require('http');
const { createServer } = require('./wechat');

const TOKEN = 'order-bot';
const PORT = 13080;

function sign(ts, nonce) {
  return crypto.createHash('sha1')
    .update([TOKEN, ts, nonce].sort().join(''), 'utf8')
    .digest('hex');
}

function req(path, method, body, headers) {
  return new Promise(function (resolve, reject) {
    const r = http.request({
      host: '127.0.0.1', port: PORT, path: path, method: method,
      headers: headers || {},
    }, function (res) {
      let raw = '';
      res.on('data', function (c) { raw += c; });
      res.on('end', function () { resolve({ status: res.statusCode, body: raw }); });
    });
    r.on('error', reject);
    if (body) r.write(body);
    r.end();
  });
}

async function main() {
  createServer().listen(PORT, async function () {
    const ts = String(Math.floor(Date.now() / 1000));
    const nc = 'testnonce';
    const sig = sign(ts, nc);

    console.log('=== 1. GET 回调地址验证 ===');
    let r = await req('/wechat/callback?signature=' + sig + '&timestamp=' + ts + '&nonce=' + nc + '&echostr=hello123', 'GET');
    console.log('状态码:', r.status, '| 应答:', r.body);
    console.log(r.status === 200 && r.body === 'hello123' ? '✅ PASS' : '❌ FAIL');

    console.log('\n=== 2. 错误签名应被拒绝 ===');
    r = await req('/wechat/callback?signature=bad&timestamp=' + ts + '&nonce=' + nc, 'GET');
    console.log('状态码:', r.status, r.status === 401 ? '✅ PASS' : '❌ FAIL');

    console.log('\n=== 3. POST 文本消息 ===');
    const xml = '<xml>'
      + '<ToUserName><![CDATA[gh_test]]></ToUserName>'
      + '<FromUserName><![CDATA[bot-test-user]]></FromUserName>'
      + '<CreateTime>1700000000</CreateTime>'
      + '<MsgType><![CDATA[text]]></MsgType>'
      + '<Content><![CDATA[菜单]]></Content>'
      + '</xml>';
    r = await req('/wechat/callback?signature=' + sig + '&timestamp=' + ts + '&nonce=' + nc, 'POST', xml,
      { 'Content-Type': 'text/xml' });
    console.log('状态码:', r.status);
    console.log('应答:', r.body.slice(0, 200));
    console.log(r.status === 200 && r.body.includes('xml') ? '✅ PASS' : '❌ FAIL');

    console.log('\n=== 4. 未知路径应 404 ===');
    r = await req('/nope', 'GET');
    console.log('状态码:', r.status, r.status === 404 ? '✅ PASS' : '❌ FAIL');

    process.exit(0);
  });
}

main();
