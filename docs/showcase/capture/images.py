"""Shrinks the captures given as arguments, then rebuilds the contact sheet from all of them.

256 colours are enough for these screens, at a third of the size.
"""

import sys
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

SHOWCASE = Path(__file__).resolve().parent.parent
COLUMNS, WIDTH, HEIGHT, GAP, CAPTION = 6, 400, 250, 20, 26
BACKGROUND, TEXT = "#0b0f14", "#9aa7b4"


def save(image: Image.Image, path: Path) -> None:
    image.convert("RGB").quantize(256, dither=Image.Dither.NONE).save(
        path, optimize=True
    )


for name in sys.argv[1:]:
    with Image.open(name) as capture:
        capture.load()
    save(capture, Path(name))

screens = sorted((SHOWCASE / "screens").glob("*.png"))
rows = -(-len(screens) // COLUMNS)
sheet = Image.new(
    "RGB",
    (GAP + COLUMNS * (WIDTH + GAP), GAP + rows * (HEIGHT + CAPTION + GAP)),
    BACKGROUND,
)
draw = ImageDraw.Draw(sheet)
font = ImageFont.load_default(13)
for i, path in enumerate(screens):
    x = GAP + i % COLUMNS * (WIDTH + GAP)
    y = GAP + i // COLUMNS * (HEIGHT + CAPTION + GAP)
    with Image.open(path) as image:
        thumb = image.convert("RGB")
    if thumb.width > thumb.height or thumb.width > 1000:  # desktop: the top of the page
        thumb = thumb.crop((0, 0, thumb.width, thumb.width * HEIGHT // WIDTH))
        thumb = thumb.resize((WIDTH, HEIGHT), Image.Resampling.LANCZOS)
    else:  # phone: the whole screen
        thumb.thumbnail((WIDTH, HEIGHT), Image.Resampling.LANCZOS)
    sheet.paste(thumb, (x + (WIDTH - thumb.width) // 2, y))
    draw.text((x, y + HEIGHT + 7), path.stem, fill=TEXT, font=font)
save(sheet, SHOWCASE / "screens-overview.png")
