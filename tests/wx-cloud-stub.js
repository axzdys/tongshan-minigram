// tests/wx-cloud-stub.js
// 微信云开发 SDK（wx-server-sdk）内存桩。只服务「云函数权限边界」测试：
//  - 忠实模拟用到的链式形态：collection/doc/where/orderBy/limit/skip/add/get/update/remove/count
//  - db.command 只实现本项目用到的 neq / in（另附 eq/exists/gte/lte 备用）
//  - doc.get() 不存在时 **reject**（真 SDK 也是 fail），逼出被测代码的 try/catch 分支
//  - 每个 makeDb 各自独立 store，用例之间不互相污染
'use strict';

function clone(v) {
  if (v === undefined) return undefined;
  return JSON.parse(JSON.stringify(v));
}

function makeCommand() {
  const op = (test) => ({ __op: true, test });
  return {
    eq: (v) => op((x) => x === v),
    neq: (v) => op((x) => x !== v),
    in: (arr) => op((x) => arr.indexOf(x) >= 0),
    nin: (arr) => op((x) => arr.indexOf(x) < 0),
    exists: (b) => op((x) => (x !== undefined && x !== null) === !!b),
    gt: (v) => op((x) => x > v),
    gte: (v) => op((x) => x >= v),
    lt: (v) => op((x) => x < v),
    lte: (v) => op((x) => x <= v),
    and: (arr) => op((x) => (arr || []).every((c) => (c && c.__op ? c.test(x) : true))),
    or: (arr) => op((x) => (arr || []).some((c) => (c && c.__op ? c.test(x) : false)))
  };
}

function matchDoc(doc, cond) {
  if (!cond) return true;
  return Object.keys(cond).every((k) => {
    const v = cond[k];
    if (v && v.__op) return !!v.test(doc[k]);
    return doc[k] === v;
  });
}

function makeDb(seed) {
  const command = makeCommand();
  const store = {};
  Object.keys(seed || {}).forEach((k) => { store[k] = (seed[k] || []).map(clone); });
  let seq = 0;

  function collection(name) {
    if (!store[name]) store[name] = [];
    const rows = () => store[name];

    function makeDoc(id) {
      const find = () => rows().find((d) => d._id === id);
      return {
        get() {
          const d = find();
          if (!d) return Promise.reject(new Error('document.get:fail document does not exist'));
          return Promise.resolve({ data: clone(d) });
        },
        update({ data }) {
          const d = find();
          if (!d) return Promise.resolve({ stats: { updated: 0 } });
          Object.assign(d, clone(data));
          return Promise.resolve({ stats: { updated: 1 } });
        },
        set({ data }) {
          const i = rows().findIndex((d) => d._id === id);
          const next = Object.assign({}, clone(data), { _id: id });
          if (i >= 0) rows()[i] = next; else rows().push(next);
          return Promise.resolve({ _id: id });
        },
        remove() {
          const i = rows().findIndex((d) => d._id === id);
          if (i < 0) return Promise.resolve({ stats: { removed: 0 } });
          rows().splice(i, 1);
          return Promise.resolve({ stats: { removed: 1 } });
        }
      };
    }

    function makeQuery(state) {
      const st = state || { cond: null, order: null, limit: Infinity, skip: 0 };
      return {
        where(cond) { return makeQuery(Object.assign({}, st, { cond: cond })); },
        orderBy(field, dir) { return makeQuery(Object.assign({}, st, { order: { field: field, dir: dir } })); },
        limit(n) { return makeQuery(Object.assign({}, st, { limit: n })); },
        skip(n) { return makeQuery(Object.assign({}, st, { skip: n })); },
        doc(id) { return makeDoc(id); },
        add({ data }) {
          const _id = data._id || ('id_' + (++seq));
          rows().push(Object.assign({}, clone(data), { _id: _id }));
          return Promise.resolve({ _id: _id });
        },
        get() {
          let list = rows().filter((d) => matchDoc(d, st.cond));
          if (st.order) {
            const f = st.order.field;
            const dir = st.order.dir === 'desc' ? -1 : 1;
            list = list.slice().sort((a, b) => {
              if (a[f] === b[f]) return 0;
              return (a[f] > b[f] ? 1 : -1) * dir;
            });
          }
          const size = st.limit === Infinity ? list.length : st.limit;
          list = list.slice(st.skip, st.skip + size);
          return Promise.resolve({ data: list.map(clone) });
        },
        count() {
          return Promise.resolve({ total: rows().filter((d) => matchDoc(d, st.cond)).length });
        },
        update({ data }) {
          let n = 0;
          rows().forEach((d) => {
            if (matchDoc(d, st.cond)) { Object.assign(d, clone(data)); n++; }
          });
          return Promise.resolve({ stats: { updated: n } });
        },
        remove() {
          let n = 0;
          store[name] = rows().filter((d) => {
            if (matchDoc(d, st.cond)) { n++; return false; }
            return true;
          });
          return Promise.resolve({ stats: { removed: n } });
        }
      };
    }

    return makeQuery({ cond: null, order: null, limit: Infinity, skip: 0 });
  }

  return {
    command: command,
    collection: collection,
    createCollection() { return Promise.resolve({}); },
    _dump() { return store; }
  };
}

function makeCloudStub(db, ctxRef) {
  return {
    DYNAMIC_CURRENT_ENV: '__DYNAMIC_CURRENT_ENV__',
    init() {},
    database() { return db; },
    getWXContext() { return { OPENID: ctxRef.openid, APPID: 'wxTESTAPPID', UNIONID: '' }; },
    uploadFile() { return Promise.resolve({ fileID: 'cloud://test/upload-stub.png' }); },
    openapi: { subscribeMessage: { send() { return Promise.resolve({ errCode: 0 }); } } }
  };
}

module.exports = { makeDb: makeDb, makeCloudStub: makeCloudStub };
