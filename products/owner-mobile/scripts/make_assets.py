"""App icon (light, dark and tinted on iOS; adaptive and themed on Android) and splash for Call Otto, from the in-app
logo: "CO" in Geist Black on the brand yellow. Masters in assets/ come from scripts/render-icons.sh.

Run after `npx cap add ios` / `npx cap add android`: every template icon and splash PNG is redrawn at its own size.
Brand: yellow #e9f447, ink #0b2545, paper #faf8f1 (web/src/index.css).
"""
import json
from pathlib import Path
from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parent.parent
YELLOW, INK, PAPER = (0xE9, 0xF4, 0x47), (0x0B, 0x25, 0x45), (0xFA, 0xF8, 0xF1)
def master(name: str) -> Image.Image:
    """The icon masters (scripts/render-icons.sh): the in-app "CO" logo in Geist Black."""
    return Image.open(ROOT / "assets" / name)


def mark(size: int) -> Image.Image:
    """The App Store / launcher icon: opaque square (iOS and Android mask the corners)."""
    return master("icon-1024.png").convert("RGB").resize((size, size), Image.LANCZOS)


def foreground(size: int) -> Image.Image:
    """Android adaptive icon foreground (and themed-icon monochrome): letters inside the safe zone, transparent."""
    return master("icon-foreground-1024.png").convert("RGBA").resize((size, size), Image.LANCZOS)


def round_icon(size: int) -> Image.Image:
    square = mark(size).convert("RGBA")
    mask = Image.new("L", (size * 4, size * 4), 0)
    ImageDraw.Draw(mask).ellipse((0, 0, size * 4 - 1, size * 4 - 1), fill=255)
    square.putalpha(mask.resize((size, size), Image.LANCZOS))
    return square


def splash(width: int, height: int) -> Image.Image:
    """Paper background with the yellow CO tile in the middle, a third of the short side."""
    image = Image.new("RGB", (width, height), PAPER)
    tile_size = max(48, min(width, height) // 4)
    tile = mark(tile_size).convert("RGBA")
    radius = tile_size * 4 // 5
    mask = Image.new("L", (tile_size * 4, tile_size * 4), 0)
    ImageDraw.Draw(mask).rounded_rectangle((0, 0, tile_size * 4 - 1, tile_size * 4 - 1), radius=radius, fill=255)
    tile.putalpha(mask.resize((tile_size, tile_size), Image.LANCZOS))
    image.paste(tile, ((width - tile_size) // 2, (height - tile_size) // 2), tile)
    return image


def main() -> None:
    splash(2732, 2732).save(ROOT / "assets" / "splash-2732.png")

    ios = ROOT / "ios/App/App/Assets.xcassets"
    if ios.exists():
        icons = ios / "AppIcon.appiconset"
        # One 1024 per appearance; Xcode makes every size. The light one is opaque (the App Store rejects alpha).
        mark(1024).save(icons / "AppIcon-512@2x.png")
        master("icon-dark-1024.png").save(icons / "AppIcon-Dark-1024.png")
        master("icon-tinted-1024.png").convert("LA").save(icons / "AppIcon-Tinted-1024.png")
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
            mark(Image.open(path).size[0]).save(path)
        for path in res.glob("mipmap-*/ic_launcher_round.png"):
            round_icon(Image.open(path).size[0]).save(path)
        for path in res.glob("mipmap-*/ic_launcher_foreground.png"):
            foreground(Image.open(path).size[0]).save(path)
        for path in res.glob("drawable*/splash.png"):
            splash(*Image.open(path).size).save(path)
        (res / "values/ic_launcher_background.xml").write_text('<?xml version="1.0" encoding="utf-8"?>\n<resources>\n    <color name="ic_launcher_background">#E9F447</color>\n</resources>\n')
        # Adaptive icon with a monochrome layer, so Android 13+ themed icons show the letters too.
        adaptive = '<?xml version="1.0" encoding="utf-8"?>\n<adaptive-icon xmlns:android="http://schemas.android.com/apk/res/android">\n    <background android:drawable="@color/ic_launcher_background"/>\n    <foreground android:drawable="@mipmap/ic_launcher_foreground"/>\n    <monochrome android:drawable="@mipmap/ic_launcher_foreground"/>\n</adaptive-icon>\n'
        for name in ("ic_launcher.xml", "ic_launcher_round.xml"):
            (res / "mipmap-anydpi-v26" / name).write_text(adaptive)
    print("icons and splash written")


if __name__ == "__main__":
    main()
