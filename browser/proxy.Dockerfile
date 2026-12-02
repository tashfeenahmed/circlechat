# SPDX-License-Identifier: AGPL-3.0-only
# Filtering forward proxy and control relay for agent browsers. No dependencies beyond Node.
FROM node:24-slim
WORKDIR /app
COPY ipfilter.mjs proxy.mjs /app/
USER node
EXPOSE 3128 3129
CMD ["node", "/app/proxy.mjs"]
