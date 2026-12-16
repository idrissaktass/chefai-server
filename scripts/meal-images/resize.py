"""Üretilen 1024px orijinalleri uygulama için 512px JPEG'e küçültür.

Kullanım (proje kökünden):  python scripts/meal-images/resize.py
Kaynak: scripts/meal-images/out/*.jpg  →  Hedef: public/meal-images/*.jpg (sunucu buradan sunar)
"""
import os
import sys

from PIL import Image

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
SRC = os.path.join(ROOT, "scripts", "meal-images", "out")
DST = os.path.join(ROOT, "public", "meal-images")
SIZE = 512
QUALITY = 78

os.makedirs(DST, exist_ok=True)
files = sorted(f for f in os.listdir(SRC) if f.endswith(".jpg"))
total = 0
for name in files:
    with Image.open(os.path.join(SRC, name)) as im:
        im = im.convert("RGB").resize((SIZE, SIZE), Image.LANCZOS)
        out = os.path.join(DST, name)
        im.save(out, "JPEG", quality=QUALITY, optimize=True, progressive=True)
        total += os.path.getsize(out)

print(f"{len(files)} görsel -> {DST} ({total / 1024 / 1024:.1f} MB, ortalama {total / max(len(files), 1) / 1024:.0f} KB)")
sys.exit(0)
