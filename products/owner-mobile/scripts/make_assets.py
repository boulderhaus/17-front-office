"""App icon and splash for Call Otto, drawn from the brand mark (the yellow "CO" tile at callotto.co/assets/icon-512.png).

Run after `npx cap add ios` / `npx cap add android`: every template icon and splash PNG is redrawn at its own size.
Brand: yellow #e9f447, ink #0b2545, paper #faf8f1 (web/src/index.css).
"""
from pathlib import Path
from PIL import Image, ImageDraw, ImageFont

ROOT = Path(__file__).resolve().parent.parent
YELLOW, INK, PAPER = (0xE9, 0xF4, 0x47), (0x0B, 0x25, 0x45), (0xFA, 0xF8, 0xF1)
FONTS = ["/System/Library/Fonts/Supplemental/Arial Bold.ttf", "/System/Library/Fonts/Helvetica.ttc", "/Library/Fonts/Arial Bold.ttf"]


def font(size: int) -> ImageFont.FreeTypeFont:
    for path in FONTS:
        try:
            return ImageFont.truetype(path, size, index=1 if path.endswith(".ttc") else 0)
        except OSError:
            continue
    raise SystemExit("No bold sans font found")


def mark(size: int, background, letters_scale: float = 0.44) -> Image.Image:
    """The CO mark centred on a square of `background` (no rounding: iOS and Android mask the corners)."""
    scale = 4  # draw big, shrink: crisp edges at every size
    big = size * scale
    image = Image.new("RGB", (big, big), background)
    draw = ImageDraw.Draw(image)
    face = font(int(big * letters_scale))
    box = draw.textbbox((0, 0), "CO", font=face)
    width, height = box[2] - box[0], box[3] - box[1]
    draw.text(((big - width) / 2 - box[0], (big - height) / 2 - box[1]), "CO", font=face, fill=INK)
    return image.resize((size, size), Image.LANCZOS)


def foreground(size: int) -> Image.Image:
    """Android adaptive icon foreground: letters only, inside the 66% safe zone, on transparent."""
    scale = 4
    big = size * scale
    image = Image.new("RGBA", (big, big), (0, 0, 0, 0))
    draw = ImageDraw.Draw(image)
    face = font(int(big * 0.30))
    box = draw.textbbox((0, 0), "CO", font=face)
    width, height = box[2] - box[0], box[3] - box[1]
    draw.text(((big - width) / 2 - box[0], (big - height) / 2 - box[1]), "CO", font=face, fill=INK + (255,))
    return image.resize((size, size), Image.LANCZOS)


def round_icon(size: int) -> Image.Image:
    square = mark(size, YELLOW).convert("RGBA")
    mask = Image.new("L", (size * 4, size * 4), 0)
    ImageDraw.Draw(mask).ellipse((0, 0, size * 4 - 1, size * 4 - 1), fill=255)
    square.putalpha(mask.resize((size, size), Image.LANCZOS))
    return square


def splash(width: int, height: int) -> Image.Image:
    """Paper background with the yellow CO tile in the middle, a third of the short side."""
    image = Image.new("RGB", (width, height), PAPER)
    tile_size = max(48, min(width, height) // 4)
    tile = mark(tile_size, YELLOW).convert("RGBA")
    radius = tile_size * 4 // 5
    mask = Image.new("L", (tile_size * 4, tile_size * 4), 0)
    ImageDraw.Draw(mask).rounded_rectangle((0, 0, tile_size * 4 - 1, tile_size * 4 - 1), radius=radius, fill=255)
    tile.putalpha(mask.resize((tile_size, tile_size), Image.LANCZOS))
    image.paste(tile, ((width - tile_size) // 2, (height - tile_size) // 2), tile)
    return image


def main() -> None:
    master = mark(1024, YELLOW)
    (ROOT / "assets").mkdir(exist_ok=True)
    master.save(ROOT / "assets" / "icon-1024.png")
    splash(2732, 2732).save(ROOT / "assets" / "splash-2732.png")

    ios = ROOT / "ios/App/App/Assets.xcassets"
    if ios.exists():
        master.save(ios / "AppIcon.appiconset/AppIcon-512@2x.png")  # App Store rejects alpha in the icon: RGB only
        for path in (ios / "Splash.imageset").glob("*.png"):
            splash(*Image.open(path).size).save(path)

    res = ROOT / "android/app/src/main/res"
    if res.exists():
        for path in res.glob("mipmap-*/ic_launcher.png"):
            mark(Image.open(path).size[0], YELLOW).save(path)
        for path in res.glob("mipmap-*/ic_launcher_round.png"):
            round_icon(Image.open(path).size[0]).save(path)
        for path in res.glob("mipmap-*/ic_launcher_foreground.png"):
            foreground(Image.open(path).size[0]).save(path)
        for path in res.glob("drawable*/splash.png"):
            splash(*Image.open(path).size).save(path)
        background = res / "values/ic_launcher_background.xml"
        background.write_text('<?xml version="1.0" encoding="utf-8"?>\n<resources>\n    <color name="ic_launcher_background">#E9F447</color>\n</resources>\n')
    print("icons and splash written")


if __name__ == "__main__":
    main()
