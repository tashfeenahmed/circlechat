// SPDX-License-Identifier: AGPL-3.0-only
// A web page (.html file) from the chat, running on its own in a frame without access to CircleChat or the internet.
import { useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { Icon } from "./ui.tsx";

const MAX_VIEW_BYTES = 10 * 1024 * 1024; // like the server
export const isPageFile = (f: { name: string; size?: number }) => /\.html?$/i.test(f.name) && (f.size ?? 0) <= MAX_VIEW_BYTES;

export function PagePreview({ file, onClose }: { file: { id: string; name: string }; onClose: () => void }) {
  const closeRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    closeRef.current?.focus();
    return () => before?.focus?.();
  }, []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  return createPortal(
    <div className="lightbox page-view" role="dialog" aria-modal="true" aria-label={file.name}>
      <div className="lightbox-bar">
        <span className="lightbox-name">{file.name}</span>
        <div className="lightbox-actions">
          <a className="lightbox-btn" href={`/api/files/${file.id}?download=1`} download={file.name}>
            <Icon n="download" size="sm" />
            Download
          </a>
          <button ref={closeRef} type="button" className="lightbox-icon" aria-label="Close" title="Close" onClick={onClose}>
            <Icon n="x" />
          </button>
        </div>
      </div>
      <iframe title={file.name} src={`/api/files/${file.id}/view`} sandbox="allow-scripts allow-forms allow-modals" referrerPolicy="no-referrer" />
      <p className="page-view-note">Preview, only for people in this chat. Links, sending and things from the web don't work here.</p>
    </div>,
    document.body,
  );
}
