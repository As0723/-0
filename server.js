require('dotenv').config();

const path = require('path');
const express = require('express');
const { createOrders, openDatabase } = require('./lib/orders');
const { createPayRouter } = require('./lib/pay-routes');

const app = express();
const root = __dirname;
const orders = createOrders(openDatabase());

app.disable('x-powered-by');
app.use(express.json({ limit: '20kb' }));
app.use('/api/pay', createPayRouter({ orders }));
app.use(express.static(path.join(root, 'public'), { dotfiles: 'deny', maxAge: '1h' }));
app.get('/', (req, res) => res.sendFile(path.join(root, 'index.html')));
app.get('/styles.css', (req, res) => res.sendFile(path.join(root, 'styles.css')));
app.get('/mobile.css', (req, res) => res.sendFile(path.join(root, 'mobile.css')));
app.get('/pay-result.html', (req, res) => res.sendFile(path.join(root, 'pay-result.html')));

app.use((error, req, res, next) => {
  if (res.headersSent) return next(error);
  if (error instanceof SyntaxError && error.status === 400 && 'body' in error) {
    return res.status(400).json({ error: '请求 JSON 格式无效。' });
  }
  console.error('HTTP request failed:', error.message);
  return res.status(500).json({ error: '服务器内部错误。' });
});

const port = Number(process.env.PORT || 3000);
app.listen(port, '0.0.0.0', () => {
  process.stdout.write(`Express payment server listening on ${port}\n`);
});
