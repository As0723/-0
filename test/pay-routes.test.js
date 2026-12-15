const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const { after, before, test } = require('node:test');
const { amountToCents, createPayRouter } = require('../lib/pay-routes');
const { createOrders, openDatabase } = require('../lib/orders');

const originalEnv = {
  ALIPAY_APP_ID: process.env.ALIPAY_APP_ID,
  ALIPAY_NOTIFY_URL: process.env.ALIPAY_NOTIFY_URL
};
process.env.ALIPAY_APP_ID = 'test-app';
process.env.ALIPAY_NOTIFY_URL = 'https://example.test/api/pay/notify';

let server;
let baseUrl;
let db;
let orders;
let queryResponse;
let precreateCall;

before(async () => {
  db = openDatabase(':memory:');
  orders = createOrders(db);

  const app = express();
  app.use(express.json());
  app.use('/api/pay', createPayRouter({
    orders,
    clientFactory: () => ({
      checkNotifySignV2: params => params.sign === 'valid',
      exec: async (method, options) => {
        if (method === 'alipay.trade.precreate') {
          precreateCall = options;
          return { code: '10000', qr_code: 'alipay://test' };
        }
        return queryResponse;
      }
    })
  }));
  server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  db.close();
  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

test('amount parser accepts exact cents and rejects malformed or over-precision values', () => {
  assert.equal(amountToCents('9.90'), 990);
  assert.equal(amountToCents('0.01'), 1);
  assert.equal(amountToCents('100000.00'), 10000000);
  assert.equal(amountToCents('9.999'), null);
  assert.equal(amountToCents(9.9), null);
  assert.equal(amountToCents('0.00'), null);
});

test('expired orders can still be marked paid by a verified late provider result', () => {
  const outTradeNo = `SKR${'A'.repeat(24)}`;
  orders.create({
    out_trade_no: outTradeNo,
    amount: 125,
    created_at: new Date(Date.now() - 16 * 60 * 1000).toISOString()
  });
  assert.equal(orders.get(outTradeNo).status, 'expired');
  assert.equal(orders.markPaid(outTradeNo, 'ALI-LATE', 125).result, 'paid');
  assert.equal(orders.get(outTradeNo).status, 'paid');
});

test('create stores cents and sends a two-decimal amount to Alipay', async () => {
  const response = await fetch(`${baseUrl}/api/pay/create`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ total_amount: '9.90', subject: '会员解锁' })
  });
  const result = await response.json();
  assert.equal(response.status, 200);
  assert.equal(result.qr_code, 'alipay://test');
  assert.match(result.out_trade_no, /^SKR[0-9A-F]{24}$/);
  assert.equal(precreateCall.notify_url, process.env.ALIPAY_NOTIFY_URL);
  assert.equal(precreateCall.bizContent.total_amount, '9.90');
  assert.equal(precreateCall.bizContent.timeout_express, '15m');
  assert.equal(orders.get(result.out_trade_no).amount, 990);
});

test('notification verifies, checks amount, and handles duplicate callbacks idempotently', async () => {
  const created = await fetch(`${baseUrl}/api/pay/create`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ total_amount: '3.50', subject: 'test' })
  }).then(response => response.json());
  const sendNotify = async (overrides = {}) => fetch(`${baseUrl}/api/pay/notify`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      app_id: 'test-app',
      out_trade_no: created.out_trade_no,
      total_amount: '3.50',
      trade_status: 'TRADE_SUCCESS',
      trade_no: 'ALI-1',
      sign: 'valid',
      ...overrides
    })
  });

  assert.equal((await sendNotify({ total_amount: '3.51' })).status, 400);
  assert.equal((await sendNotify({ sign: 'invalid' })).status, 400);
  const first = await sendNotify();
  const duplicate = await sendNotify();
  assert.equal(await first.text(), 'success');
  assert.equal(await duplicate.text(), 'success');
  assert.equal(orders.get(created.out_trade_no).status, 'paid');
});

test('query reconciles a paid Alipay trade when its notification was lost', async () => {
  const created = await fetch(`${baseUrl}/api/pay/create`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ total_amount: '12.34', subject: 'test' })
  }).then(response => response.json());
  queryResponse = {
    code: '10000',
    out_trade_no: created.out_trade_no,
    total_amount: '12.34',
    trade_status: 'TRADE_SUCCESS',
    trade_no: 'ALI-2'
  };

  const response = await fetch(`${baseUrl}/api/pay/query?out_trade_no=${created.out_trade_no}`);
  const result = await response.json();
  assert.equal(result.paid, true);
  assert.equal(result.status, 'paid');
  assert.equal(orders.get(created.out_trade_no).trade_no, 'ALI-2');
});
