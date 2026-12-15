const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const { after, before, test } = require('node:test');
const { createOrders } = require('../lib/orders');
const { createSupabaseOrders } = require('../lib/supabase-orders');
const { createVercelPayHandlers } = require('../lib/vercel-pay');

const originalEnv = {
  ALIPAY_APP_ID: process.env.ALIPAY_APP_ID,
  ALIPAY_NOTIFY_URL: process.env.ALIPAY_NOTIFY_URL
};
process.env.ALIPAY_APP_ID = 'test-app';
process.env.ALIPAY_NOTIFY_URL = 'https://example.test/api/pay/notify';

let db;
let orders;
let handlers;
let queryResponse;

function response() {
  return {
    headers: {},
    statusCode: 200,
    setHeader(name, value) {
      this.headers[name] = value;
    },
    json(payload) {
      this.payload = payload;
      return this;
    },
    end(body) {
      this.body = body;
      if (String(this.headers['Content-Type'] || '').includes('application/json')) {
        this.payload = JSON.parse(body);
      }
      return this;
    }
  };
}

async function call(handler, { method, body, query }) {
  const res = response();
  await handler({ method, body, query }, res);
  return res;
}

before(() => {
  db = new Database(':memory:');
  db.exec(`
    CREATE TABLE orders (
      out_trade_no TEXT PRIMARY KEY,
      trade_no TEXT,
      amount INTEGER NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('pending', 'paid', 'expired')),
      created_at TEXT NOT NULL
    )
  `);
  orders = createOrders(db);
  handlers = createVercelPayHandlers({
    ordersFactory: () => orders,
    clientFactory: () => ({
      checkNotifySignV2: params => params.sign === 'valid',
      exec: async method => {
        if (method === 'alipay.trade.precreate') {
          return { code: '10000', qr_code: 'alipay://test' };
        }
        return queryResponse;
      }
    })
  });
});

after(() => {
  db.close();
  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

test('Vercel create handler creates an order and returns qr_code', async () => {
  const res = await call(handlers.create, {
    method: 'POST',
    body: { total_amount: '8.08', subject: 'Vercel test' }
  });
  assert.equal(res.statusCode, 200);
  assert.equal(res.payload.qr_code, 'alipay://test');
  assert.equal(orders.get(res.payload.out_trade_no).amount, 808);
  assert.equal(res.headers['Cache-Control'], 'no-store');
});

test('Vercel notification and query handlers verify and reconcile payment', async () => {
  const created = await call(handlers.create, {
    method: 'POST',
    body: { total_amount: '4.21', subject: 'Vercel test' }
  });
  const outTradeNo = created.payload.out_trade_no;

  const notify = await call(handlers.notify, {
    method: 'POST',
    body: {
      app_id: 'test-app',
      out_trade_no: outTradeNo,
      total_amount: '4.21',
      trade_status: 'TRADE_SUCCESS',
      trade_no: 'ALI-VERCEL',
      sign: 'valid'
    }
  });
  assert.equal(notify.statusCode, 200);
  assert.equal(notify.body, 'success');
  assert.equal(orders.get(outTradeNo).status, 'paid');

  const second = await call(handlers.create, {
    method: 'POST',
    body: { total_amount: '6.54', subject: 'Lost callback' }
  });
  queryResponse = {
    code: '10000',
    out_trade_no: second.payload.out_trade_no,
    total_amount: '6.54',
    trade_status: 'TRADE_SUCCESS',
    trade_no: 'ALI-QUERY'
  };
  const queried = await call(handlers.query, {
    method: 'GET',
    query: { out_trade_no: second.payload.out_trade_no }
  });
  assert.equal(queried.payload.paid, true);
  assert.equal(orders.get(second.payload.out_trade_no).trade_no, 'ALI-QUERY');
});

test('Vercel rejects an invalid signature before loading or mutating an order', async () => {
  let ordersAccessed = false;
  const rejectHandler = createVercelPayHandlers({
    ordersFactory: () => {
      ordersAccessed = true;
      throw new Error('order store should not be accessed');
    },
    clientFactory: () => ({ checkNotifySignV2: () => false })
  });
  const res = await call(rejectHandler.notify, {
    method: 'POST',
    body: {
      app_id: 'test-app',
      out_trade_no: `SKR${'A'.repeat(24)}`,
      sign: 'invalid'
    }
  });
  assert.equal(res.statusCode, 400);
  assert.equal(res.body, 'failure');
  assert.equal(ordersAccessed, false);
});

test('Supabase order adapter uses the service key and performs idempotent paid updates', async () => {
  let storedOrder = null;
  const requests = [];
  const supabaseOrders = createSupabaseOrders({
    supabaseUrl: 'https://project.supabase.co',
    serviceRoleKey: 'service-role-secret',
    fetchImpl: async (url, options) => {
      requests.push({ url: new URL(url), options });
      let rows = [];
      if (options.method === 'POST') {
        storedOrder = JSON.parse(options.body);
        rows = [storedOrder];
      } else if (options.method === 'GET') {
        rows = storedOrder ? [storedOrder] : [];
      } else if (options.method === 'PATCH') {
        const filters = new URL(url).searchParams;
        if (storedOrder &&
            filters.get('out_trade_no') === `eq.${storedOrder.out_trade_no}` &&
            filters.get('amount') === `eq.${storedOrder.amount}` &&
            filters.get('status') === 'in.(pending,expired)' &&
            storedOrder.status !== 'paid') {
          storedOrder = { ...storedOrder, ...JSON.parse(options.body) };
          rows = [storedOrder];
        }
      }
      return new Response(JSON.stringify(rows), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    }
  });

  const created = await supabaseOrders.create({
    out_trade_no: 'SKRAAAAAAAAAAAAAAAAAAAAAAAA',
    trade_no: null,
    amount: 700,
    status: 'pending',
    created_at: new Date().toISOString()
  });
  assert.equal(created.amount, 700);
  assert.equal((await supabaseOrders.markPaid(created.out_trade_no, 'ALI-DB', 700)).result, 'paid');
  assert.equal((await supabaseOrders.markPaid(created.out_trade_no, 'ALI-DB', 700)).result, 'already_paid');
  assert.equal(requests[0].options.headers.apikey, 'service-role-secret');
  assert.equal(requests[0].url.pathname, '/rest/v1/alipay_orders');
});
