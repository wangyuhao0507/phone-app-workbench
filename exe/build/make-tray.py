"""
生成托盘图标（16/24/32/48 多尺寸 png）。
托盘图标必须是透明底 + 浅色描边，否则在深色任务栏上看不见。
沿用 exe/build/icon.ico 的意象：两块错开的手机屏 + 青绿圆点。
"""
from PIL import Image, ImageDraw
import os

ACCENT = (23, 179, 163, 255)
LIGHT = (234, 242, 255, 255)
DARK = (10, 16, 32, 255)


def draw(size):
    # 画 8 倍再缩，边缘才平滑
    S = size * 8
    img = Image.new('RGBA', (S, S), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)

    # 后面那块屏（深色填充 + 浅色描边）
    m = int(S * 0.10)
    bw = int(S * 0.42)
    bh = int(S * 0.62)
    x0, y0 = int(S * 0.30), m
    r = int(S * 0.09)
    d.rounded_rectangle([x0, y0, x0 + bw, y0 + bh], radius=r, fill=DARK, outline=LIGHT, width=max(2, int(S * 0.045)))

    # 前面那块屏（深色填充 + 青绿描边）
    x1, y1 = int(S * 0.12), int(S * 0.30)
    d.rounded_rectangle([x1, y1, x1 + bw, y1 + bh], radius=r, fill=DARK, outline=ACCENT, width=max(2, int(S * 0.05)))

    # 右下青绿圆点
    cr = int(S * 0.11)
    cx, cy = int(S * 0.80), int(S * 0.82)
    d.ellipse([cx - cr, cy - cr, cx + cr, cy + cr], fill=ACCENT)

    return img.resize((size, size), Image.LANCZOS)


def main():
    out_dir = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'src', 'renderer', 'assets')
    out_dir = os.path.normpath(out_dir)
    os.makedirs(out_dir, exist_ok=True)

    sizes = [16, 24, 32, 48, 64]
    imgs = [draw(s) for s in sizes]
    # 主文件用 32（Windows 托盘推荐 16 或 32，实际按 DPI 选）
    imgs[sizes.index(32)].save(os.path.join(out_dir, 'tray.png'))
    # 多尺寸 ico 给 setOverlayIcon / 任务栏用
    imgs[0].save(os.path.join(out_dir, 'tray.ico'), format='ICO',
                 sizes=[(s, s) for s in sizes])
    for s, im in zip(sizes, imgs):
        im.save(os.path.join(out_dir, f'tray-{s}.png'))
    print('已生成到', out_dir)
    for f in sorted(os.listdir(out_dir)):
        print(' ', f, os.path.getsize(os.path.join(out_dir, f)), 'B')


main()
