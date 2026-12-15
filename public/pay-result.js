(() => {
  const params = new URLSearchParams(window.location.search);
  const orderNo = params.get('out_trade_no') || '';
  const title = document.querySelector('#result-title');
  const message = document.querySelector('#result-message');
  const order = document.querySelector('#result-order');
  order.textContent = orderNo ? '订单号：' + orderNo : '未找到订单编号';

  if (!/^SKR[0-9A-F]{24}$/.test(orderNo)) {
    title.textContent = '无法识别订单';
    message.textContent = '请返回网站重新发起付款。';
    return;
  }

  let attempts = 0;
  const check = async () => {
    attempts += 1;
    try {
      const response = await fetch('/api/pay/query?out_trade_no=' + encodeURIComponent(orderNo), { cache: 'no-store' });
      const data = await response.json();
      if (response.ok && data.paid === true && data.status === 'paid') {
        title.textContent = '付款成功';
        message.textContent = '支付宝已确认交易成功。';
        return;
      }
      if (response.ok && data.status === 'expired') {
        title.textContent = '订单已过期';
        message.textContent = '二维码已超过 15 分钟有效期，请返回收银台重新创建订单。';
        return;
      }
      if (response.ok && data.paid === false && data.status === 'pending') {
        title.textContent = '等待付款';
        message.textContent = '订单尚未支付。若已付款，请稍后刷新核验。';
      } else {
        title.textContent = '正在核验付款结果';
        message.textContent = '尚未收到最终支付状态，系统会继续查询。';
      }
    } catch {
      message.textContent = '暂时无法查询，请稍后刷新页面。';
    }
    if (attempts < 8) window.setTimeout(check, 2500);
  };
  check();
})();
