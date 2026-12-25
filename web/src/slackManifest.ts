// SPDX-License-Identifier: AGPL-3.0-only
// Slack apps for self-hosted workspaces (Socket Mode, no public address needed). Slack opens its
// "Create an app" page with these settings filled in, so only two tokens are left to paste.

/** Answers mentions in the channels an admin chose, and direct messages. It reads nothing else. */
export const SLACK_AGENT_MANIFEST = {
  _metadata: { major_version: 2, minor_version: 1 },
  display_information: { name: "CircleChat", description: "Ask your CircleChat agent in Slack.", background_color: "#111111" },
  features: {
    app_home: { home_tab_enabled: false, messages_tab_enabled: true, messages_tab_read_only_enabled: false },
    bot_user: { display_name: "CircleChat", always_online: true },
  },
  oauth_config: {
    scopes: { bot: ["app_mentions:read", "channels:join", "channels:read", "chat:write", "chat:write.customize", "groups:read", "im:history", "users:read"] },
  },
  settings: {
    event_subscriptions: { bot_events: ["app_mention", "app_uninstalled", "message.im", "tokens_revoked"] },
    interactivity: { is_enabled: false },
    org_deploy_enabled: false,
    socket_mode_enabled: true,
    token_rotation_enabled: false,
  },
};

/** Mirrors every message of one channel, so it must read that channel. */
export const SLACK_MANIFEST = {
  _metadata: { major_version: 2, minor_version: 1 },
  display_information: { name: "CircleChat mirror", description: "Joins a Slack channel to a CircleChat chat.", background_color: "#111111" },
  features: { bot_user: { display_name: "CircleChat", always_online: true } },
  oauth_config: {
    scopes: {
      bot: ["channels:history", "channels:join", "channels:read", "chat:write", "chat:write.customize", "groups:history", "groups:read", "users:read"],
    },
  },
  settings: {
    event_subscriptions: { bot_events: ["message.channels", "message.groups"] },
    interactivity: { is_enabled: false },
    org_deploy_enabled: false,
    socket_mode_enabled: true,
    token_rotation_enabled: false,
  },
};

export const slackManifestUrl = (manifest: object): string => `https://api.slack.com/apps?new_app=1&manifest_json=${encodeURIComponent(JSON.stringify(manifest))}`;
