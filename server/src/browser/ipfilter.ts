// SPDX-License-Identifier: AGPL-3.0-only
// Server-side network address and URL filter for agent browsers and website logins.
// Uses the shared IP blocklist in server/src/watch.ts as the single source of truth
// (browser/ipfilter.mjs stays self-contained for the browser proxy container image).
import { isIP } from "node:net";
import { isBlockedIp } from "../watch.ts";

export { isBlockedIp };

const BLOCKED_HOST_EXACT = new Set([
  "localhost",
  "host.docker.internal",
  "gateway.docker.internal",
  "metadata.google.internal",
  "metadata",
  "instance-data",
  "egress",
  "bproxy",
  "ip6-localhost",
  "ip6-loopback",
]);

const BLOCKED_HOST_SUFFIXES = [".localhost", ".local", ".localdomain", ".internal", ".home.arpa", ".lan"];

export function isBlockedIpv4(ip: string): boolean {
  const clean = String(ip ?? "").trim();
  return isIP(clean) === 4 ? isBlockedIp(clean) : true;
}

export function isBlockedIpv6(ip: string): boolean {
  const clean = String(ip ?? "").trim().replace(/^\[|\]$/g, "").split("%")[0];
  return isIP(clean) === 6 ? isBlockedIp(clean) : true;
}

/** Normalize a hostname: lowercase, strip brackets and trailing dot. */
export function normalizeHost(raw: string): string {
  return String(raw ?? "")
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/, "");
}

/** Returns true if a hostname or IP literal is forbidden before even doing DNS lookup. */
export function isBlockedHost(raw: string): boolean {
  const host = normalizeHost(raw);
  if (!host || host.length > 253) return true;
  if (/[\s/\\@#?]/.test(host)) return true;

  const ipVer = isIP(host.split("%")[0]);
  if (ipVer === 4 || ipVer === 6) return isBlockedIp(host);
  if (/^(0x[0-9a-f]+|0[0-7]+|\d+)(\.(0x[0-9a-f]+|0[0-7]+|\d+))*$/i.test(host)) return true;

  if (BLOCKED_HOST_EXACT.has(host)) return true;
  for (const sfx of BLOCKED_HOST_SUFFIXES) {
    if (host.endsWith(sfx)) return true;
  }
  // Single-label names (e.g. Docker container names, "metadata") are never public internet hosts
  if (!host.includes(".")) return true;
  return false;
}

/** Check whether a host matches a workspace egress allowlist (e.g. "github.com", "*.npmjs.org"). */
export function matchesAllowlist(rawHost: string, allowlist: string[]): boolean {
  const host = normalizeHost(rawHost);
  if (!host) return false;
  return allowlist.some((raw) => {
    const a = normalizeHost(raw);
    if (!a) return false;
    if (a.startsWith("*.")) {
      const base = a.slice(2);
      return host === base || host.endsWith("." + base);
    }
    return host === a;
  });
}

/** Check whether a page host matches a saved login host (exact or subdomain). */
export function loginHostMatches(pageHost: string, loginHost: string): boolean {
  const page = normalizeHost(pageHost);
  const target = normalizeHost(loginHost);
  if (!page || !target) return false;
  return page === target || page.endsWith("." + target);
}

/** Validate a top-level browser navigation URL. Only http: and https: to public hosts are allowed. */
export function validateNavUrl(
  raw: string,
  opts: { egressMode?: "open" | "none" | "allowlist"; egressAllow?: string[]; testAllowHosts?: string[] } = {},
): { ok: true; url: string; host: string } | { ok: false; error: string } {
  const s = String(raw ?? "").trim();
  if (!s || s.length > 8192) return { ok: false, error: "URL is required" };
  let url: URL;
  try {
    url = new URL(s);
  } catch {
    return { ok: false, error: "URL must start with https:// or http://" };
  }
  const proto = url.protocol.toLowerCase();
  if (proto !== "http:" && proto !== "https:") {
    return { ok: false, error: `Navigation to ${proto} URLs is blocked` };
  }
  const host = normalizeHost(url.hostname);
  const bypassHosts = opts.testAllowHosts ? new Set(opts.testAllowHosts.map(normalizeHost)) : null;
  if (!bypassHosts?.has(host) && isBlockedHost(host)) {
    return { ok: false, error: `Blocked address: ${host} is not on the public internet` };
  }
  if (opts.egressMode === "none") {
    return { ok: false, error: "Browser is unavailable because agent network access is set to none" };
  }
  if (opts.egressMode === "allowlist" && !bypassHosts?.has(host) && !matchesAllowlist(host, opts.egressAllow ?? [])) {
    return { ok: false, error: `Blocked: ${host} is not on this workspace's allow list` };
  }
  return { ok: true, url: url.toString(), host };
}
