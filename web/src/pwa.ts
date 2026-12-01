// SPDX-License-Identifier: AGPL-3.0-only
// PWA registration and install prompt state (never runs in the Electron desktop app).
import { useEffect, useState } from "react";

interface BeforeInstallPromptEvent extends Event {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
}

let deferredPrompt: BeforeInstallPromptEvent | null = null;
const subs = new Set<() => void>();
const notify = () => {
  for (const fn of subs) fn();
};

export function isDesktopApp(): boolean {
  return typeof window !== "undefined" && (!!(window as any).circlechatDesktop || /\bElectron\b/i.test(navigator.userAgent));
}

export function isStandalone(): boolean {
  if (typeof window === "undefined") return false;
  return (
    (typeof matchMedia === "function" && matchMedia("(display-mode: standalone)").matches) ||
    (navigator as any).standalone === true
  );
}

export function isIosSafari(): boolean {
  if (typeof navigator === "undefined") return false;
  const ua = navigator.userAgent;
  const ios = /iPad|iPhone|iPod/.test(ua) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  return ios && !/CriOS|FxiOS|EdgiOS|OPiOS/.test(ua);
}

export function shouldRegisterSw(): boolean {
  if (typeof window === "undefined" || !("serviceWorker" in navigator)) return false;
  if (isDesktopApp()) return false;
  if (location.protocol === "file:") return false;
  const host = location.hostname;
  return location.protocol === "https:" || host === "localhost" || host === "127.0.0.1" || host === "[::1]";
}

export function initPwa(): void {
  if (typeof window === "undefined") return;
  window.addEventListener("beforeinstallprompt", (e) => {
    e.preventDefault();
    deferredPrompt = e as BeforeInstallPromptEvent;
    notify();
  });
  window.addEventListener("appinstalled", () => {
    deferredPrompt = null;
    notify();
  });
  if (shouldRegisterSw()) {
    navigator.serviceWorker.register("/sw.js").catch(() => undefined);
  }
}

export async function triggerInstall(): Promise<boolean> {
  if (!deferredPrompt) return false;
  const ev = deferredPrompt;
  deferredPrompt = null;
  notify();
  await ev.prompt();
  const choice = await ev.userChoice.catch(() => ({ outcome: "dismissed" as const }));
  return choice.outcome === "accepted";
}

export function usePwaInstall(): { standalone: boolean; desktop: boolean; canPrompt: boolean; iosSafari: boolean } {
  const [, setTick] = useState(0);
  useEffect(() => {
    const fn = () => setTick((t) => t + 1);
    subs.add(fn);
    const mq = typeof matchMedia === "function" ? matchMedia("(display-mode: standalone)") : null;
    mq?.addEventListener("change", fn);
    return () => {
      subs.delete(fn);
      mq?.removeEventListener("change", fn);
    };
  }, []);
  return {
    standalone: isStandalone(),
    desktop: isDesktopApp(),
    canPrompt: !!deferredPrompt,
    iosSafari: isIosSafari(),
  };
}
