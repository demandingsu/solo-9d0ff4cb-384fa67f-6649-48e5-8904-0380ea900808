#!/usr/bin/env python3
"""生成慢图演示用的 8 张带大号序号的 PNG（标准 Pillow，可重复运行）。

用法：python3 tests/player_lab/make_demo_frames.py /tmp/player-demo-frames
"""
from __future__ import annotations

import sys
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

COLORS = [
    (220, 64, 64),    # 1 红
    (64, 190, 96),    # 2 绿
    (64, 116, 230),   # 3 蓝
    (232, 196, 60),   # 4 黄
    (176, 86, 220),   # 5 紫
    (40, 196, 200),   # 6 青
    (240, 130, 48),   # 7 橙
    (235, 235, 240),  # 8 白
]


def main(out_dir: str) -> int:
    out = Path(out_dir)
    out.mkdir(parents=True, exist_ok=True)
    font_big = ImageFont.truetype("/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf", 200)
    font_small = ImageFont.truetype("/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf", 44)
    for i, color in enumerate(COLORS, start=1):
        img = Image.new("RGB", (480, 360), color)
        draw = ImageDraw.Draw(img)
        # 对角棋盘格纹理，便于肉眼/像素确认当前是哪一格
        cell = 40
        for y in range(0, 360, cell):
            for x in range(0, 480, cell):
                if (x // cell + y // cell) % 2 == 0:
                    shade = tuple(max(0, c - 28) for c in color)
                    draw.rectangle([x, y, x + cell - 1, y + cell - 1], fill=shade)
        text_color = (20, 20, 24) if i in (4, 8) else (255, 255, 255)
        digit = str(i)
        bbox = draw.textbbox((0, 0), digit, font=font_big)
        w = bbox[2] - bbox[0]
        h = bbox[3] - bbox[1]
        draw.text(((480 - w) / 2 - bbox[0], (360 - h) / 2 - bbox[1] - 10),
                  digit, fill=text_color, font=font_big)
        label = f"FRAME {i:02d}"
        lb = draw.textbbox((0, 0), label, font=font_small)
        lw = lb[2] - lb[0]
        draw.text(((480 - lw) / 2 - lb[0], 268), label, fill=text_color, font=font_small)
        path = out / f"frame-{i:02d}.png"
        img.save(path, format="PNG")
        print(path)
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1] if len(sys.argv) > 1 else "/tmp/player-demo-frames"))
