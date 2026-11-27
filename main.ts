// Squeeze screenshots into the smallest PNG — make.fun entry for
// png-squeeze-01-run-20261127. v2: the optimal-parsing deflate now runs
// with a 512-entry hash chain and 60-row Huffman blocks (see deflate.mjs),
// which shrank the practice set from 548,769 to 532,159 bytes
// (kit grade-local score 737,203, up from 719,368), in ~44 s per run.
//
// For each instance (one 1280x720 RGBA screenshot at /input/<id>/image.png)
// the program writes the same image, losslessly, as the smallest PNG it can
// find: it decodes the stored PNG, then screens the forms that hold the image
// exactly (a palette when it has at most 256 colours, grey or grey-and-alpha
// when every pixel is grey, RGB or RGBA otherwise, with a tRNS key where one
// transparent value suffices) and, for each form, the per-row filter choices
// (fixed filters, the minimum-sum and fewest-pairs heuristics, and brute
// force: each row's five filters weighed by zlib after the 32 KiB written
// before it). Every choice is weighed by its real zlib level-9 stream, and
// the smallest wins.
//
// The winner's filtered bytes are then compressed three ways and the smallest
// stream is kept: (1) a from-scratch optimal-parsing deflate — hash-chain
// LZ77 with explicit row-stride matches, a dynamic-programming optimal parse
// over literal/length/distance costs, and length-limited dynamic Huffman
// codes, iterated from fixed-Huffman costs, split into 60-row blocks with a
// fresh Huffman table per block; (2) zlib level 9, memLevel 8,
// default strategy; (3) zlib level 9, memLevel 8, filtered strategy. The
// result goes to /output/<id>/image.png. Deterministic: the same input always
// writes the same bytes; no clock, no randomness, no network.
//
// Local run on the practice set:
//   mkdir -p out && MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { constants, deflateSync } from 'node:zlib';
import { decodePng } from './png.mjs';
import { encodePng, pngOfForm } from './encode.mjs';
import { deflateOptimal, wrapDeflate } from './deflate.mjs';

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const Z8 = { level: 9, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY };
const Z8F = { level: 9, memLevel: 8, strategy: constants.Z_FILTERED };
// v2 optimal-parse config: long hash chains find far matches, and 60-row
// blocks let the Huffman tables adapt to flat vs rich regions.
const OPTIMAL_OPTS = { maxChain: 512, blockRows: 60 };

/** Compress one instance's filtered bytes three ways and keep the smallest stream. */
function bestStream(data, stride) {
  const streams = [deflateSync(data, Z8)];
  const filtered = deflateSync(data, Z8F);
  streams.push(new Uint8Array(filtered.buffer, filtered.byteOffset, filtered.length));
  const raw = deflateOptimal(data, stride, 1, OPTIMAL_OPTS);
  if (raw !== null) streams.push(wrapDeflate(raw, data));
  let best = streams[0];
  for (const s of streams) if (s.length < best.length) best = s;
  return best;
}

for (const id of readdirSync(I).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  if (!image.ok) throw new Error(`${id}/image.png: ${image.why}`);
  const { win } = encodePng(image.rgba, image.width, image.height);
  const stride = image.width * win.form.bpp + 1;
  const png = pngOfForm(image.width, image.height, win.form, bestStream(win.data, stride));
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), png);
}
