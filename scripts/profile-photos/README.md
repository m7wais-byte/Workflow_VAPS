# Profile photo standardizer

Gives every employee photo the same VAPS look: original background removed, same
framing (eyes at the same height and size), same background, same size (600×600 JPG, ready for the
round profile avatar).

```bash
pip install rembg "opencv-python-headless<5" pillow numpy onnxruntime
python scripts/profile-photos/standardize.py photos_in photos_out --theme navy
```

- `--theme navy` (default): VAPS navy gradient. `--theme light`: soft teal-grey.
- The output file keeps the input name (as `.jpg`), so name inputs by employee ID.
- Photos where the eyes or face are not found are listed at the end: check those by eye.
- Passport-style photos cut off at the chest are extended and softly faded at the bottom and sides.
- Employee photos are personal data: do not commit `photos_in` / `photos_out`.
