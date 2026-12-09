module.exports = async function handler(req, res) {
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    res.statusCode = 405;
    return res.end('Method not allowed');
  }

  const supabaseUrl = process.env.SUPABASE_URL;
  const supabaseKey = process.env.SUPABASE_ANON_KEY || process.env.SUPABASE_PUBLISHABLE_KEY;
  if (!supabaseUrl || !supabaseKey) {
    res.statusCode = 503;
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    return res.end('支付通道尚未完成数据库配置，请稍后重试。');
  }

  try {
    const response = await fetch(
      supabaseUrl.replace(/\/+$/, '') + '/rest/v1/rpc/allocate_pay_link',
      {
        method: 'POST',
        headers: {
          apikey: supabaseKey,
          Authorization: 'Bearer ' + supabaseKey,
          'Content-Type': 'application/json',
          Accept: 'application/json'
        },
        body: JSON.stringify({ p_nonce: Date.now() }),
        cache: 'no-store'
      }
    );

    const payload = await response.json().catch(() => null);
    const allocation = Array.isArray(payload) ? payload[0] : payload;
    if (!response.ok || !allocation || typeof allocation.payment_url !== 'string') {
      console.error('Payment link allocation failed:', response.status, payload);
      res.statusCode = 502;
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      return res.end('支付通道暂时不可用，请稍后重试。');
    }

    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Location', allocation.payment_url);
    res.statusCode = 302;
    return res.end();
  } catch (error) {
    console.error('Payment link allocation error:', error.message);
    res.statusCode = 502;
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    return res.end('支付通道暂时不可用，请稍后重试。');
  }
};
