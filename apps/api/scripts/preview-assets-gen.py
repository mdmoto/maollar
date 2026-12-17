# 生成 preview-assets 里的变体图：python3 apps/api/scripts/preview-assets-gen.py（需要 Pillow 和 numpy）
"""为预览环境的 500 件示例商品生成变体图（在示意图上换颜色、换色调）。"""
import json, colorsys
import numpy as np
from PIL import Image, ImageEnhance
import os
HERE = os.path.dirname(os.path.abspath(__file__))
SRC = os.path.join(HERE, "dev-assets")
DST = os.path.join(HERE, "preview-assets")
HUES = [  # 色相区间（度）→ 四种语言的颜色名
    (0, 12, {"en": "Red", "zh": "红", "th": "แดง", "ar": "أحمر"}),
    (12, 32, {"en": "Terracotta", "zh": "陶土橙", "th": "ส้มอิฐ", "ar": "طيني"}),
    (32, 52, {"en": "Mustard", "zh": "芥末黄", "th": "เหลืองมัสตาร์ด", "ar": "خردلي"}),
    (52, 78, {"en": "Olive", "zh": "橄榄绿", "th": "เขียวมะกอก", "ar": "زيتوني"}),
    (78, 150, {"en": "Sage green", "zh": "鼠尾草绿", "th": "เขียวเสจ", "ar": "أخضر مريمي"}),
    (150, 192, {"en": "Teal", "zh": "青绿", "th": "เขียวหัวเป็ด", "ar": "أزرق مخضر"}),
    (192, 215, {"en": "Sky blue", "zh": "天蓝", "th": "ฟ้า", "ar": "أزرق سماوي"}),
    (215, 250, {"en": "Indigo", "zh": "靛蓝", "th": "คราม", "ar": "نيلي"}),
    (250, 290, {"en": "Purple", "zh": "紫", "th": "ม่วง", "ar": "بنفسجي"}),
    (290, 330, {"en": "Plum", "zh": "梅子紫", "th": "ม่วงพลัม", "ar": "برقوقي"}),
    (330, 361, {"en": "Rose", "zh": "玫瑰粉", "th": "ชมพูกุหลาบ", "ar": "وردي"}),
]
TONES = [
    ("classic", {"en": "Classic", "zh": "经典", "th": "คลาสสิก", "ar": "كلاسيكي"}, 1.0, 1.0, 0),
    ("light", {"en": "Light", "zh": "浅色", "th": "สีอ่อน", "ar": "فاتح"}, 1.12, 0.85, 0),
    ("deep", {"en": "Deep", "zh": "深色", "th": "สีเข้ม", "ar": "داكن"}, 0.78, 1.1, 0),
    ("warm", {"en": "Warm", "zh": "暖色", "th": "โทนอุ่น", "ar": "دافئ"}, 1.02, 1.2, -6),
]
COLOR_BASES = ["apron.jpg", "bottle-navy.jpg", "mug-celadon.jpg", "socks.jpg", "teapot.jpg", "towel.jpg"]
TONE_BASES = ["board.jpg", "steamer.jpg", "utensils.jpg", "bowls.jpg", "tote.jpg", "bottle-sand.jpg", "mug-white.jpg", "skillet.jpg"]

def hsv(im):
    return np.array(im.convert("HSV")).astype(np.int16)

def name_of(arr, min_v=50, rgb=None):
    """商品主体的主色：去掉和背景（四边的颜色）接近的像素，再取饱和像素里最多的色相。"""
    h, s, v = arr[..., 0], arr[..., 1], arr[..., 2]
    border = np.concatenate([rgb[0], rgb[-1], rgb[:, 0], rgb[:, -1]]).astype(np.int16)
    bg = np.median(border, axis=0)
    dist = np.abs(rgb.astype(np.int16) - bg).sum(axis=2)
    mask = (dist > 60) & (s > 22) & (v >= min_v)
    if mask.sum() < 200: return None
    hist = np.bincount((h[mask].astype(int) * 360 // 256), minlength=360)
    deg = int(np.argmax(np.convolve(np.r_[hist[-10:], hist, hist[:10]], np.ones(21), "valid")))
    for lo, hi, n in HUES:
        if lo <= deg < hi: return n
    return HUES[0][2]

out = []
for base in COLOR_BASES:
    im = Image.open(f"{SRC}/{base}").convert("RGB")
    a = hsv(im)
    seen = set()
    for k in range(14):
        b = a.copy()
        # 马克杯里的咖啡（暗色）不跟着变色
        min_v = 110 if base.startswith("mug") else 50
        sel = b[..., 2] >= min_v
        b[..., 0] = np.where(sel, (b[..., 0] + k * 256 // 14) % 256, b[..., 0])
        img = Image.fromarray(b.astype(np.uint8), "HSV").convert("RGB")
        n = name_of(b, min_v, np.array(img))
        if not n or n["en"] in seen: continue
        seen.add(n["en"])
        f = f"{base[:-4]}-{n['en'].lower().replace(' ', '-')}.jpg"
        img.save(f"{DST}/{f}", quality=86)
        out.append({"file": f, "base": base, "variant": n})
for base in TONE_BASES:
    im = Image.open(f"{SRC}/{base}").convert("RGB")
    for key, n, bright, sat, hshift in TONES:
        img = ImageEnhance.Color(ImageEnhance.Brightness(im).enhance(bright)).enhance(sat)
        if hshift:
            b = hsv(img); b[..., 0] = (b[..., 0] + hshift) % 256; img = Image.fromarray(b.astype(np.uint8), "HSV").convert("RGB")
        f = f"{base[:-4]}-{key}.jpg"
        img.save(f"{DST}/{f}", quality=86)
        out.append({"file": f, "base": base, "variant": n})
json.dump(out, open(f"{DST}/variants.json", "w"), ensure_ascii=False, indent=1)
print(len(out), sum(1 for o in out if o["base"] in COLOR_BASES))
