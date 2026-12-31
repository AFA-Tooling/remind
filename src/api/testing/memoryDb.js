/** An in-memory Firestore for tests: docs, == and array-contains queries, and batches. */
export function memoryDb(seed = {}) {
  const docs = new Map(Object.entries(seed).map(([key, value]) => [key, structuredClone(value)]));
  // Like Firestore's, a snapshot stays as it was read.
  const snapshot = key => {
    const value = structuredClone(docs.get(key));
    return { id: key.slice(key.indexOf('/') + 1), ref: ref(key), exists: value !== undefined, data: () => value };
  };
  const write = (key, value, { merge = false } = {}) => {
    docs.set(key, structuredClone(merge ? { ...docs.get(key), ...value } : value));
  };
  const ref = key => ({
    id: key.slice(key.indexOf('/') + 1),
    key,
    get: async () => snapshot(key),
    set: async (value, options) => write(key, value, options),
    delete: async () => { docs.delete(key); },
    create: async value => {
      if (docs.has(key)) throw Object.assign(new Error('ALREADY_EXISTS'), { code: 6 });
      write(key, value);
    },
  });
  const query = (name, tests = [], most = Infinity) => ({
    where: (field, op, value) => query(name, [...tests, data => (op === 'array-contains'
      ? Array.isArray(data[field]) && data[field].includes(value)
      : data[field] === value)], most),
    limit: count => query(name, tests, count),
    async get() {
      const found = [...docs.keys()]
        .filter(key => key.startsWith(`${name}/`) && tests.every(passes => passes(docs.get(key))))
        .slice(0, most).map(snapshot);
      return { docs: found, empty: !found.length };
    },
  });
  return {
    _docs: docs,
    collection: name => ({ ...query(name), doc: id => ref(`${name}/${id}`) }),
    batch() {
      const writes = [];
      return {
        set(target, value, options) { writes.push(() => write(target.key, value, options)); },
        delete(target) { writes.push(() => docs.delete(target.key)); },
        async commit() { writes.forEach(run => run()); },
      };
    },
  };
}

export function makeRes() {
  const res = { statusCode: null, body: null };
  res.status = code => { res.statusCode = code; return res; };
  res.json = body => { res.body = body; return res; };
  return res;
}
