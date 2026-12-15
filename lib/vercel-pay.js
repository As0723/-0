const crypto = require('crypto');
const { getAlipayClient, required, sendJson } = require('./alipay');
const { amountToCents, centsToAmount } = require('./pay-routes');
const { EXPIRY_MS } = require('./orders');
const { createSupabaseOrders } = require('./supabase-orders');

const SUCCESS_STATUSES = new Set(['TRADE_SUCCESS', 'TRADE_FINISHED']);

function sdkResponse(result, method) {
  if (!result || typeof result !== 'object') return null;
  const responseKey = `${method.replaceAll('.', '_')}_response`;
  return result[responseKey] || result;
}

function setNoStore(res) {
  res.setHeader('Cache-Control', 'no-store');
}

function createVercelPayHandlers({
  ordersFactory = createSupabaseOrders,
  clientFactory = getAlipayClient
} = {}) {
  async function create(req, res) {
    setNoStore(res);
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST');
      return sendJson(res, 405, { error: 'Method not allowed' });
    }

    const cents = amountToCents(req.body && req.body.total_amount);
    if (cents === null) {
      return sendJson(res, 400, { error: '金额须为 0.01 至 100000.00 元，最多两位小数。' });
    }
    const subject = req.body && typeof req.body.subject === 'string' ? req.body.subject.trim() : '';
    if (!subject || subject.length > 80) {
      return sendJson(res, 400, { error: 'subject 必须为 1 至 80 个字符。' });
    }

    const outTradeNo = `SKR${crypto.randomBytes(12).toString('hex').toUpperCase()}`;
    try {
      const orders = ordersFactory();
      await orders.create({
        out_trade_no: outTradeNo,
        trade_no: null,
        amount: cents,
        status: 'pending',
        created_at: new Date().toISOString()
      });

      const result = await clientFactory().exec('alipay.trade.precreate', {
        notify_url: required('ALIPAY_NOTIFY_URL'),
        bizContent: {
          out_trade_no: outTradeNo,
          total_amount: centsToAmount(cents),
          subject,
          timeout_express: '15m'
        }
      });
      const data = sdkResponse(result, 'alipay.trade.precreate');
      if (!data || String(data.code) !== '10000' || typeof data.qr_code !== 'string') {
        console.error('Alipay precreate rejected:', data && (data.sub_code || data.code));
        await orders.setExpired(outTradeNo);
        return sendJson(res, 502, { error: '支付宝暂时无法创建订单，请检查当面付权限和应用配置。' });
      }

      return sendJson(res, 200, {
        out_trade_no: outTradeNo,
        total_amount: centsToAmount(cents),
        subject,
        qr_code: data.qr_code,
        expires_in: EXPIRY_MS / 1000
      });
    } catch (error) {
      console.error('Alipay create order error:', error.code || error.message);
      return sendJson(res, error.code === 'CONFIG_MISSING' ? 503 : 502, {
        error: error.code === 'CONFIG_MISSING'
          ? '收银台服务器或订单数据库尚未配置。'
          : '创建支付宝订单失败，请稍后重试。'
      });
    }
  }

  async function notify(req, res) {
    setNoStore(res);
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST');
      res.statusCode = 405;
      return res.end('failure');
    }

    try {
      const params = req.body && typeof req.body === 'object' ? req.body : {};
      const sdk = clientFactory();
      const validSignature = sdk.checkNotifySignV2(params);
      const appIdMatches = String(params.app_id || '') === required('ALIPAY_APP_ID');
      const outTradeNo = String(params.out_trade_no || '');
      if (!validSignature || !appIdMatches || !/^SKR[0-9A-F]{24}$/.test(outTradeNo)) {
        console.warn('Rejected Alipay notification: invalid signature or order identity');
        res.statusCode = 400;
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        return res.end('failure');
      }

      const cents = amountToCents(String(params.total_amount || ''));
      const orders = ordersFactory();
      const order = await orders.get(outTradeNo);

      if (!order || cents === null || cents !== order.amount ||
          !SUCCESS_STATUSES.has(params.trade_status) || !params.trade_no) {
        console.warn('Rejected Alipay notification: invalid signature or order fields');
        res.statusCode = 400;
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        return res.end('failure');
      }

      const result = await orders.markPaid(outTradeNo, String(params.trade_no), cents);
      if (!['paid', 'already_paid'].includes(result.result)) {
        console.warn('Rejected Alipay notification: order state conflict', outTradeNo, result.result);
        res.statusCode = 400;
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        return res.end('failure');
      }
      res.statusCode = 200;
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      return res.end('success');
    } catch (error) {
      console.error('Alipay notification processing failed:', error.code || error.message);
      res.statusCode = 500;
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      return res.end('failure');
    }
  }

  async function query(req, res) {
    setNoStore(res);
    if (req.method !== 'GET') {
      res.setHeader('Allow', 'GET');
      return sendJson(res, 405, { error: 'Method not allowed' });
    }

    const outTradeNo = String(req.query && req.query.out_trade_no || '');
    if (!/^SKR[0-9A-F]{24}$/.test(outTradeNo)) {
      return sendJson(res, 400, { error: '订单编号无效。' });
    }

    try {
      const orders = ordersFactory();
      const order = await orders.get(outTradeNo);
      if (!order) return sendJson(res, 404, { error: '订单不存在。' });
      if (order.status === 'paid') {
        return sendJson(res, 200, {
          out_trade_no: outTradeNo,
          status: 'paid',
          paid: true,
          trade_no: order.trade_no,
          total_amount: centsToAmount(order.amount)
        });
      }

      const result = await clientFactory().exec('alipay.trade.query', {
        bizContent: { out_trade_no: outTradeNo }
      });
      const data = sdkResponse(result, 'alipay.trade.query');
      if (!data) throw new Error('Empty Alipay query response');
      if (String(data.code) !== '10000') {
        if (data.sub_code !== 'ACQ.TRADE_NOT_EXIST') {
          console.error('Alipay query rejected:', data.sub_code || data.code);
          return sendJson(res, 502, { error: '支付宝暂时无法查询，请稍后重试。' });
        }
        const current = await orders.get(outTradeNo);
        return sendJson(res, 200, {
          out_trade_no: outTradeNo,
          status: current.status,
          paid: false
        });
      }

      if (data.out_trade_no !== outTradeNo ||
          (data.app_id && String(data.app_id) !== required('ALIPAY_APP_ID'))) {
        return sendJson(res, 502, { error: '支付宝返回的订单或应用编号不匹配。' });
      }

      if (SUCCESS_STATUSES.has(data.trade_status)) {
        const paidCents = amountToCents(String(data.total_amount || ''));
        if (paidCents === null || paidCents !== order.amount || !data.trade_no) {
          console.error('Alipay query amount mismatch:', outTradeNo);
          return sendJson(res, 502, { error: '支付宝订单金额与本地订单不匹配。' });
        }
        const saved = await orders.markPaid(outTradeNo, String(data.trade_no), paidCents);
        if (!['paid', 'already_paid'].includes(saved.result)) {
          return sendJson(res, 409, { error: '订单支付状态冲突，请联系商户处理。' });
        }
        return sendJson(res, 200, {
          out_trade_no: outTradeNo,
          status: 'paid',
          paid: true,
          trade_no: data.trade_no,
          total_amount: centsToAmount(paidCents)
        });
      }

      const current = data.trade_status === 'TRADE_CLOSED'
        ? await orders.setExpired(outTradeNo)
        : await orders.get(outTradeNo);
      return sendJson(res, 200, {
        out_trade_no: outTradeNo,
        status: current.status,
        paid: false,
        trade_status: data.trade_status || 'UNKNOWN'
      });
    } catch (error) {
      console.error('Alipay query error:', error.code || error.message);
      return sendJson(res, error.code === 'CONFIG_MISSING' ? 503 : 502, {
        error: error.code === 'CONFIG_MISSING'
          ? '收银台服务器或订单数据库尚未配置。'
          : '查询支付状态失败，请稍后重试。'
      });
    }
  }

  return { create, notify, query };
}

module.exports = { createVercelPayHandlers };
