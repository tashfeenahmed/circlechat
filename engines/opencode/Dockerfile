# SPDX-License-Identifier: AGPL-3.0-only
FROM node:24-slim
ARG OPENCODE_VERSION=1.19.5
RUN apt-get update && apt-get install -y --no-install-recommends git curl ca-certificates ripgrep \
   python3 python3-pip python3-venv python3-pytest zip unzip jq \
 && rm -rf /var/lib/apt/lists/*
RUN npm install -g "opencode-ai@${OPENCODE_VERSION}" && npm cache clean --force
LABEL circlechat.engine="opencode" circlechat.engine.version="${OPENCODE_VERSION}"
# what an agent installs goes to its own home folder and stays there
ENV HOME=/home/agent PIP_BREAK_SYSTEM_PACKAGES=1 NPM_CONFIG_PREFIX=/home/agent/.local PATH=/home/agent/.local/bin:$PATH
WORKDIR /home/agent/work
CMD ["opencode", "acp"]
