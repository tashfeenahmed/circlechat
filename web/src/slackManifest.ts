// SPDX-License-Identifier: AGPL-3.0-only
// The Slack app for the manual bridge (Socket Mode, for self-hosted workspaces). Slack opens
// its "Create an app" page with these settings filled in, so only two tokens are left to paste.
export const SLACK_MANIFEST = {
  _metadata: { major_version: 2, minor_version: 1 },
  display_information: { name: "CircleChat", description: "Joins a Slack channel to a CircleChat chat.", background_color: "#111111" },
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

export const slackManifestUrl = (): string => `https://api.slack.com/apps?new_app=1&manifest_json=${encodeURIComponent(JSON.stringify(SLACK_MANIFEST))}`;
