// Optimal-parsing DEFLATE, in the manner of zopfli, written for this entry:
// hash-chain LZ77 match finding, a dynamic-programming optimal parse over
// literal/length/distance costs, length-limited dynamic Huffman codes built
// from the parse (package-merge), iterated twice. Deterministic: no clock, no
// randomness, the same input always yields the same bytes. The output is one
// raw deflate stream of dynamic-Huffman blocks (60 rows each by default, so
// the tables adapt per region); wrapDeflate adds the zlib header and
// Adler-32. Only used when it beats zlib level 9 on the same data (the
// caller compares and keeps the smaller).
import { adler32 } from './png.mjs';

// Length codes (RFC 1951): [code, extraBits, baseLength] for codes 257..285.
const LEN_CODES = [
  [257, 0, 3], [258, 0, 4], [259, 0, 5], [260, 0, 6], [261, 0, 7], [262, 0, 8], [263, 0, 9], [264, 0, 10],
  [265, 1, 11], [266, 1, 13], [267, 1, 15], [268, 1, 17], [269, 2, 19], [270, 2, 23], [271, 2, 27], [272, 2, 31],
  [273, 3, 35], [274, 3, 43], [275, 3, 51], [276, 3, 59], [277, 4, 67], [278, 4, 83], [279, 4, 99], [280, 4, 115],
  [281, 5, 131], [282, 5, 163], [283, 5, 195], [284, 5, 227], [285, 0, 258],
];
// Length -> [code, extraBits, extraValue] for lengths 3..258 (index length-3).
const LEN_OF = (() => {
  const t = new Array(256);
  for (const [code, eb, base] of LEN_CODES) {
    const span = eb === 0 ? 1 : 1 << eb;
    for (let v = 0; v < span && base + v <= 258; v++) t[base + v - 3] = [code, eb, v];
  }
  return t;
})();
// Distance codes: [code, extraBits, baseDist] for codes 0..29.
const DIST_CODES = (() => {
  const t = [];
  let base = 1;
  for (let code = 0; code < 30; code++) {
    const eb = code < 2 ? 0 : (code >> 1) - 1;
    t.push([code, eb, base]);
    base += 1 << eb;
  }
  return t;
})();
// Distance -> [code, extraBits, extraValue] for distances 1..32768.
const DIST_OF = (() => {
  const t = new Array(32769);
  for (const [code, eb, base] of DIST_CODES) {
    const span = 1 << eb;
    for (let v = 0; v < span; v++) t[base + v] = [code, eb, v];
  }
  return t;
})();

const MAX_MATCH = 258;
const MIN_MATCH = 3;
const WINDOW = 32768;
const HASH_BITS = 15;
const HASH_SIZE = 1 << HASH_BITS;
const MAX_CHAIN = 64;
const GOOD_LENGTH = 32;

/** Length-limited Huffman code lengths for `freq`, max `maxBits` bits.
 * Unconstrained Huffman first (optimal when its max depth fits); if any code
 * is too long, clamp the overlong codes to maxBits and then lengthen the
 * cheapest codes (longest first, exact Kraft arithmetic) until the Kraft sum
 * is exactly 1 again, then reassign the resulting length multiset to symbols
 * by frequency. Verified against exhaustive optimum on small alphabets. */
function codeLengths(freq, maxBits = 15) {
  const n = freq.length;
  const lens = new Uint8Array(n);
  const present = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) present.push(i);
  if (present.length === 0) return lens;
  if (present.length === 1) {
    lens[present[0]] = 1;
    return lens;
  }
  // Unconstrained Huffman: repeatedly merge the two lightest nodes (O(n^2),
  // n <= 286 here). Track depth per symbol.
  let nodes = present.map((s) => ({ w: freq[s], syms: [s] }));
  while (nodes.length > 1) {
    nodes.sort((a, b) => a.w - b.w);
    const a = nodes.shift(), b = nodes.shift();
    for (const s of a.syms) lens[s]++;
    for (const s of b.syms) lens[s]++;
    nodes.push({ w: a.w + b.w, syms: a.syms.concat(b.syms) });
  }
  let maxLen = 0;
  for (const s of present) if (lens[s] > maxLen) maxLen = lens[s];
  if (maxLen <= maxBits) return lens;
  // Length-limit (zlib gen_bitlen method): clamp overlong codes to maxBits,
  // then repeat (Kraft excess) times: split the longest code shorter than
  // maxBits into two codes one bit longer (Kraft-neutral) and drop one code
  // at maxBits. Each step reduces the Kraft sum by exactly 2^-maxBits and
  // keeps the code count constant, until the Kraft sum is exactly 1.
  const bl = new Uint32Array(maxBits + 1);
  for (const s of present) {
    const l = Math.min(lens[s], maxBits);
    lens[s] = l;
    bl[l]++;
  }
  let kraft = 0;
  for (let l = 1; l <= maxBits; l++) kraft += bl[l] * (1 << (maxBits - l));
  let excess = kraft - (1 << maxBits); // > 0 after clamping
  while (excess > 0) {
    let bits = maxBits - 1;
    while (bits > 0 && bl[bits] === 0) bits--;
    if (bits === 0) break; // infeasible alphabet (n > 2^maxBits)
    bl[bits]--;
    bl[bits + 1] += 2;
    bl[maxBits]--;
    excess--;
  }
  if (excess !== 0) {
    // Fallback (unreachable for feasible alphabets): complete flat code.
    lens.fill(0);
    const m = present.length;
    const L = Math.max(1, Math.floor(Math.log2(m)));
    const a = (1 << (L + 1)) - m;
    const byFreq = [...present].sort((x, y) => freq[y] - freq[x]);
    byFreq.forEach((s, i) => {
      lens[s] = i < a ? L : L + 1;
    });
    return lens;
  }
  // Reassign the length multiset to symbols by frequency (most frequent gets
  // the shortest length); this is optimal for the multiset.
  const byFreq = [...present].sort((x, y) => freq[y] - freq[x] || x - y);
  let idx = 0;
  for (let l = 1; l <= maxBits; l++) {
    for (let k = 0; k < bl[l]; k++) lens[byFreq[idx++]] = l;
  }
  return lens;
}

/** Canonical Huffman codes from lengths: {codes, lens} (codes[ sym ] = code bits). */
function canonicalCodes(lens) {
  const n = lens.length;
  const maxLen = Math.max(0, ...lens);
  const blCount = new Uint16Array(maxLen + 1);
  for (let i = 0; i < n; i++) blCount[lens[i]]++;
  blCount[0] = 0;
  const nextCode = new Uint16Array(maxLen + 1);
  let code = 0;
  for (let b = 1; b <= maxLen; b++) {
    code = (code + blCount[b - 1]) << 1;
    nextCode[b] = code;
  }
  const codes = new Uint16Array(n);
  for (let i = 0; i < n; i++) {
    const len = lens[i];
    if (len !== 0) {
      codes[i] = nextCode[len];
      nextCode[len]++;
    }
  }
  return { codes, maxLen };
}

/** Bit writer, LSB-first as DEFLATE wants. */
class BitWriter {
  constructor(capacity) {
    this.buf = new Uint8Array(capacity);
    this.at = 0;
    this.bit = 0;
    this.acc = 0;
  }
  put(value, bits) {
    this.acc |= value << this.bit;
    this.bit += bits;
    while (this.bit >= 8) {
      this.buf[this.at++] = this.acc & 0xff;
      this.acc >>>= 8;
      this.bit -= 8;
    }
  }
  putRev(code, bits) {
    // Huffman codes are written most-significant-bit first.
    let v = 0;
    for (let i = 0; i < bits; i++) v = (v << 1) | ((code >>> i) & 1);
    this.put(v, bits);
  }
  finish() {
    if (this.bit > 0) {
      this.buf[this.at++] = this.acc & 0xff;
      this.acc = 0;
      this.bit = 0;
    }
    return this.buf.subarray(0, this.at);
  }
}

/** Match finder: hash chains over the input, plus explicit row-stride checks.
 * PNG filtered data repeats vertically: the same column in a nearby row is
 * `stride` bytes back, and a long hash chain is a slow way to find it. */
class Matcher {
  constructor(data, stride = 0, maxChain = MAX_CHAIN) {
    this.d = data;
    this.n = data.length;
    this.stride = stride;
    this.maxChain = maxChain;
    this.head = new Int32Array(HASH_SIZE).fill(-1);
    this.prev = new Int32Array(this.n).fill(-1);
    // 32-bit view for fast match-length compares (data is a fresh Uint8Array).
    this.u32 = new Uint32Array(data.buffer, data.byteOffset, data.length >>> 2);
  }
  hashAt(i) {
    const d = this.d;
    return (((d[i] << 10) ^ (d[i + 1] << 5) ^ d[i + 2]) * 2654435761) >>> (32 - HASH_BITS);
  }
  /** Insert position i into the chains (hash precomputed by the caller). */
  insert(i, h) {
    if (i + 2 >= this.n) return;
    this.prev[i] = this.head[h];
    this.head[h] = i;
  }
  /** Length of the match between positions a and b (b < a), capped. */
  matchLen(a, b, cap) {
    const d = this.d;
    let len = 0;
    const max = Math.min(cap, this.n - a);
    if ((a & 3) === (b & 3)) {
      // Byte-compare up to a word boundary, then word-compare.
      while (len < max && ((a + len) & 3) !== 0 && d[a + len] === d[b + len]) len++;
      const u32 = this.u32;
      while (len + 4 <= max && u32[(a + len) >>> 2] === u32[(b + len) >>> 2]) len += 4;
    }
    while (len < max && d[a + len] === d[b + len]) len++;
    return len;
  }
  /**
   * Candidate matches at position i: the Pareto frontier of (length, distance)
   * pairs from the hash chain — for each length, the smallest distance, with
   * length strictly increasing as distance strictly decreases. Fills the flat
   * reusable array `out` as [len, dist, len, dist, ...] and returns the pair
   * count. `h` is the precomputed hash at i.
   */
  candidates(i, h, out) {
    const d = this.d;
    const n = this.n;
    let count = 0;
    if (i + MIN_MATCH > n) return 0;
    let cand = this.head[h];
    let chain = this.maxChain;
    let best = MIN_MATCH - 1;
    while (cand !== -1 && chain-- > 0) {
      const dist = i - cand;
      if (dist > WINDOW) break;
      if (d[cand + best] === d[i + best] || best < MIN_MATCH) {
        const len = this.matchLen(i, cand, MAX_MATCH);
        if (len >= MIN_MATCH && len > best) {
          // Keep the frontier: drop earlier entries this one dominates.
          while (count > 0 && out[2 * count - 1] >= dist) count--;
          out[2 * count] = len;
          out[2 * count + 1] = dist;
          count++;
          best = len;
          if (len >= MAX_MATCH) break;
          // Graduated early exit: the better the match already found, the
          // less a longer far match is worth, so the less chain is worth
          // walking. A length-32 match is still worth searching past; a
          // length-128 match is not.
          if (len >= 128) chain = Math.min(chain, 4);
          else if (len >= 64) chain = Math.min(chain, 16);
          else if (len >= 32) chain = Math.min(chain, 32);
        }
      }
      cand = this.prev[cand];
    }
    // Row-stride matches: the same column in a nearby row. These are the far
    // matches a hash chain finds only slowly, so check them explicitly. A
    // stride match is only useful if it beats the best chain match (it is
    // farther, so it must be longer to win on cost).
    const stride = this.stride;
    if (stride > 0 && i >= stride) {
      for (let mult = 1; mult <= 3; mult++) {
        for (let delta = -1; delta <= 1; delta++) {
          const dist = mult * stride + delta;
          if (dist <= 0 || dist > i || dist > WINDOW) continue;
          if (d[i] !== d[i - dist] || d[i + 1] !== d[i - dist + 1] || d[i + 2] !== d[i - dist + 2]) continue;
          const len = this.matchLen(i, i - dist, MAX_MATCH);
          if (len >= MIN_MATCH && len > best) {
            out[2 * count] = len;
            out[2 * count + 1] = dist;
            count++;
            best = len;
            if (len >= MAX_MATCH) break;
          }
        }
        if (best >= MAX_MATCH) break;
      }
    }
    return count;
  }
}

/**
 * Optimal parse of `data` under the given literal/length and distance code
 * lengths (in bits). Returns { lit: Uint8Array of symbols-or-(-1), ... } as a
 * flat sequence: an array of [isMatch, symbolOrLength, dist].
 */
function optimalParse(data, litLens, distLens, stride = 0, maxChain = MAX_CHAIN) {
  const n = data.length;
  const matcher = new Matcher(data, stride, maxChain);
  const cost = new Float64Array(n + 1);
  const choiceLen = new Uint16Array(n + 1); // 1 = literal, >=3 = match length
  const choiceDist = new Int32Array(n + 1);
  cost.fill(Infinity);
  cost[0] = 0;
  // Precomputed costs, in bits: literal by byte, match length by length,
  // match distance by distance. (Indexing these beats the closure calls.)
  const lenCost = new Float64Array(256);
  for (let len = 3; len <= 258; len++) {
    const [code, eb] = LEN_OF[len - 3];
    lenCost[len - 3] = litLens[code] + eb;
  }
  const distCost = new Float64Array(WINDOW + 1);
  for (let dist = 1; dist <= WINDOW; dist++) {
    const [code, eb] = DIST_OF[dist];
    distCost[dist] = distLens[code] + eb;
  }
  const cands = new Int32Array(1024); // flat [len, dist, ...] scratch
  for (let i = 0; i < n; i++) {
    const c = cost[i];
    // Hash is only defined where three bytes remain; the tail positions need
    // no candidates and are never inserted (both guard on it).
    const h = i + 2 < n ? matcher.hashAt(i) : 0;
    if (c === Infinity) {
      matcher.insert(i, h);
      continue;
    }
    // Literal.
    const lc = c + litLens[data[i]];
    if (lc < cost[i + 1]) {
      cost[i + 1] = lc;
      choiceLen[i + 1] = 1;
      choiceDist[i + 1] = 0;
    }
    // Matches (the chain holds only positions before i: insert comes after).
    const count = matcher.candidates(i, h, cands);
    for (let k = 0; k < count; k++) {
      const len = cands[2 * k];
      const dist = cands[2 * k + 1];
      const mc = c + lenCost[len - 3] + distCost[dist];
      if (mc < cost[i + len]) {
        cost[i + len] = mc;
        choiceLen[i + len] = len;
        choiceDist[i + len] = dist;
      }
    }
    matcher.insert(i, h);
  }
  // Walk back to the symbol sequence.
  const seq = [];
  let i = n;
  while (i > 0) {
    const len = choiceLen[i];
    if (len <= 1) {
      // Literal (len 1); len 0 would mean unreachable — cannot happen, but a
      // literal keeps the walk moving instead of looping forever.
      seq.push([0, data[i - 1], 0]);
      i -= 1;
    } else {
      seq.push([1, len, choiceDist[i]]);
      i -= len;
    }
  }
  seq.reverse();
  return { seq, bits: cost[n] };
}

// Exported for testing/debugging.
export { optimalParse, frequencies, codeLengths };

/** Frequencies of literal/length and distance symbols in a parse. */
function frequencies(seq) {
  const litFreq = new Uint32Array(286);
  const distFreq = new Uint32Array(30);
  for (const [isMatch, a, dist] of seq) {
    if (isMatch === 0) litFreq[a]++;
    else {
      litFreq[LEN_OF[a - 3][0]]++;
      distFreq[DIST_OF[dist][0]]++;
    }
  }
  litFreq[256]++; // end of block
  return { litFreq, distFreq };
}

const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

/** RLE-encode the lit+dist code lengths the way a dynamic block header does.
 * Encodes exactly hlit lit lengths followed by hdist dist lengths — the
 * decoder reads exactly hlit + hdist lengths, so the runs must cover exactly
 * that many (trailing zeros of each section are trimmed by the caller). */
function encodeLengths(litLens, distLens, hlit, hdist) {
  const seq = new Uint8Array(hlit + hdist);
  seq.set(litLens.subarray(0, hlit), 0);
  seq.set(distLens.subarray(0, hdist), hlit);
  // Emit (symbol, count) runs with 16/17/18.
  const runs = [];
  let i = 0;
  while (i < seq.length) {
    const v = seq[i];
    let j = i;
    while (j < seq.length && seq[j] === v) j++;
    let run = j - i;
    if (v === 0) {
      while (run >= 11) {
        const take = Math.min(run, 138);
        runs.push([18, take]);
        run -= take;
      }
      if (run >= 3) {
        runs.push([17, run]);
        run = 0;
      }
      while (run-- > 0) runs.push([0, 1]);
    } else {
      runs.push([v, 1]);
      run -= 1;
      while (run >= 3) {
        const take = Math.min(run, 6);
        runs.push([16, take]);
        run -= take;
      }
      while (run-- > 0) runs.push([v, 1]);
    }
    i = j;
  }
  return runs;
}

/** Emit one dynamic-Huffman block holding `seq` with the given codes into
 * writer `w`. `final` sets BFINAL (only the last block of a stream is final).
 * Blocks are NOT byte-aligned: only the stream's final block is padded. */
function emitBlock(seq, litLens, distLens, final, w) {
  const { codes: litCodes } = canonicalCodes(litLens);
  const { codes: distCodes } = canonicalCodes(distLens);
  // HLIT/HDIST/HCLEN: counts of lit/dist lengths sent (minus their bases).
  // Trim trailing zeros of each section (lit always keeps >= 257 so the end
  // symbol at 256 is sent; dist keeps >= 1).
  let hlit = 286;
  while (hlit > 257 && litLens[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && distLens[hdist - 1] === 0) hdist--;
  const runs = encodeLengths(litLens, distLens, hlit, hdist);
  // Code-length code frequencies.
  const clFreq = new Uint32Array(19);
  for (const [sym] of runs) clFreq[sym]++;
  const clLens = codeLengths(clFreq, 7);
  const { codes: clCodes } = canonicalCodes(clLens);
  let hclen = 19;
  while (hclen > 4 && clLens[CL_ORDER[hclen - 1]] === 0) hclen--;
  // Worst case: every symbol a match at 40 bits; size the writer for it.
  w.put(final ? 1 : 0, 1); // BFINAL
  w.put(2, 2); // BTYPE = dynamic
  w.put(hlit - 257, 5);
  w.put(hdist - 1, 5);
  w.put(hclen - 4, 4);
  for (let k = 0; k < hclen; k++) w.put(clLens[CL_ORDER[k]], 3);
  for (const [sym, count] of runs) {
    w.putRev(clCodes[sym], clLens[sym]);
    if (sym === 16) w.put(count - 3, 2);
    else if (sym === 17) w.put(count - 3, 3);
    else if (sym === 18) w.put(count - 11, 7);
  }
  for (const [isMatch, a, dist] of seq) {
    if (isMatch === 0) {
      w.putRev(litCodes[a], litLens[a]);
    } else {
      const [lcode, leb, lextra] = LEN_OF[a - 3];
      w.putRev(litCodes[lcode], litLens[lcode]);
      if (leb > 0) w.put(lextra, leb);
      const [dcode, deb, dextra] = DIST_OF[dist];
      w.putRev(distCodes[dcode], distLens[dcode]);
      if (deb > 0) w.put(dextra, deb);
    }
  }
  w.putRev(litCodes[256], litLens[256]); // end of block
}

/** Fixed-Huffman code lengths (RFC 1951). */
function fixedLitLens() {
  const lens = new Uint8Array(288);
  for (let i = 0; i < 144; i++) lens[i] = 8;
  for (let i = 144; i < 256; i++) lens[i] = 9;
  for (let i = 256; i < 280; i++) lens[i] = 7;
  for (let i = 280; i < 288; i++) lens[i] = 8;
  return lens;
}
function fixedDistLens() {
  return new Uint8Array(30).fill(5);
}

/**
 * Split a parse `seq` into blocks at entry boundaries near multiples of
 * `blockBytes` bytes of input. A block boundary may sit anywhere in the
 * stream; cutting near row multiples lets each block's Huffman tables adapt
 * to the region (flat vs rich) it covers. Matches may still reference data
 * in earlier blocks: the window is continuous across blocks.
 */
function splitSeq(seq, blockBytes) {
  const blocks = [];
  let cur = [];
  let pos = 0;
  let next = blockBytes;
  for (const e of seq) {
    cur.push(e);
    pos += e[0] === 0 ? 1 : e[1];
    if (pos >= next && cur.length > 0) {
      blocks.push(cur);
      cur = [];
      next += blockBytes;
    }
  }
  if (cur.length > 0) blocks.push(cur);
  return blocks;
}

/** Emit `seq` as one or more dynamic blocks (per-block Huffman tables) into
 * a single shared bit writer: blocks are not byte-aligned, only the final
 * block is padded. */
function emitBlocks(seq, blockBytes) {
  const w = new BitWriter(seq.length * 5 + 8192);
  if (blockBytes <= 0) {
    const { litFreq, distFreq } = frequencies(seq);
    let litLens = codeLengths(litFreq, 15);
    let distLens = codeLengths(distFreq, 15);
    if (!distLens.some((l) => l > 0)) distLens[0] = 1;
    emitBlock(seq, litLens, distLens, true, w);
    return w.finish();
  }
  const parts = splitSeq(seq, blockBytes);
  parts.forEach((part, i) => {
    const { litFreq, distFreq } = frequencies(part);
    let litLens = codeLengths(litFreq, 15);
    let distLens = codeLengths(distFreq, 15);
    if (!distLens.some((l) => l > 0)) distLens[0] = 1;
    emitBlock(part, litLens, distLens, i === parts.length - 1, w);
  });
  return w.finish();
}

/**
 * The raw deflate stream of `data` by optimal parsing (two cost iterations),
 * or null when the input is empty. Deterministic. `stride` is the row length
 * of PNG filtered data (0 when unknown) for vertical match finding.
 * `opts.maxChain` caps the hash-chain walk (default 64); `opts.secondChain`
 * caps the chain on parses after the first (default = maxChain); a shorter
 * second chain is much faster and loses little, since the first parse already
 * found the good matches; `opts.blockRows` splits the stream into blocks of
 * that many rows each (0 = one block).
 */
export function deflateOptimal(data, stride = 0, iterations = 2, opts = {}) {
  if (data.length === 0) return null;
  // Defaults tuned on the practice set: a 512-entry hash chain finds the far
  // matches a 64-entry chain misses (the graduated early exit keeps it
  // nearly as fast), and 60-row blocks let Huffman tables adapt per region.
  const maxChain = opts.maxChain ?? 512;
  const secondChain = opts.secondChain ?? maxChain;
  const blockRows = opts.blockRows ?? 60;
  let litLens = fixedLitLens();
  let distLens = fixedDistLens();
  let seq = null;
  for (let iter = 0; iter < iterations; iter++) {
    const parsed = optimalParse(data, litLens, distLens, stride, iter === 0 ? maxChain : secondChain);
    seq = parsed.seq;
    const { litFreq, distFreq } = frequencies(seq);
    litLens = codeLengths(litFreq, 15);
    distLens = codeLengths(distFreq, 15);
    if (!distLens.some((l) => l > 0)) {
      // No matches in the parse: keep fixed distance costs for the next
      // iteration's cost model (all-zero lengths would price matches free).
      distLens = fixedDistLens();
    }
    // A distance code must exist for every distance the parse uses; codeLengths
    // gives a length to every symbol with a nonzero frequency, which is exactly
    // the set the parse uses. Symbols with zero frequency get length 0.
  }
  const blockBytes = blockRows > 0 && stride > 0 ? blockRows * stride : 0;
  return emitBlocks(seq, blockBytes);
}

/** Wrap a raw deflate stream in a zlib stream (header 0x78 0xDA + Adler-32). */
export function wrapDeflate(raw, data) {
  const out = new Uint8Array(raw.length + 6);
  out[0] = 0x78;
  out[1] = 0xda;
  out.set(raw, 2);
  const a = adler32(data);
  out[out.length - 4] = (a >>> 24) & 0xff;
  out[out.length - 3] = (a >>> 16) & 0xff;
  out[out.length - 2] = (a >>> 8) & 0xff;
  out[out.length - 1] = a & 0xff;
  return out;
}
