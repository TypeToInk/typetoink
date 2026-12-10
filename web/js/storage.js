// Saved handwriting fonts, kept on this device only: IndexedDB, or localStorage when IndexedDB is
// not available (some private browsing modes).

const DB = "typetoink", STORE = "fonts", LS_KEY = "typetoink.fonts.v1";

function idbOpen() {
  return new Promise((resolve, reject) => {
    if (!globalThis.indexedDB) { reject(new Error("no IndexedDB")); return; }
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE, { keyPath: "id" });
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error("IndexedDB is blocked"));
  });
}

function idbRun(db, mode, fn) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, mode);
    const out = fn(tx.objectStore(STORE));
    tx.oncomplete = () => resolve(out && "result" in out ? out.result : undefined);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error("storage aborted"));
  });
}

class LocalStore {
  _all() {
    try { return JSON.parse(localStorage.getItem(LS_KEY) || "[]"); } catch (err) { return []; }
  }

  _write(list) {
    try { localStorage.setItem(LS_KEY, JSON.stringify(list)); } catch (err) {
      throw new Error("The browser storage is full or blocked, so the font could not be saved. Download it as .json instead.");
    }
  }

  async list() { return this._all(); }
  async put(rec) { const l = this._all().filter((r) => r.id !== rec.id); l.push(rec); this._write(l); }
  async remove(id) { this._write(this._all().filter((r) => r.id !== id)); }
}

class IdbStore {
  constructor(db) { this.db = db; }
  async list() { return (await idbRun(this.db, "readonly", (s) => s.getAll())) || []; }
  async put(rec) { await idbRun(this.db, "readwrite", (s) => s.put(rec)); }
  async remove(id) { await idbRun(this.db, "readwrite", (s) => s.delete(id)); }
}

let storePromise = null;

/** -> store with list(), put(record), remove(id); records are {id, name, created, font} */
export function fontStore() {
  if (!storePromise) {
    const timeout = new Promise((_, reject) => setTimeout(() => reject(new Error("IndexedDB did not open")), 3000));
    storePromise = Promise.race([idbOpen(), timeout]).then((db) => new IdbStore(db)).catch(() => new LocalStore());
  }
  return storePromise;
}

export function newId() {
  const a = new Uint32Array(2);
  crypto.getRandomValues(a);
  return `f${a[0].toString(36)}${a[1].toString(36)}`;
}
