const { required } = require('./alipay');
const { EXPIRY_MS } = require('./orders');

function createSupabaseOrders({
  supabaseUrl = required('SUPABASE_URL'),
  serviceRoleKey = required('SUPABASE_SERVICE_ROLE_KEY'),
  fetchImpl = fetch
} = {}) {
  const endpoint = new URL('/rest/v1/alipay_orders', supabaseUrl);
  const headers = {
    apikey: serviceRoleKey,
    Authorization: `Bearer ${serviceRoleKey}`,
    'Content-Type': 'application/json',
    Accept: 'application/json'
  };

  async function request(method, filters = {}, body) {
    const url = new URL(endpoint);
    for (const [key, value] of Object.entries(filters)) url.searchParams.set(key, value);

    const response = await fetchImpl(url, {
      method,
      headers: {
        ...headers,
        ...(method === 'GET' ? {} : { Prefer: 'return=representation' })
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      cache: 'no-store'
    });
    if (!response.ok) {
      throw new Error(`Supabase orders request failed with status ${response.status}`);
    }
    if (response.status === 204) return [];
    return response.json();
  }

  async function find(outTradeNo) {
    const rows = await request('GET', {
      out_trade_no: `eq.${outTradeNo}`,
      select: '*',
      limit: '1'
    });
    return rows[0] || null;
  }

  async function patch(filters, values) {
    return request('PATCH', filters, values);
  }

  return {
    async create(order) {
      const rows = await request('POST', {}, order);
      if (!rows[0]) throw new Error('Supabase did not return the inserted order');
      return rows[0];
    },
    async get(outTradeNo) {
      const order = await find(outTradeNo);
      if (order && order.status === 'pending') {
        const cutoff = new Date(Date.now() - EXPIRY_MS).toISOString();
        await patch({
          out_trade_no: `eq.${outTradeNo}`,
          status: 'eq.pending',
          created_at: `lt.${cutoff}`
        }, { status: 'expired' });
        return find(outTradeNo);
      }
      return order;
    },
    async markPaid(outTradeNo, tradeNo, amount) {
      const order = await find(outTradeNo);
      if (!order) return { result: 'missing' };
      if (order.amount !== amount) return { result: 'amount_mismatch', order };
      if (order.status === 'paid') {
        return {
          result: order.trade_no === tradeNo ? 'already_paid' : 'trade_mismatch',
          order
        };
      }

      const rows = await patch({
        out_trade_no: `eq.${outTradeNo}`,
        amount: `eq.${amount}`,
        status: 'in.(pending,expired)'
      }, { trade_no: tradeNo, status: 'paid' });

      if (rows[0]) return { result: 'paid', order: rows[0] };
      const current = await find(outTradeNo);
      if (current && current.status === 'paid' && current.amount === amount) {
        return {
          result: current.trade_no === tradeNo ? 'already_paid' : 'trade_mismatch',
          order: current
        };
      }
      return { result: current ? 'state_conflict' : 'missing', order: current };
    },
    async setExpired(outTradeNo) {
      await patch({
        out_trade_no: `eq.${outTradeNo}`,
        status: 'eq.pending'
      }, { status: 'expired' });
      return find(outTradeNo);
    }
  };
}

module.exports = { createSupabaseOrders };
