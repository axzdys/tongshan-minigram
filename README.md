# 家庭点餐小程序（order-demo）

一个给一家人用的微信点餐小程序：全家共享同一份菜单和订单，支持今日厨师、备餐进度、访客特批、消息通知，并接入了自建 Supabase 菜谱库。

双后端可选：**云开发（默认）** 或 **自托管 Node 服务**，只改前端开关切换。

## 文档

| 文档 | 内容 |
|---|---|
| [部署说明](docs/部署说明.md) | 云开发 / 自托管两种部署方式、环境变量、部署检查、更新流程、故障排查 |
| [使用说明](docs/使用说明.md) | 家人视角的完整操作：创建/加入家庭、点餐、备餐、菜单管理、菜谱数据库 |
| [功能说明](docs/功能说明.md) | 页面清单、角色权限矩阵、核心业务规则、补菜谱链路、已知限制 |
| [数据库说明](docs/数据库说明.md) | Supabase `recipes` 表结构与 RLS、查询接口、缓存与兜底；云开发集合与自托管 data.json |

## 主要功能

- **家庭与成员**：创建新家庭、6 位邀请码加入、分享邀请；家庭成员 / 朋友 / 访客；家庭主可改称呼、改家庭角色、移除成员；离开家庭 / 解散家庭（折叠在危险操作区，家庭主离开可指定继任）。
- **共享菜单**：菜品与分类增删改、排序、图片上传、价格展示切换（显示 / 隐藏 / 自定义文案）；批量补全图片与菜谱、换图 / 换一批、文件批量导入、链接导入、补回出厂做法。
- **点餐与订单**：今日厨师、购物车、重复点单提醒、备注、下单；「已有订单」查看今日 / 历史 / 他人订单；访客不能直接下单，需走「申请特批」由家人接受。
- **备餐**：今日要做的菜按份合并；厨师确认订单；严格按「已接单 → 买菜中 → 做饭中 → 出锅」推进；「编辑今日要做的菜」支持按份 +/-、替换（可只换其中几份）、删除（可只删几份）并写原因通知点单人；戳一戳家人（备餐页头像区）。
- **菜谱数据库**：浏览 / 搜索自建 Supabase 菜谱库（当前快照 217 道川菜）；按菜系 / 书 / 分类筛选（选项从库中 distinct 缓存）；查看简介与食材做法；选择分类一键加入自家菜单（同名可更新做法）。
- **消息**：站内消息中心；可选微信一次性订阅消息通知（点餐 / 进度 / 取消 / 出锅）。

## 目录结构

```text
order-demo/
├─ miniprogram/              # 小程序前端
│  ├─ app.json               # 8 个页面：点餐/订单/备餐/设置 + 我是谁/家庭管理/菜单管理/菜谱数据库
│  ├─ utils/cloud.js         # 云函数 / HTTP 调用出口、缓存、订阅消息模板 ID
│  ├─ utils/order-store.js   # 菜单/订单/设置的数据层（本地 / 云开发 / HTTP 三选一）
│  ├─ utils/recipe-seed.js   # 出厂菜谱模板、做法文本拆行与视图
│  └─ pages/                 # menu / orders / kitchen / settings / profile / family / menu-admin / recipe-db
├─ cloudfunctions/api/       # 云函数 api（默认后端，含 recipe-supabase.js）
├─ server/                   # 自托管 Node 后端（Express，含 recipe-supabase.js、data.json 与 uploads）
├─ tests/                    # 纯 Node 测试（权限、缓存、图片压缩、Supabase 查询 mock）
└─ docs/                     # 四份说明文档
```

## 快速开始

1. 微信开发者工具导入本目录（`project.config.json` 里的 AppID 换成自己的小程序 AppID）。
2. 选一种后端：
   - **云开发（默认）**：开通云开发环境 → 右键 `cloudfunctions/api` →「上传并部署：云端安装依赖」→ 在云开发控制台给云函数 `api` 配环境变量 `SUPABASE_URL`、`SUPABASE_ANON_KEY`（不配菜谱库也可用，只是菜谱库相关功能为空/走本地模板）。
   - **自托管**：`cd server && npm install && npm start`，在 `miniprogram/utils/cloud.js` 与 `miniprogram/utils/order-store.js` 两处把 `USE_HTTP = true` 并把 `API_BASE` 指向后端地址。
3. 编译运行，首次进入按弹窗创建/加入家庭并选择身份。详细步骤见 [部署说明](docs/部署说明.md)。

## 关键配置位置

| 配置 | 位置 | 说明 |
|---|---|---|
| `USE_HTTP` / `API_BASE` | `miniprogram/utils/cloud.js`、`miniprogram/utils/order-store.js` | 两处都要改；`false` 走云开发，`true` 走自托管 |
| `USE_CLOUD_ORDERS` / `USE_CLOUD_MENU` | `miniprogram/utils/order-store.js` | 订单/菜单是否上云（默认 `true`） |
| `ENV_ID` | `miniprogram/utils/cloud.js` | 只有一个云环境留空；多环境才填环境 ID |
| `SUPABASE_URL` / `SUPABASE_ANON_KEY` | 云函数 `api` 环境变量 / 自托管进程环境变量 | 只在服务端使用，**不要写进前端或提交仓库** |
| 订阅消息模板 ID | `miniprogram/utils/cloud.js`、`cloudfunctions/api/index.js` 的 `TPL` | 4 个模板：点餐成功 / 进度 / 取消 / 用餐提醒 |

## 测试

```bash
npm test                              # 权限校验、缓存、图片压缩
node tests/recipe-supabase.test.js    # 菜谱库查询模块 + enrich 链路（本地 mock，不需要真实 key 和网络）
```

## 数据与隐私

- 仓库公开版本（`code-only` 分支）**不包含** `server/data.json` 与 `server/uploads/`，也不包含任何 Supabase key。
- 自托管的数据在 `server/data.json` 和 `server/uploads/`，请自行定期备份，不要提交到公开仓库。
- 云开发数据在云开发数据库集合中；菜谱库数据在你自己的 Supabase 项目中。
