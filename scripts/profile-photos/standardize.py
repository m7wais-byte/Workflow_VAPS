"""Standardize employee profile photos to one VAPS theme.

For every photo in the input folder:
  1. remove the original background (rembg, person model)
  2. find the face and frame head-and-shoulders the same way for everyone
  3. place the person on one shared VAPS background
  4. save a square image of the same size, same name, in the output folder

Usage:
  python scripts/profile-photos/standardize.py <input_dir> <output_dir> [--theme navy|light] [--size 600]

Employee photos are personal data: keep input/output folders OUT of the repository.
"""
import argparse
import sys
from pathlib import Path

import cv2
import numpy as np
from PIL import Image, ImageFilter, ImageOps
from rembg import new_session, remove

# VAPS colours (app/globals.css: --navy, --navy-2, --teal)
THEMES = {
    "navy": {"center": (0x1F, 0x4A, 0x5C), "edge": (0x10, 0x2C, 0x3B)},
    "light": {"center": (0xF4, 0xF8, 0xF8), "edge": (0xD9, 0xE8, 0xE6)},
}
EXTS = {".jpg", ".jpeg", ".png", ".webp", ".bmp", ".heic"}

FACE_HEIGHT = 0.32   # face height as a share of the output height
EYE_LINE = 0.42      # face centre this far down from the top


def background(size, theme):
    c = np.array(THEMES[theme]["center"], float)
    e = np.array(THEMES[theme]["edge"], float)
    y, x = np.mgrid[0:size, 0:size]
    d = np.sqrt((x - size * 0.5) ** 2 + (y - size * 0.38) ** 2) / (size * 0.75)
    t = np.clip(d, 0, 1)[..., None]
    img = c * (1 - t) + e * t
    return Image.fromarray(img.astype(np.uint8), "RGB")


def find_face(rgb):
    gray = cv2.cvtColor(np.array(rgb), cv2.COLOR_RGB2GRAY)
    cascade = cv2.CascadeClassifier(cv2.data.haarcascades + "haarcascade_frontalface_default.xml")
    faces = cascade.detectMultiScale(gray, 1.1, 6, minSize=(gray.shape[1] // 12,) * 2)
    if len(faces) == 0:
        return None
    return max(faces, key=lambda f: f[2] * f[3])  # biggest face = the employee


def frame(cut, face, size):
    """Scale and crop so the face sits in the same place in every photo."""
    w, h = cut.size
    if face is not None:
        fx, fy, fw, fh = face
        scale = (FACE_HEIGHT * size) / fh
        cx, cy = fx + fw / 2, fy + fh / 2
    else:  # fallback: use the person's outline (top of head)
        box = cut.getchannel("A").point(lambda a: 255 if a > 40 else 0).getbbox() or (0, 0, w, h)
        pw = box[2] - box[0]
        scale = (0.70 * size) / pw
        cx = (box[0] + box[2]) / 2
        cy = box[1] + (EYE_LINE * size - 0.08 * size) / scale  # leave headroom
    big = cut.resize((max(1, round(w * scale)), max(1, round(h * scale))), Image.LANCZOS)
    left = round(cx * scale - size / 2)
    top = round(cy * scale - EYE_LINE * size)
    canvas = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    canvas.paste(big, (-left, -top), big)
    return canvas


def soften_edges(rgba):
    a = rgba.getchannel("A").filter(ImageFilter.GaussianBlur(1.2))
    rgba.putalpha(a)
    return rgba


def main():
    p = argparse.ArgumentParser()
    p.add_argument("input_dir")
    p.add_argument("output_dir")
    p.add_argument("--theme", choices=THEMES, default="navy")
    p.add_argument("--size", type=int, default=600)
    p.add_argument("--model", default="u2net_human_seg")
    args = p.parse_args()

    src, dst = Path(args.input_dir), Path(args.output_dir)
    dst.mkdir(parents=True, exist_ok=True)
    files = sorted(f for f in src.iterdir() if f.suffix.lower() in EXTS)
    if not files:
        sys.exit(f"No photos found in {src}")

    session = new_session(args.model)
    bg = background(args.size, args.theme)
    no_face = []
    for f in files:
        img = ImageOps.exif_transpose(Image.open(f)).convert("RGB")
        cut = remove(img, session=session)          # RGBA, background removed
        face = find_face(img)
        if face is None:
            no_face.append(f.name)
        person = soften_edges(frame(cut, face, args.size))
        out = bg.copy()
        out.paste(person, (0, 0), person)
        out.save(dst / (f.stem + ".jpg"), quality=92)
        print(f"ok   {f.name}" + ("   (no face found: framed by outline, check it)" if face is None else ""))

    print(f"\nDone: {len(files)} photos -> {dst}")
    if no_face:
        print("Check these by eye:", ", ".join(no_face))


if __name__ == "__main__":
    main()
