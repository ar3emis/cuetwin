/**
 * Build assets/icon.ico from assets/icon.png.
 *
 * electron-builder points `win.icon` at the .ico, and Windows reads the icon
 * embedded in the exe for the Start menu, taskbar and Explorer. A missing or
 * single-size .ico is why the shortcut fell back to Electron's default atom:
 * the build had nothing to embed, and Windows shell surfaces ask for 16/24/32px
 * long before they ask for 256.
 *
 * So this emits every size the shell actually requests, each downsampled from
 * the full-resolution source rather than left for Windows to squash at draw
 * time. Sizes up to 128 go in as uncompressed DIBs (what every Windows version
 * understands); 256 goes in as PNG, which is the only encoding Explorer accepts
 * at that size and keeps the file from ballooning past a megabyte.
 *
 * Pure Node — zlib is the only dependency, so `npm run icon` works on a clean
 * checkout without pulling in sharp or a native image toolchain.
 */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const SIZES = [16, 20, 24, 32, 40, 48, 64, 72, 96, 128, 256];
/** Above this, ICO entries are stored as PNG rather than a raw DIB. */
const PNG_FROM = 256;

// --- PNG decoding -----------------------------------------------------------

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(buf) {
  let c = -1;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

/** Decode a non-interlaced 8-bit RGB/RGBA/grey PNG into flat RGBA bytes. */
function decodePng(buffer) {
  if (buffer.readUInt32BE(0) !== 0x89504e47) throw new Error('Not a PNG file.');

  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let palette = null;
  let transparency = null;
  const idat = [];

  let offset = 8;
  while (offset < buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.toString('ascii', offset + 4, offset + 8);
    const data = buffer.subarray(offset + 8, offset + 8 + length);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      if (data[12] !== 0) throw new Error('Interlaced PNGs are not supported.');
    } else if (type === 'PLTE') {
      palette = Buffer.from(data);
    } else if (type === 'tRNS') {
      transparency = Buffer.from(data);
    } else if (type === 'IDAT') {
      idat.push(Buffer.from(data));
    } else if (type === 'IEND') {
      break;
    }
    offset += 12 + length;
  }

  if (bitDepth !== 8) throw new Error(`Only 8-bit PNGs are supported (got ${bitDepth}-bit).`);
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colorType];
  if (!channels) throw new Error(`Unsupported PNG colour type ${colorType}.`);
  if (colorType === 3 && !palette) throw new Error('Indexed PNG without a palette.');

  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  const pixels = Buffer.alloc(width * height * channels);

  // Undo the per-scanline filter. `prior` is the already-reconstructed row above.
  let pos = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[pos++];
    const row = raw.subarray(pos, pos + stride);
    pos += stride;
    const out = pixels.subarray(y * stride, (y + 1) * stride);
    const prior = y > 0 ? pixels.subarray((y - 1) * stride, y * stride) : null;

    for (let x = 0; x < stride; x++) {
      const a = x >= channels ? out[x - channels] : 0;
      const b = prior ? prior[x] : 0;
      const c = prior && x >= channels ? prior[x - channels] : 0;
      const v = row[x];
      switch (filter) {
        case 0: out[x] = v; break;
        case 1: out[x] = (v + a) & 0xff; break;
        case 2: out[x] = (v + b) & 0xff; break;
        case 3: out[x] = (v + ((a + b) >> 1)) & 0xff; break;
        case 4: out[x] = (v + paeth(a, b, c)) & 0xff; break;
        default: throw new Error(`Unknown PNG filter ${filter}.`);
      }
    }
  }

  // Normalise everything to RGBA so the resampler only has one layout to know.
  const rgba = Buffer.alloc(width * height * 4);
  for (let i = 0, n = width * height; i < n; i++) {
    let r;
    let g;
    let b;
    let a = 255;
    if (colorType === 0) {
      r = g = b = pixels[i];
    } else if (colorType === 4) {
      r = g = b = pixels[i * 2];
      a = pixels[i * 2 + 1];
    } else if (colorType === 2) {
      r = pixels[i * 3];
      g = pixels[i * 3 + 1];
      b = pixels[i * 3 + 2];
    } else if (colorType === 6) {
      r = pixels[i * 4];
      g = pixels[i * 4 + 1];
      b = pixels[i * 4 + 2];
      a = pixels[i * 4 + 3];
    } else {
      const idx = pixels[i];
      r = palette[idx * 3];
      g = palette[idx * 3 + 1];
      b = palette[idx * 3 + 2];
      if (transparency && idx < transparency.length) a = transparency[idx];
    }
    rgba[i * 4] = r;
    rgba[i * 4 + 1] = g;
    rgba[i * 4 + 2] = b;
    rgba[i * 4 + 3] = a;
  }

  return { width, height, data: rgba };
}

// --- Resampling -------------------------------------------------------------

/**
 * Box-filter downscale. Averaging every source pixel that falls under a target
 * pixel is what keeps a 1024px logo readable at 16px; nearest-neighbour drops
 * whole strokes at that ratio.
 */
function resize(image, size) {
  const { width: sw, height: sh, data } = image;
  const out = Buffer.alloc(size * size * 4);
  const scaleX = sw / size;
  const scaleY = sh / size;

  for (let y = 0; y < size; y++) {
    const y0 = Math.floor(y * scaleY);
    const y1 = Math.max(y0 + 1, Math.ceil((y + 1) * scaleY));
    for (let x = 0; x < size; x++) {
      const x0 = Math.floor(x * scaleX);
      const x1 = Math.max(x0 + 1, Math.ceil((x + 1) * scaleX));

      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      let count = 0;
      for (let sy = y0; sy < y1 && sy < sh; sy++) {
        for (let sx = x0; sx < x1 && sx < sw; sx++) {
          const i = (sy * sw + sx) * 4;
          const alpha = data[i + 3];
          // Premultiply: averaging colour across transparent pixels otherwise
          // drags whatever RGB happens to sit behind them into the edges.
          r += data[i] * alpha;
          g += data[i + 1] * alpha;
          b += data[i + 2] * alpha;
          a += alpha;
          count++;
        }
      }

      const o = (y * size + x) * 4;
      if (!count || !a) {
        out[o] = out[o + 1] = out[o + 2] = out[o + 3] = 0;
        continue;
      }
      out[o] = Math.round(r / a);
      out[o + 1] = Math.round(g / a);
      out[o + 2] = Math.round(b / a);
      out[o + 3] = Math.round(a / count);
    }
  }

  return { width: size, height: size, data: out };
}

// --- Encoding ---------------------------------------------------------------

function pngChunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([length, body, crc]);
}

function encodePng(image) {
  const { width, height, data } = image;
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0; // deflate
  ihdr[11] = 0; // adaptive filtering
  ihdr[12] = 0; // no interlace

  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0; // filter: none
    data.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

/** A 32bpp BITMAPINFOHEADER icon image: BGRA bottom-up, then the AND mask. */
function encodeDib(image) {
  const { width, height, data } = image;
  const maskStride = ((width + 31) >> 5) * 4; // 1bpp rows, padded to 4 bytes
  const maskSize = maskStride * height;

  const header = Buffer.alloc(40);
  header.writeUInt32LE(40, 0); // biSize
  header.writeInt32LE(width, 4); // biWidth
  header.writeInt32LE(height * 2, 8); // biHeight: XOR + AND stacked
  header.writeUInt16LE(1, 12); // biPlanes
  header.writeUInt16LE(32, 14); // biBitCount
  header.writeUInt32LE(0, 16); // BI_RGB
  header.writeUInt32LE(width * height * 4 + maskSize, 20); // biSizeImage

  const xor = Buffer.alloc(width * height * 4);
  const mask = Buffer.alloc(maskSize); // all zero: every pixel opaque in the mask
  for (let y = 0; y < height; y++) {
    const srcRow = y * width * 4;
    const dstRow = (height - 1 - y) * width * 4; // DIBs are stored bottom-up
    for (let x = 0; x < width; x++) {
      const s = srcRow + x * 4;
      const d = dstRow + x * 4;
      xor[d] = data[s + 2]; // B
      xor[d + 1] = data[s + 1]; // G
      xor[d + 2] = data[s]; // R
      xor[d + 3] = data[s + 3]; // A
      // Fully transparent pixels also get their AND-mask bit set, so shells that
      // ignore the alpha channel (very old ones) still cut the corners out.
      if (data[s + 3] === 0) {
        const bit = (height - 1 - y) * maskStride + (x >> 3);
        mask[bit] |= 0x80 >> (x & 7);
      }
    }
  }

  return Buffer.concat([header, xor, mask]);
}

function buildIco(images) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type: icon
  header.writeUInt16LE(images.length, 4);

  const directory = Buffer.alloc(images.length * 16);
  let offset = header.length + directory.length;

  images.forEach((img, i) => {
    const e = i * 16;
    directory[e] = img.size >= 256 ? 0 : img.size; // 0 means 256
    directory[e + 1] = img.size >= 256 ? 0 : img.size;
    directory[e + 2] = 0; // palette colours
    directory[e + 3] = 0; // reserved
    directory.writeUInt16LE(1, e + 4); // planes
    directory.writeUInt16LE(32, e + 6); // bit count
    directory.writeUInt32LE(img.data.length, e + 8);
    directory.writeUInt32LE(offset, e + 12);
    offset += img.data.length;
  });

  return Buffer.concat([header, directory, ...images.map((i) => i.data)]);
}

// --- Main -------------------------------------------------------------------

const pngPath = path.join(__dirname, 'icon.png');
const icoPath = path.join(__dirname, 'icon.ico');

const source = decodePng(fs.readFileSync(pngPath));
const images = SIZES.map((size) => {
  const scaled = size === source.width && size === source.height ? source : resize(source, size);
  return { size, data: size >= PNG_FROM ? encodePng(scaled) : encodeDib(scaled) };
});

fs.writeFileSync(icoPath, buildIco(images));
console.log(
  `Wrote ${icoPath} — ${images.length} sizes (${SIZES.join(', ')}), ${fs.statSync(icoPath).size} bytes`,
);
