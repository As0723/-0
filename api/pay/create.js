const { createVercelPayHandlers } = require('../../lib/vercel-pay');

module.exports = createVercelPayHandlers().create;
