import { readFileSync, writeFileSync } from "node:fs";
import { crc32, deflateSync } from "node:zlib";

const build = new URL("../build/", import.meta.url);
const svg = readFileSync(new URL("icon.svg", build), "utf8");
const save = (name, bytes) => writeFileSync(new URL(name, build), bytes);
function attributes(tag) {
  const element = svg.match(new RegExp("<" + tag + "\\s+([^>]+)>"))[1];
  return Object.fromEntries([...element.matchAll(/([\w-]+)="([^"]+)"/g)].map(([, k, v]) => [k, v]));
}
const rect = attributes("rect");
const mark = attributes("path");
const dot = attributes("circle");

// The source W uses only straight lines, including relative coordinates.
function polygon(d) {
  const tokens = d.match(/[a-z]|-?\d*\.?\d+/gi);
  const points = [];
  let x = 0, y = 0, command;
  while (tokens.length) {
    if (/^[a-z]$/i.test(tokens[0])) command = tokens.shift();
    if (/^z$/i.test(command)) break;
    if (!/^[mlh]$/i.test(command)) throw new Error("Unsupported icon path: " + command);
    const relative = command === command.toLowerCase();
    x = (relative ? x : 0) + Number(tokens.shift());
    if (!/^h$/i.test(command)) y = (relative ? y : 0) + Number(tokens.shift());
    points.push([x, y]);
  }
  return points;
}
const points = polygon(mark.d);
const rgb = (color) => Buffer.from(color.slice(1), "hex");
const background = rgb(rect.fill);
const foreground = rgb(mark.fill);
const radius = Number(rect.rx);
const dotOpacity = Number(dot["fill-opacity"]);
const cx = Number(dot.cx), cy = Number(dot.cy), r2 = Number(dot.r) ** 2;

// Oversample each scanline, taking the template from just the W and spark.
function render(size, template = false) {
  const samples = size <= 64 ? 8 : 4;
  const width = size * samples;
  const step = (template ? 22 : 32) / width;
  const stride = size * 4 + 1;
  const raw = Buffer.alloc(stride * size);
  const alpha = new Float64Array(size);
  const ink = new Float64Array(size);
  for (let row = 0; row < width; row++) {
    const y = (row + 0.5) * step + (template ? 3 : 0);
    const dy = Math.max(0, Math.abs(y - 16) - (16 - radius));
    const inset = radius - Math.sqrt(radius ** 2 - dy ** 2);
    const edges = [];
    let [a, b] = points.at(-1);
    for (const [x, h] of points) {
      if ((b > y) !== (h > y)) edges.push(a + (x - a) * (y - b) / (h - b));
      a = x;
      b = h;
    }
    edges.sort((a, b) => a - b);
    let edge = 0;
    for (let col = 0; col < width; col++) {
      const x = (col + 0.5) * step + (template ? 6 : 0);
      while (x >= edges[edge]) edge++;
      const spark = (x - cx) ** 2 + (y - cy) ** 2 <= r2;
      const coverage = spark ? dotOpacity : edge % 2;
      const pixel = Math.floor(col / samples);
      alpha[pixel] += template ? coverage : Number(x >= inset && x <= 32 - inset);
      ink[pixel] += coverage;
    }
    if ((row + 1) % samples) continue;
    for (let i = 0; i < size; i++) {
      const offset = Math.floor(row / samples) * stride + 1 + i * 4;
      if (!template && alpha[i]) {
        for (let c = 0; c < 3; c++) {
          raw[offset + c] = Math.round(background[c] + (foreground[c] - background[c]) * ink[i] / alpha[i]);
        }
      }
      raw[offset + 3] = Math.round(255 * alpha[i] / samples ** 2);
    }
    alpha.fill(0);
    ink.fill(0);
  }
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    chunk("IHDR", Buffer.concat([uint(size), uint(size), Buffer.from([8, 6, 0, 0, 0])])),
    chunk("IDAT", deflateSync(raw, { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

function uint(value) {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32BE(value);
  return bytes;
}

function chunk(type, data) {
  const body = Buffer.concat([Buffer.from(type), data]);
  return Buffer.concat([uint(data.length), body, uint(crc32(body))]);
}

const images = new Map([16, 32, 48, 64, 128, 256, 512, 1024].map(size => [size, render(size)]));
function ico(sizes) {
  const header = Buffer.alloc(6 + sizes.length * 16);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(sizes.length, 4);
  let offset = header.length;
  const layers = sizes.map((size, i) => {
    const png = images.get(size);
    const pos = 6 + 16 * i;
    header[pos] = header[pos + 1] = size % 256;
    header.writeUInt16LE(1, pos + 4);
    header.writeUInt16LE(32, pos + 6);
    header.writeUInt32LE(png.length, pos + 8);
    header.writeUInt32LE(offset, pos + 12);
    offset += png.length;
    return png;
  });
  return Buffer.concat([header, ...layers]);
}

function icns(type, bytes) {
  return Buffer.concat([Buffer.from(type), uint(bytes.length + 8), bytes]);
}

save("icon.png", images.get(512));
save("icon.ico", ico([16, 32, 48, 64, 128, 256]));
const layers = { icp4: 16, icp5: 32, icp6: 64, ic07: 128, ic08: 256, ic09: 512, ic10: 1024 };
save("icon.icns", icns("icns", Buffer.concat(
  Object.entries(layers).map(([type, size]) => icns(type, images.get(size))),
)));
save("trayTemplate.png", render(16, true));
save("trayTemplate@2x.png", render(32, true));
save("tray.ico", ico([16, 32]));
