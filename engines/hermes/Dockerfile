# SPDX-License-Identifier: AGPL-3.0-only
# Hermes Agent (Nous Research, MIT) speaking ACP on stdio, built on the official image.
ARG HERMES_VERSION=v0.23.1
FROM nousresearch/hermes-agent:${HERMES_VERSION}
ARG HERMES_VERSION=v0.23.1
ENTRYPOINT []
COPY cc-hermes-acp /usr/local/bin/cc-hermes-acp
RUN chmod 755 /usr/local/bin/cc-hermes-acp && mkdir -p /var/lib/hermes && chmod 1777 /var/lib/hermes
# The official image holds compiled files for the Python packages, but not for Hermes' own code, and Hermes may
# not write any while it runs. So it compiled its own code at every start, once per process. A failure here
# only costs speed: the build goes on and says how many files there are.
RUN python="${HERMES_PYTHON:-python3}"; \
  "$python" -m compileall -q -j 0 --invalidation-mode unchecked-hash -x '/(node_modules|tests|uv-cache)/' \
    /opt/hermes "$("$python" -c 'import sysconfig; print(sysconfig.get_path("stdlib"))')" >/dev/null || true; \
  echo "compiled files of Hermes: $(find /opt/hermes/hermes_cli /opt/hermes/gateway /opt/hermes/agent -name '*.pyc' | wc -l)"
# Usual tools for code and files that the official image doesn't have. They belong to Debian's Python:
# the first python3 on the path is Hermes' own, without pip.
RUN apt-get update && apt-get install -y --no-install-recommends python3-pip python3-venv python3-pytest zip unzip jq \
 && rm -rf /var/lib/apt/lists/*
# what an agent installs goes to its own home folder and stays there
ENV PIP_BREAK_SYSTEM_PACKAGES=1 NPM_CONFIG_PREFIX=/home/agent/.local PATH=$PATH:/home/agent/.local/bin
ENV HOME=/home/agent HERMES_HOME=/var/lib/hermes/home HERMES_WRITE_SAFE_ROOT=/home/agent XDG_RUNTIME_DIR=/tmp/hermes-runtime
LABEL circlechat.engine="hermes" circlechat.engine.version="${HERMES_VERSION}"
WORKDIR /home/agent/work
CMD ["cc-hermes-acp"]
