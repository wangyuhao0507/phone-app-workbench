"""生成 exe 图标：深色圆角底 + 两块错开的手机屏（多窗口意象）+ 青绿描边。"""
import os
from PIL import Image, ImageDraw

OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'icon.ico')
S = 256


def lerp(a, b, t):
    return tuple(round(a[i] + (b[i] - a[i]) * t) for i in range(3))


def main():
    # 竖直渐变背景（深蓝夜空 → 墨绿），与界面壁纸同调
    img = Image.new('RGBA', (S, S), (0, 0, 0, 0))
    grad = Image.new('RGBA', (S, S))
    gd = ImageDraw.Draw(grad)
    top, bottom = (11, 20, 38), (7, 32, 40)
    for y in range(S):
        gd.line([(0, y), (S, y)], fill=lerp(top, bottom, y / (S - 1)) + (255,))
    mask = Image.new('L', (S, S), 0)
    ImageDraw.Draw(mask).rounded_rectangle([0, 0, S - 1, S - 1], radius=56, fill=255)
    img.paste(grad, (0, 0), mask)

    d = ImageDraw.Draw(img)
    accent = (23, 179, 163, 255)
    accent_dim = (23, 179, 163, 90)

    # 后面那块屏（半透明，表示非当前窗口）
    d.rounded_rectangle([74, 60, 168, 206], radius=14, fill=(22, 35, 58, 235),
                        outline=accent_dim, width=3)
    # 前面那块屏
    d.rounded_rectangle([104, 78, 198, 224], radius=14, fill=(16, 26, 44, 255),
                        outline=accent, width=4)
    # 前面屏里的内容行
    for i, w in enumerate((58, 46, 62, 34)):
        y = 106 + i * 24
        d.rounded_rectangle([120, y, 120 + w, y + 9], radius=4,
                            fill=(234, 242, 255, 210 if i == 0 else 120))

    # 底部一颗青绿圆点，呼应状态胶囊
    d.ellipse([176, 190, 196, 210], fill=accent)

    # 多尺寸 ico（Windows 小图标用最近邻缩放会糊，这里每档单独重采样）
    sizes = [(256, 256), (128, 128), (64, 64), (48, 48), (32, 32), (16, 16)]
    img.save(OUT, format='ICO', sizes=sizes)
    print('wrote', OUT, os.path.getsize(OUT), 'bytes')


if __name__ == '__main__':
    main()
