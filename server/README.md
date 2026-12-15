# 自托管后端（server/）

家庭点餐小程序的自托管 Node 后端：Express + 本地 `data.json`，零云开发依赖。完整部署说明（含云开发方案）见 [docs/部署说明.md](../docs/部署说明.md)，数据库字段见 [docs/数据库说明.md](../docs/数据库说明.md)。

## 启动

```bash
cd server
npm install
npm start
# 默认 http://localhost:3000（可用 PORT 环境变量改端口）
```

需要 Supabase 菜谱库时，启动前设置进程环境变量（不读取 `.env`）：

Git Bash / macOS / Linux：

```bash
SUPABASE_URL='https://<project-ref>.supabase.co' \
SUPABASE_ANON_KEY='<anon-key>' \
npm start
```

Windows PowerShell：

```powershell
$env:SUPABASE_URL='https://<project-ref>.supabase.co'
$env:SUPABASE_ANON_KEY='<anon-key>'
npm start
```

- 使用 Supabase **anon/publishable key** + 只读 RLS，不要用 `service_role` key。
- 不配环境变量也能启动，只是「菜谱数据库」相关接口返回空列表，补菜谱回退本地模板/搜索。

## 小程序对接

在 `miniprogram/` 的**两个文件**里改开关（默认都是 `false`）：

```js
// miniprogram/utils/cloud.js
const USE_HTTP = true;
const API_BASE = 'http://192.168.1.100:3000';

// miniprogram/utils/order-store.js
const USE_HTTP = true;
const API_BASE = 'http://192.168.1.100:3000';
```

- 局域网：手机和电脑连同一个 WiFi，把 `API_BASE` 改成电脑的局域网 IPv4；开发者工具「详情 → 本地设置 → 不校验合法域名」(`project.config.json` 已设 `urlCheck:false`)。
- 公网：临时可用 `cloudflared tunnel --url http://localhost:3000` 得到 `https://xxxx.trycloudflare.com`；正式使用请部署到自己的服务器并配置 HTTPS/域名。
- 体验版/开发版可跳过域名校验；正式版发布需按微信要求配置 request 合法域名。
- 真机给家人用：开发者工具上传 → 生成体验版 → 把家人加为体验成员扫码。

## 主要接口

- 家庭/身份：`/api/family/state`、`/api/family/profile`、`/api/family/create`、`/api/family/join`、`/api/family/leave`、`/api/family/dissolve`、`/api/family/member/rename|remove`
- 厨师/抢厨/戳一戳：`/api/family/chef`、`/api/family/chef/cancel|request|approve|reject`、`/api/family/poke`、`/api/family/pokes/read`
- 菜单/订单/备餐：`/api/menu`、`/api/menu/backfill`、`/api/cart`、`/api/orders`、`/api/kitchen`、`/api/kitchen/edit`、`/api/kitchen/progress`、`/api/live`、`/api/messages`、`/api/notify/log`
- 菜谱：`/api/recipe/enrich`、`/api/recipe/swap-image`、`/api/recipe/fetch`、`/api/recipe-db/list|facets|detail`
- 上传：`/api/upload`（头像/菜品图，存 `uploads/`）

## 数据与备份

- `data.json`：家庭、成员、菜单、订单、购物车等；`uploads/`：上传图片。请定期备份这两个路径。
- 公开 GitHub 仓库的 `main`（`code-only` 分支）**不包含**这两项，切勿把真实数据和 key 提交到公开仓库。
- 自托管无微信 openid，用每台设备本地生成的 `uid` 作为身份；当前未接入微信订阅消息。
