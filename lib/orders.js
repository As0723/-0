const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');

const EXPIRY_MS = 15 * 60 * 1000;

function openDatabase(databasePath = process.env.DATABASE_PATH || path.join(__dirname, '..', 'data', 'orders.sqlite')) {
  fs.mkdirSync(path.dirname(path.resolve(databasePath)), { recursive: true });
  const db = new Database(databasePath);
  db.pragma('journal_mode = WAL');
  db.exec(`
    CREATE TABLE IF NOT EXISTS orders (
      out_trade_no TEXT PRIMARY KEY,
      trade_no TEXT,
      amount INTEGER NOT NULL CHECK (amount > 0),
      status TEXT NOT NULL CHECK (status IN ('pending', 'paid', 'expired')),
      created_at TEXT NOT NULL
    )
  `);
  return db;
}

function createOrders(db) {
  const insert = db.prepare(`
    INSERT INTO orders (out_trade_no, trade_no, amount, status, created_at)
    VALUES (@out_trade_no, NULL, @amount, 'pending', @created_at)
  `);
  const find = db.prepare('SELECT * FROM orders WHERE out_trade_no = ?');
  const expirePending = db.prepare(`
    UPDATE orders SET status = 'expired'
    WHERE out_trade_no = ? AND status = 'pending' AND created_at <= ?
  `);
  const markPaid = db.prepare(`
    UPDATE orders SET trade_no = ?, status = 'paid'
    WHERE out_trade_no = ? AND amount = ? AND status IN ('pending', 'expired')
  `);

  return {
    create(order) {
      insert.run(order);
      return find.get(order.out_trade_no);
    },
    get(outTradeNo) {
      const order = find.get(outTradeNo);
      if (order && order.status === 'pending') {
        expirePending.run(outTradeNo, new Date(Date.now() - EXPIRY_MS).toISOString());
        return find.get(outTradeNo);
      }
      return order;
    },
    markPaid(outTradeNo, tradeNo, amount) {
      const transaction = db.transaction(() => {
        const order = find.get(outTradeNo);
        if (!order) return { result: 'missing' };
        if (order.amount !== amount) return { result: 'amount_mismatch', order };
        if (order.status === 'paid') {
          return {
            result: order.trade_no === tradeNo ? 'already_paid' : 'trade_mismatch',
            order
          };
        }
        markPaid.run(tradeNo, outTradeNo, amount);
        return { result: 'paid', order: find.get(outTradeNo) };
      });
      return transaction();
    },
    setExpired(outTradeNo) {
      db.prepare(`
        UPDATE orders SET status = 'expired'
        WHERE out_trade_no = ? AND status = 'pending'
      `).run(outTradeNo);
      return find.get(outTradeNo);
    }
  };
}

module.exports = { createOrders, openDatabase, EXPIRY_MS };
