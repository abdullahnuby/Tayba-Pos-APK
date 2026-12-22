#!/usr/bin/env python3
"""Generate KAYAN PWA icons and iOS splash screens from the approved mark.

The mark matches public/favicon.svg (violet -> magenta -> amber) on the
approved lavender ground (#F1EDFD). Run from the repo root:

    python3 scripts/generate-pwa-assets.py
"""
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

ROOT = Path(__file__).resolve().parent.parent
PUBLIC = ROOT / "public"
BG = (241, 237, 253)  # #F1EDFD
INK = (42, 33, 69)  # #2A2145
MUTED = (125, 115, 158)
STOPS = [(0.0, (139, 92, 246)), (0.48, (192, 38, 211)), (1.0, (245, 158, 11))]


def gradient(size: int) -> Image.Image:
    """Diagonal violet->magenta->amber gradient, like the SVG mark."""
    small = 256
    img = Image.new("RGB", (small, small))
    px = img.load()
    for y in range(small):
        for x in range(small):
            # Remap so the amber stop actually lands on the mark's lower
            # leg instead of past the canvas corner.
            t = min(1.0, max(0.0, ((x + y) / (2 * (small - 1)) - 0.1) / 0.72))
            for (t0, c0), (t1, c1) in zip(STOPS, STOPS[1:]):
                if t <= t1:
                    f = 0 if t1 == t0 else (t - t0) / (t1 - t0)
                    px[x, y] = tuple(round(a + (b - a) * f) for a, b in zip(c0, c1))
                    break
            else:
                px[x, y] = STOPS[-1][1]
    return img.resize((size, size), Image.BILINEAR)


def mark_mask(size: int, scale: float = 1.0) -> Image.Image:
    """Alpha mask of the KAYAN 'A' mark, centred, at `scale` of the canvas.

    Geometry copied from public/favicon.svg (viewBox 256):
    M42 196 L108 48 Q128 14 148 48 L214 196 L181 196 L128 83 L75 196 Z
    plus the dot at (128, 181) r=19. The quadratic apex is approximated
    with sampled points.
    """
    ss = 4  # supersample for smooth edges
    canvas = size * ss
    mask = Image.new("L", (canvas, canvas), 0)
    draw = ImageDraw.Draw(mask)
    unit = canvas * scale / 256
    ox = (canvas - 256 * unit) / 2
    oy = (canvas - 256 * unit) / 2

    def pt(x: float, y: float) -> tuple[float, float]:
        return (ox + x * unit, oy + y * unit)

    # Quadratic Bezier from (108,48) via control (128,14) to (148,48).
    apex = []
    for i in range(25):
        t = i / 24
        x = (1 - t) ** 2 * 108 + 2 * (1 - t) * t * 128 + t**2 * 148
        y = (1 - t) ** 2 * 48 + 2 * (1 - t) * t * 14 + t**2 * 48
        apex.append(pt(x, y))
    polygon = [pt(42, 196), pt(108, 48), *apex[1:], pt(214, 196),
               pt(181, 196), pt(128, 83), pt(75, 196)]
    draw.polygon(polygon, fill=255)
    cx, cy = pt(128, 181)
    r = 19 * unit
    draw.ellipse([cx - r, cy - r, cx + r, cy + r], fill=255)
    return mask.resize((size, size), Image.LANCZOS)


def icon(size: int, scale: float, rounded: bool = False) -> Image.Image:
    img = Image.new("RGB", (size, size), BG)
    img.paste(gradient(size), (0, 0), mark_mask(size, scale))
    if rounded:
        radius = round(size * 0.22)
        corner = Image.new("L", (size, size), 0)
        ImageDraw.Draw(corner).rounded_rectangle([0, 0, size - 1, size - 1], radius, fill=255)
        out = Image.new("RGBA", (size, size), (0, 0, 0, 0))
        out.paste(img, (0, 0), corner)
        return out
    return img


def font(path: str, size: int) -> ImageFont.FreeTypeFont:
    return ImageFont.truetype(path, size)


def splash(width: int, height: int) -> Image.Image:
    img = Image.new("RGB", (width, height), BG)
    # Soft sunny wash in the top corner, echoing the app background.
    wash = Image.new("L", (width, height), 0)
    d = ImageDraw.Draw(wash)
    r = int(width * 0.95)
    d.ellipse([width - r // 2, -r // 2, width + r // 2, r // 2], fill=70)
    amber = Image.new("RGB", (width, height), (254, 243, 199))
    img = Image.composite(amber, img, wash.filter(ImageFilterBlur()))
    mark = int(width * 0.42)
    tile = icon(mark, 0.86, rounded=True)
    img.paste(tile, ((width - mark) // 2, int(height * 0.34)), tile)
    draw = ImageDraw.Draw(img)
    title_font = font("/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf", int(width * 0.105))
    ar_font = font("/usr/share/fonts/truetype/noto/NotoSansArabic-ExtraBold.ttf", int(width * 0.075))
    sub_font = font("/usr/share/fonts/truetype/noto/NotoSansArabic-Bold.ttf", int(width * 0.042))
    y = int(height * 0.34) + mark + int(width * 0.07)
    draw.text((width / 2, y), "KAYAN", font=title_font, fill=INK, anchor="ma")
    y += int(width * 0.13)
    draw.text((width / 2, y), "كيان", font=ar_font, fill=(124, 58, 237), anchor="ma")
    y += int(width * 0.105)
    draw.text((width / 2, y), "نقطة بيع وإدارة متجر", font=sub_font, fill=MUTED, anchor="ma")
    return img


def ImageFilterBlur():
    from PIL import ImageFilter

    return ImageFilter.GaussianBlur(90)


def main() -> None:
    icons = PUBLIC / "icons"
    splashes = PUBLIC / "splash"
    icons.mkdir(parents=True, exist_ok=True)
    splashes.mkdir(parents=True, exist_ok=True)
    icon(192, 0.92).save(icons / "icon-192.png", optimize=True)
    icon(512, 0.92).save(icons / "icon-512.png", optimize=True)
    # Maskable: keep the mark inside the central safe zone.
    icon(512, 0.68).save(icons / "maskable-512.png", optimize=True)
    icon(180, 0.92).save(icons / "apple-touch-icon.png", optimize=True)
    for w, h in [(1290, 2796), (1179, 2556), (1170, 2532), (828, 1792), (750, 1334)]:
        splash(w, h).save(splashes / f"apple-splash-{w}x{h}.png", optimize=True)
    print("PWA assets written to", icons, "and", splashes)


if __name__ == "__main__":
    main()
