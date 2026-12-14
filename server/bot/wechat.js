// server/bot/wechat.js
// 微信侧接入适配器（HTTP 回调模式）。
//
// 微信官方没有「个人号机器人」这种东西，能用的合法通道有三种，这个文件用一个
// 统一的回调服务覆盖其中两种（回调型）：
//
//   A. 微信公众号 / 服务号
//      后台 → 设置与开发 → 基本配置 → 服务器配置
//      URL:   https://你的域名/wechat/callback
//      Token: 自定义，和这里的 WECHAT_TOKEN 保持一致
//      加密: 选「明文模式」最简单；要加密就开 WECHAT_AES 并保证 Node crypto 版本兼容
//
//   B. 微信客服 API
//      消息通过「接收消息」回调推给你，回复走客服消息接口（48 小时内有效）
//
//   C. 企业微信（推荐给内部使用）
//      自建应用的「接收消息」URL 指向这里，回复走企微应用消息接口
//
// 运行：node bot/wechat.js
// 环境变量：
//   WECHAT_TOKEN   与微信后台填的一致（用于签名校验）
//   PORT           回调服务端口，默认 3080（微信要求 80/443/8080/8443，用 Nginx 反代最省事）
//   WECHAT_AES     可选，公众号安全模式时填 43 位 EncodingAESKey

const crypto = require('crypto');
const http = require('http');
const { handleMessage } = require('./gateway');

const TOKEN = process.env.WECHAT_TOKEN || 'order-bot';
const PORT = process.env.WECHAT_PORT || 3080;
const APP_ID = process.env.WECHAT_APP_ID || '';
const APP_SECRET = process.env.WECHAT_APP_SECRET || '';

// ============ 签名校验 ============
function checkSignature(signature, timestamp, nonce) {
  const arr = [TOKEN, timestamp, nonce].sort();
  const str = arr.join('');
  const sha1 = crypto.createHash('sha1').update(str, 'utf8').digest('hex');
  return sha1 === signature;
}

// ============ access_token（回复消息要用）============
let tokenCache = { token: '', expireAt: 0 };
async function getAccessToken() {
  if (tokenCache.token && Date.now() < tokenCache.expireAt - 60000) return tokenCache.token;
  const url = 'https://api.weixin.qq.com/cgi-bin/token?grant_type=client_credential'
    + '&appid=' + APP_ID + '&secret=' + APP_SECRET;
  const r = await fetch(url);
  const j = await r.json();
  if (!j.access_token) throw new Error('拿 access_token 失败: ' + JSON.stringify(j));
  tokenCache = { token: j.access_token, expireAt: Date.now() + (j.expires_in || 7200) * 1000 };
  return tokenCache.token;
}

// ============ 解析入站消息 ============
// 不同渠道的 XML 字段略有差异，这里做个宽松解析。
// 注意：不能用反向引用 \1 配 CDATA 可选组 —— 那会让整个 XML 被当成一个标签。
// 做法是先剥掉 CDATA 标记，再按普通标签解析。
function parseXml(xml) {
  const out = {};
  // 先把 <![CDATA[xxx]]> 换成 xxx（内容里的尖括号会被转义，微信不会这么发）
  let s = String(xml || '').replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, function (_, inner) {
    return inner
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  });
  // 剥掉根节点 <xml>...</xml>，只解析里面的子标签
  s = s.replace(/^\s*<xml[^>]*>/i, '').replace(/<\/xml>\s*$/i, '');
  const re = /<([A-Za-z_][\w.-]*)\s*\/?>([\s\S]*?)<\/\1>/g;
  let m;
  while ((m = re.exec(s))) {
    out[m[1]] = decodeEntities(m[2].trim());
  }
  return out;
}

function decodeEntities(str) {
  return String(str)
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

// 从 XML 里抽出用户标识与文本
function extractContext(xml) {
  const x = parseXml(xml);
  const text = x.Content || x.content || x.Text || '';
  // 公众号：FromUserName 是用户 openid；企微：FromUserName 是成员，AgentID 用来回消息
  const uid = x.FromUserName || x.UserId || x.OpenUserId || '';
  const toUid = x.ToUserName || '';
  const agentId = x.AgentID || '';
  const msgType = x.MsgType || x.Event || '';
  return {
    text: text,
    uid: uid,
    toUid: toUid,
    agentId: agentId,
    msgType: msgType,
    raw: x,
  };
}

// ============ 被动回复（XML）============
function buildReplyXml(toUser, fromUser, text, timestamp) {
  return '<xml>'
    + '<ToUserName><![CDATA[' + toUser + ']]></ToUserName>'
    + '<FromUserName><![CDATA[' + fromUser + ']]></FromUserName>'
    + '<CreateTime>' + timestamp + '</CreateTime>'
    + '<MsgType><![CDATA[text]]></MsgType>'
    + '<Content><![CDATA[' + text + ']]></Content>'
    + '</xml>';
}

// ============ 客服消息（公众号 48h 内主动发）============
async function sendCustomerServiceMessage(openid, text) {
  if (!APP_ID || !APP_SECRET) return { errcode: -1, errmsg: '未配置 APP_ID/APP_SECRET' };
  const token = await getAccessToken();
  const res = await fetch('https://api.weixin.qq.com/cgi-bin/message/custom/send?access_token=' + token, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ touser: openid, msgtype: 'text', text: { content: text } }),
  });
  return res.json();
}

// ============ 企微应用消息 ============
async function sendWecomMessage(touser, agentId, text) {
  if (!APP_ID || !APP_SECRET) return { errcode: -1, errmsg: '未配置 APP_ID/APP_SECRET' };
  const token = await getAccessToken();
  const res = await fetch('https://qyapi.weixin.qq.com/cgi-bin/message/send?access_token=' + token, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      touser: touser, msgtype: 'text', agentid: agentId || 1000002,
      text: { content: text }, safe: 0,
    }),
  });
  return res.json();
}

// ============ HTTP 服务 ============
function createServer() {
  return http.createServer(async function (req, res) {
    const url = new URL(req.url, 'http://localhost');

    // 健康检查
    if (url.pathname === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    if (url.pathname !== '/wechat/callback') {
      res.writeHead(404); res.end('not found'); return;
    }

    const signature = url.searchParams.get('signature') || '';
    const timestamp = url.searchParams.get('timestamp') || '';
    const nonce = url.searchParams.get('nonce') || '';

    // 1. 首次配置时的 URL 验证
    if (req.method === 'GET') {
      if (checkSignature(signature, timestamp, nonce)) {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end(url.searchParams.get('echostr') || '');
      } else {
        res.writeHead(401); res.end('invalid signature');
      }
      return;
    }

    // 2. 消息回调
    let body = '';
    req.on('data', function (c) { body += c; });
    req.on('end', async function () {
      const echostr = url.searchParams.get('echostr') || '';
      if (echostr) {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end(echostr);
        return;
      }
      if (!checkSignature(signature, timestamp, nonce)) {
        res.writeHead(401); res.end('invalid signature');
        return;
      }

      const ctx = extractContext(body);
      // 事件类型（点击菜单等）不是文本消息，直接确认
      if (!ctx.text) {
        res.writeHead(200, { 'Content-Type': 'application/xml' });
        res.end(buildReplyXml(ctx.toUid, ctx.uid, '收到', Math.floor(Date.now() / 1000)));
        return;
      }

      console.log('[wechat] 收到消息:', ctx.uid, '→', ctx.text);

      // 微信要求 5 秒内回复，先占位再异步处理
      res.writeHead(200, { 'Content-Type': 'application/xml' });
      res.end(buildReplyXml(ctx.toUid, ctx.uid, '收到，正在处理…', Math.floor(Date.now() / 1000)));

      try {
        const out = await handleMessage({ text: ctx.text, uid: ctx.uid, nick: ctx.uid, channel: 'wechat' });
        if (!out || !out.text) return;
        // 被动回复窗口可能已过，用客服消息补发
        const r = await sendCustomerServiceMessage(ctx.uid, out.text);
        if (r && r.errcode && r.errcode !== 0) {
          console.error('[wechat] 客服消息失败:', r.errcode, r.errmsg);
          await sendWecomMessage(ctx.uid, ctx.agentId, out.text);
        }
      } catch (e) {
        console.error('[wechat] 处理出错:', e);
      }
    });
  });
}

// 直接运行时才启动服务；被 require 时只导出函数，方便测试
if (require.main === module) {
  createServer().listen(PORT, function () {
    console.log('微信回调服务已启动: http://127.0.0.1:' + PORT);
    console.log('回调路径: /wechat/callback');
    console.log('公网接入需要 Nginx 反代到 80/443，并配置微信后台的服务器配置');
  });
}

module.exports = { checkSignature, parseXml, buildReplyXml, createServer, extractContext };
