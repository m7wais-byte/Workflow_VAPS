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

EYE_DIST = 0.125     # distance between the eyes, as a share of the output width
EYE_LINE = 0.40      # eye line this far down from the top
FACE_HEIGHT = 0.34   # used only when the eyes are not found
FADE = 0.22          # soft fade length when the photo is cut off at the bottom


def background(size, theme):
    c = np.array(THEMES[theme]["center"], float)
    e = np.array(THEMES[theme]["edge"], float)
    y, x = np.mgrid[0:size, 0:size]
    d = np.sqrt((x - size * 0.5) ** 2 + (y - size * 0.38) ** 2) / (size * 0.75)
    t = np.clip(d, 0, 1)[..., None]
    img = c * (1 - t) + e * t
    return Image.fromarray(img.astype(np.uint8), "RGB")


def find_face(rgb):
    """Return (cx, cy, scale_ref, kind): eye midpoint + eye distance, or face box."""
    gray = cv2.cvtColor(np.array(rgb), cv2.COLOR_RGB2GRAY)
    W = gray.shape[1]
    D = cv2.data.haarcascades
    faces = cv2.CascadeClassifier(D + "haarcascade_frontalface_alt2.xml").detectMultiScale(
        gray, 1.05, 5, minSize=(W // 14, W // 14))
    if len(faces) == 0:
        return None
    x, y, w, h = max(faces, key=lambda f: f[2] * f[3])  # biggest face = the employee
    roi = gray[y:y + h // 2 + h // 8, x:x + w]
    eyes = cv2.CascadeClassifier(D + "haarcascade_eye.xml").detectMultiScale(
        roi, 1.05, 6, minSize=(w // 10, w // 10))
    eyes = [e for e in eyes if e[1] + e[3] / 2 < h * 0.55]
    if len(eyes) >= 2:
        eyes = sorted(eyes, key=lambda e: e[2] * e[3], reverse=True)[:2]
        (ax, ay), (bx, by) = [(x + e[0] + e[2] / 2, y + e[1] + e[3] / 2) for e in eyes]
        d = abs(ax - bx)
        if 0.25 * w < d < 0.6 * w:
            return ((ax + bx) / 2, (ay + by) / 2, d, "eyes")
    return (x + w / 2, y + h * 0.42, h, "face")


def frame(cut, face, size):
    """Scale and crop so the eyes sit in the same place, at the same size, in every photo."""
    w, h = cut.size
    if face is not None:
        cx, cy, ref, kind = face
        scale = (EYE_DIST if kind == "eyes" else FACE_HEIGHT) * size / ref
    else:  # fallback: use the person's outline (top of head)
        box = cut.getchannel("A").point(lambda a: 255 if a > 40 else 0).getbbox() or (0, 0, w, h)
        scale = (0.70 * size) / (box[2] - box[0])
        cx = (box[0] + box[2]) / 2
        cy = box[1] + (EYE_LINE - 0.12) * size / scale
    # Photos cut off at chest level: continue the clothes downwards and fade them out,
    # so no hard horizontal edge shows inside the frame.
    src = np.array(cut).astype(np.float32)
    k = max(2, h // 40)                       # skip the last rows: the matte is weak at the edge
    row = src[h - k].copy()
    row[:, 3] = src[h - k:, :, 3].max(axis=0)
    ext = int(np.ceil(size / scale))
    fade = max(1.0, FADE * size / scale)
    ramp = np.clip(1 - np.arange(ext) / fade, 0, 1)
    tail = np.repeat(row[None], ext, axis=0)
    tail[:, :, 3] *= ramp[:, None]
    src[h - k:] = row                           # replace the weak edge rows too
    arr = np.concatenate([src, tail], axis=0)
    # soften the left/right edges where the person was cut off by the photo frame
    side = int(max(2, 0.05 * size / scale))
    for xs in (np.arange(side), w - 1 - np.arange(side)):
        if arr[: h, xs[0], 3].mean() > 20:
            arr[:, xs, 3] *= (np.arange(side) / side)[None, :]
    cut = Image.fromarray(arr.astype(np.uint8), "RGBA")
    w, h = cut.size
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
        print(f"ok   {f.name}" + ("   (no face found: framed by outline, check it)" if face is None else "" if face[3] == "eyes" else "   (eyes not found: framed by face box)"))

    print(f"\nDone: {len(files)} photos -> {dst}")
    if no_face:
        print("Check these by eye:", ", ".join(no_face))


if __name__ == "__main__":
    main()
