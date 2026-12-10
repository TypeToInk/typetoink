// Seeded random numbers: a Mersenne Twister that gives the same sequence as Python's
// random.Random(seed) for integer seeds (random, getrandbits, uniform, gauss, choice), so the
// browser and the Python library lay out the same text the same way.

const N = 624, M = 397;

export class Random {
  /** seed: integer (Number or BigInt); undefined picks a random seed */
  constructor(seed) {
    this.mt = new Uint32Array(N);
    this.mti = N + 1;
    this.gaussNext = null;
    if (seed === undefined || seed === null) seed = randomSeed();
    this.seed(seed);
  }

  seed(seed) {
    let s = BigInt(seed);
    if (s < 0n) s = -s;
    const key = [];
    while (s > 0n) { key.push(Number(s & 0xffffffffn)); s >>= 32n; }
    if (!key.length) key.push(0);
    this._initByArray(key);
    this.gaussNext = null;
  }

  _initGenrand(s) {
    const mt = this.mt;
    mt[0] = s >>> 0;
    for (let i = 1; i < N; i++) {
      const prev = mt[i - 1] ^ (mt[i - 1] >>> 30);
      mt[i] = (Math.imul(1812433253, prev) + i) >>> 0;
    }
    this.mti = N;
  }

  _initByArray(key) {
    const mt = this.mt;
    this._initGenrand(19650218);
    let i = 1, j = 0;
    let k = N > key.length ? N : key.length;
    for (; k; k--) {
      const prev = mt[i - 1] ^ (mt[i - 1] >>> 30);
      mt[i] = ((mt[i] ^ Math.imul(prev, 1664525)) + key[j] + j) >>> 0;
      i++; j++;
      if (i >= N) { mt[0] = mt[N - 1]; i = 1; }
      if (j >= key.length) j = 0;
    }
    for (k = N - 1; k; k--) {
      const prev = mt[i - 1] ^ (mt[i - 1] >>> 30);
      mt[i] = ((mt[i] ^ Math.imul(prev, 1566083941)) - i) >>> 0;
      i++;
      if (i >= N) { mt[0] = mt[N - 1]; i = 1; }
    }
    mt[0] = 0x80000000;
  }

  genrand() {
    const mt = this.mt;
    let y;
    if (this.mti >= N) {
      let kk;
      for (kk = 0; kk < N - M; kk++) {
        y = (mt[kk] & 0x80000000) | (mt[kk + 1] & 0x7fffffff);
        mt[kk] = mt[kk + M] ^ (y >>> 1) ^ (y & 1 ? 0x9908b0df : 0);
      }
      for (; kk < N - 1; kk++) {
        y = (mt[kk] & 0x80000000) | (mt[kk + 1] & 0x7fffffff);
        mt[kk] = mt[kk + (M - N)] ^ (y >>> 1) ^ (y & 1 ? 0x9908b0df : 0);
      }
      y = (mt[N - 1] & 0x80000000) | (mt[0] & 0x7fffffff);
      mt[N - 1] = mt[M - 1] ^ (y >>> 1) ^ (y & 1 ? 0x9908b0df : 0);
      this.mti = 0;
    }
    y = mt[this.mti++];
    y ^= y >>> 11;
    y ^= (y << 7) & 0x9d2c5680;
    y ^= (y << 15) & 0xefc60000;
    y ^= y >>> 18;
    return y >>> 0;
  }

  /** float in [0, 1) with 53 random bits */
  random() {
    const a = this.genrand() >>> 5, b = this.genrand() >>> 6;
    return (a * 67108864 + b) / 9007199254740992;
  }

  /** k random bits as a BigInt (same word order as Python) */
  getrandbitsBig(k) {
    if (k <= 32) return BigInt(this.genrand() >>> (32 - k));
    let out = 0n, shift = 0n;
    while (k > 0) {
      let r = this.genrand();
      if (k < 32) r >>>= 32 - k;
      out |= BigInt(r) << shift;
      shift += 32n;
      k -= 32;
    }
    return out;
  }

  /** k <= 32 random bits as a Number */
  getrandbits(k) {
    if (k > 32) throw new RangeError("use getrandbitsBig for more than 32 bits");
    if (k === 0) return 0;
    return this.genrand() >>> (32 - k);
  }

  randbelow(n) {
    if (!n) return 0;
    const k = 32 - Math.clz32(n);
    let r = this.getrandbits(k);
    while (r >= n) r = this.getrandbits(k);
    return r;
  }

  choice(seq) { return seq[this.randbelow(seq.length)]; }

  uniform(a, b) { return a + (b - a) * this.random(); }

  gauss(mu = 0, sigma = 1) {
    let z = this.gaussNext;
    this.gaussNext = null;
    if (z === null) {
      const x2pi = this.random() * 2 * Math.PI;
      const g2rad = Math.sqrt(-2.0 * Math.log(1.0 - this.random()));
      z = Math.cos(x2pi) * g2rad;
      this.gaussNext = Math.sin(x2pi) * g2rad;
    }
    return mu + z * sigma;
  }
}

export function randomSeed() {
  const a = new Uint32Array(2);
  crypto.getRandomValues(a);
  return (BigInt(a[0]) << 32n) | BigInt(a[1]);
}
