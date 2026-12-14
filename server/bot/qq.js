// server/bot/qq.js
// QQ 开放平台官方机器人 —— WebSocket 长连接接入。
//
// 为什么用 WebSocket 而不是 Webhook：
//   Webhook 需要你有一个公网可达的 HTTPS 地址（家里电脑就得搞端口映射 + 域名 + 证书）。
//   WebSocket 是你主动连出去，家里的电脑、笔记本、内网都能跑，不需要任何公网 IP。
//
// 官方文档：https://bot.q.qq.com/wiki/develop/api-v2/dev-prepare/event-emit/websocket.html
//
// 运行：node bot/qq.js
// 前置环境变量：
//   QQ_APP_ID     机器人 AppID（开放平台 → 开发管理）
//   QQ_APP_SECRET AppSecret（只显示一次，务必保存好）
//   QQ_TOKEN      机器人 Token（开发设置 → 事件订阅里拿）
//   QQ_SANDBOX    true 表示沙箱环境（上线后改成 false 或删掉）

const WebSocket = require('ws');
const { handleMessage } = require('./gateway');

const APP_ID = process.env.QQ_APP_ID || '';
const APP_SECRET = process.env.QQ_APP_SECRET || '';
const QQ_TOKEN = process.env.QQ_TOKEN || '';
const SANDBOX = process.env.QQ_SANDBOX === 'true';
const API_BASE = SANDBOX ? 'https://sandbox.api.sgroup.qq.com' : 'https://api.sgroup.qq.com';

// 收哪些事件：1=群消息 2=群成员 4=私聊 8=群@消息 16=私聊@消息 32=消息事件(表情/戳一戳)
// 这里只开群消息和私聊，按需增减
const INTENTS = 1 | 4 | 16 | 32;

let ws = null;
let heartbeatTimer = null;
let seq = 0;
let sessionId = '';
let lastSeq = 0;
let reconnectTimer = null;
let reconnectAttempts = 0;

// ---------- access_token ----------
let tokenCache = { token: '', expireAt: 0 };

async function getAccessToken() {
  if (tokenCache.token && Date.now() < tokenCache.expireAt - 60000) return tokenCache.token;
  const res = await fetch('https://bots.qq.com/app/getAppAccessToken', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ appId: APP_ID, clientSecret: APP_SECRET }),
  });
  const j = await res.json();
  if (!j.access_token) throw new Error('拿 access_token 失败: ' + JSON.stringify(j));
  tokenCache = { token: j.access_token, expireAt: Date.now() + (j.expires_in || 7200) * 1000 };
  return tokenCache.token;
}

// ---------- 发送消息 ----------
async function sendMessage(target, text, msgType) {
  const token = await getAccessToken();
  // target: { groupOpenid } 走群消息；{ openid } 走单聊
  const isGroup = !!target.groupOpenid;
  const url = isGroup
    ? API_BASE + '/v2/groups/' + encodeURIComponent(target.groupOpenid) + '/messages'
    : API_BASE + '/v2/users/' + encodeURIComponent(target.openid) + '/messages';
  const body = {
    content: text,
    msg_type: msgType || 'text',
    msg_id: msgId(),
  };
  if (isGroup) body.group_openid = target.groupOpenid;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'QQBot ' + token },
    body: JSON.stringify(body),
  });
  const j = await res.json().catch(function () { return {}; });
  if (!res.ok) console.error('[qq] 发送失败', res.status, JSON.stringify(j));
  return j;
}

let msgCounter = 0;
function msgId() {
  msgCounter = (msgCounter + 1) % 100000;
  return 'MSG' + Date.now() + msgCounter;
}

// ---------- 文本抽取（QQ 消息里 content 是纯文本或数组）----------
function extractText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map(function (seg) {
      if (typeof seg === 'string') return seg;
      if (seg && seg.type === 'text') return seg.text || '';
      return '';
    }).join('').trim();
  }
  return '';
}

// ---------- 处理消息事件 ----------
async function onMessageEvent(d) {
  const author = d.author || {};
  const target = d.group_openid
    ? { groupOpenid: d.group_openid }
    : { openid: author.id || d.id };

  // uid 用 QQ 用户的 openid，直接映射到点餐后端的成员体系
  const uid = author.id || (d.id || '').replace(/^\D+/, '');
  const nick = author.username || author.member_openid || '家人';
  const text = extractText(d.content);

  if (!text) return;

  console.log('[qq] 收到消息:', nick, '→', text);
  const out = await handleMessage({ text: text, uid: uid, nick: nick, channel: 'qq' });
  if (out && out.text) {
    await sendMessage(target, out.text);
  }
}

// ---------- 消息事件分发 ----------
async function handleDispatch(t, d) {
  switch (t) {
    case 'GROUP_AT_MESSAGE_CREATE':
    case 'GROUP_MESSAGE_CREATE':
    case 'C2C_MESSAGE_CREATE':
    case 'AT_MESSAGE_CREATE':
      await onMessageEvent(d);
      break;
    case 'READY':
      console.log('[qq] 就绪, bot:', d.user && d.user.username, 'session:', d.session_id);
      break;
    default:
      console.log('[qq] 未处理事件:', t);
  }
}

// ---------- 连接主流程 ----------
function send(payload) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

async function identify() {
  const token = await getAccessToken();
  send({
    op: 2,
    d: {
      token: 'QQBot ' + token,
      intents: INTENTS,
      shard: [0, 1],
      properties: { $os: process.platform, $browser: 'order-bot', $device: 'order-bot' },
    },
  });
}

function startHeartbeat(interval) {
  if (heartbeatTimer) clearInterval(heartbeatTimer);
  heartbeatTimer = setInterval(function () {
    send({ op: 1, d: lastSeq || null });
  }, interval);
}

function connect() {
  const url = SANDBOX
    ? 'wss://sandbox.api.sgroup.qq.com/websocket'
    : 'wss://api.sgroup.qq.com/websocket';

  console.log('[qq] 连接 Gateway:', url);
  ws = new WebSocket(url);

  ws.on('open', function () {
    console.log('[qq] 已连接，等待 Hello');
  });

  ws.on('message', async function (raw) {
    let payload;
    try { payload = JSON.parse(raw.toString()); }
    catch (e) { return; }

    const op = payload.op;
    const d = payload.d || {};

    if (op === 10) {
      // Hello：告诉你心跳周期
      console.log('[qq] Hello, 心跳周期', d.heartbeat_interval, 'ms');
      startHeartbeat(d.heartbeat_interval || 45000);
      await identify();
      return;
    }
    if (op === 0) {
      // Dispatch：业务事件
      if (payload.s) lastSeq = payload.s;
      try { await handleDispatch(payload.t, d); }
      catch (e) { console.error('[qq] 事件处理出错:', e); }
      return;
    }
    if (op === 11) return; // Heartbeat ACK
    if (op === 7) { console.log('[qq] 服务端要求重连'); reconnect(0); return; }
    if (op === 9) {
      console.log('[qq] Session 无效，重新 Identify');
      reconnect(0);
      return;
    }
    if (op === 12) return; // HTTP Callback ACK
  });

  ws.on('close', function () {
    console.log('[qq] 连接断开');
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    reconnect(1000);
  });

  ws.on('error', function (e) {
    console.error('[qq] 连接错误:', e.message);
  });
}

function reconnect(delay) {
  if (reconnectTimer) clearTimeout(reconnectTimer);
  reconnectAttempts += 1;
  const wait = delay || Math.min(30000, 1000 * Math.pow(2, reconnectAttempts));
  console.log('[qq] ' + Math.round(wait / 1000) + ' 秒后重连（第 ' + reconnectAttempts + ' 次）');
  reconnectTimer = setTimeout(connect, wait);
}

// ---------- 启动 ----------
async function main() {
  if (!APP_ID || !APP_SECRET || !QQ_TOKEN) {
    console.error('缺少环境变量：QQ_APP_ID / QQ_APP_SECRET / QQ_TOKEN');
    console.error('参考 bot/README.md 配置后再启动');
    process.exit(1);
  }
  connect();
  // 断线重连时清空 session，走完整 Identify
  setInterval(function () {
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      sessionId = '';
      reconnect(0);
    }
  }, 60000);
}

main();
module.exports = { sendMessage };
