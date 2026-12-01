// SPDX-License-Identifier: AGPL-3.0-only
// Fullscreen image lightbox: Escape and backdrop click close, arrow keys move between images,
// with a Download button.
import { useEffect, useRef } from "react";
import { Icon } from "./ui.tsx";

export interface LightboxImage {
  src: string;
  name: string;
  downloadUrl?: string;
}

export function Lightbox({
  images,
  index,
  onClose,
  onChange,
}: {
  images: LightboxImage[];
  index: number;
  onClose: () => void;
  onChange: (next: number) => void;
}) {
  const closeRef = useRef<HTMLButtonElement>(null);
  const current = images[index];
  const multi = images.length > 1;

  useEffect(() => {
    closeRef.current?.focus();
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      } else if (multi && e.key === "ArrowLeft") {
        e.preventDefault();
        onChange((index - 1 + images.length) % images.length);
      } else if (multi && e.key === "ArrowRight") {
        e.preventDefault();
        onChange((index + 1) % images.length);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [images.length, index, multi, onChange, onClose]);

  if (!current) return null;
  const downloadHref = current.downloadUrl ?? `${current.src}${current.src.includes("?") ? "&" : "?"}download=1`;

  return (
    <div
      className="lightbox"
      role="dialog"
      aria-modal="true"
      aria-label={current.name || "Image preview"}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="lightbox-bar">
        <span className="lightbox-name">{current.name}</span>
        <div className="lightbox-actions">
          <a className="lightbox-btn" href={downloadHref} download={current.name || "image"}>
            <Icon n="download" size="sm" />
            Download
          </a>
          <button ref={closeRef} type="button" className="lightbox-icon" aria-label="Close" title="Close" onClick={onClose}>
            <Icon n="x" />
          </button>
        </div>
      </div>
      <div
        className="lightbox-stage"
        onMouseDown={(e) => {
          if (e.target === e.currentTarget) onClose();
        }}
      >
        {multi && (
          <button
            type="button"
            className="lightbox-nav prev"
            aria-label="Previous image"
            title="Previous image"
            onClick={() => onChange((index - 1 + images.length) % images.length)}
          >
            <Icon n="left" />
          </button>
        )}
        <img className="lightbox-img" src={current.src} alt={current.name} />
        {multi && (
          <button
            type="button"
            className="lightbox-nav next"
            aria-label="Next image"
            title="Next image"
            onClick={() => onChange((index + 1) % images.length)}
          >
            <Icon n="right" />
          </button>
        )}
      </div>
    </div>
  );
}
