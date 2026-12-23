# 生成预览环境的示例商品目录：python3 apps/api/scripts/preview-catalog-gen.py（需要 cairocffi 和 Pillow）
"""
56 种商品造型 × 5 个款式 = 280 款示例商品，每款 3～4 个颜色规格。
图片是程序画的示意图（不是实物照片），输出到 preview-catalog/，目录数据写进 preview-catalog/catalog.json。
商品名、描述有英、中、泰、阿四种语言，由造型名 + 款式名拼成。所有数据都是演示用的，不对应真实商品。
"""
import json, math, os, random, io
import cairocffi as cairo
from PIL import Image

HERE = os.path.dirname(os.path.abspath(__file__))
DST = os.path.join(HERE, "preview-catalog")
OUT_W = 640
os.makedirs(DST, exist_ok=True)

def L(en, zh, th, ar): return {"en": en, "zh": zh, "th": th, "ar": ar}

# ---------- 颜色（四种语言的名字 + RGB） ----------
COLORS = {
    "red": (L("Red", "红", "แดง", "أحمر"), (0.78, 0.22, 0.2)),
    "terracotta": (L("Terracotta", "陶土橙", "ส้มอิฐ", "طيني"), (0.8, 0.45, 0.3)),
    "mustard": (L("Mustard", "芥末黄", "เหลืองมัสตาร์ด", "خردلي"), (0.86, 0.66, 0.2)),
    "olive": (L("Olive", "橄榄绿", "เขียวมะกอก", "زيتوني"), (0.5, 0.55, 0.28)),
    "sage": (L("Sage green", "鼠尾草绿", "เขียวเสจ", "أخضر مريمي"), (0.58, 0.68, 0.56)),
    "teal": (L("Teal", "青绿", "เขียวหัวเป็ด", "أزرق مخضر"), (0.16, 0.52, 0.52)),
    "sky": (L("Sky blue", "天蓝", "ฟ้า", "أزرق سماوي"), (0.45, 0.68, 0.86)),
    "navy": (L("Navy", "藏青", "กรมท่า", "كحلي"), (0.15, 0.22, 0.4)),
    "lilac": (L("Lilac", "丁香紫", "ม่วงอ่อน", "ليلكي"), (0.7, 0.6, 0.82)),
    "rose": (L("Rose", "玫瑰粉", "ชมพูกุหลาบ", "وردي"), (0.88, 0.58, 0.62)),
    "sand": (L("Sand", "沙色", "สีทราย", "رملي"), (0.86, 0.78, 0.64)),
    "charcoal": (L("Charcoal", "炭灰", "เทาถ่าน", "فحمي"), (0.25, 0.26, 0.28)),
    "white": (L("White", "白", "ขาว", "أبيض"), (0.95, 0.94, 0.92)),
    "black": (L("Black", "黑", "ดำ", "أسود"), (0.12, 0.12, 0.13)),
    "grey": (L("Grey", "灰", "เทา", "رمادي"), (0.62, 0.63, 0.64)),
    "natural": (L("Natural", "原木色", "สีธรรมชาติ", "طبيعي"), (0.82, 0.68, 0.48)),
    "walnut": (L("Walnut", "胡桃色", "สีวอลนัท", "جوزي"), (0.45, 0.3, 0.2)),
}

# ---------- 款式：造型（宽高比例）× 花纹 ----------
SHAPES = [
    ("classic", L("classic", "经典款", "ทรงคลาสสิก", "تصميم كلاسيكي"), 1.0, 1.0, 1.0),
    ("slim", L("slim", "修长款", "ทรงเพรียว", "تصميم نحيف"), 0.78, 1.12, 0.95),
    ("wide", L("wide", "宽款", "ทรงกว้าง", "تصميم عريض"), 1.22, 0.86, 1.1),
    ("mini", L("mini", "迷你款", "ไซส์มินิ", "تصميم صغير"), 0.8, 0.8, 0.7),
    ("large", L("large", "大号", "ไซส์ใหญ่", "تصميم كبير"), 1.15, 1.15, 1.45),
]
PATTERNS = [
    ("plain", L("plain", "纯色", "สีพื้น", "سادة")),
    ("striped", L("striped", "条纹", "ลายทาง", "بخطوط")),
    ("dotted", L("dotted", "波点", "ลายจุด", "بنقاط")),
    ("two-tone", L("two-tone", "双色", "ทูโทน", "بلونين")),
    ("speckled", L("speckled", "斑点釉", "ลายจุดประ", "مرقّط")),
    ("ribbed", L("ribbed", "竖纹", "ลายร่อง", "مضلّع")),
]

# ---------- 画图工具 ----------
def rgb(c, k=1.0): return tuple(max(0, min(1, x * k)) for x in c)
def mix(a, b, t): return tuple(a[i] * (1 - t) + b[i] * t for i in range(3))

def rrect(cx, x, y, w, h, r):
    r = min(r, w / 2, h / 2)
    cx.new_path(); cx.arc(x + w - r, y + r, r, -math.pi / 2, 0); cx.arc(x + w - r, y + h - r, r, 0, math.pi / 2)
    cx.arc(x + r, y + h - r, r, math.pi / 2, math.pi); cx.arc(x + r, y + r, r, math.pi, 1.5 * math.pi); cx.close_path()

def ell(cx, x, y, rx, ry):
    cx.save(); cx.translate(x, y); cx.scale(rx, ry); cx.new_path(); cx.arc(0, 0, 1, 0, 2 * math.pi); cx.restore()

def fill_body(cx, col, x0, x1, pattern, alt, seed):
    """用主色填当前路径，左右明暗，再按花纹叠加（剪裁在当前路径内）"""
    g = cairo.LinearGradient(x0, 0, x1, 0)
    g.add_color_stop_rgb(0, *rgb(col, 1.08)); g.add_color_stop_rgb(0.55, *rgb(col, 0.98)); g.add_color_stop_rgb(1, *rgb(col, 0.78))
    cx.set_source(g); cx.fill_preserve()
    cx.save(); cx.clip()
    ext = cx.clip_extents()
    X0, Y0, X1, Y1 = ext
    if pattern == "striped":
        cx.set_source_rgba(*alt, 0.85); step = 34
        y = Y0 + 14
        while y < Y1: cx.rectangle(X0, y, X1 - X0, 11); y += step
        cx.fill()
    elif pattern == "dotted":
        cx.set_source_rgba(*alt, 0.9); rnd = random.Random(seed)
        for yy in range(int(Y0) + 18, int(Y1), 34):
            off = 17 if (yy // 34) % 2 else 0
            for xx in range(int(X0) + 10 + off, int(X1), 34): ell(cx, xx, yy, 6, 6); cx.fill()
    elif pattern == "two-tone":
        cx.set_source_rgba(*alt, 0.95); cx.rectangle(X0, Y0 + (Y1 - Y0) * 0.55, X1 - X0, Y1 - Y0); cx.fill()
    elif pattern == "speckled":
        rnd = random.Random(seed)
        for _ in range(int((X1 - X0) * (Y1 - Y0) / 260)):
            cx.set_source_rgba(*rgb(alt, 0.8), 0.55); ell(cx, rnd.uniform(X0, X1), rnd.uniform(Y0, Y1), rnd.uniform(1.2, 3), rnd.uniform(1.2, 3)); cx.fill()
    elif pattern == "ribbed":
        cx.set_source_rgba(0, 0, 0, 0.09)
        x = X0 + 6
        while x < X1: cx.rectangle(x, Y0, 5, Y1 - Y0); x += 16
        cx.fill()
    # 高光
    g2 = cairo.LinearGradient(x0, 0, x1, 0)
    g2.add_color_stop_rgba(0.12, 1, 1, 1, 0); g2.add_color_stop_rgba(0.22, 1, 1, 1, 0.18); g2.add_color_stop_rgba(0.32, 1, 1, 1, 0)
    cx.set_source(g2); cx.paint()
    cx.restore()
    cx.new_path()

def flat(cx, col, k=1.0, a=1.0):
    cx.set_source_rgba(*rgb(col, k), a); cx.fill()

def stroke(cx, col, w, k=1.0, a=1.0):
    cx.set_source_rgba(*rgb(col, k), a); cx.set_line_width(w); cx.set_line_cap(cairo.LINE_CAP_ROUND); cx.set_line_join(cairo.LINE_JOIN_ROUND); cx.stroke()

def shadow(cx, x, y, rx, ry):
    g = cairo.RadialGradient(0, 0, 0, 0, 0, 1)
    g.add_color_stop_rgba(0, 0, 0, 0, 0.22); g.add_color_stop_rgba(1, 0, 0, 0, 0)
    cx.save(); cx.translate(x, y); cx.scale(rx, ry); cx.set_source(g); cx.arc(0, 0, 1, 0, 2 * math.pi); cx.fill(); cx.restore()

def background(cx, W, H, col, style):
    base = mix((0.96, 0.95, 0.93), col, 0.12)
    cx.set_source_rgb(*base); cx.paint()
    if style == 0:  # 下方台面
        cx.set_source_rgb(*rgb(base, 0.93)); cx.rectangle(0, H * 0.72, W, H); cx.fill()
    elif style == 1:  # 细横纹
        cx.set_source_rgba(0, 0, 0, 0.035)
        for y in range(0, H, 22): cx.rectangle(0, y, W, 2); cx.fill()
    else:  # 中间柔光
        g = cairo.RadialGradient(W / 2, H * 0.45, 10, W / 2, H * 0.45, max(W, H) * 0.7)
        g.add_color_stop_rgba(0, 1, 1, 1, 0.55); g.add_color_stop_rgba(1, 1, 1, 1, 0)
        cx.set_source(g); cx.paint()

# ---------- 造型 ----------
# 每个函数：d(cx, W, H, col, alt, pattern, sx, sy, seed)，在画布中间画一件商品
def mug(cx, W, H, c, a, p, sx, sy, s):
    w, h = 300 * sx, 330 * sy; x, y = W / 2 - w / 2 - 30, H * 0.62 - h
    shadow(cx, W / 2 - 10, H * 0.62 + 4, w * 0.7, 26)
    cx.new_path(); cx.arc(x + w, y + h * 0.45, h * 0.2, -math.pi / 2, math.pi / 2); stroke(cx, c, 34, 0.9)
    rrect(cx, x, y, w, h, 26); fill_body(cx, c, x, x + w, p, a, s)
    ell(cx, x + w / 2, y + 4, w / 2, 20); flat(cx, c, 0.7); ell(cx, x + w / 2, y + 8, w / 2 - 14, 13); flat(cx, (0.33, 0.2, 0.12))

def tumbler(cx, W, H, c, a, p, sx, sy, s):
    w, h = 230 * sx, 420 * sy; x, y = W / 2 - w / 2, H * 0.66 - h
    shadow(cx, W / 2, H * 0.66 + 4, w * 0.75, 24)
    cx.new_path(); cx.move_to(x, y); cx.line_to(x + w, y); cx.line_to(x + w * 0.88, y + h); cx.line_to(x + w * 0.12, y + h); cx.close_path()
    fill_body(cx, c, x, x + w, p, a, s)
    rrect(cx, x - 8, y - 34, w + 16, 40, 12); flat(cx, a, 0.9); rrect(cx, x + w * 0.62, y - 60, 16, 40, 6); flat(cx, a, 0.7)

def bottle(cx, W, H, c, a, p, sx, sy, s):
    w, h = 200 * sx, 500 * sy; x, y = W / 2 - w / 2, H * 0.7 - h
    shadow(cx, W / 2, H * 0.7 + 4, w * 0.8, 24)
    rrect(cx, x, y + 70, w, h - 70, 40); fill_body(cx, c, x, x + w, p, a, s)
    rrect(cx, x + w * 0.2, y + 20, w * 0.6, 70, 16); flat(cx, c, 0.85)
    rrect(cx, x + w * 0.16, y - 30, w * 0.68, 70, 18); flat(cx, a, 0.85)

def bowl(cx, W, H, c, a, p, sx, sy, s):
    w, h = 460 * sx, 200 * sy; x, y = W / 2 - w / 2, H * 0.6 - h
    shadow(cx, W / 2, H * 0.6 + 8, w * 0.55, 26)
    cx.new_path(); cx.move_to(x, y); cx.curve_to(x, y + h * 1.25, x + w, y + h * 1.25, x + w, y); cx.close_path()
    fill_body(cx, c, x, x + w, p, a, s)
    rrect(cx, x + w * 0.36, y + h * 0.92, w * 0.28, 28, 8); flat(cx, c, 0.75)
    ell(cx, W / 2, y, w / 2, 34); flat(cx, mix(c, (1, 1, 1), 0.55)); ell(cx, W / 2, y + 4, w / 2 - 18, 24); flat(cx, mix(c, (1, 1, 1), 0.75))

def plate(cx, W, H, c, a, p, sx, sy, s):
    r = 250 * sx
    shadow(cx, W / 2, H * 0.52 + r * 0.42, r * 0.95, 30)
    ell(cx, W / 2, H * 0.5, r, r * 0.62); fill_body(cx, c, W / 2 - r, W / 2 + r, p, a, s)
    ell(cx, W / 2, H * 0.5, r * 0.66, r * 0.4); flat(cx, mix(c, (1, 1, 1), 0.35))

def teapot(cx, W, H, c, a, p, sx, sy, s):
    r = 190 * sx; cy = H * 0.55
    shadow(cx, W / 2, cy + r * 0.85 * sy, r * 1.1, 26)
    cx.new_path(); cx.move_to(W / 2 + r * 0.8, cy); cx.curve_to(W / 2 + r * 1.3, cy - 10, W / 2 + r * 1.4, cy - r * 0.6, W / 2 + r * 1.6, cy - r * 0.75); stroke(cx, c, 34, 0.9)
    cx.new_path(); cx.arc(W / 2 - r * 1.0, cy, r * 0.42, math.pi / 2, 1.5 * math.pi); stroke(cx, c, 26, 0.8)
    ell(cx, W / 2, cy, r, r * 0.85 * sy); fill_body(cx, c, W / 2 - r, W / 2 + r, p, a, s)
    ell(cx, W / 2, cy - r * 0.8 * sy, r * 0.5, 22); flat(cx, a, 0.9); ell(cx, W / 2, cy - r * 0.92 * sy, 22, 18); flat(cx, a, 0.7)

def kettle(cx, W, H, c, a, p, sx, sy, s):
    w, h = 360 * sx, 340 * sy; x, y = W / 2 - w / 2, H * 0.68 - h
    shadow(cx, W / 2, H * 0.68 + 6, w * 0.65, 26)
    cx.new_path(); cx.move_to(x + 30, y + h * 0.4); cx.line_to(x - 70, y + 10); stroke(cx, c, 30, 0.85)
    cx.new_path(); cx.move_to(x + w * 0.2, y + 10); cx.curve_to(x + w * 0.2, y - 120, x + w * 0.8, y - 120, x + w * 0.8, y + 10); stroke(cx, a, 22, 0.8)
    cx.new_path(); cx.move_to(x + w * 0.15, y); cx.line_to(x + w * 0.85, y); cx.line_to(x + w, y + h); cx.line_to(x, y + h); cx.close_path()
    fill_body(cx, c, x, x + w, p, a, s)
    ell(cx, W / 2, y, w * 0.35, 18); flat(cx, a, 0.85)

def board(cx, W, H, c, a, p, sx, sy, s):
    w, h = 520 * sx, 300 * sy; x, y = W / 2 - w / 2, H / 2 - h / 2
    shadow(cx, W / 2 + 10, y + h + 10, w * 0.55, 22)
    rrect(cx, x, y, w, h, 34); fill_body(cx, c, x, x + w, p if p != "dotted" else "ribbed", a, s)
    rrect(cx, x + w - 60, y + h / 2 - 50, 26, 100, 13); flat(cx, (0.96, 0.95, 0.93))
    cx.set_source_rgba(0, 0, 0, 0.08)
    for i in range(6): cx.rectangle(x + 30, y + 40 + i * (h - 80) / 5, w - 120, 3); cx.fill()

def utensil(cx, W, H, c, a, p, sx, sy, s):
    for i, dx in enumerate((-110, 0, 110)):
        x = W / 2 + dx * sx; top = H * 0.15; bottom = H * 0.82
        shadow(cx, x, bottom + 6, 40, 12)
        rrect(cx, x - 16, top + 170 * sy, 32, bottom - top - 170 * sy, 14); fill_body(cx, c, x - 16, x + 16, "plain", a, s)
        if i == 0: ell(cx, x, top + 90 * sy, 60, 95 * sy)
        elif i == 1: rrect(cx, x - 60, top, 120, 190 * sy, 22)
        else:
            cx.new_path(); cx.move_to(x - 55, top + 190 * sy); cx.line_to(x - 55, top + 20); cx.line_to(x + 55, top + 20); cx.line_to(x + 55, top + 190 * sy); cx.close_path()
        fill_body(cx, a if p == "two-tone" else c, x - 60, x + 60, p if p in ("speckled", "plain") else "plain", a, s + i)

def jar(cx, W, H, c, a, p, sx, sy, s):
    w, h = 300 * sx, 380 * sy; x, y = W / 2 - w / 2, H * 0.7 - h
    shadow(cx, W / 2, H * 0.7 + 4, w * 0.7, 24)
    rrect(cx, x, y + 40, w, h - 40, 50); cx.set_source_rgba(*mix(c, (1, 1, 1), 0.6), 0.9); cx.fill()
    rrect(cx, x + 16, y + h * 0.45, w - 32, h * 0.5, 30); fill_body(cx, c, x, x + w, p, a, s)
    rrect(cx, x - 6, y, w + 12, 62, 18); flat(cx, a, 0.8)

def pan(cx, W, H, c, a, p, sx, sy, s):
    r = 230 * sx; cy = H * 0.52
    shadow(cx, W / 2 - 60, cy + r * 0.5, r * 1.1, 24)
    rrect(cx, W / 2 + r * 0.6, cy - 18, 300, 36, 16); flat(cx, a, 0.75)
    ell(cx, W / 2 - 60, cy, r, r * 0.55); fill_body(cx, c, W / 2 - 60 - r, W / 2 - 60 + r, "plain", a, s)
    ell(cx, W / 2 - 60, cy - 6, r - 22, r * 0.55 - 18); fill_body(cx, rgb(c, 0.55), W / 2 - 60 - r, W / 2 - 60 + r, p if p != "two-tone" else "plain", rgb(a, 0.6), s)

def lunchbox(cx, W, H, c, a, p, sx, sy, s):
    w, h = 460 * sx, 260 * sy; x, y = W / 2 - w / 2, H * 0.62 - h
    shadow(cx, W / 2, H * 0.62 + 6, w * 0.6, 22)
    rrect(cx, x, y + 50, w, h - 50, 30); fill_body(cx, c, x, x + w, p, a, s)
    rrect(cx, x - 8, y, w + 16, 70, 24); flat(cx, a, 0.9)
    rrect(cx, x + w / 2 - 60, y + 30, 120, 30, 10); flat(cx, a, 0.7)

def dripper(cx, W, H, c, a, p, sx, sy, s):
    w = 340 * sx; y = H * 0.25
    shadow(cx, W / 2, H * 0.74, 200, 22)
    rrect(cx, W / 2 - 150, H * 0.5, 300, H * 0.24, 30); cx.set_source_rgba(*mix(a, (1, 1, 1), 0.5), 0.85); cx.fill()
    cx.new_path(); cx.move_to(W / 2 - w / 2, y); cx.line_to(W / 2 + w / 2, y); cx.line_to(W / 2 + 50, y + 260 * sy); cx.line_to(W / 2 - 50, y + 260 * sy); cx.close_path()
    fill_body(cx, c, W / 2 - w / 2, W / 2 + w / 2, p, a, s)
    rrect(cx, W / 2 - 120, y + 250 * sy, 240, 24, 10); flat(cx, c, 0.8)

def vase(cx, W, H, c, a, p, sx, sy, s):
    w, h = 300 * sx, 560 * sy; x, y = W / 2, H * 0.76 - h
    shadow(cx, W / 2, H * 0.76 + 4, w * 0.6, 22)
    cx.new_path(); cx.move_to(x - w * 0.18, y); cx.line_to(x + w * 0.18, y)
    cx.curve_to(x + w * 0.16, y + h * 0.25, x + w * 0.55, y + h * 0.4, x + w * 0.5, y + h * 0.7)
    cx.curve_to(x + w * 0.46, y + h * 0.9, x + w * 0.3, y + h, x + w * 0.25, y + h); cx.line_to(x - w * 0.25, y + h)
    cx.curve_to(x - w * 0.3, y + h, x - w * 0.46, y + h * 0.9, x - w * 0.5, y + h * 0.7)
    cx.curve_to(x - w * 0.55, y + h * 0.4, x - w * 0.16, y + h * 0.25, x - w * 0.18, y); cx.close_path()
    fill_body(cx, c, x - w / 2, x + w / 2, p, a, s)
    ell(cx, x, y, w * 0.18, 12); flat(cx, c, 0.6)

def candle(cx, W, H, c, a, p, sx, sy, s):
    w, h = 260 * sx, 300 * sy; x, y = W / 2 - w / 2, H * 0.68 - h
    shadow(cx, W / 2, H * 0.68 + 4, w * 0.7, 22)
    rrect(cx, x, y, w, h, 18); fill_body(cx, c, x, x + w, p, a, s)
    ell(cx, W / 2, y + 2, w / 2 - 4, 18); flat(cx, mix(c, (1, 1, 1), 0.6))
    cx.new_path(); cx.move_to(W / 2, y); cx.line_to(W / 2, y - 30); stroke(cx, (0.2, 0.2, 0.2), 4)
    g = cairo.RadialGradient(W / 2, y - 60, 2, W / 2, y - 60, 60); g.add_color_stop_rgba(0, 1, 0.85, 0.4, 0.9); g.add_color_stop_rgba(1, 1, 0.8, 0.4, 0)
    cx.set_source(g); cx.arc(W / 2, y - 60, 60, 0, 2 * math.pi); cx.fill()
    ell(cx, W / 2, y - 55, 12, 26); flat(cx, (1, 0.75, 0.3))

def frame(cx, W, H, c, a, p, sx, sy, s):
    w, h = 380 * sx, 480 * sy; x, y = W / 2 - w / 2, H / 2 - h / 2
    shadow(cx, W / 2 + 14, y + h + 8, w * 0.5, 18)
    rrect(cx, x, y, w, h, 6); fill_body(cx, c, x, x + w, "ribbed" if p == "ribbed" else "plain", a, s)
    cx.rectangle(x + 40, y + 40, w - 80, h - 80); flat(cx, (0.97, 0.96, 0.94))
    cx.rectangle(x + 70, y + 70, w - 140, h - 140); flat(cx, mix(a, (1, 1, 1), 0.4))
    cx.new_path(); cx.move_to(x + 70, y + h - 70); cx.line_to(x + w / 2 - 20, y + h * 0.45); cx.line_to(x + w - 70, y + h - 70); cx.close_path(); flat(cx, a, 0.8)
    ell(cx, x + w - 110, y + 120, 22, 22); flat(cx, (0.98, 0.85, 0.4))

def clock(cx, W, H, c, a, p, sx, sy, s):
    r = 240 * sx; cy = H / 2
    shadow(cx, W / 2 + 10, cy + r + 10, r * 0.7, 18)
    ell(cx, W / 2, cy, r, r); fill_body(cx, c, W / 2 - r, W / 2 + r, "plain", a, s)
    ell(cx, W / 2, cy, r - 26, r - 26); flat(cx, (0.97, 0.96, 0.94))
    for i in range(12):
        ang = i * math.pi / 6; cx.new_path(); cx.move_to(W / 2 + math.cos(ang) * (r - 50), cy + math.sin(ang) * (r - 50))
        cx.line_to(W / 2 + math.cos(ang) * (r - 70), cy + math.sin(ang) * (r - 70)); stroke(cx, (0.2, 0.2, 0.2), 6)
    cx.new_path(); cx.move_to(W / 2, cy); cx.line_to(W / 2 + 80, cy - 90); stroke(cx, (0.15, 0.15, 0.15), 10)
    cx.new_path(); cx.move_to(W / 2, cy); cx.line_to(W / 2 - 20, cy + 140); stroke(cx, a, 6)

def lamp(cx, W, H, c, a, p, sx, sy, s):
    cy = H * 0.84
    shadow(cx, W / 2, cy, 150, 20)
    ell(cx, W / 2, cy - 10, 120, 26); flat(cx, a, 0.75)
    rrect(cx, W / 2 - 10, H * 0.42, 20, cy - H * 0.42, 8); flat(cx, a, 0.7)
    w1, w2, h = 220 * sx, 380 * sx, 280 * sy; y = H * 0.18
    cx.new_path(); cx.move_to(W / 2 - w1 / 2, y); cx.line_to(W / 2 + w1 / 2, y); cx.line_to(W / 2 + w2 / 2, y + h); cx.line_to(W / 2 - w2 / 2, y + h); cx.close_path()
    fill_body(cx, c, W / 2 - w2 / 2, W / 2 + w2 / 2, p, a, s)

def cushion(cx, W, H, c, a, p, sx, sy, s):
    w, h = 480 * sx, 440 * sy; x, y = W / 2 - w / 2, H / 2 - h / 2
    shadow(cx, W / 2, y + h + 6, w * 0.55, 22)
    cx.new_path(); cx.move_to(x, y); cx.curve_to(x + w / 2, y + 30, x + w / 2, y + 30, x + w, y)
    cx.curve_to(x + w - 30, y + h / 2, x + w - 30, y + h / 2, x + w, y + h)
    cx.curve_to(x + w / 2, y + h - 30, x + w / 2, y + h - 30, x, y + h)
    cx.curve_to(x + 30, y + h / 2, x + 30, y + h / 2, x, y); cx.close_path()
    fill_body(cx, c, x, x + w, p, a, s)

def planter(cx, W, H, c, a, p, sx, sy, s):
    w, h = 340 * sx, 300 * sy; x, y = W / 2 - w / 2, H * 0.74 - h
    shadow(cx, W / 2, H * 0.74 + 6, w * 0.6, 22)
    rnd = random.Random(s)
    for i in range(7):
        ang = -math.pi / 2 + (i - 3) * 0.32; L_ = rnd.uniform(160, 260)
        cx.new_path(); cx.move_to(W / 2, y + 10); cx.curve_to(W / 2 + math.cos(ang) * L_ * 0.3, y - L_ * 0.5, W / 2 + math.cos(ang) * L_, y + math.sin(ang) * L_, W / 2 + math.cos(ang) * L_ * 1.05, y + math.sin(ang) * L_ * 0.9)
        stroke(cx, (0.28, 0.5, 0.3), 26, rnd.uniform(0.85, 1.15))
    cx.new_path(); cx.move_to(x, y); cx.line_to(x + w, y); cx.line_to(x + w * 0.82, y + h); cx.line_to(x + w * 0.18, y + h); cx.close_path()
    fill_body(cx, c, x, x + w, p, a, s)
    rrect(cx, x - 10, y - 10, w + 20, 40, 10); flat(cx, c, 0.88)

def basket(cx, W, H, c, a, p, sx, sy, s):
    w, h = 460 * sx, 300 * sy; x, y = W / 2 - w / 2, H * 0.72 - h
    shadow(cx, W / 2, H * 0.72 + 6, w * 0.6, 22)
    cx.new_path(); cx.move_to(x, y); cx.line_to(x + w, y); cx.line_to(x + w * 0.9, y + h); cx.line_to(x + w * 0.1, y + h); cx.close_path()
    fill_body(cx, c, x, x + w, "plain", a, s)
    cx.save(); cx.new_path(); cx.move_to(x, y); cx.line_to(x + w, y); cx.line_to(x + w * 0.9, y + h); cx.line_to(x + w * 0.1, y + h); cx.close_path(); cx.clip()
    for i in range(int(h / 26) + 1):
        for j in range(int(w / 40) + 1):
            rrect(cx, x + j * 40 + (20 if i % 2 else 0), y + i * 26, 34, 20, 8); flat(cx, c, 0.85 if (i + j) % 2 else 1.05)
    cx.restore()
    if p in ("two-tone", "striped"): cx.rectangle(x + 8, y + h * 0.35, w - 16, 26); flat(cx, a)
    rrect(cx, x - 8, y - 14, w + 16, 30, 12); flat(cx, c, 0.75)

def mirror(cx, W, H, c, a, p, sx, sy, s):
    rx, ry = 210 * sx, 290 * sy; cy = H / 2
    shadow(cx, W / 2 + 10, cy + ry + 8, rx * 0.7, 16)
    ell(cx, W / 2, cy, rx, ry); fill_body(cx, c, W / 2 - rx, W / 2 + rx, "ribbed" if p == "ribbed" else "plain", a, s)
    ell(cx, W / 2, cy, rx - 28, ry - 28)
    g = cairo.LinearGradient(W / 2 - rx, cy - ry, W / 2 + rx, cy + ry); g.add_color_stop_rgb(0, 0.85, 0.9, 0.95); g.add_color_stop_rgb(1, 0.62, 0.7, 0.78)
    cx.set_source(g); cx.fill()
    cx.new_path(); cx.move_to(W / 2 - rx * 0.4, cy - ry * 0.3); cx.line_to(W / 2 - rx * 0.1, cy - ry * 0.6); stroke(cx, (1, 1, 1), 10, a=0.6)

def towel(cx, W, H, c, a, p, sx, sy, s):
    w = 470 * sx
    for i in range(3):
        hh = 70 * sy; y = H * 0.66 - (i + 1) * hh; x = W / 2 - w / 2 + (i - 1) * 6
        if i == 0: shadow(cx, W / 2, H * 0.66 + 6, w * 0.6, 20)
        rrect(cx, x, y, w, hh, 26); fill_body(cx, c if i != 1 or p != "two-tone" else a, x, x + w, p if p != "two-tone" else "plain", a, s + i)
        cx.rectangle(x + w * 0.72, y + 6, 22, hh - 12); flat(cx, a, 0.9, 0.8)

def throw(cx, W, H, c, a, p, sx, sy, s):
    w, h = 300 * sx, 300 * sy; cy = H * 0.5
    shadow(cx, W / 2, cy + h * 0.55, w * 0.9, 22)
    rrect(cx, W / 2 - w * 0.75, cy - h / 2, w * 1.5, h, h / 2); fill_body(cx, c, W / 2 - w * 0.75, W / 2 + w * 0.75, p, a, s)
    ell(cx, W / 2 + w * 0.75 - h * 0.05, cy, h * 0.16, h / 2); flat(cx, c, 0.7)
    for i in range(9):
        cx.new_path(); xx = W / 2 - w * 0.5 + i * w * 0.12; cx.move_to(xx, cy + h / 2 - 4); cx.line_to(xx - 4, cy + h / 2 + 40); stroke(cx, c, 6, 0.85)

def bathmat(cx, W, H, c, a, p, sx, sy, s):
    w, h = 560 * sx, 340 * sy; x, y = W / 2 - w / 2, H / 2 - h / 2
    shadow(cx, W / 2, y + h + 6, w * 0.55, 18)
    rrect(cx, x, y, w, h, 40); fill_body(cx, c, x, x + w, p if p != "plain" else "ribbed", a, s)
    rrect(cx, x + 24, y + 24, w - 48, h - 48, 26); stroke(cx, a, 6, a=0.6)

def slippers(cx, W, H, c, a, p, sx, sy, s):
    for i, dx in enumerate((-100, 100)):
        x = W / 2 + dx * sx; y = H * 0.5 + (i * 30)
        shadow(cx, x, y + 200 * sy, 100, 16)
        ell(cx, x, y, 95 * sx, 220 * sy); fill_body(cx, c, x - 95, x + 95, "plain", a, s)
        cx.save(); ell(cx, x, y - 70 * sy, 92 * sx, 120 * sy); fill_body(cx, a if p == "two-tone" else rgb(c, 0.9), x - 95, x + 95, p if p != "two-tone" else "plain", a, s + i); cx.restore()

def storagebox(cx, W, H, c, a, p, sx, sy, s):
    w, h = 470 * sx, 300 * sy; x, y = W / 2 - w / 2, H * 0.7 - h
    shadow(cx, W / 2, H * 0.7 + 6, w * 0.6, 22)
    rrect(cx, x, y + 40, w, h - 40, 14); fill_body(cx, c, x, x + w, p, a, s)
    rrect(cx, x - 12, y, w + 24, 64, 14); flat(cx, c, 0.86)
    rrect(cx, x + w / 2 - 70, y + 120, 140, 44, 20); flat(cx, (0.97, 0.96, 0.94)); rrect(cx, x + w / 2 - 50, y + 136, 100, 12, 6); flat(cx, a, 0.8)

def hangers(cx, W, H, c, a, p, sx, sy, s):
    for i in range(3):
        y = H * 0.32 + i * 90 * sy; w = 420 * sx
        cx.new_path(); cx.arc(W / 2, y - 60, 24, math.pi, 2.2 * math.pi); stroke(cx, (0.55, 0.55, 0.57), 7)
        cx.new_path(); cx.move_to(W / 2, y - 36); cx.line_to(W / 2 - w / 2, y + 70); cx.line_to(W / 2 + w / 2, y + 70); cx.close_path()
        stroke(cx, a if (p == "two-tone" and i == 1) else c, 22, 1.0 - i * 0.07)

def organizer(cx, W, H, c, a, p, sx, sy, s):
    w, h = 480 * sx, 250 * sy; x, y = W / 2 - w / 2, H * 0.66 - h
    shadow(cx, W / 2, H * 0.66 + 6, w * 0.6, 22)
    for i, (dx, hh) in enumerate(((0, 1.0), (0.36, 0.7), (0.68, 0.85))):
        xx = x + dx * w; ww = w * 0.32
        if i == 0: rrect(cx, xx + 30, y - 120, 18, 160, 8); flat(cx, a, 0.9); rrect(cx, xx + 70, y - 90, 16, 130, 8); flat(cx, (0.9, 0.3, 0.25))
        rrect(cx, xx, y + h * (1 - hh), ww, h * hh, 14); fill_body(cx, c, xx, xx + ww, p, a, s + i)

def notebook(cx, W, H, c, a, p, sx, sy, s):
    w, h = 380 * sx, 500 * sy; x, y = W / 2 - w / 2, H / 2 - h / 2
    shadow(cx, W / 2 + 14, y + h + 6, w * 0.6, 18)
    rrect(cx, x + 10, y + 10, w, h, 14); flat(cx, (0.95, 0.94, 0.9))
    rrect(cx, x, y, w, h, 14); fill_body(cx, c, x, x + w, p, a, s)
    cx.rectangle(x + w - 50, y, 16, h); flat(cx, a, 0.85)
    rrect(cx, x + 50, y + 70, w - 130, 70, 8); flat(cx, (0.97, 0.96, 0.94))

def pens(cx, W, H, c, a, p, sx, sy, s):
    cols = [c, a, rgb(c, 0.7), mix(c, a, 0.5)]
    for i in range(4):
        cx.save(); cx.translate(W / 2 + (i - 1.5) * 70 * sx, H / 2); cx.rotate(-0.35 + i * 0.05)
        shadow(cx, 30, 290 * sy, 40, 10)
        rrect(cx, -20, -260 * sy, 40, 500 * sy, 18); fill_body(cx, cols[i], -20, 20, "plain", a, s + i)
        cx.new_path(); cx.move_to(-20, 240 * sy); cx.line_to(20, 240 * sy); cx.line_to(0, 300 * sy); cx.close_path(); flat(cx, (0.85, 0.8, 0.7))
        rrect(cx, 10, -240 * sy, 10, 160 * sy, 4); flat(cx, (0.75, 0.75, 0.78))
        cx.restore()

def pencilcase(cx, W, H, c, a, p, sx, sy, s):
    w, h = 520 * sx, 220 * sy; x, y = W / 2 - w / 2, H / 2 - h / 2
    shadow(cx, W / 2, y + h + 6, w * 0.55, 18)
    rrect(cx, x, y, w, h, h / 2.6); fill_body(cx, c, x, x + w, p, a, s)
    cx.new_path(); cx.move_to(x + 30, y + 30); cx.line_to(x + w - 30, y + 30); stroke(cx, (0.3, 0.3, 0.32), 8)
    rrect(cx, x + w - 70, y + 20, 30, 60, 8); flat(cx, a, 0.85)

def deskmat(cx, W, H, c, a, p, sx, sy, s):
    w, h = 600 * sx, 300 * sy; x, y = W / 2 - w / 2, H / 2 - h / 2
    shadow(cx, W / 2, y + h + 8, w * 0.55, 16)
    rrect(cx, x, y, w, h, 18); fill_body(cx, c, x, x + w, p, a, s)
    rrect(cx, x + w * 0.62, y + h * 0.25, 130, 90, 14); flat(cx, (0.2, 0.2, 0.22)); rrect(cx, x + w * 0.2, y + h * 0.3, 150, 20, 8); flat(cx, a, 0.8)

def tote(cx, W, H, c, a, p, sx, sy, s):
    w, h = 400 * sx, 420 * sy; x, y = W / 2 - w / 2, H * 0.8 - h
    shadow(cx, W / 2, H * 0.8 + 6, w * 0.6, 20)
    for dx in (0.25, 0.75):
        cx.new_path(); cx.arc(x + w * dx, y, 70 * sx, math.pi, 2 * math.pi); stroke(cx, a, 22, 0.9)
    cx.new_path(); cx.move_to(x, y); cx.line_to(x + w, y); cx.line_to(x + w * 1.04, y + h); cx.line_to(x - w * 0.04, y + h); cx.close_path()
    fill_body(cx, c, x, x + w, p, a, s)

def backpack(cx, W, H, c, a, p, sx, sy, s):
    w, h = 380 * sx, 520 * sy; x, y = W / 2 - w / 2, H * 0.84 - h
    shadow(cx, W / 2, H * 0.84 + 6, w * 0.6, 20)
    cx.new_path(); cx.arc(W / 2, y + 10, 46, math.pi, 2 * math.pi); stroke(cx, a, 18, 0.8)
    rrect(cx, x, y, w, h, 90); fill_body(cx, c, x, x + w, p, a, s)
    rrect(cx, x + w * 0.15, y + h * 0.55, w * 0.7, h * 0.36, 40); flat(cx, c, 0.88)
    cx.new_path(); cx.move_to(x + w * 0.2, y + h * 0.6); cx.line_to(x + w * 0.8, y + h * 0.6); stroke(cx, a, 8, 0.8)

def cap(cx, W, H, c, a, p, sx, sy, s):
    cy = H * 0.58; r = 210 * sx
    shadow(cx, W / 2 + 40, cy + 40, r * 1.2, 22)
    ell(cx, W / 2 + r * 0.9, cy + 10, r * 0.75, 50 * sy); flat(cx, a if p == "two-tone" else c, 0.85)
    cx.new_path(); cx.arc(W / 2, cy, r, math.pi, 2 * math.pi); cx.curve_to(W / 2 + r, cy + 30, W / 2 - r, cy + 30, W / 2 - r, cy); cx.close_path()
    fill_body(cx, c, W / 2 - r, W / 2 + r, p if p != "two-tone" else "plain", a, s)
    ell(cx, W / 2, cy - r + 4, 16, 10); flat(cx, c, 0.7)

def beanie(cx, W, H, c, a, p, sx, sy, s):
    r = 220 * sx; cy = H * 0.6
    shadow(cx, W / 2, cy + 110, r * 1.05, 20)
    ell(cx, W / 2, cy - r - 30 * sy, 60, 56); flat(cx, a, 0.95)
    cx.new_path(); cx.arc(W / 2, cy, r, math.pi, 2 * math.pi); cx.close_path(); fill_body(cx, c, W / 2 - r, W / 2 + r, p if p != "plain" else "ribbed", a, s)
    rrect(cx, W / 2 - r - 6, cy - 10, 2 * r + 12, 110, 30); fill_body(cx, rgb(c, 0.92), W / 2 - r, W / 2 + r, "ribbed", a, s)

def scarf(cx, W, H, c, a, p, sx, sy, s):
    w = 170 * sx
    shadow(cx, W / 2, H * 0.86, 230, 18)
    for dx, top, h in ((-90, 0.12, 0.7), (60, 0.2, 0.62)):
        x = W / 2 + dx - w / 2; y = H * top
        rrect(cx, x, y, w, H * h, 20); fill_body(cx, c, x, x + w, p if p != "dotted" else "striped", a, s)
        for i in range(8): cx.new_path(); cx.move_to(x + 12 + i * (w - 24) / 7, y + H * h - 4); cx.line_to(x + 12 + i * (w - 24) / 7, y + H * h + 36); stroke(cx, c, 6, 0.85)

def tshirt(cx, W, H, c, a, p, sx, sy, s):
    w, h = 420 * sx, 470 * sy; x, y = W / 2, H * 0.18
    shadow(cx, W / 2, y + h + 18, w * 0.55, 18)
    cx.new_path(); cx.move_to(x - 70, y); cx.curve_to(x - 30, y + 50, x + 30, y + 50, x + 70, y)
    cx.line_to(x + w * 0.5 + 90, y + 70); cx.line_to(x + w * 0.5 + 40, y + 190); cx.line_to(x + w * 0.5, y + 160); cx.line_to(x + w * 0.5, y + h)
    cx.line_to(x - w * 0.5, y + h); cx.line_to(x - w * 0.5, y + 160); cx.line_to(x - w * 0.5 - 40, y + 190); cx.line_to(x - w * 0.5 - 90, y + 70); cx.close_path()
    fill_body(cx, c, x - w / 2 - 90, x + w / 2 + 90, p, a, s)
    cx.new_path(); cx.move_to(x - 70, y); cx.curve_to(x - 30, y + 50, x + 30, y + 50, x + 70, y); stroke(cx, c, 10, 0.8)

def socks(cx, W, H, c, a, p, sx, sy, s):
    for i, dx in enumerate((-80, 90)):
        x = W / 2 + dx * sx; top = H * 0.14 + i * 40
        shadow(cx, x + 40, H * 0.8 + i * 10, 120, 14)
        cx.new_path(); cx.move_to(x - 60, top); cx.line_to(x + 60, top); cx.line_to(x + 60, top + 330 * sy); cx.curve_to(x + 60, top + 420 * sy, x + 180, top + 380 * sy, x + 180, top + 460 * sy)
        cx.curve_to(x + 180, top + 520 * sy, x - 60, top + 530 * sy, x - 60, top + 400 * sy); cx.close_path()
        fill_body(cx, c if i == 0 or p != "two-tone" else a, x - 60, x + 180, p if p != "two-tone" else "plain", a, s + i)
        cx.rectangle(x - 60, top, 120, 50); flat(cx, a, 0.9, 0.9)

def umbrella(cx, W, H, c, a, p, sx, sy, s):
    r = 300 * sx; cy = H * 0.42
    cx.new_path(); cx.move_to(W / 2, cy); cx.line_to(W / 2, H * 0.82); stroke(cx, (0.3, 0.3, 0.3), 10)
    cx.new_path(); cx.arc(W / 2 + 30, H * 0.82, 30, 0, math.pi); stroke(cx, (0.3, 0.3, 0.3), 10)
    cx.new_path(); cx.arc(W / 2, cy, r, math.pi, 2 * math.pi)
    cx.close_path(); fill_body(cx, c, W / 2 - r, W / 2 + r, p, a, s)
    for i in range(1, 6):
        cx.new_path(); cx.move_to(W / 2, cy - r); cx.line_to(W / 2 - r + i * r / 3, cy); stroke(cx, c, 3, 0.7)

def wallet(cx, W, H, c, a, p, sx, sy, s):
    w, h = 440 * sx, 300 * sy; x, y = W / 2 - w / 2, H / 2 - h / 2
    shadow(cx, W / 2, y + h + 6, w * 0.55, 18)
    rrect(cx, x, y, w, h, 24); fill_body(cx, c, x, x + w, p if p != "dotted" else "plain", a, s)
    rrect(cx, x + w * 0.55, y + h * 0.3, w * 0.5, h * 0.4, 20); flat(cx, c, 0.85); ell(cx, x + w * 0.9, y + h / 2, 14, 14); flat(cx, a, 0.9)
    cx.new_path(); rrect(cx, x + 14, y + 14, w - 28, h - 28, 16); cx.set_dash([10, 8]); stroke(cx, a, 3, a=0.7); cx.set_dash([])

def blocks(cx, W, H, c, a, p, sx, sy, s):
    cols = [c, a, rgb(c, 0.8), mix(c, (1, 1, 1), 0.4), rgb(a, 0.8), mix(c, a, 0.5)]
    sz = 130 * sx; base = H * 0.76
    shadow(cx, W / 2, base + 6, 280, 20)
    pos = [(-1.5, 0), (-0.5, 0), (0.5, 0), (1.5, 0), (-1, 1), (0, 1), (1, 1), (-0.5, 2), (0.5, 2)]
    for i, (gx, gy) in enumerate(pos[: 6 if sy < 1 else 9]):
        x = W / 2 + gx * sz - sz / 2; y = base - (gy + 1) * sz
        rrect(cx, x, y, sz - 6, sz - 6, 14); fill_body(cx, cols[i % len(cols)], x, x + sz, "plain", a, s + i)
        if p != "plain" and i % 2 == 0: ell(cx, x + sz / 2 - 3, y + sz / 2 - 3, sz * 0.2, sz * 0.2); flat(cx, (1, 1, 1), a=0.6)

def ball(cx, W, H, c, a, p, sx, sy, s):
    r = 230 * sx; cy = H * 0.48
    shadow(cx, W / 2, cy + r + 10, r * 0.8, 20)
    ell(cx, W / 2, cy, r, r); fill_body(cx, c, W / 2 - r, W / 2 + r, p, a, s)
    for k in (-1, 1):
        cx.new_path(); cx.arc(W / 2 + k * r * 1.3, cy, r * 0.95, 0, 2 * math.pi); cx.save(); ell(cx, W / 2, cy, r, r); cx.clip(); cx.new_path(); cx.arc(W / 2 + k * r * 1.3, cy, r * 0.95, 0, 2 * math.pi); stroke(cx, a, 10, 0.9); cx.restore()

def kite(cx, W, H, c, a, p, sx, sy, s):
    w, h = 380 * sx, 520 * sy; cx0, cy0 = W / 2, H * 0.45
    cx.new_path(); cx.move_to(cx0, cy0 + h * 0.55); cx.curve_to(cx0 - 80, cy0 + h * 0.75, cx0 + 80, cy0 + h * 0.85, cx0 - 20, H * 0.98); stroke(cx, (0.4, 0.4, 0.4), 4)
    cx.new_path(); cx.move_to(cx0, cy0 - h * 0.45); cx.line_to(cx0 + w / 2, cy0 - h * 0.1); cx.line_to(cx0, cy0 + h * 0.55); cx.line_to(cx0 - w / 2, cy0 - h * 0.1); cx.close_path()
    fill_body(cx, c, cx0 - w / 2, cx0 + w / 2, p if p != "plain" else "two-tone", a, s)
    cx.new_path(); cx.move_to(cx0, cy0 - h * 0.45); cx.line_to(cx0, cy0 + h * 0.55); cx.move_to(cx0 - w / 2, cy0 - h * 0.1); cx.line_to(cx0 + w / 2, cy0 - h * 0.1); stroke(cx, (0.3, 0.3, 0.3), 4)

def petbowl(cx, W, H, c, a, p, sx, sy, s):
    w, h = 440 * sx, 150 * sy; x, y = W / 2 - w / 2, H * 0.62 - h
    shadow(cx, W / 2, H * 0.62 + 6, w * 0.65, 22)
    cx.new_path(); cx.move_to(x + 30, y); cx.line_to(x + w - 30, y); cx.line_to(x + w, y + h); cx.line_to(x, y + h); cx.close_path(); fill_body(cx, c, x, x + w, p, a, s)
    ell(cx, W / 2, y, w / 2 - 30, 40); flat(cx, rgb(c, 0.75)); ell(cx, W / 2, y + 6, w / 2 - 60, 26); flat(cx, (0.55, 0.38, 0.22))
    for i in range(6): ell(cx, W / 2 - 80 + i * 32, y + 4 + (i % 2) * 6, 12, 8); flat(cx, (0.45, 0.3, 0.18))

def petbed(cx, W, H, c, a, p, sx, sy, s):
    rx, ry = 300 * sx, 150 * sy; cy = H * 0.58
    shadow(cx, W / 2, cy + ry * 0.9, rx * 1.05, 22)
    ell(cx, W / 2, cy, rx, ry); fill_body(cx, c, W / 2 - rx, W / 2 + rx, p, a, s)
    ell(cx, W / 2, cy + 10, rx * 0.72, ry * 0.6); fill_body(cx, a if p == "two-tone" else mix(c, (1, 1, 1), 0.45), W / 2 - rx, W / 2 + rx, "plain", a, s)

def leash(cx, W, H, c, a, p, sx, sy, s):
    cx.new_path(); cx.move_to(W / 2 - 160, H * 0.28); cx.curve_to(W / 2 + 260 * sx, H * 0.2, W / 2 - 260 * sx, H * 0.72, W / 2 + 160, H * 0.78); stroke(cx, c, 26)
    cx.new_path(); ell(cx, W / 2 - 170, H * 0.24, 70, 50); stroke(cx, c, 26, 0.92)
    rrect(cx, W / 2 + 140, H * 0.76, 60, 40, 10); flat(cx, (0.7, 0.7, 0.72))
    if p != "plain":
        cx.set_dash([18, 22]); cx.new_path(); cx.move_to(W / 2 - 160, H * 0.28); cx.curve_to(W / 2 + 260 * sx, H * 0.2, W / 2 - 260 * sx, H * 0.72, W / 2 + 160, H * 0.78); stroke(cx, a, 8); cx.set_dash([])

def wateringcan(cx, W, H, c, a, p, sx, sy, s):
    w, h = 330 * sx, 300 * sy; x, y = W / 2 - w / 2 - 40, H * 0.7 - h
    shadow(cx, W / 2, H * 0.7 + 6, w * 0.75, 22)
    cx.new_path(); cx.move_to(x + w - 20, y + h * 0.75); cx.line_to(x + w + 180, y - 20); stroke(cx, c, 26, 0.9)
    ell(cx, x + w + 190, y - 30, 34, 22); flat(cx, a, 0.85)
    cx.new_path(); cx.arc(x + w * 0.35, y + 10, w * 0.35, math.pi, 2 * math.pi); stroke(cx, c, 22, 0.85)
    rrect(cx, x, y, w, h, 40); fill_body(cx, c, x, x + w, p, a, s)

def gloves(cx, W, H, c, a, p, sx, sy, s):
    for i, dx in enumerate((-110, 110)):
        x = W / 2 + dx * sx; y = H * 0.55 + i * 20
        shadow(cx, x, y + 230 * sy, 110, 14)
        rrect(cx, x - 90, y - 40, 180, 260 * sy, 50); fill_body(cx, c, x - 90, x + 90, "plain", a, s)
        for j in range(4): rrect(cx, x - 85 + j * 44, y - 170 * sy, 38, 160 * sy, 19); fill_body(cx, c, x - 90, x + 90, "plain", a, s)
        rrect(cx, x + (70 if i else -110), y - 30, 40, 120, 20); fill_body(cx, c, x - 90, x + 90, "plain", a, s)
        cx.rectangle(x - 90, y + 160 * sy, 180, 60 * sy); flat(cx, a, 0.95)
        if p != "plain": cx.rectangle(x - 90, y + 60, 180, 70); fill_body(cx, a, x - 90, x + 90, "dotted", c, s)

def yogamat(cx, W, H, c, a, p, sx, sy, s):
    r = 120 * sy; cy = H * 0.5; L_ = 520 * sx
    shadow(cx, W / 2, cy + r + 8, L_ * 0.55, 18)
    rrect(cx, W / 2 - L_ / 2, cy - r, L_, 2 * r, 20); fill_body(cx, c, W / 2 - L_ / 2, W / 2 + L_ / 2, "plain", a, s)
    ell(cx, W / 2 + L_ / 2, cy, 50, r); flat(cx, rgb(c, 0.8))
    for k in range(4): cx.new_path(); cx.arc(W / 2 + L_ / 2, cy, r - 18 - k * 22, -math.pi / 2, math.pi / 2); stroke(cx, rgb(c, 0.65), 4)
    rrect(cx, W / 2 - L_ * 0.3, cy - r - 6, 40, 2 * r + 12, 6); flat(cx, a, 0.9); rrect(cx, W / 2 + L_ * 0.15, cy - r - 6, 40, 2 * r + 12, 6); flat(cx, a, 0.9)

def dumbbell(cx, W, H, c, a, p, sx, sy, s):
    for i, dy in enumerate((-90, 110)):
        y = H / 2 + dy; w = 460 * sx
        shadow(cx, W / 2, y + 90, w * 0.5, 14)
        rrect(cx, W / 2 - w / 2 + 60, y - 18, w - 120, 36, 14); flat(cx, (0.72, 0.72, 0.74))
        for side in (-1, 1):
            x = W / 2 + side * (w / 2 - 60)
            rrect(cx, x - 50, y - 80 * sy, 100, 160 * sy, 26); fill_body(cx, c if i == 0 or p != "two-tone" else a, x - 50, x + 50, "plain", a, s)

def jumprope(cx, W, H, c, a, p, sx, sy, s):
    cx.new_path(); cx.move_to(W / 2 - 180, H * 0.3); cx.curve_to(W / 2 - 300 * sx, H * 0.95, W / 2 + 300 * sx, H * 0.95, W / 2 + 180, H * 0.3); stroke(cx, a, 10)
    for side in (-1, 1):
        x = W / 2 + side * 180
        cx.save(); cx.translate(x, H * 0.22); cx.rotate(side * 0.25)
        rrect(cx, -30, -110 * sy, 60, 220 * sy, 28); fill_body(cx, c, -30, 30, p if p in ("ribbed", "striped") else "plain", a, s)
        cx.restore()

def bottle_sport(cx, W, H, c, a, p, sx, sy, s):
    w, h = 220 * sx, 470 * sy; x, y = W / 2 - w / 2, H * 0.74 - h
    shadow(cx, W / 2, H * 0.74 + 4, w * 0.8, 22)
    rrect(cx, x, y + 60, w, h - 60, 34); cx.set_source_rgba(*mix(c, (1, 1, 1), 0.35), 0.92); cx.fill()
    for i in range(1, 5): cx.new_path(); cx.move_to(x + w - 36, y + 60 + i * (h - 60) / 5); cx.line_to(x + w - 12, y + 60 + i * (h - 60) / 5); stroke(cx, (1, 1, 1), 4, a=0.8)
    rrect(cx, x + 10, y + h * 0.55, w - 20, h * 0.42, 26); fill_body(cx, c, x, x + w, p, a, s)
    rrect(cx, x + w * 0.1, y, w * 0.8, 80, 22); flat(cx, a, 0.85); rrect(cx, x + w * 0.4, y - 40, w * 0.2, 50, 10); flat(cx, a, 0.7)

def dispenser(cx, W, H, c, a, p, sx, sy, s):
    w, h = 220 * sx, 380 * sy; x, y = W / 2 - w / 2, H * 0.74 - h
    shadow(cx, W / 2, H * 0.74 + 4, w * 0.8, 22)
    rrect(cx, x, y, w, h, 40); fill_body(cx, c, x, x + w, p, a, s)
    rrect(cx, W / 2 - 22, y - 80, 44, 90, 10); flat(cx, a, 0.8); rrect(cx, W / 2 - 22, y - 90, 140, 26, 10); flat(cx, a, 0.8)

def toothcup(cx, W, H, c, a, p, sx, sy, s):
    w, h = 240 * sx, 300 * sy; x, y = W / 2 - w / 2, H * 0.72 - h
    shadow(cx, W / 2, H * 0.72 + 4, w * 0.8, 22)
    for i, (dx, col) in enumerate(((-40, a), (10, (0.95, 0.95, 0.95)), (55, rgb(a, 0.7)))):
        cx.save(); cx.translate(W / 2 + dx, y + 40); cx.rotate(-0.25 + i * 0.22)
        rrect(cx, -12, -230, 24, 260, 10); flat(cx, col); rrect(cx, -16, -250, 32, 60, 10); flat(cx, (1, 1, 1))
        cx.restore()
    cx.new_path(); cx.move_to(x, y); cx.line_to(x + w, y); cx.line_to(x + w * 0.9, y + h); cx.line_to(x + w * 0.1, y + h); cx.close_path()
    fill_body(cx, c, x, x + w, p, a, s)

ARCHETYPES = [
    # key, draw, category, name L, material L, feature L, cny, weight kg, dims cm (w, h, d), canvas (w, h), factory
    ("mug", mug, "home.kitchen.drinkware", L("Ceramic mug", "陶瓷马克杯", "แก้วมัคเซรามิก", "كوب سيراميك"), L("Glazed stoneware", "釉面炻器", "สโตนแวร์เคลือบ", "خزف حجري مزجج"), L("Dishwasher and microwave safe.", "可进洗碗机和微波炉。", "เข้าเครื่องล้างจานและไมโครเวฟได้", "آمن في غسالة الصحون والميكروويف."), 18, 0.45, (9, 10, 12), (800, 800), 1),
    ("tumbler", tumbler, "home.kitchen.drinkware", L("Travel tumbler with straw", "吸管随行杯", "แก้วเก็บอุณหภูมิพร้อมหลอด", "كوب سفر بقشة"), L("Double-wall stainless steel", "双层不锈钢", "สแตนเลสสองชั้น", "فولاذ مقاوم للصدأ مزدوج الجدار"), L("Keeps ice for about 20 hours.", "保冰约 20 小时。", "เก็บความเย็นได้ราว 20 ชั่วโมง", "يحفظ الثلج نحو 20 ساعة."), 36, 0.5, (9, 22, 9), (800, 960), 1),
    ("bottle", bottle, "home.kitchen.drinkware", L("Insulated water bottle", "保温水壶", "กระติกน้ำเก็บอุณหภูมิ", "قارورة ماء معزولة"), L("304 stainless steel", "304 不锈钢", "สแตนเลส 304", "فولاذ 304 مقاوم للصدأ"), L("Leak-proof lid, fits most cup holders.", "防漏盖，适配大多数杯架。", "ฝากันรั่ว ใส่ที่วางแก้วในรถได้", "غطاء محكم يناسب معظم حوامل الأكواب."), 30, 0.42, (7, 26, 7), (800, 1040), 1),
    ("bowl", bowl, "home.kitchen.tableware", L("Noodle bowl", "面碗", "ชามก๋วยเตี๋ยว", "وعاء نودلز"), L("Porcelain", "瓷", "พอร์ซเลน", "بورسلين"), L("Wide rim, stacks neatly.", "宽口沿，可叠放。", "ขอบกว้าง ซ้อนเก็บได้", "حافة عريضة ويُرصّ بسهولة."), 16, 0.6, (18, 8, 18), (800, 700), 1),
    ("plate", plate, "home.kitchen.tableware", L("Dinner plate", "餐盘", "จานอาหาร", "طبق عشاء"), L("Porcelain", "瓷", "พอร์ซเลน", "بورسلين"), L("Chip-resistant edge.", "边缘耐磕碰。", "ขอบทนการบิ่น", "حافة مقاومة للتشقق."), 14, 0.7, (27, 2, 27), (800, 700), 1),
    ("teapot", teapot, "home.kitchen.teaware", L("Teapot with infuser", "带滤网茶壶", "กาน้ำชาพร้อมที่กรอง", "إبريق شاي بمصفاة"), L("Stoneware", "炻器", "สโตนแวร์", "خزف حجري"), L("Removable stainless steel infuser.", "可拆卸不锈钢滤网。", "ที่กรองสแตนเลสถอดได้", "مصفاة فولاذية قابلة للإزالة."), 48, 0.9, (20, 14, 14), (800, 760), 1),
    ("kettle", kettle, "home.kitchen.teaware", L("Stovetop kettle", "燃气水壶", "กาต้มน้ำบนเตา", "غلاية للموقد"), L("Enamelled steel", "搪瓷钢", "เหล็กเคลือบอีนาเมล", "فولاذ مطلي بالمينا"), L("Works on gas and induction.", "燃气、电磁炉通用。", "ใช้กับเตาแก๊สและเตาแม่เหล็กไฟฟ้าได้", "يعمل على الغاز والحث."), 58, 1.1, (22, 20, 18), (800, 800), 1),
    ("board", board, "home.kitchen.prep", L("Cutting board", "砧板", "เขียง", "لوح تقطيع"), L("Bamboo", "竹", "ไม้ไผ่", "خيزران"), L("Juice groove and hanging hole.", "带汁槽和挂孔。", "มีร่องกันน้ำและรูแขวน", "بمجرى للعصارة وفتحة للتعليق."), 26, 0.9, (38, 2, 26), (800, 620), 1),
    ("utensil", utensil, "home.kitchen.prep", L("Cooking utensil set, 3 pieces", "厨具三件套", "ชุดอุปกรณ์ทำครัว 3 ชิ้น", "طقم أدوات طبخ، 3 قطع"), L("Silicone and beech", "硅胶和山毛榉", "ซิลิโคนและไม้บีช", "سيليكون وخشب الزان"), L("Heat-safe to 230 °C, safe for non-stick pans.", "耐热 230 °C，不伤不粘锅。", "ทนร้อน 230 °C ไม่ทำร้ายกระทะเคลือบ", "يتحمل 230 °م وآمن للمقالي غير اللاصقة."), 24, 0.35, (9, 30, 4), (800, 980), 1),
    ("jar", jar, "home.kitchen.storage", L("Storage jar with lid", "带盖储物罐", "โหลเก็บของมีฝา", "برطمان تخزين بغطاء"), L("Borosilicate glass", "高硼硅玻璃", "แก้วบอโรซิลิเกต", "زجاج بوروسيليكات"), L("Airtight lid keeps coffee and grains fresh.", "密封盖，咖啡、杂粮不受潮。", "ฝาสุญญากาศ เก็บกาแฟและธัญพืชได้สดนาน", "غطاء محكم يحفظ القهوة والحبوب."), 20, 0.7, (12, 17, 12), (800, 880), 1),
    ("pan", pan, "home.kitchen.cookware", L("Non-stick frying pan", "不粘煎锅", "กระทะเคลือบกันติด", "مقلاة غير لاصقة"), L("Aluminium with ceramic coating", "铝合金陶瓷涂层", "อะลูมิเนียมเคลือบเซรามิก", "ألومنيوم بطبقة سيراميك"), L("PFAS-free coating, induction base.", "不含 PFAS 涂层，电磁炉可用。", "สารเคลือบไม่มี PFAS ใช้เตาแม่เหล็กไฟฟ้าได้", "طلاء خالٍ من PFAS وقاعدة للحث."), 68, 1.2, (28, 5, 48), (800, 640), 1),
    ("lunchbox", lunchbox, "home.kitchen.storage", L("Lunch box", "便当盒", "กล่องข้าว", "صندوق غداء"), L("Food-grade PP", "食品级 PP", "พลาสติก PP เกรดอาหาร", "بولي بروبيلين غذائي"), L("Two compartments, microwave safe.", "双格，可微波加热。", "สองช่อง เข้าไมโครเวฟได้", "قسمان وآمن في الميكروويف."), 22, 0.4, (20, 7, 13), (800, 700), 1),
    ("dripper", dripper, "home.kitchen.teaware", L("Pour-over coffee set", "手冲咖啡套装", "ชุดดริปกาแฟ", "طقم قهوة بالتقطير"), L("Ceramic and glass", "陶瓷和玻璃", "เซรามิกและแก้ว", "سيراميك وزجاج"), L("Dripper and 600 ml glass server.", "滤杯加 600 毫升玻璃分享壶。", "ดริปเปอร์และเหยือกแก้ว 600 มล.", "مقطر وإبريق زجاجي 600 مل."), 56, 0.8, (12, 22, 12), (800, 900), 1),
    ("vase", vase, "home.decor.vases", L("Ceramic vase", "陶瓷花瓶", "แจกันเซรามิก", "مزهرية خزفية"), L("Matte ceramic", "哑光陶瓷", "เซรามิกด้าน", "سيراميك مطفأ"), L("Watertight glaze inside.", "内壁上釉，可盛水。", "เคลือบด้านในกันน้ำ", "مزجج من الداخل ولا يسرّب الماء."), 34, 0.8, (14, 26, 14), (800, 1060), 2),
    ("candle", candle, "home.decor.candles", L("Scented candle", "香薰蜡烛", "เทียนหอม", "شمعة معطرة"), L("Soy wax", "大豆蜡", "ไขถั่วเหลือง", "شمع الصويا"), L("About 40 hours of burn time, cotton wick.", "可燃约 40 小时，棉芯。", "จุดได้ราว 40 ชั่วโมง ไส้ฝ้าย", "نحو 40 ساعة احتراق وفتيل قطني."), 26, 0.45, (9, 10, 9), (800, 860), 2),
    ("frame", frame, "home.decor.frames", L("Photo frame", "相框", "กรอบรูป", "إطار صور"), L("Pine wood", "松木", "ไม้สน", "خشب الصنوبر"), L("Glass front, wall or table stand.", "玻璃面板，可挂可立。", "หน้ากระจก แขวนผนังหรือตั้งโต๊ะได้", "واجهة زجاجية ويُعلّق أو يُسند."), 18, 0.5, (21, 26, 2), (800, 920), 2),
    ("clock", clock, "home.decor.clocks", L("Wall clock", "挂钟", "นาฬิกาแขวนผนัง", "ساعة حائط"), L("Wood frame", "木框", "กรอบไม้", "إطار خشبي"), L("Silent quartz movement.", "静音机芯。", "เครื่องควอตซ์เงียบ", "حركة كوارتز صامتة."), 45, 0.8, (30, 30, 4), (800, 800), 2),
    ("lamp", lamp, "home.decor.lighting", L("Table lamp", "台灯", "โคมไฟตั้งโต๊ะ", "مصباح طاولة"), L("Linen shade, metal base", "亚麻灯罩，金属底座", "โป๊ะผ้าลินิน ฐานโลหะ", "غطاء كتان وقاعدة معدنية"), L("E27 socket, bulb not included.", "E27 灯口，不含灯泡。", "ขั้ว E27 ไม่รวมหลอดไฟ", "قاعدة E27 ودون مصباح."), 88, 1.6, (30, 45, 30), (800, 1080), 2),
    ("cushion", cushion, "home.textiles.cushions", L("Cushion cover", "抱枕套", "ปลอกหมอนอิง", "غطاء وسادة"), L("Cotton canvas", "棉帆布", "ผ้าแคนวาสฝ้าย", "قماش قطني"), L("Hidden zip, machine washable.", "隐形拉链，可机洗。", "ซิปซ่อน ซักเครื่องได้", "سحاب مخفي ويُغسل في الغسالة."), 15, 0.25, (45, 45, 1), (800, 800), 3),
    ("planter", planter, "home.decor.planters", L("Plant pot", "花盆", "กระถางต้นไม้", "أصيص نبات"), L("Terracotta", "陶土", "ดินเผา", "فخار"), L("Drainage hole and saucer. Plant not included.", "有排水孔和托盘，不含植物。", "มีรูระบายน้ำและจานรอง ไม่รวมต้นไม้", "بفتحة تصريف وصحن، دون النبات."), 22, 1.1, (18, 16, 18), (800, 940), 2),
    ("basket", basket, "home.storage.baskets", L("Woven storage basket", "编织收纳篮", "ตะกร้าสานเก็บของ", "سلة تخزين منسوجة"), L("Seagrass", "海草", "หญ้าทะเล", "عشب البحر"), L("Hand-woven, folds flat for storage.", "手工编织，可折叠收纳。", "สานมือ พับเก็บได้", "منسوجة يدويًا وتُطوى."), 38, 0.6, (35, 25, 25), (800, 760), 2),
    ("mirror", mirror, "home.decor.mirrors", L("Oval wall mirror", "椭圆挂镜", "กระจกแขวนทรงรี", "مرآة حائط بيضاوية"), L("Glass, wood frame", "玻璃，木框", "กระจก กรอบไม้", "زجاج بإطار خشبي"), L("Hangs portrait or landscape.", "可竖挂或横挂。", "แขวนแนวตั้งหรือแนวนอนได้", "يُعلّق طوليًا أو عرضيًا."), 76, 2.4, (40, 60, 3), (800, 1000), 2),
    ("towel", towel, "home.textiles.towels", L("Bath towel set", "浴巾套装", "ชุดผ้าเช็ดตัว", "طقم مناشف حمام"), L("100% cotton terry", "100% 纯棉毛圈", "ผ้าขนหนูฝ้าย 100%", "قطن تيري 100%"), L("Three sizes: bath, hand and face.", "浴巾、手巾、方巾各一条。", "ขนาดตัว มือ และหน้า อย่างละผืน", "ثلاثة مقاسات: حمام ويد ووجه."), 52, 1.2, (40, 20, 30), (800, 760), 3),
    ("throw", throw, "home.textiles.blankets", L("Knitted throw blanket", "针织盖毯", "ผ้าห่มถัก", "بطانية محبوكة"), L("Cotton and acrylic", "棉和腈纶", "ฝ้ายและอะคริลิก", "قطن وأكريليك"), L("130 × 170 cm, tasselled ends.", "130×170 厘米，两端流苏。", "130 × 170 ซม. ปลายมีพู่", "130 × 170 سم بأطراف مزينة بشراشيب."), 69, 1.3, (130, 170, 1), (800, 720), 3),
    ("bathmat", bathmat, "home.textiles.bath", L("Bath mat", "浴室地垫", "พรมเช็ดเท้า", "سجادة حمام"), L("Microfibre, rubber back", "超细纤维，橡胶底", "ไมโครไฟเบอร์ พื้นยาง", "ألياف دقيقة بظهر مطاطي"), L("Non-slip, quick-drying.", "防滑速干。", "กันลื่น แห้งเร็ว", "مانع للانزلاق وسريع الجفاف."), 25, 0.6, (50, 1, 80), (800, 640), 3),
    ("slippers", slippers, "fashion.shoes", L("House slippers", "居家拖鞋", "รองเท้าใส่ในบ้าน", "شبشب منزلي"), L("Felt upper, rubber sole", "毛毡鞋面，橡胶底", "หน้าผ้าสักหลาด พื้นยาง", "علوي من اللباد ونعل مطاطي"), L("Sizes EU 36–45.", "尺码 EU 36–45。", "ไซส์ EU 36–45", "مقاسات أوروبية 36–45."), 29, 0.5, (11, 8, 28), (800, 860), 4),
    ("storagebox", storagebox, "home.storage.boxes", L("Storage box with lid", "带盖收纳箱", "กล่องเก็บของมีฝา", "صندوق تخزين بغطاء"), L("Recycled PP", "再生 PP", "พลาสติก PP รีไซเคิล", "بولي بروبيلين معاد تدويره"), L("Stacks securely, 20 litres.", "可稳固叠放，容量 20 升。", "ซ้อนได้มั่นคง ความจุ 20 ลิตร", "يُرصّ بثبات، سعة 20 لترًا."), 32, 1.0, (40, 22, 30), (800, 720), 2),
    ("hangers", hangers, "home.storage.closet", L("Hangers, set of 10", "衣架十只装", "ไม้แขวนเสื้อ ชุด 10 ชิ้น", "علّاقات ملابس، 10 قطع"), L("Velvet-coated", "植绒", "เคลือบกำมะหยี่", "مكسوّة بالمخمل"), L("Non-slip, slim profile.", "防滑，超薄。", "กันลื่น บางประหยัดที่", "مانعة للانزلاق ونحيفة."), 25, 1.1, (45, 24, 1), (800, 900), 2),
    ("organizer", organizer, "office.desk", L("Desk organiser", "桌面收纳盒", "กล่องจัดระเบียบโต๊ะ", "منظم مكتب"), L("Powder-coated steel", "喷粉钢板", "เหล็กพ่นสี", "فولاذ مطلي بالبودرة"), L("Three compartments for pens and notes.", "三格，放笔和便签。", "สามช่องสำหรับปากกาและกระดาษโน้ต", "ثلاث حجرات للأقلام والملاحظات."), 30, 0.7, (24, 10, 10), (800, 760), 5),
    ("notebook", notebook, "office.stationery", L("A5 notebook", "A5 笔记本", "สมุดโน้ต A5", "دفتر A5"), L("Cloth cover, 100 gsm paper", "布面，100 克纸", "ปกผ้า กระดาษ 100 แกรม", "غلاف قماشي وورق 100 غ/م²"), L("192 dotted pages, lies flat.", "192 页点阵内页，可平摊。", "192 หน้าแบบจุด กางได้ราบ", "192 صفحة منقطة وتنبسط بالكامل."), 19, 0.35, (15, 21, 2), (800, 960), 5),
    ("pens", pens, "office.stationery", L("Gel pens, set of 4", "中性笔四支装", "ปากกาเจล ชุด 4 ด้าม", "أقلام جل، 4 أقلام"), L("Aluminium barrel", "铝合金笔杆", "ด้ามอะลูมิเนียม", "جسم من الألومنيوم"), L("0.5 mm, refillable.", "0.5 毫米，可换芯。", "0.5 มม. เปลี่ยนไส้ได้", "0.5 مم وقابلة لإعادة التعبئة."), 16, 0.12, (14, 1, 1), (800, 900), 5),
    ("pencilcase", pencilcase, "office.stationery", L("Pencil case", "笔袋", "กระเป๋าดินสอ", "مقلمة"), L("Waxed canvas", "油蜡帆布", "แคนวาสเคลือบแว็กซ์", "قماش مشمّع"), L("Zip closure, inside pocket.", "拉链开合，带内袋。", "ซิปปิด มีช่องด้านใน", "سحاب وجيب داخلي."), 18, 0.15, (22, 8, 6), (800, 620), 5),
    ("deskmat", deskmat, "office.desk", L("Desk mat", "桌垫", "แผ่นรองโต๊ะ", "لبادة مكتب"), L("Felt and cork", "毛毡和软木", "สักหลาดและไม้ก๊อก", "لباد وفلين"), L("80 × 40 cm, non-slip.", "80×40 厘米，防滑。", "80 × 40 ซม. กันลื่น", "80 × 40 سم ومانعة للانزلاق."), 28, 0.6, (80, 1, 40), (800, 600), 5),
    ("tote", tote, "fashion.bags", L("Canvas tote bag", "帆布托特包", "กระเป๋าผ้าแคนวาส", "حقيبة قماشية"), L("Organic cotton canvas", "有机棉帆布", "แคนวาสฝ้ายออร์แกนิก", "قماش قطن عضوي"), L("Holds about 12 kg, inside pocket.", "承重约 12 公斤，带内袋。", "รับน้ำหนักราว 12 กก. มีช่องด้านใน", "يحمل نحو 12 كغ وفيها جيب داخلي."), 20, 0.3, (40, 42, 10), (800, 980), 4),
    ("backpack", backpack, "fashion.bags", L("Everyday backpack", "日用双肩包", "กระเป๋าเป้ใช้ประจำวัน", "حقيبة ظهر يومية"), L("Recycled polyester", "再生涤纶", "โพลีเอสเตอร์รีไซเคิล", "بوليستر معاد تدويره"), L("Laptop sleeve up to 15 inches, water-repellent.", "可放 15 英寸电脑，防泼水。", "ช่องใส่แล็ปท็อป 15 นิ้ว กันน้ำซึม", "جيب لحاسوب حتى 15 بوصة ومقاومة للماء."), 78, 0.8, (30, 44, 14), (800, 1060), 4),
    ("cap", cap, "fashion.hats", L("Baseball cap", "棒球帽", "หมวกแก๊ป", "قبعة بيسبول"), L("Cotton twill", "棉斜纹布", "ผ้าฝ้ายทวิล", "قطن تويل"), L("Adjustable strap.", "可调节后扣。", "สายปรับขนาดได้", "حزام قابل للتعديل."), 22, 0.15, (19, 12, 27), (800, 700), 4),
    ("beanie", beanie, "fashion.hats", L("Knit beanie", "针织毛线帽", "หมวกไหมพรม", "قبعة صوفية محبوكة"), L("Merino wool blend", "美利奴羊毛混纺", "ขนแกะเมอริโนผสม", "مزيج صوف مارينو"), L("Turn-up cuff, one size.", "可翻边，均码。", "พับขอบได้ ฟรีไซส์", "حافة قابلة للطي ومقاس واحد."), 26, 0.12, (22, 24, 2), (800, 800), 4),
    ("scarf", scarf, "fashion.accessories", L("Woven scarf", "梭织围巾", "ผ้าพันคอทอ", "وشاح منسوج"), L("Lambswool", "小羊毛", "ขนแกะอ่อน", "صوف الحملان"), L("180 × 30 cm, fringed ends.", "180×30 厘米，流苏边。", "180 × 30 ซม. ปลายมีพู่", "180 × 30 سم بأطراف مهدّبة."), 48, 0.2, (30, 180, 1), (800, 1000), 4),
    ("tshirt", tshirt, "fashion.clothing", L("Cotton T-shirt", "纯棉T恤", "เสื้อยืดผ้าฝ้าย", "قميص قطني"), L("Combed cotton, 180 gsm", "精梳棉，180 克", "ฝ้ายหวี 180 แกรม", "قطن ممشط 180 غ/م²"), L("Sizes XS–XXL, pre-shrunk.", "尺码 XS–XXL，已预缩。", "ไซส์ XS–XXL ผ่านการกันหด", "مقاسات XS–XXL ومعالج ضد الانكماش."), 28, 0.22, (50, 70, 1), (800, 860), 4),
    ("socks", socks, "fashion.socks", L("Crew socks, 3 pairs", "中筒袜三双装", "ถุงเท้าข้อกลาง 3 คู่", "جوارب متوسطة، 3 أزواج"), L("Combed cotton blend", "精梳棉混纺", "ฝ้ายหวีผสม", "مزيج قطن ممشط"), L("Cushioned sole, EU 38–45.", "毛圈袜底，EU 38–45。", "พื้นหนานุ่ม ไซส์ EU 38–45", "نعل مبطن، مقاس أوروبي 38–45."), 21, 0.2, (10, 25, 2), (800, 980), 4),
    ("umbrella", umbrella, "fashion.accessories", L("Compact umbrella", "折叠伞", "ร่มพับ", "مظلة صغيرة"), L("Fibreglass ribs, polyester canopy", "玻纤伞骨，涤纶伞面", "ซี่ไฟเบอร์กลาส ผ้าโพลีเอสเตอร์", "أضلاع ألياف زجاجية ومظلة بوليستر"), L("Windproof, auto open and close.", "抗风，自动开收。", "ทนลม เปิด-ปิดอัตโนมัติ", "مقاومة للرياح وتفتح وتغلق تلقائيًا."), 36, 0.4, (7, 30, 7), (800, 900), 4),
    ("wallet", wallet, "fashion.accessories", L("Card wallet", "卡包", "กระเป๋าใส่บัตร", "محفظة بطاقات"), L("Vegetable-tanned leather", "植鞣牛皮", "หนังฟอกฝาด", "جلد مدبوغ نباتيًا"), L("Six card slots and a coin pocket.", "六个卡位加零钱袋。", "ช่องบัตร 6 ช่องและช่องเหรียญ", "ست فتحات للبطاقات وجيب للعملات."), 45, 0.1, (11, 8, 1), (800, 700), 4),
    ("blocks", blocks, "kids.toys", L("Wooden building blocks", "木制积木", "บล็อกไม้", "مكعبات بناء خشبية"), L("Beech wood, water-based paint", "山毛榉，水性漆", "ไม้บีช สีสูตรน้ำ", "خشب الزان وطلاء مائي"), L("For ages 3 and up.", "适合 3 岁以上。", "สำหรับอายุ 3 ปีขึ้นไป", "لعمر 3 سنوات فأكثر."), 42, 1.2, (25, 12, 25), (800, 820), 6),
    ("ball", ball, "kids.toys", L("Play ball", "玩具球", "ลูกบอลของเล่น", "كرة لعب"), L("Natural rubber", "天然橡胶", "ยางธรรมชาติ", "مطاط طبيعي"), L("Soft and bouncy, 22 cm.", "柔软有弹性，直径 22 厘米。", "นุ่มเด้ง ขนาด 22 ซม.", "ناعمة ومرنة، 22 سم."), 14, 0.3, (22, 22, 22), (800, 800), 6),
    ("kite", kite, "kids.outdoor", L("Diamond kite", "菱形风筝", "ว่าวทรงข้าวหลามตัด", "طائرة ورقية ماسية"), L("Ripstop nylon", "防撕裂尼龙", "ไนลอนกันฉีก", "نايلون مقاوم للتمزق"), L("Easy to fly, 50 m line included.", "易放飞，附 50 米线。", "บินง่าย มีสาย 50 ม.", "سهلة الطيران ومعها خيط 50 م."), 25, 0.25, (70, 90, 1), (800, 1060), 6),
    ("petbowl", petbowl, "pets.feeding", L("Pet bowl", "宠物碗", "ชามสัตว์เลี้ยง", "وعاء حيوانات أليفة"), L("Stoneware", "炻器", "สโตนแวร์", "خزف حجري"), L("Heavy base won't tip over.", "底座厚重不易打翻。", "ฐานหนัก ไม่คว่ำง่าย", "قاعدة ثقيلة لا تنقلب."), 19, 0.8, (16, 6, 16), (800, 640), 6),
    ("petbed", petbed, "pets.beds", L("Round pet bed", "圆形宠物窝", "เบาะนอนสัตว์เลี้ยงทรงกลม", "سرير دائري للحيوانات"), L("Plush and cotton", "短毛绒和棉", "ผ้ากำมะหยี่ขนสั้นและฝ้าย", "قطيفة وقطن"), L("Removable cover, machine washable.", "外套可拆洗。", "ปลอกถอดซักเครื่องได้", "غطاء قابل للإزالة والغسل."), 58, 1.4, (60, 18, 60), (800, 680), 6),
    ("leash", leash, "pets.walking", L("Dog leash", "牵引绳", "สายจูงสุนัข", "مقود كلب"), L("Braided nylon", "编织尼龙", "ไนลอนถัก", "نايلون مضفور"), L("1.5 m, padded handle.", "1.5 米，软垫手柄。", "ยาว 1.5 ม. ด้ามบุนุ่ม", "1.5 م ومقبض مبطّن."), 22, 0.2, (12, 3, 150), (800, 860), 6),
    ("wateringcan", wateringcan, "garden.tools", L("Watering can", "浇水壶", "บัวรดน้ำ", "مرشّة ماء"), L("Galvanised steel", "镀锌钢", "เหล็กชุบสังกะสี", "فولاذ مجلفن"), L("Long spout, 1.5 litres.", "长壶嘴，1.5 升。", "ปากยาว จุ 1.5 ลิตร", "فوهة طويلة، 1.5 لتر."), 32, 0.7, (40, 22, 12), (800, 720), 2),
    ("gloves", gloves, "garden.tools", L("Gardening gloves", "园艺手套", "ถุงมือทำสวน", "قفازات بستنة"), L("Cotton with latex grip", "棉布乳胶止滑", "ผ้าฝ้ายเคลือบยางกันลื่น", "قطن بقبضة لاتكس"), L("Sizes S–L.", "尺码 S–L。", "ไซส์ S–L", "مقاسات S–L."), 12, 0.1, (12, 25, 2), (800, 840), 2),
    ("yogamat", yogamat, "sports.fitness", L("Yoga mat", "瑜伽垫", "เสื่อโยคะ", "حصيرة يوغا"), L("TPE", "TPE", "TPE", "TPE"), L("6 mm thick, carrying strap.", "6 毫米厚，附背带。", "หนา 6 มม. มีสายสะพาย", "سماكة 6 مم مع حزام حمل."), 45, 1.0, (61, 15, 15), (800, 620), 5),
    ("dumbbell", dumbbell, "sports.fitness", L("Dumbbells, pair", "哑铃一对", "ดัมเบล 1 คู่", "زوج دمبل"), L("Cast iron, neoprene coat", "铸铁，氯丁橡胶包覆", "เหล็กหล่อหุ้มนีโอพรีน", "حديد زهر مكسو بالنيوبرين"), L("Hexagonal ends stop rolling.", "六角端头不滚动。", "ปลายหกเหลี่ยมไม่กลิ้ง", "أطراف سداسية لا تتدحرج."), 55, 4.2, (25, 9, 9), (800, 760), 5),
    ("jumprope", jumprope, "sports.fitness", L("Jump rope", "跳绳", "เชือกกระโดด", "حبل قفز"), L("PVC cable, foam handles", "PVC 绳，泡棉手柄", "สาย PVC ด้ามโฟม", "حبل PVC ومقابض إسفنجية"), L("Adjustable length, ball bearings.", "长度可调，轴承顺滑。", "ปรับความยาวได้ มีลูกปืน", "طول قابل للتعديل ومحامل كروية."), 15, 0.25, (16, 4, 16), (800, 900), 5),
    ("bottle_sport", bottle_sport, "sports.outdoor", L("Sports water bottle", "运动水壶", "ขวดน้ำกีฬา", "قارورة ماء رياضية"), L("BPA-free Tritan", "无 BPA 的 Tritan", "ไตรตันปลอด BPA", "تريتان خالٍ من BPA"), L("Time markings, flip-up spout.", "带时间刻度，翻盖吸嘴。", "มีขีดบอกเวลา ฝาดื่มแบบพับ", "علامات زمنية وفوهة قابلة للرفع."), 24, 0.3, (8, 26, 8), (800, 1040), 5),
    ("dispenser", dispenser, "home.bath", L("Soap dispenser", "皂液器", "ขวดกดสบู่", "موزع صابون"), L("Ceramic with steel pump", "陶瓷，不锈钢按压泵", "เซรามิก หัวปั๊มสแตนเลส", "سيراميك ومضخة فولاذية"), L("350 ml, refillable.", "350 毫升，可重复灌装。", "350 มล. เติมได้", "350 مل وقابل لإعادة التعبئة."), 26, 0.5, (8, 18, 8), (800, 960), 3),
    ("toothcup", toothcup, "home.bath", L("Toothbrush cup", "牙刷杯", "แก้วใส่แปรงสีฟัน", "كوب فرشاة أسنان"), L("Matte ceramic", "哑光陶瓷", "เซรามิกด้าน", "سيراميك مطفأ"), L("Drainage hole in the base.", "杯底有排水孔。", "มีรูระบายน้ำที่ก้น", "فتحة تصريف في القاعدة."), 14, 0.3, (8, 11, 8), (800, 900), 3),
]

PALETTES = [  # 每款随机挑 3～5 个颜色；有花纹时用第二色画花纹
    ["white", "charcoal", "sage", "terracotta", "sky"],
    ["navy", "sand", "olive", "rose", "mustard"],
    ["black", "grey", "teal", "lilac", "red"],
    ["natural", "walnut", "white", "black"],
]
WOODY = {"board", "utensil", "frame", "clock", "blocks", "basket"}

def model_list(i):
    """每种造型 5 个款式：造型（尺寸比例）和花纹轮换搭配"""
    out = []
    for k in range(5):
        shape = SHAPES[k]
        pattern = PATTERNS[(i + k * 2) % len(PATTERNS)] if k else PATTERNS[0]
        out.append((shape, pattern))
    return out

def render(draw, W, H, col, alt, pattern, sx, sy, seed, bg, fill=0.8):
    """商品先画在透明的大画布上（画出界也不丢），按实际占地缩放到画面中间，再叠到背景上"""
    big = cairo.ImageSurface(cairo.FORMAT_ARGB32, W * 2, H * 2)
    cx = cairo.Context(big)
    cx.translate(W / 2, H / 2)
    draw(cx, W, H, col, alt, pattern, sx, sy, seed)
    buf = io.BytesIO(); big.write_to_png(buf); buf.seek(0)
    item = Image.open(buf).convert("RGBA")
    box = item.getchannel("A").point(lambda a: 255 if a > 40 else 0).getbbox()
    item = item.crop(box)
    k = min(W * fill / item.width, H * fill * 0.92 / item.height, 1.6)
    item = item.resize((max(1, round(item.width * k)), max(1, round(item.height * k))), Image.LANCZOS)

    surf = cairo.ImageSurface(cairo.FORMAT_RGB24, W, H)
    background(cairo.Context(surf), W, H, col, bg)
    buf = io.BytesIO(); surf.write_to_png(buf); buf.seek(0)
    img = Image.open(buf).convert("RGB")
    img.paste(item, ((W - item.width) // 2, round(H * 0.52 - item.height / 2)), item)
    return img.resize((OUT_W, round(H * OUT_W / W)), Image.LANCZOS)

catalog = []
rnd = random.Random(20261223)
for i, (key, draw, category, name, material, feature, cny, wkg, dims, (W, H), factory) in enumerate(ARCHETYPES):
    for k, (shape, pattern) in enumerate(model_list(i)):
        skey, sname, sx, sy, sprice = shape
        pkey, pname = pattern
        palette = list(PALETTES[3] if key in WOODY else PALETTES[(i + k) % 3])
        rnd.shuffle(palette)
        colors = palette[: rnd.randint(3, 4)]
        accent = rnd.choice([c for c in COLORS if c not in colors and c not in ("natural", "walnut")])
        modifier = {l: sname[l] if pkey == "plain" else (f"{sname[l]}, {pname[l]}" if l == "en" else f"{sname[l]}·{pname[l]}" if l == "zh" else f"{sname[l]} {pname[l]}" if l == "th" else f"{sname[l]}، {pname[l]}") for l in ("en", "zh", "th", "ar")}
        title = {
            "en": f"{name['en']}, {modifier['en']}",
            "zh": f"{name['zh']} {modifier['zh']}",
            "th": f"{name['th']} {modifier['th']}",
            "ar": f"{name['ar']}، {modifier['ar']}",
        }
        w, h, d = round(dims[0] * sx, 1), round(dims[1] * sy, 1), round(dims[2] * sx, 1)
        weight = round(wkg * sprice, 2)
        price = round(cny * sprice * rnd.uniform(0.92, 1.12), 2)
        desc = {l: f"{material[l]}{'. ' if l in ('en',) else '。' if l == 'zh' else ' ' if l == 'th' else '. '}{feature[l]}" for l in ("en", "zh", "th", "ar")}
        cw, ch = W, int(H * (0.92 + 0.16 * (sy - 0.8)))  # 款式高一点图也高一点，瀑布流更错落
        skus = []
        bg = (i + k) % 3
        for ci, cname in enumerate(colors):
            col = COLORS[cname][1]
            alt = COLORS[accent][1] if pkey != "plain" else rgb(col, 0.8)
            img = render(draw, cw, ch, col, alt, pkey, sx, sy, i * 100 + k, bg, 0.68 if skey == "mini" else 0.8)
            f = f"{key}-{skey}-{cname}.jpg"
            img.save(os.path.join(DST, f), quality=80)
            skus.append({"color": COLORS[cname][0], "file": f, "cny": f"{price * (1 + 0.03 * ci):.2f}"})
        catalog.append({
            "key": f"{key}-{skey}",
            "factory": factory,
            "category": category,
            "title": title,
            "description": desc,
            "material": material,
            "dimsCm": {"width": w, "height": h, "depth": d},
            "weightKg": f"{weight:.2f}",
            "moq": 1 if price > 20 else 2,
            "days": 3 + (i % 4),
            "skus": skus,
        })

json.dump(catalog, open(os.path.join(DST, "catalog.json"), "w"), ensure_ascii=False, indent=1)
print(f"{len(catalog)} products, {sum(len(p['skus']) for p in catalog)} variants, {len(os.listdir(DST)) - 1} images")
