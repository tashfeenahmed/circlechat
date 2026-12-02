// SPDX-License-Identifier: AGPL-3.0-only
// Provider logo tile for the mailbox wizard and connected mailbox card.
// Real SVG logos sit un-recoloured at 28 px inside a 44 px white rounded tile;
// Fastmail uses a neutral mail icon on a tinted tile (per its brand terms); Other uses the server icon.
import type { MailProvider } from "./mailProviders.ts";
import { Icon } from "./ui.tsx";

export function MailProviderLogo({ provider }: { provider: MailProvider }) {
  if (provider.logo) {
    return (
      <span className="mb-prov-tile logo" title={provider.name}>
        <img src={provider.logo} alt={provider.name} width={28} height={28} draggable={false} />
      </span>
    );
  }
  if (provider.id === "fastmail") {
    return (
      <span className="mb-prov-tile tinted" role="img" aria-label={provider.name} title={provider.name}>
        <Icon n="mail" />
      </span>
    );
  }
  return (
    <span className="mb-prov-tile neutral" role="img" aria-label={provider.name} title={provider.name}>
      <Icon n="server" />
    </span>
  );
}
