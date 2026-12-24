# Draws the numbers for the Windows icons: overlay-* sits on the taskbar button, tray-* is the tray icon with the number at its top right corner.
from pathlib import Path
from PIL import Image, ImageDraw, ImageFont

build = Path(__file__).resolve().parent.parent / "build"; out = build / "badges"; out.mkdir(exist_ok=True)
RED, BIG = (217, 48, 37, 255), 8
font = "C:/Windows/Fonts/segoeuib.ttf"
ico = Image.open(build / "tray.ico"); ico.size = max(ico.info["sizes"]); base = ico.convert("RGBA")

def disc(size, text, ring=False):
    n = size * BIG; im = Image.new("RGBA", (n, n), (0, 0, 0, 0)); d = ImageDraw.Draw(im)
    if ring: d.ellipse((0, 0, n - 1, n - 1), fill=(20, 18, 17, 255))
    edge = n // 14 if ring else 0; d.ellipse((edge, edge, n - 1 - edge, n - 1 - edge), fill=RED)
    f = ImageFont.truetype(font, round(n * (.80 if len(text) == 1 else .62)));
    x0, y0, x1, y1 = d.textbbox((0, 0), text, font=f); d.text(((n - x1 - x0) / 2, (n - y1 - y0) / 2), text, font=f, fill="white")
    return im.resize((size, size), Image.LANCZOS)

for name in [*map(str, range(1, 10)), "9plus"]:
    text = name.replace("plus", "+")
    for scale, tail in ((1, ""), (1.5, "@1.5x"), (2, "@2x")):
        s = round(16 * scale); disc(s, text).save(out / f"overlay-{name}{tail}.png")
        t = base.resize((s, s), Image.LANCZOS); b = round(s * .69); t.alpha_composite(disc(b, text, True), (s - b, 0)); t.save(out / f"tray-{name}{tail}.png")
print(len(list(out.glob("*.png"))), "files")
