// SPDX-License-Identifier: AGPL-3.0-only
// Browser-side centered square crop and 256 px scale for agent pictures.
const AVATAR_SIZE = 256;

export async function cropSquareAvatar(file: File): Promise<Blob> {
  if (!/^image\/(png|jpeg|webp)$/i.test(file.type)) {
    throw new Error("Choose a PNG, JPEG or WebP picture.");
  }
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("Could not read that image."));
      el.src = url;
    });
    const w = img.naturalWidth || img.width;
    const h = img.naturalHeight || img.height;
    if (!w || !h) throw new Error("Could not read that image.");
    const side = Math.min(w, h);
    const sx = Math.floor((w - side) / 2);
    const sy = Math.floor((h - side) / 2);
    const canvas = document.createElement("canvas");
    canvas.width = AVATAR_SIZE;
    canvas.height = AVATAR_SIZE;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("Canvas is not available.");
    ctx.drawImage(img, sx, sy, side, side, 0, 0, AVATAR_SIZE, AVATAR_SIZE);
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
    if (!blob) throw new Error("Could not encode that image.");
    return blob;
  } finally {
    URL.revokeObjectURL(url);
  }
}
