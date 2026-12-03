"""App icons and splash for Call Otto, from the mascot (store/src/otto-mascot.png) on the brand yellow.

Brock 12-02: the icon is the full-body mascot on yellow #E9F447, never the "CO" letters.
- iOS: light (opaque, yellow), dark (mascot on transparent: iOS draws the dark backdrop) and tinted (grayscale).
- Android: launcher and round icons, the adaptive foreground (mascot inside the 66 dp safe circle) on a yellow
  background, and a monochrome line-art layer for Android 13+ themed icons.
- Splash: the mascot on paper. The app's loading screen shows the same image, so the hand-over is seamless.

Run after `npx cap add ios` / `npx cap add android` (Python 3 + Pillow): every template icon and splash PNG is
redrawn at its own size. Prints how much room the mascot leaves inside the iOS mask and the Android safe circle.
Brand: yellow #e9f447, ink #0b2545, paper #faf8f1 (web/src/index.css).
"""
import json
import math
from pathlib import Path
from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parent.parent
YELLOW, PAPER = (0xE9, 0xF4, 0x47), (0xFA, 0xF8, 0xF1)
MASCOT = ROOT / "store" / "src" / "otto-mascot.png"
# The approved render: the mascot about 800 px wide, centred on a 1024 canvas.
ICON_WIDTH = 800 / 1024
# Android adaptive icons: 108 dp canvas, the launcher mask can cut anything outside the 66 dp circle.
SAFE_RADIUS = 33 / 108


def mascot() -> Image.Image:
    return Image.open(MASCOT).convert("RGBA")


def placed(size: int, scale_width: float, background=None) -> Image.Image:
    """The mascot, its width a share of the canvas, centred (the whole PNG, as in the approved render)."""
    art = mascot()
    width = round(size * scale_width)
    art = art.resize((width, round(art.height * width / art.width)), Image.LANCZOS)
    canvas = Image.new("RGBA", (size, size), background + (255,) if background else (0, 0, 0, 0))
    canvas.alpha_composite(art, ((size - art.width) // 2, (size - art.height) // 2))
    return canvas


def fit_in_circle(size: int, radius_share: float) -> Image.Image:
    """The mascot as large as it can be with every visible pixel inside a centred circle (transparent canvas)."""
    art = mascot()
    art = art.crop(art.getbbox())
    alpha = art.getchannel("A").load()
    cx, cy = art.width / 2, art.height / 2
    far = max(math.hypot(x - cx, y - cy) for y in range(0, art.height, 2) for x in range(0, art.width, 2) if alpha[x, y] > 24)
    scale = (size * radius_share) / far
    art = art.resize((max(1, round(art.width * scale)), max(1, round(art.height * scale))), Image.LANCZOS)
    canvas = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    canvas.alpha_composite(art, ((size - art.width) // 2, (size - art.height) // 2))
    return canvas


def icon(size: int) -> Image.Image:
    """The App Store / launcher icon: opaque square (iOS and Android mask the corners)."""
    return placed(1024, ICON_WIDTH, YELLOW).convert("RGB").resize((size, size), Image.LANCZOS)


def dark_icon() -> Image.Image:
    return placed(1024, ICON_WIDTH)


def tinted_icon() -> Image.Image:
    """Grayscale with alpha: iOS tints it with the owner's colour."""
    art = placed(1024, ICON_WIDTH)
    return Image.merge("LA", (art.convert("L"), art.getchannel("A")))


def foreground(size: int) -> Image.Image:
    """Android adaptive foreground: the mascot inside the safe circle, transparent around it."""
    return fit_in_circle(1024, SAFE_RADIUS * 0.96).resize((size, size), Image.LANCZOS)


def monochrome(size: int) -> Image.Image:
    """Android themed icon: the mascot's outlines only (the launcher fills them with the owner's theme colour)."""
    art = fit_in_circle(1024, SAFE_RADIUS * 0.96)
    gray = art.convert("L").load()
    alpha = art.getchannel("A").load()
    line = Image.new("L", art.size, 0)
    pixels = line.load()
    for y in range(art.height):
        for x in range(art.width):
            if alpha[x, y] > 0 and gray[x, y] < 70:
                pixels[x, y] = alpha[x, y]
    out = Image.new("RGBA", art.size, (255, 255, 255, 0))
    out.putalpha(line)
    return out.resize((size, size), Image.LANCZOS)


def round_icon(size: int) -> Image.Image:
    """Legacy round launcher icon: a yellow disc with the mascot inside it."""
    big = 1024
    disc = Image.new("RGBA", (big, big), (0, 0, 0, 0))
    ImageDraw.Draw(disc).ellipse((0, 0, big - 1, big - 1), fill=YELLOW + (255,))
    disc.alpha_composite(fit_in_circle(big, 0.42))
    return disc.resize((size, size), Image.LANCZOS)


def splash(width: int, height: int) -> Image.Image:
    """Paper background with the mascot in the middle, its height a quarter of the short side."""
    image = Image.new("RGBA", (width, height), PAPER + (255,))
    art = mascot()
    art = art.crop(art.getbbox())
    tall = max(48, min(width, height) // 4)
    art = art.resize((round(art.width * tall / art.height), tall), Image.LANCZOS)
    image.alpha_composite(art, ((width - art.width) // 2, (height - art.height) // 2))
    return image.convert("RGB")


def report() -> None:
    """How close the mascot comes to the iOS icon mask (continuous corners, about 22.4%, cut a little deeper than a
    plain rounded square, so 10% is added) and to the Android safe circle. Negative would mean clipped."""
    art = placed(1024, ICON_WIDTH)
    alpha = art.getchannel("A").load()
    radius = 0.2237 * 1024 * 1.1
    worst = 1024.0
    for y in range(0, 1024, 2):
        for x in range(0, 1024, 2):
            if alpha[x, y] <= 24:
                continue
            edge = min(x, y, 1023 - x, 1023 - y)
            cx = min(max(x, radius), 1024 - radius)
            cy = min(max(y, radius), 1024 - radius)
            corner = radius - math.hypot(x - cx, y - cy) if (cx != x and cy != y) else edge
            worst = min(worst, edge, corner)
    print(f"iOS icon: closest visible pixel is {worst:.0f}px inside the mask (of 1024)")
    fg = foreground(1024).getchannel("A").load()
    far = max(math.hypot(x - 512, y - 512) for y in range(0, 1024, 2) for x in range(0, 1024, 2) if fg[x, y] > 24)
    print(f"Android foreground: farthest visible pixel {far:.0f}px from centre, safe circle {SAFE_RADIUS * 1024:.0f}px")


def main() -> None:
    assets = ROOT / "assets"
    icon(1024).save(assets / "icon-1024.png")
    dark_icon().save(assets / "icon-dark-1024.png")
    tinted_icon().save(assets / "icon-tinted-1024.png")
    foreground(1024).save(assets / "icon-foreground-1024.png")
    monochrome(1024).save(assets / "icon-monochrome-1024.png")
    splash(2732, 2732).save(assets / "splash-2732.png")

    ios = ROOT / "ios/App/App/Assets.xcassets"
    if ios.exists():
        icons = ios / "AppIcon.appiconset"
        # One 1024 per appearance; Xcode makes every size. The light one is opaque (the App Store rejects alpha).
        icon(1024).save(icons / "AppIcon-512@2x.png")
        dark_icon().save(icons / "AppIcon-Dark-1024.png")
        tinted_icon().save(icons / "AppIcon-Tinted-1024.png")
        (icons / "Contents.json").write_text(json.dumps({"images": [
            {"filename": "AppIcon-512@2x.png", "idiom": "universal", "platform": "ios", "size": "1024x1024"},
            {"appearances": [{"appearance": "luminosity", "value": "dark"}], "filename": "AppIcon-Dark-1024.png", "idiom": "universal", "platform": "ios", "size": "1024x1024"},
            {"appearances": [{"appearance": "luminosity", "value": "tinted"}], "filename": "AppIcon-Tinted-1024.png", "idiom": "universal", "platform": "ios", "size": "1024x1024"},
        ], "info": {"author": "xcode", "version": 1}}, indent=2) + "\n")
        for path in (ios / "Splash.imageset").glob("*.png"):
            splash(*Image.open(path).size).save(path)

    res = ROOT / "android/app/src/main/res"
    if res.exists():
        for path in res.glob("mipmap-*/ic_launcher.png"):
            icon(Image.open(path).size[0]).save(path)
        for path in res.glob("mipmap-*/ic_launcher_round.png"):
            round_icon(Image.open(path).size[0]).save(path)
        for path in res.glob("mipmap-*/ic_launcher_foreground.png"):
            size = Image.open(path).size[0]
            foreground(size).save(path)
            monochrome(size).save(path.with_name("ic_launcher_monochrome.png"))
        for path in res.glob("drawable*/splash.png"):
            splash(*Image.open(path).size).save(path)
        (res / "values/ic_launcher_background.xml").write_text('<?xml version="1.0" encoding="utf-8"?>\n<resources>\n    <color name="ic_launcher_background">#E9F447</color>\n</resources>\n')
        adaptive = '<?xml version="1.0" encoding="utf-8"?>\n<adaptive-icon xmlns:android="http://schemas.android.com/apk/res/android">\n    <background android:drawable="@color/ic_launcher_background"/>\n    <foreground android:drawable="@mipmap/ic_launcher_foreground"/>\n    <monochrome android:drawable="@mipmap/ic_launcher_monochrome"/>\n</adaptive-icon>\n'
        for name in ("ic_launcher.xml", "ic_launcher_round.xml"):
            (res / "mipmap-anydpi-v26" / name).write_text(adaptive)
    report()
    print("icons and splash written")


if __name__ == "__main__":
    main()
