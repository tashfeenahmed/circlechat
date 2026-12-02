// SPDX-License-Identifier: AGPL-3.0-only
// Network address and URL filter for agent browsers.
// Refuses loopback, private, link-local, CGNAT, multicast, metadata, reserved,
// internal Docker/local hostnames, and non-HTTP(S) schemes.
import { isIP } from "node:net";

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

function parseIpv4(ip) {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let num = 0;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    if (p.length > 1 && p.startsWith("0")) return null;
    const n = Number(p);
    if (n < 0 || n > 255) return null;
    num = (num * 256) + n;
  }
  return num >>> 0;
}

function inCidr4(num, base, prefix) {
  const mask = prefix === 0 ? 0 : (~0 << (32 - prefix)) >>> 0;
  return (num & mask) === (base & mask);
}

const BLOCKED_V4 = [
  [0x00000000, 8],  // 0.0.0.0/8 unspecified
  [0x0a000000, 8],  // 10.0.0.0/8 RFC1918
  [0x64400000, 10], // 100.64.0.0/10 CGNAT (RFC6598)
  [0x7f000000, 8],  // 127.0.0.0/8 loopback
  [0xa9fe0000, 16], // 169.254.0.0/16 link-local & cloud metadata
  [0xac100000, 12], // 172.16.0.0/12 RFC1918
  [0xc0000000, 24], // 192.0.0.0/24 IETF protocol assignments
  [0xc0000200, 24], // 192.0.2.0/24 TEST-NET-1
  [0xc0586300, 24], // 192.88.99.0/24 6to4 relay
  [0xc0a80000, 16], // 192.168.0.0/16 RFC1918
  [0xc6120000, 15], // 198.18.0.0/15 benchmarking
  [0xc6336400, 24], // 198.51.100.0/24 TEST-NET-2
  [0xcb007100, 24], // 203.0.113.0/24 TEST-NET-3
  [0xe0000000, 4],  // 224.0.0.0/4 multicast
  [0xf0000000, 4],  // 240.0.0.0/4 reserved & broadcast
];

export function isBlockedIpv4(ip) {
  const num = parseIpv4(ip);
  if (num === null) return true;
  for (const [base, prefix] of BLOCKED_V4) {
    if (inCidr4(num, base, prefix)) return true;
  }
  return false;
}

/** Expand an IPv6 address (with optional embedded IPv4 tail or zone id) into 8 16-bit groups. */
function parseIpv6(raw) {
  let s = String(raw).trim().toLowerCase().replace(/^\[|\]$/g, "");
  const zoneIdx = s.indexOf("%");
  if (zoneIdx >= 0) s = s.slice(0, zoneIdx);
  if (!s) return null;

  // Handle embedded IPv4 tail like ::ffff:127.0.0.1
  const lastColon = s.lastIndexOf(":");
  if (lastColon >= 0 && s.slice(lastColon + 1).includes(".")) {
    const v4 = parseIpv4(s.slice(lastColon + 1));
    if (v4 === null) return null;
    const hi = ((v4 >>> 16) & 0xffff).toString(16);
    const lo = (v4 & 0xffff).toString(16);
    s = s.slice(0, lastColon + 1) + hi + ":" + lo;
  }

  const halves = s.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  if (halves.length === 1 && left.length !== 8) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 0) return null;
  const groups = [...left, ...Array(halves.length === 2 ? missing : 0).fill("0"), ...right];
  if (groups.length !== 8) return null;
  const out = new Uint16Array(8);
  for (let i = 0; i < 8; i++) {
    if (!/^[0-9a-f]{1,4}$/.test(groups[i])) return null;
    out[i] = parseInt(groups[i], 16);
  }
  return out;
}

export function isBlockedIpv6(raw) {
  const g = parseIpv6(raw);
  if (!g) return true;

  // ::ffff:0:0/96 (IPv4-mapped) -> inspect embedded IPv4
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0xffff) {
    const v4 = `${g[6] >> 8}.${g[6] & 0xff}.${g[7] >> 8}.${g[7] & 0xff}`;
    return isBlockedIpv4(v4);
  }
  // 64:ff9b::/96 (NAT64 well-known prefix) -> inspect embedded IPv4
  if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
    const v4 = `${g[6] >> 8}.${g[6] & 0xff}.${g[7] >> 8}.${g[7] & 0xff}`;
    return isBlockedIpv4(v4);
  }
  // Only global unicast (2000::/3, i.e. first group 0x2000..0x3fff) can ever be public.
  // This automatically blocks ::/128, ::1/128, ::ffff:0:0:0/96, 100::/64, fc00::/7 (ULA),
  // fe80::/10 (link-local), fec0::/10, ff00::/8 (multicast), etc.
  if (g[0] < 0x2000 || g[0] > 0x3fff) return true;

  // Within 2000::/3, block special-purpose ranges:
  // 2001:0000::/32 (Teredo)
  if (g[0] === 0x2001 && g[1] === 0x0000) return true;
  // 2001:0002::/48 (benchmarking)
  if (g[0] === 0x2001 && g[1] === 0x0002 && g[2] === 0x0000) return true;
  // 2001:0010::/28 (ORCHID) and 2001:0020::/28 (ORCHIDv2)
  if (g[0] === 0x2001 && (g[1] & 0xfff0) === 0x0010) return true;
  // 2001:0db8::/32 (documentation)
  if (g[0] === 0x2001 && g[1] === 0x0db8) return true;
  // 2002::/16 (6to4 — embeds IPv4 in g[1], g[2])
  if (g[0] === 0x2002) {
    const v4 = `${g[1] >> 8}.${g[1] & 0xff}.${g[2] >> 8}.${g[2] & 0xff}`;
    return isBlockedIpv4(v4);
  }
  return false;
}

/** Returns true if an IP address (v4 or v6) is private, loopback, link-local, metadata, CGNAT, multicast, or invalid. */
export function isBlockedIp(raw) {
  const s = String(raw ?? "").trim().replace(/^\[|\]$/g, "");
  if (!s) return true;
  const ver = isIP(s.split("%")[0]);
  if (ver === 4) return isBlockedIpv4(s);
  if (ver === 6) return isBlockedIpv6(s);
  // Reject non-canonical IPv4 tricks (hex 0x7f000001, octal 0177.0.0.1, decimal 2130706433)
  return true;
}

/** Normalize a hostname: lowercase, strip brackets and trailing dot. */
export function normalizeHost(raw) {
  return String(raw ?? "")
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/, "");
}

/** Returns true if a hostname or IP literal is forbidden before even doing DNS lookup. */
export function isBlockedHost(raw) {
  const host = normalizeHost(raw);
  if (!host || host.length > 253) return true;
  if (/[\s/\\@#?]/.test(host)) return true;

  // IP literal (v4, v6, or non-canonical numeric like 2130706433 / 0x7f.1)
  const ipVer = isIP(host.split("%")[0]);
  if (ipVer === 4) return isBlockedIpv4(host);
  if (ipVer === 6) return isBlockedIpv6(host);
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
export function matchesAllowlist(rawHost, allowlist) {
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
export function loginHostMatches(pageHost, loginHost) {
  const page = normalizeHost(pageHost);
  const target = normalizeHost(loginHost);
  if (!page || !target) return false;
  return page === target || page.endsWith("." + target);
}

/** Validate a top-level browser navigation URL. Only http: and https: to public hosts are allowed. */
export function validateNavUrl(raw, opts = {}) {
  const s = String(raw ?? "").trim();
  if (!s || s.length > 8192) return { ok: false, error: "URL is required" };
  let url;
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
