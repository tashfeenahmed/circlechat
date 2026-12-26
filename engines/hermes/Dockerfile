# SPDX-License-Identifier: AGPL-3.0-only
# Hermes Agent (Nous Research, MIT) speaking ACP on stdio, built on the official image.
ARG HERMES_VERSION=v0.23.1
FROM nousresearch/hermes-agent:${HERMES_VERSION}
ARG HERMES_VERSION=v0.23.1
ENTRYPOINT []
COPY cc-hermes-acp /usr/local/bin/cc-hermes-acp
RUN chmod 755 /usr/local/bin/cc-hermes-acp && mkdir -p /var/lib/hermes && chmod 1777 /var/lib/hermes
# The official image has no compiled Python files and never writes any, so Hermes compiled itself on every
# start, once for ACP and once for its gateway. That was most of the wait after a restart.
RUN python="${HERMES_PYTHON:-python3}"; \
  "$python" -m compileall -q -j 0 --invalidation-mode unchecked-hash -x '/(node_modules|tests|uv-cache)/' \
    /opt/hermes "$("$python" -c 'import sysconfig; print(sysconfig.get_path("stdlib"))')" >/dev/null || true
ENV HOME=/home/agent HERMES_HOME=/var/lib/hermes/home HERMES_WRITE_SAFE_ROOT=/home/agent XDG_RUNTIME_DIR=/tmp/hermes-runtime
LABEL circlechat.engine="hermes" circlechat.engine.version="${HERMES_VERSION}"
WORKDIR /home/agent/work
CMD ["cc-hermes-acp"]
