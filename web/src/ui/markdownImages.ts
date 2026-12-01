// SPDX-License-Identifier: AGPL-3.0-only
// Strict allow-list for Markdown images: only workspace-local /api/files/<id> URLs render.
export interface LocalMdImage {
  src: string;
  name: string;
  downloadUrl: string;
}

const LOCAL_FILE_SRC = /^\/api\/files\/f_[A-Za-z0-9_-]+$/;

/** Only workspace-local file routes (/api/files/<id>, relative, no host) may render as images. */
export function isLocalFileImageSrc(src: string | undefined): boolean {
  return typeof src === "string" && LOCAL_FILE_SRC.test(src);
}

/** Extract local /api/files/<id> images referenced in Markdown (outside code spans/fences). */
export function extractLocalMdImages(src: string): LocalMdImage[] {
  const out: LocalMdImage[] = [];
  const parts = src.split(/(```[\s\S]*?(?:```|$)|`[^`\n]*`)/g);
  const re = /!\[([^\]]*)\]\((\/api\/files\/f_[A-Za-z0-9_-]+)\)/g;
  for (let i = 0; i < parts.length; i += 2) {
    for (const m of parts[i].matchAll(re)) {
      const url = m[2];
      if (isLocalFileImageSrc(url)) {
        out.push({ src: url, name: m[1].trim() || "Image", downloadUrl: `${url}?download=1` });
      }
    }
  }
  return out;
}
