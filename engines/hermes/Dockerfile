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
# What people ask agents for most: read a PDF, draw a chart, make Office files, open a zip, run Python tests.
# Without this every agent installed it again in its own folder while somebody waited (about 550 MB each).
# The .pth line puts these last, so they never replace a package that Hermes brings itself.
RUN apt-get update -qq && apt-get install -y -qq --no-install-recommends zip unzip jq poppler-utils python3-pip python3-venv >/dev/null && rm -rf /var/lib/apt/lists/*
RUN set -e; python="$(command -v python3)"; "$python" -m venv /tmp/v; \
  /tmp/v/bin/pip install -q --no-cache-dir --disable-pip-version-check --target /opt/cc-tools \
    matplotlib==3.11.2 pandas==3.1.2 openpyxl==3.1.5 xlsxwriter==3.3.7 python-docx==1.2.0 python-pptx==1.0.2 pytest==9.2.0; \
  /tmp/v/bin/pip install -q --no-cache-dir --disable-pip-version-check --no-deps --target /opt/cc-tools pymupdf==2.3; \
  rm -rf /tmp/v; \
  echo /opt/cc-tools > "$("$python" -c 'import sysconfig; print(sysconfig.get_path("purelib"))')/zz-cc-tools.pth"; \
  printf '#!/bin/sh\nexec python3 -m pytest "$@"\n' > /usr/local/bin/pytest; chmod 755 /usr/local/bin/pytest; \
  python3 -c "import pymupdf, matplotlib, pandas, openpyxl, xlsxwriter, docx, pptx, pytest"
# what an agent installs goes to its own home folder and stays there
ENV PIP_BREAK_SYSTEM_PACKAGES=1 NPM_CONFIG_PREFIX=/home/agent/.local PATH=$PATH:/home/agent/.local/bin
ENV HOME=/home/agent HERMES_HOME=/var/lib/hermes/home HERMES_WRITE_SAFE_ROOT=/home/agent XDG_RUNTIME_DIR=/tmp/hermes-runtime
LABEL circlechat.engine="hermes" circlechat.engine.version="${HERMES_VERSION}"
WORKDIR /home/agent/work
CMD ["cc-hermes-acp"]
