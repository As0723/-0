const crypto = require('crypto');
const express = require('express');
const { getAlipayClient, required } = require('./alipay');
const { EXPIRY_MS } = require('./orders');

const SUCCESS_STATUSES = new Set(['TRADE_SUCCESS', 'TRADE_FINISHED']);

function amountToCents(value) {
  if (typeof value !== 'string' || !/^\d{1,6}(?:\.\d{1,2})?$/.test(value)) return null;
  const [yuan, fraction = ''] = value.split('.');
  const cents = Number(yuan) * 100 + Number((fraction + '00').slice(0, 2));
  return Number.isSafeInteger(cents) && cents >= 1 && cents <= 10000000 ? cents : null;
}

function centsToAmount(cents) {
  return (cents / 100).toFixed(2);
}

function sdkResponse(result, method) {
  if (!result || typeof result !== 'object') return null;
  const responseKey = `${method.replaceAll('.', '_')}_response`;
  return result[responseKey] || result.data || result;
}

function createPayRouter({ orders, clientFactory = getAlipayClient }) {
  const router = express.Router();
  router.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });

  router.post('/create', async (req, res) => {
    const cents = amountToCents(req.body && req.body.total_amount);
    if (cents === null) {
      return res.status(400).json({ error: '金额须为 0.01 至 100000.00 元，最多两位小数。' });
    }

    const subject = req.body && typeof req.body.subject === 'string' ? req.body.subject.trim() : '';
    if (!subject || subject.length > 80) {
      return res.status(400).json({ error: 'subject 必须为 1 至 80 个字符。' });
    }

    const outTradeNo = `SKR${crypto.randomBytes(12).toString('hex').toUpperCase()}`;
    try {
      orders.create({
        out_trade_no: outTradeNo,
        amount: cents,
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
        orders.setExpired(outTradeNo);
        return res.status(502).json({ error: '支付宝暂时无法创建订单，请检查当面付权限和应用配置。' });
      }

      return res.status(200).json({
        out_trade_no: outTradeNo,
        total_amount: centsToAmount(cents),
        subject,
        qr_code: data.qr_code,
        expires_in: EXPIRY_MS / 1000
      });
    } catch (error) {
      console.error('Alipay create order error:', error.code || error.message);
      return res.status(error.code === 'CONFIG_MISSING' ? 503 : 502).json({
        error: error.code === 'CONFIG_MISSING' ? '收银台服务器尚未配置支付宝密钥。' : '创建支付宝订单失败，请稍后重试。'
      });
    }
  });

  router.post('/notify', express.urlencoded({ extended: false, limit: '20kb' }), async (req, res) => {
    try {
      const params = req.body && typeof req.body === 'object' ? req.body : {};
      const sdk = clientFactory();
      const validSignature = sdk.checkNotifySignV2(params);
      const appIdMatches = String(params.app_id || '') === required('ALIPAY_APP_ID');
      const outTradeNo = String(params.out_trade_no || '');
      if (!validSignature || !appIdMatches || !/^SKR[0-9A-F]{24}$/.test(outTradeNo)) {
        console.warn('Rejected Alipay notification: invalid signature or order identity');
        return res.status(400).type('text/plain').send('failure');
      }

      const cents = amountToCents(String(params.total_amount || ''));
      const order = orders.get(outTradeNo);
      const paid = SUCCESS_STATUSES.has(params.trade_status);

      if (!order || cents === null || cents !== order.amount || !paid || !params.trade_no) {
        console.warn('Rejected Alipay notification: invalid signature or order fields');
        return res.status(400).type('text/plain').send('failure');
      }

      const result = orders.markPaid(outTradeNo, String(params.trade_no), cents);
      if (!['paid', 'already_paid'].includes(result.result)) {
        console.warn('Rejected Alipay notification: order state conflict', outTradeNo, result.result);
        return res.status(400).type('text/plain').send('failure');
      }
      return res.status(200).type('text/plain').send('success');
    } catch (error) {
      console.error('Alipay notification verification failed:', error.code || error.message);
      return res.status(500).type('text/plain').send('failure');
    }
  });

  router.get('/query', async (req, res) => {
    const outTradeNo = String(req.query.out_trade_no || '');
    if (!/^SKR[0-9A-F]{24}$/.test(outTradeNo)) {
      return res.status(400).json({ error: '订单编号无效。' });
    }

    const order = orders.get(outTradeNo);
    if (!order) return res.status(404).json({ error: '订单不存在。' });
    if (order.status === 'paid') {
      return res.json({
        out_trade_no: order.out_trade_no,
        status: order.status,
        paid: true,
        trade_no: order.trade_no,
        total_amount: centsToAmount(order.amount)
      });
    }

    try {
      const result = await clientFactory().exec('alipay.trade.query', {
        bizContent: { out_trade_no: outTradeNo }
      });
      const data = sdkResponse(result, 'alipay.trade.query');
      if (!data) throw new Error('Empty Alipay query response');
      if (String(data.code) !== '10000') {
        if (data.sub_code !== 'ACQ.TRADE_NOT_EXIST') {
          console.error('Alipay query rejected:', data.sub_code || data.code);
          return res.status(502).json({ error: '支付宝暂时无法查询，请稍后重试。' });
        }
        const current = orders.get(outTradeNo);
        return res.json({ out_trade_no: outTradeNo, status: current.status, paid: false });
      }

      if (data.out_trade_no !== outTradeNo) {
        return res.status(502).json({ error: '支付宝返回的订单号不匹配。' });
      }
      if (data.app_id && String(data.app_id) !== required('ALIPAY_APP_ID')) {
        return res.status(502).json({ error: '支付宝返回的应用编号不匹配。' });
      }

      if (SUCCESS_STATUSES.has(data.trade_status)) {
        const paidCents = amountToCents(String(data.total_amount || ''));
        if (paidCents === null || paidCents !== order.amount || !data.trade_no) {
          console.error('Alipay query amount mismatch:', outTradeNo);
          return res.status(502).json({ error: '支付宝订单金额与本地订单不匹配。' });
        }
        const saved = orders.markPaid(outTradeNo, String(data.trade_no), paidCents);
        if (!['paid', 'already_paid'].includes(saved.result)) {
          return res.status(409).json({ error: '订单支付状态冲突，请联系商户处理。' });
        }
        return res.json({
          out_trade_no: outTradeNo,
          status: 'paid',
          paid: true,
          trade_no: data.trade_no,
          total_amount: centsToAmount(paidCents)
        });
      }

      const current = data.trade_status === 'TRADE_CLOSED'
        ? orders.setExpired(outTradeNo)
        : orders.get(outTradeNo);
      return res.json({
        out_trade_no: outTradeNo,
        status: current.status,
        paid: false,
        trade_status: data.trade_status || 'UNKNOWN'
      });
    } catch (error) {
      console.error('Alipay query error:', error.code || error.message);
      return res.status(error.code === 'CONFIG_MISSING' ? 503 : 502).json({
        error: error.code === 'CONFIG_MISSING' ? '收银台服务器尚未配置支付宝密钥。' : '查询支付状态失败，请稍后重试。'
      });
    }
  });

  return router;
}

module.exports = { amountToCents, centsToAmount, createPayRouter };
