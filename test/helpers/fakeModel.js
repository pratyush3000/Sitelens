// In-memory stand-in for a Mongoose model. Supports the query shapes used by services/monitoringService.js:
// find/findOne(...).sort().limit().lean(), deleteMany, new Model(data).save()
// Filters support equality, RegExp, $or, $in, $regex, $gt, $gte, $lt, $lte.

const time = v => new Date(v).getTime();
const same = (a, b) => String(a) === String(b);

export function matches(doc, filter = {}) {
  for (const [key, cond] of Object.entries(filter)) {
    if (key === "$or") {
      if (!cond.some(sub => matches(doc, sub))) return false;
      continue;
    }
    const value = doc[key];
    if (cond instanceof RegExp) {
      if (!cond.test(String(value ?? ""))) return false;
    } else if (cond && typeof cond === "object" && !(cond instanceof Date)) {
      if ("$in" in cond && !cond.$in.some(c => (c instanceof RegExp ? c.test(String(value)) : same(c, value)))) return false;
      if ("$regex" in cond && !new RegExp(cond.$regex).test(String(value ?? ""))) return false;
      if ("$gt" in cond && !(time(value) > time(cond.$gt))) return false;
      if ("$gte" in cond && !(time(value) >= time(cond.$gte))) return false;
      if ("$lte" in cond && !(time(value) <= time(cond.$lte))) return false;
      if ("$lt" in cond && !(time(value) < time(cond.$lt))) return false;
    } else if (!same(cond, value)) {
      return false;
    }
  }
  return true;
}

class FakeQuery {
  constructor(docs, single = false) {
    this.docs = docs;
    this.single = single;
  }
  sort(spec) {
    const [[field, dir]] = Object.entries(spec);
    this.docs = [...this.docs].sort((a, b) => (time(a[field]) - time(b[field])) * (dir < 0 ? -1 : 1));
    return this;
  }
  limit(n) {
    this.docs = this.docs.slice(0, n);
    return this;
  }
  select() {
    return this;
  }
  lean() {
    const copies = this.docs.map(d => ({ ...d }));
    return Promise.resolve(this.single ? copies[0] ?? null : copies);
  }
}

export function createFakeModel(initialDocs = []) {
  const store = initialDocs.map(d => ({ ...d }));
  const calls = [];

  function Model(data) {
    Object.assign(this, data);
  }
  Model.prototype.save = async function () {
    store.push({ ...this });
    return this;
  };

  Model.store = store;
  Model.calls = calls;
  Model.find = (filter = {}) => {
    calls.push({ op: "find", filter });
    return new FakeQuery(store.filter(d => matches(d, filter)));
  };
  Model.findOne = (filter = {}) => {
    calls.push({ op: "findOne", filter });
    return new FakeQuery(store.filter(d => matches(d, filter)), true);
  };
  Model.create = async data => {
    calls.push({ op: "create", data });
    if (Model.failCreate) throw new Error("simulated create failure");
    const doc = { _id: data._id ?? `id${store.length + 1}_${Math.random().toString(36).slice(2, 8)}`, ...data };
    store.push(doc);
    return doc;
  };
  Model.exists = async (filter = {}) => {
    calls.push({ op: "exists", filter });
    const doc = store.find(d => matches(d, filter));
    return doc ? { _id: doc._id } : null;
  };
  Model.distinct = async field => {
    calls.push({ op: "distinct", field });
    const seen = new Map();
    for (const d of store) if (d[field] !== undefined) seen.set(String(d[field]), d[field]);
    return [...seen.values()];
  };
  Model.findById = id => {
    calls.push({ op: "findById", id });
    return new FakeQuery(store.filter(d => same(d._id, id)), true);
  };
  Model.deleteMany = async (filter = {}) => {
    calls.push({ op: "deleteMany", filter });
    let deletedCount = 0;
    for (let i = store.length - 1; i >= 0; i--) {
      if (matches(store[i], filter)) {
        store.splice(i, 1);
        deletedCount++;
      }
    }
    return { deletedCount };
  };
  return Model;
}

// Minimal Express-like response for middleware unit tests
export function mockResponse() {
  return {
    statusCode: 200,
    headers: {},
    body: undefined,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
    setHeader(key, value) { this.headers[key.toLowerCase()] = value; }
  };
}

// Run a middleware and resolve once it calls next() or sends a response
export function runMiddleware(middleware, req) {
  return new Promise(resolve => {
    const res = mockResponse();
    const originalJson = res.json.bind(res);
    res.json = body => { originalJson(body); resolve({ nextCalled: false, res, req }); return res; };
    middleware(req, res, () => resolve({ nextCalled: true, res, req }));
  });
}
