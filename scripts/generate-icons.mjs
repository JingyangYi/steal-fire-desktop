import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const buildDir = fileURLToPath(new URL("../build/", import.meta.url));
const sourcePath = fileURLToPath(new URL("../build/icon-source.jpg", import.meta.url));

const PY_SCRIPT = String.raw`
import io
import json
import struct
import sys
from pathlib import Path
from PIL import Image, ImageDraw

source_path = Path(sys.argv[1])
build_dir = Path(sys.argv[2])

src = Image.open(source_path).convert("RGB")
w, h = src.size
assert w == h, f"Expected square icon source, got {w}x{h}"

def rounded_mask(size, radius_ratio, supersample=4):
    hi = size * supersample
    r = round(hi * radius_ratio)
    mask = Image.new("L", (hi, hi), 0)
    draw = ImageDraw.Draw(mask)
    draw.rounded_rectangle((0, 0, hi - 1, hi - 1), radius=r, fill=255)
    return mask.resize((size, size), Image.Resampling.LANCZOS)

def make_rounded_icon(img, size, radius_ratio=0.22):
    out = img.resize((size, size), Image.Resampling.LANCZOS).convert("RGBA")
    out.putalpha(rounded_mask(size, radius_ratio))
    return out

def make_mac_icon(img, size, inner_ratio=0.824, radius_ratio=0.225):
    inner_size = max(1, round(size * inner_ratio))
    inner = img.resize((inner_size, inner_size), Image.Resampling.LANCZOS).convert("RGBA")
    inner.putalpha(rounded_mask(inner_size, radius_ratio))
    canvas = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    offset = (size - inner_size) // 2
    canvas.paste(inner, (offset, offset), inner)
    return canvas

def extract_flame_rgba(img, padding_ratio, monochrome=False):
    rgb = img.convert("RGB")
    px = rgb.load()
    width, height = rgb.size
    rgba = Image.new("RGBA", (width, height), (0, 0, 0, 0))
    out = rgba.load()

    # The source background is near-black (~#0b0d10); the flame is warm orange/red/yellow
    # with a strong red channel and warm R-B spread.
    for y in range(height):
        for x in range(width):
            r, g, b = px[x, y]
            warmth = max(r - b, g - b)
            # Smooth alpha ramp across the anti-aliased edge
            score = max(r - 36, warmth - 18)
            if score <= 0:
                continue
            alpha = min(255, int(round(score * 3.8)))
            if monochrome:
                out[x, y] = (0, 0, 0, alpha)
            else:
                out[x, y] = (r, g, b, alpha)

    bbox = rgba.getbbox()
    if bbox is None:
        raise RuntimeError("Could not detect flame foreground in icon-source.jpg")
    cropped = rgba.crop(bbox)
    cw, ch = cropped.size
    side = max(cw, ch)
    canvas_side = int(round(side / (1.0 - 2.0 * padding_ratio)))
    square = Image.new("RGBA", (canvas_side, canvas_side), (0, 0, 0, 0))
    ox = (canvas_side - cw) // 2
    oy = (canvas_side - ch) // 2
    square.paste(cropped, (ox, oy), cropped)
    return square

def png_bytes(img):
    buf = io.BytesIO()
    img.save(buf, format="PNG", optimize=True)
    return buf.getvalue()

def pack_ico(entries):
    # entries: list of (size, png_data)
    header = struct.pack("<HHH", 0, 1, len(entries))
    offset = 6 + 16 * len(entries)
    dir_parts = []
    data_parts = []
    for size, data in entries:
        dim = size if size < 256 else 0
        dir_parts.append(struct.pack("<BBBBHHII", dim, dim, 0, 0, 1, 32, len(data), offset))
        data_parts.append(data)
        offset += len(data)
    return header + b"".join(dir_parts) + b"".join(data_parts)

def pack_icns(chunks):
    # chunks: list of (tag_bytes, png_data)
    body = b"".join(tag + struct.pack(">I", len(data) + 8) + data for tag, data in chunks)
    return b"icns" + struct.pack(">I", len(body) + 8) + body

# 1. Windows / general rounded-square icon
win_sizes = [16, 32, 48, 64, 128, 256]
icon_512 = make_rounded_icon(src, 512, 0.22)
(build_dir / "icon.png").write_bytes(png_bytes(icon_512))
(build_dir / "icon.ico").write_bytes(pack_ico([(s, png_bytes(make_rounded_icon(src, s, 0.22))) for s in win_sizes]))

# 2. macOS Dock-proportioned ICNS
icns_layers = [
    (b"icp4", 16),
    (b"icp5", 32),
    (b"icp6", 64),
    (b"ic07", 128),
    (b"ic08", 256),
    (b"ic09", 512),
    (b"ic10", 1024),
]
(build_dir / "icon.icns").write_bytes(pack_icns([(tag, png_bytes(make_mac_icon(src, s))) for tag, s in icns_layers]))

# 3. macOS monochrome menu-bar template icons
flame_mono = extract_flame_rgba(src, padding_ratio=0.10, monochrome=True)
tray_16 = flame_mono.resize((16, 16), Image.Resampling.LANCZOS)
tray_32 = flame_mono.resize((32, 32), Image.Resampling.LANCZOS)
# Ensure template RGB stays pure black with preserved alpha
for t_img, name in [(tray_16, "trayTemplate.png"), (tray_32, "trayTemplate@2x.png")]:
    a = t_img.split()[3]
    pure = Image.new("RGBA", t_img.size, (0, 0, 0, 0))
    pure.putalpha(a)
    (build_dir / name).write_bytes(png_bytes(pure))

# 4. Windows full-color transparent flame tray ICO
flame_color = extract_flame_rgba(src, padding_ratio=0.08, monochrome=False)
(build_dir / "tray.ico").write_bytes(pack_ico([
    (16, png_bytes(flame_color.resize((16, 16), Image.Resampling.LANCZOS))),
    (32, png_bytes(flame_color.resize((32, 32), Image.Resampling.LANCZOS))),
]))

print(json.dumps({"ok": True, "source": [w, h]}))
`;

execFileSync("python3", ["-c", PY_SCRIPT, sourcePath, buildDir], { stdio: "inherit" });
