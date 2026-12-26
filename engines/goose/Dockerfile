# SPDX-License-Identifier: AGPL-3.0-only
FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates bzip2 libxcb1 libdbus-1-3 git ripgrep \
   python3 python3-pip python3-venv python3-pytest zip unzip jq \
 && rm -rf /var/lib/apt/lists/*
RUN curl -fsSL https://github.com/block/goose/releases/download/stable/download_cli.sh | CONFIGURE=false GOOSE_BIN_DIR=/usr/local/bin bash
LABEL circlechat.engine="goose"
# what an agent installs goes to its own home folder and stays there
ENV HOME=/home/agent PIP_BREAK_SYSTEM_PACKAGES=1 PATH=/home/agent/.local/bin:$PATH
WORKDIR /home/agent/work
CMD ["goose", "acp"]
