# 家庭点餐机器人（微信 / QQ 接入）

把「点餐小程序」变成「聊天里就能点菜」。群里说一句「红烧肉2份」，机器人直接写进你的点餐后端。

**全部走官方通道，不碰个人号协议，零封号风险。**

---

## 架构

```
QQ 机器人 (WebSocket)  ┐
                       ├→ bot/gateway.js  →  server/index.js 已有 API
微信客服号 (HTTP 回调)  ┘   意图识别 + 解析      菜单/下单/备餐/厨师
```

- `gateway.js` —— 渠道无关的网关。规则优先（免费、瞬时），规则不中再交给 LLM。
- `qq.js` —— QQ 开放平台 WebSocket 客户端。**不需要公网 IP**，家里电脑就能跑。
- `wechat.js` —— 微信公众号 / 微信客服 / 企微的 HTTP 回调服务。

---

## 快速开始

### 1. 本地自测（不需要任何平台凭证）

```bash
cd server
npm start                 # 另开一个终端跑主后端
node bot/test.js          # 跑一遍意图识别 + 下单
node bot/test-wechat.js   # 跑一遍微信回调链路（签名校验/消息解析）
```

`test.js` 的实际输出：

```
【菜单】
📖 今日菜单
【家常菜】
· 番茄炒蛋  · 青椒土豆丝  · 红烧肉  · 莴笋炒肉
【汤】
· 西红柿鸡蛋汤  · 紫菜蛋花汤
...

【红烧肉2份 番茄炒蛋1份 不要糖】
✅ 已下单：红烧肉 × 2、番茄炒蛋 × 1
```

### 2. 接 QQ

**去 [QQ 开放平台](https://bot.q.qq.com) 注册并创建机器人**：

1. 邮箱注册 → 设置超级管理员 → 填主体信息 → 人脸认证
2. 创建机器人，**名字别带特殊符号**（否则创建失败）
3. 开发管理 → 生成 AppSecret（**只显示一次，立刻存好**）
4. 开发设置 → 事件订阅 → 拿到 Token
5. 沙箱配置 → 生成二维码 → QQ 扫码进群

**然后配置并启动**：

```bash
cd server
cp bot/config.example.env bot/config.env
# 编辑 bot/config.env 填入 QQ_APP_ID / QQ_APP_SECRET / QQ_TOKEN
set -a && source bot/config.env && set +a
node bot/qq.js
```

看到 `[qq] 就绪` 就成了。在群里发「菜单」试试。

> **为什么用 WebSocket 而不是 Webhook**：Webhook 要求你有公网可达的 HTTPS 地址，家里电脑得搞端口映射 + 域名 + 证书。WebSocket 是你主动连出去，笔记本、内网、公司网络都能跑。

### 3. 接微信

`bot/wechat.js` 一个回调服务同时覆盖三种微信场景：

| 场景 | 后台入口 | 备注 |
|---|---|---|
| **公众号** | 设置与开发 → 基本配置 → 服务器配置 | URL 填 `/wechat/callback`，Token 与 `WECHAT_TOKEN` 一致 |
| **微信客服** | 微信客服 → 接收消息 → 回调地址 | 回复走客服消息接口，48h 内有效 |
| **企业微信** | 应用管理 → 自建应用 → 接收消息 | 内部使用推荐，能 @ 机器人 |

微信要求回调地址是 **HTTPS + 80/443/8080/8443** 端口，本地开发用 Nginx 反代：

```nginx
server {
    listen 443 ssl;
    server_name your.domain.com;
    ssl_certificate     /path/cert.pem;
    ssl_certificate_key /path/key.pem;

    location /wechat/callback {
        proxy_pass http://127.0.0.1:3080;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
    }
}
```

启动：

```bash
cd server
set -a && source bot/config.env && set +a
node bot/wechat.js
```

### 4. 加 LLM（可选）

不配也能用 —— 规则层已经能处理「菜单 / 今天谁做菜 / 我来做 / 我点了什么 / 菜名+数量」。

想让它听懂更随意的说法（"给我整两个硬菜"、"晚上吃啥好"），配一下：

```bash
LLM_BASE=https://api.deepseek.com/v1
LLM_KEY=sk-xxxxx
LLM_MODEL=deepseek-chat
```

只有 LLM 真正被调用时才产生费用，日常的「菜单」「下单」这类指令不花钱。

---

## 机器人能听懂什么

| 你说 | 它做 |
|---|---|
| `菜单` / `有什么菜` | 列出今日菜单 |
| `红烧肉 2份` | 直接下单 |
| `红烧肉2份 番茄炒蛋1份 不要糖` | 一次下两样，备注带上「不要糖」 |
| `两个 蛋炒饭` | 中文数量也认 |
| `今天谁做菜` / `厨房还有啥` | 今日备餐进度 |
| `我来做` / `今天我做饭` | 认领今日厨师 |
| `我点了什么` | 查自己的订单 |
| `帮助` | 用法说明 |

数量支持「2份 / 两个 / 3瓶 / 一份」，备注支持「不要辣 / 少放糖 / 多点盐 / 不甜」。

---

## 关键设计

**uid 映射**：机器人的用户标识直接当点餐后端的 `uid` 用。所以群成员只要在小程序里用同一个标识进过家庭，就自动认得出来。

**权限不绕过**：访客不能直接下单、只有今日厨师能推进状态 —— 这些都是后端校验的，机器人调的还是同一套 API，前端规则绕不过去。

**接 LLM 也只做「翻译」**：LLM 负责把「给我整两个硬菜」变成结构化的菜品列表，真正下单仍然走 `POST /api/orders`。模型幻觉不出不了后端的校验。

---

## 常见问题

**QQ 显示「机器人已下架」/ 4914 错误**
代码 4914 表示只能连沙箱环境。检查 `QQ_SANDBOX=true`，同时确保正式环境用的是 `wss://api.sgroup.qq.com/websocket`。

**QQ 断线后不重连**
正常会指数退避重连（1s → 2s → 4s…最多 30s）。重连成功后会自动走 Resume 补发丢失事件，不用手动重启。

**微信回复「收到，正在处理…」之后就没下文了**
说明客服消息接口没配 `WECHAT_APP_ID` / `WECHAT_APP_SECRET`，或者用户不在 48 小时窗口内。配好凭证，并把被动回复的内容直接改成完整答案（5 秒内算完的话）。

**想同时跑微信和 QQ**
两个进程分开跑即可，互不冲突：

```bash
node bot/qq.js & node bot/wechat.js &
```

---

## 官方文档

- QQ 机器人 WebSocket：https://bot.q.qq.com/wiki/develop/api-v2/dev-prepare/event-emit/websocket.html
- 微信对话开放平台：https://chatbot.weixin.qq.com/docs/
- 企业微信智能机器人：https://work.weixin.qq.com/wework_admin/frame
