# 支付宝收银台接入说明

## Express 当面付接入

- 创建二维码：`POST /api/pay/create`，JSON 字段为 `total_amount`（元字符串）和 `subject`。
- 异步通知：`POST /api/pay/notify`，校验 RSA2 签名、AppID、订单号和金额后幂等更新订单。
- 主动查单：`GET /api/pay/query?out_trade_no=...`，通过支付宝查单补偿丢失的异步通知。
- 使用 `npm start` 启动独立 Express 服务时，订单存放在 SQLite `orders` 表，金额以整数分保存；二维码和本地订单都以 15 分钟为期。
- Vercel 部署使用 `api/pay/*.js` Serverless Functions 和 Supabase `alipay_orders` 表（金额同样以整数分保存），不会运行 Express `server.js` 或使用 SQLite 文件。
- 浏览器每 2 秒查询服务端状态；只有服务端确认支付宝已支付后才跳转成功页。

订单表：

```sql
CREATE TABLE orders (
  out_trade_no TEXT PRIMARY KEY,
  trade_no TEXT,
  amount INTEGER NOT NULL CHECK (amount > 0),
  status TEXT NOT NULL CHECK (status IN ('pending', 'paid', 'expired')),
  created_at TEXT NOT NULL
);
```

## 本地运行

使用 Node.js 22，在项目目录执行 `npm ci`，复制 `.env.example` 为 `.env` 并填入真实配置，然后运行 `npm start`。`.env` 和 SQLite 数据文件已加入 `.gitignore`。

| 变量名 | 内容 |
| --- | --- |
| `ALIPAY_APP_ID` | 支付宝开放平台应用 AppID |
| `ALIPAY_PRIVATE_KEY` | 应用私钥 PEM 内容 |
| `ALIPAY_PUBLIC_KEY` | 支付宝公钥 PEM 内容 |
| `ALIPAY_GATEWAY` | 正式网关 `https://openapi.alipay.com/gateway.do` |
| `ALIPAY_NOTIFY_URL` | 服务端可公网访问的 HTTPS 地址，路径为 `/api/pay/notify` |
| `ALIPAY_KEY_TYPE` | 可选；默认 `PKCS8`，PKCS1 密钥设置为 `PKCS1` |
| `DATABASE_PATH` | 可选；默认 `./data/orders.sqlite` |
| `SUPABASE_URL` | Vercel 部署时使用的 Supabase 项目 URL |
| `SUPABASE_SERVICE_ROLE_KEY` | Vercel 服务端专用 Supabase service role key；仅配置于 Vercel 环境变量，绝不可放在浏览器或提交到 Git |

私钥和公钥只能配置在服务端环境变量，不得提交到 Git 或发送给浏览器。`.env.example` 只包含占位值。支付宝异步通知需要公网可访问的 HTTPS 回调地址。

## Vercel 部署与上线前提

1. 在 Supabase SQL Editor 执行 [`database/alipay-orders.sql`](../../database/alipay-orders.sql) 创建订单表并启用 RLS。
2. 在 Vercel 项目配置 `SUPABASE_URL`、`SUPABASE_SERVICE_ROLE_KEY`、支付宝 AppID/密钥/网关，以及指向 `https://<部署域名>/api/pay/notify` 的 `ALIPAY_NOTIFY_URL`。service role key 只用于 Serverless Function 服务端访问，不能公开。
3. Vercel Functions 以 service role 访问 `alipay_orders`；客户端无表权限。确保生产、预览环境连接到各自预期的 Supabase 项目，并仅向生产环境配置生产支付宝凭证。
4. 独立 Express 部署则继续使用 `DATABASE_PATH` SQLite，并确保运行主机提供持久化磁盘和备份。
5. 支付宝应用需已签约并开通当面付权限；个人开发者能否开通以及所需主体/资质以支付宝开放平台审核和协议为准，本代码不会绕过资质要求。
6. 确认使用 RSA2、密钥配对正确、网关与应用环境一致，并且回调 URL 使用 HTTPS。
7. 金额服务端仅接受 0.01 至 100000.00 元且最多两位小数；通知和查单均须与本地订单金额一致后才记为 paid。

## 官方资料

- [支付宝当面付预创建接口](https://developer.alibaba.com/docs/api.htm?apiId=862&docType=4)
- [支付宝 Node.js SDK](https://github.com/alipay/alipay-sdk-nodejs-all)
