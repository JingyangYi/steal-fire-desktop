# Draws the Windows signs for finished conversations.
# overlay-*: the number on the taskbar button, white on grey. Digits are drawn at their final size, because a number that is scaled down gets blurred.
# tray-done: the tray icon with a grey dot at its top right corner, beside the tip of the flame. A number cannot be read there; the tooltip has it.
from pathlib import Path
from PIL import Image, ImageChops, ImageDraw, ImageFont

build = Path(__file__).resolve().parent.parent / "build"; out = build / "badges"; out.mkdir(exist_ok=True)
BIG, FONT = 8, "C:/Windows/Fonts/segoeuib.ttf"
GREY, DOT, DARK, WHITE = ((116, 116, 122), (98, 98, 104)), ((152, 152, 158), (134, 134, 140)), (16, 16, 18), (255, 255, 255)
ico = Image.open(build / "tray.ico"); ico.size = max(ico.info["sizes"]); flame = ico.convert("RGBA"); flame = flame.crop(flame.getbbox())

def disc(size, x, y, r):
    m = Image.new("L", (size * BIG, size * BIG), 0)
    ImageDraw.Draw(m).ellipse(((x - r) * BIG, (y - r) * BIG, (x + r) * BIG - 1, (y + r) * BIG - 1), fill=255)
    return m.resize((size, size), Image.LANCZOS)

def filled(size, colours, mask):
    im = Image.new("RGBA", (size, size)); a, b = colours
    for y in range(size): im.paste(tuple(round(p + (q - p) * y / (size - 1)) for p, q in zip(a, b)) + (255,), (0, y, size, y + 1))
    im.putalpha(mask); return im

def overlay(size, text):
    c = size / 2; im = filled(size, (DARK, DARK), disc(size, c, c, c)); im.alpha_composite(filled(size, GREY, disc(size, c, c, c - size / 20)))
    f = ImageFont.truetype(FONT, round(size * (.75 if len(text) == 1 else .56))); m = Image.new("L", (size, size), 0); d = ImageDraw.Draw(m)
    x0, y0, x1, y1 = d.textbbox((0, 0), text, font=f); d.text((round((size - x1 + x0) / 2) - x0, round((size - y1 + y0) / 2) - y0), text, font=f, fill=255)
    im.alpha_composite(filled(size, (WHITE, WHITE), m)); return im

def tray(size):
    im = Image.new("RGBA", (size, size)); w = round(flame.width * size / flame.height)
    im.alpha_composite(flame.resize((w, size), Image.LANCZOS), ((size - w) // 2, 0))
    r = size * .19; x, y = size - r, r # the gap round the dot is transparent, so it fits a light and a dark taskbar
    im.putalpha(ImageChops.subtract(im.getchannel("A"), disc(size, x, y, r + size * .08)))
    im.alpha_composite(filled(size, DOT, disc(size, x, y, r))); return im

for old in out.glob("*.png"): old.unlink()
for scale, tail in ((1, ""), (1.25, "@1.25x"), (1.5, "@1.5x"), (2, "@2x")):
    s = round(16 * scale); tray(s).save(out / f"tray-done{tail}.png")
    for name in [*map(str, range(1, 10)), "9plus"]: overlay(s, name.replace("plus", "+")).save(out / f"overlay-{name}{tail}.png")
print(len(list(out.glob("*.png"))), "files")
