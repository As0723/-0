const LINKS = [
  'https://qr.alipay.com/2m617289hytnxt5ci9gsx3a',
  'https://qr.alipay.com/2m619487hpccmtp0ijiwv35',
  'https://qr.alipay.com/fkx19882nvd5fsat4sxsedb',
  'https://qr.alipay.com/fkx14253iuyfmi6qohgjl4d',
  'alipays://platformapi/startapp?appId=2021007125648342',
  'https://qr.alipay.com/45t15560xkmnwfkmiomdb16',
  'https://qr.alipay.com/45t14128zedqxs4btamzfdb',
  'https://qr.alipay.com/45t11677yj8p2etknzfmb05'
];

const LUA = `
local urls = {}
for i = 3, #ARGV do urls[#urls + 1] = ARGV[i] end
if redis.call('ZCARD', KEYS[1]) == 0 then
  for _, url in ipairs(urls) do redis.call('ZADD', KEYS[1], 0, url) end
end
local rows = redis.call('ZRANGE', KEYS[1], 0, -1, 'WITHSCORES')
local minScore = nil
local candidates = {}
for i = 1, #rows, 2 do
  local score = tonumber(rows[i + 1])
  if minScore == nil or score < minScore then
    minScore = score
    candidates = { rows[i] }
  elseif score == minScore then
    candidates[#candidates + 1] = rows[i]
  end
end
local seq = redis.call('INCR', KEYS[2])
math.randomseed(tonumber(ARGV[1]) + seq)
local selected = candidates[math.random(#candidates)]
redis.call('ZADD', KEYS[1], tonumber(ARGV[1]), selected)
return selected
`;

module.exports = async function handler(req, res) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.setHeader('Allow', 'GET, HEAD');
    res.statusCode = 405;
    return res.end('Method not allowed');
  }

  const url = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) {
    res.statusCode = 503;
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    return res.end('支付通道尚未完成数据库授权，请先连接 Vercel Upstash Redis。');
  }

  try {
    const command = ['EVAL', LUA, '2', 'skr:pay:last_used', 'skr:pay:sequence', String(Date.now()), ...LINKS];
    const response = await fetch(url.replace(/\/$/, ''), {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(command),
      cache: 'no-store'
    });
    const payload = await response.json();
    if (!response.ok || payload.error || typeof payload.result !== 'string') {
      console.error('Payment link allocation failed:', payload.error || response.status);
      res.statusCode = 502;
      return res.end('支付通道暂时不可用，请稍后重试。');
    }
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Location', payload.result);
    res.statusCode = 302;
    return res.end();
  } catch (error) {
    console.error('Payment link allocation error:', error.message);
    res.statusCode = 502;
    return res.end('支付通道暂时不可用，请稍后重试。');
  }
};
