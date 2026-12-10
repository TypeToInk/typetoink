// Free and Pro features, and Polar licence keys checked from the browser.
//
// A successful check is cached in localStorage and re-checked after CONFIG.recheckDays. When the
// re-check cannot reach Polar (offline, blocked), the cached licence keeps working; only a definite
// answer from Polar ("not found", "revoked", "expired") removes it.

const STORE_KEY = "typetoink.license.v1";
const QUOTA_KEY = "typetoink.quota.v1";
const DEVICE_KEY = "typetoink.device.v1";
const DAY = 24 * 60 * 60 * 1000;

export class LicenseError extends Error {
  constructor(message, kind) { super(message); this.kind = kind; }   // kind: invalid | network | config
}

function memoryStorage() {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) };
}

function defaultStorage() {
  try {
    const s = globalThis.localStorage;
    const probe = "typetoink.probe";
    s.setItem(probe, "1"); s.removeItem(probe);
    return s;
  } catch (err) {
    return memoryStorage();
  }
}

export function maskKey(key) {
  const k = String(key || "");
  return k.length <= 8 ? "****" : `${k.slice(0, 4)}...${k.slice(-4)}`;
}

export class License {
  /** options: config, fetch, storage, now (for tests) */
  constructor(config, { fetch = globalThis.fetch?.bind(globalThis), storage = defaultStorage(), now = () => Date.now() } = {}) {
    this.config = config;
    this.fetch = fetch;
    this.storage = storage;
    this.now = now;
    this.listeners = new Set();
  }

  _load() {
    try {
      const v = JSON.parse(this.storage.getItem(STORE_KEY) || "null");
      return v && typeof v.key === "string" && typeof v.validatedAt === "number" ? v : null;
    } catch (err) {
      return null;
    }
  }

  _save(v) {
    try {
      if (v) this.storage.setItem(STORE_KEY, JSON.stringify(v));
      else this.storage.removeItem(STORE_KEY);
    } catch (err) { /* storage full or blocked: the licence then lasts for this visit only */ }
    for (const fn of this.listeners) fn(this.state());
  }

  onChange(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }

  /** {paywall, pro, key (masked), validatedAt, expiresAt} */
  state() {
    const paywall = !!this.config.paywallEnabled;
    const c = this._load();
    const expired = c && c.expiresAt && Date.parse(c.expiresAt) < this.now();
    return {
      paywall,
      pro: !paywall || (!!c && !expired),
      hasKey: !!c && !expired,
      key: c ? maskKey(c.key) : null,
      validatedAt: c ? c.validatedAt : null,
      expiresAt: c ? c.expiresAt || null : null,
    };
  }

  get pro() { return this.state().pro; }

  /** feature limits for the current state */
  limits() {
    if (this.pro) return { pagesPerNote: Infinity, handwritingFonts: Infinity, pdfImportPages: Infinity, downloadsPerDay: Infinity };
    return { downloadsPerDay: Infinity, ...this.config.free };
  }

  _today() { return new Date(this.now()).toISOString().slice(0, 10); }

  /** free downloads left today in this browser */
  downloadsLeft() {
    const lim = this.limits().downloadsPerDay;
    if (lim === Infinity) return Infinity;
    let q = null;
    try { q = JSON.parse(this.storage.getItem(QUOTA_KEY) || "null"); } catch (err) { q = null; }
    const used = q && q.day === this._today() ? q.count : 0;
    return Math.max(0, lim - used);
  }

  /** count one free download; false when today's free downloads are used up */
  useDownload() {
    const left = this.downloadsLeft();
    if (left === Infinity) return true;
    if (left <= 0) return false;
    const lim = this.limits().downloadsPerDay;
    try { this.storage.setItem(QUOTA_KEY, JSON.stringify({ day: this._today(), count: lim - left + 1 })); } catch (err) { /* ignore */ }
    return true;
  }

  _deviceId() {
    let id = null;
    try { id = this.storage.getItem(DEVICE_KEY); } catch (err) { id = null; }
    if (!id) {
      const b = new Uint8Array(6);
      (globalThis.crypto || { getRandomValues: (a) => a.map(() => Math.floor(Math.random() * 256)) }).getRandomValues(b);
      id = [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
      try { this.storage.setItem(DEVICE_KEY, id); } catch (err) { /* ignore */ }
    }
    return id;
  }

  _url(action) {
    const base = this.config.polarApiBase || "https://api.polar.sh/v1/customer-portal/license-keys";
    return action === "validate" && this.config.polarValidateUrl ? this.config.polarValidateUrl : `${base}/${action}`;
  }

  async _post(action, body) {
    try {
      return await this.fetch(this._url(action), {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify(body),
      });
    } catch (err) {
      throw new LicenseError("Could not reach the licence server (polar.sh). Check your internet connection; " +
        "if a content blocker is active, allow api.polar.sh and try again.", "network");
    }
  }

  /** register this browser as one of the key's devices (Polar activation limit); returns the activation id */
  async _activateDevice(key) {
    const res = await this._post("activate", {
      key, organization_id: this.config.polarOrganizationId, label: `Browser ${this._deviceId()}`,
    });
    if (res.status === 403) {
      let detail = "";
      try { detail = (await res.json()).detail || ""; } catch (err) { detail = ""; }
      throw new LicenseError("This licence key is already used on the maximum number of devices, or it is no longer " +
        "valid. Remove a device in your Polar customer portal, then try again." + (detail ? ` (${detail})` : ""), "invalid");
    }
    if (res.status === 404 || res.status === 422) {
      throw new LicenseError("This licence key was not found. Check that you copied the whole key.", "invalid");
    }
    if (!res.ok) throw new LicenseError(`The licence server answered with an error (${res.status}). Please try again later.`, "network");
    let body;
    try { body = await res.json(); } catch (err) {
      throw new LicenseError("The licence server sent an unreadable answer. Please try again later.", "network");
    }
    if (!body || !body.id) throw new LicenseError("The licence server sent an unreadable answer. Please try again later.", "network");
    return body.id;
  }

  /** ask Polar about a key; resolves to the cached record or throws LicenseError */
  async activate(key) {
    key = String(key || "").trim();
    if (!key) throw new LicenseError("Enter your licence key.", "invalid");
    if (!this.config.polarOrganizationId) {
      throw new LicenseError("Licence checks are not set up on this site yet.", "config");
    }
    const prev = this._load();
    let activationId = null;
    if (this.config.activationLimit) {
      activationId = prev && prev.key === key && prev.activationId ? prev.activationId : await this._activateDevice(key);
    }
    const rec = await this._validate(key, activationId);
    this._save(rec);
    return rec;
  }

  async _validate(key, activationId = null) {
    const body0 = { key, organization_id: this.config.polarOrganizationId };
    if (activationId) body0.activation_id = activationId;
    const res = await this._post("validate", body0);
    if (res.status === 404 || res.status === 422 || res.status === 403 || res.status === 401) {
      throw new LicenseError("This licence key was not found. Check that you copied the whole key.", "invalid");
    }
    if (!res.ok) {
      throw new LicenseError(`The licence server answered with an error (${res.status}). Please try again later.`, "network");
    }
    let body;
    try { body = await res.json(); } catch (err) {
      throw new LicenseError("The licence server sent an unreadable answer. Please try again later.", "network");
    }
    if (body.status && body.status !== "granted") {
      throw new LicenseError(`This licence key is ${body.status}.`, "invalid");
    }
    if (body.expires_at && Date.parse(body.expires_at) < this.now()) {
      throw new LicenseError("This licence key has expired.", "invalid");
    }
    const rec = { key, validatedAt: this.now(), expiresAt: body.expires_at || null };
    if (activationId) rec.activationId = activationId;
    return rec;
  }

  /** re-check a cached key when it is older than recheckDays; never removes it on network errors */
  async refresh() {
    const c = this._load();
    if (!c || !this.config.paywallEnabled || !this.config.polarOrganizationId) return this.state();
    if (this.now() - c.validatedAt < this.config.recheckDays * DAY) return this.state();
    try {
      this._save(await this._validate(c.key, c.activationId || null));
    } catch (err) {
      if (err.kind === "invalid") this._save(null);
    }
    return this.state();
  }

  /** remove the key from this browser and free its device slot (best effort) */
  async forget() {
    const c = this._load();
    this._save(null);
    if (c && c.activationId && this.config.polarOrganizationId) {
      try {
        await this._post("deactivate", { key: c.key, organization_id: this.config.polarOrganizationId, activation_id: c.activationId });
      } catch (err) { /* offline: the slot can be freed in the Polar customer portal */ }
    }
  }
}
