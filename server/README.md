# Option 4 · 自托管运行说明

把小程序后端跑在你自己的电脑上，家人通过 Cloudflare Tunnel 访问，**零服务器租金**。

## 1. 启动后端
```bash
cd server
npm install
npm start
# 看到 "家庭点餐后端已启动: http://localhost:3000" 即成功
```

## 2. 用 Cloudflare Tunnel 暴露到公网（自动 HTTPS）
```bash
# 安装 cloudflared 后执行：
cloudflared tunnel --url http://localhost:3000
```
终端会给出一个 `https://xxxx.trycloudflare.com` 临时域名（每次重启会变）。
想固定域名：用 `cloudflared tunnel create` + 自有已备案域名（国内访问更稳）。

## 3. 小程序对接
打开 `utils/order-store.js`：
```js
const USE_HTTP = true;
const API_BASE = 'https://xxxx.trycloudflare.com'; // 改成你的隧道域名
```

## 4. 关键：跳过域名校验
`project.config.json` 里已设 `"urlCheck": false`（= 开发者工具「不校验合法域名」）。
家用电脑域名未备案，必须走这一步 + 用**体验版**发给家人（≤15 人），不能正式发布。

## 5. 真机给家人用
微信开发者工具 → 上传 → 生成**体验版** → 把家人加为「体验成员」扫码即用。

## 注意
- 电脑需**常开**、不断网，否则家人连不上。
- 数据存在你电脑 `server/data.json`，完全自己掌控。
- Tailscale 方案：若家人都装了 Tailscale 并加入你的 tailnet，也可直接填内网地址，但每台手机都要装客户端，摩擦更大，一般不如 Cloudflare Tunnel 省事。
