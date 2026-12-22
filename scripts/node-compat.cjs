// ponytail: xo 0.43 (eslint-plugin-ava via core-assert) uses util.is* helpers removed in Node 23.
// Drop this shim if xo is ever upgraded.
const util = require('util');
util.isDate ??= value => value instanceof Date;
util.isRegExp ??= value => value instanceof RegExp;
util.isPrimitive ??= value => value === null || (typeof value !== 'object' && typeof value !== 'function');
util.isBuffer ??= Buffer.isBuffer;
