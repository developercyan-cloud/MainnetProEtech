FROM node:22-bookworm-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends curl ca-certificates \
 && rm -rf /var/lib/apt/lists/* \
 && curl -L https://foundry.paradigm.xyz | bash \
 && /root/.foundry/bin/foundryup --install v1.10.1

ENV PATH="/root/.foundry/bin:${PATH}"
ENV FOUNDRY_VERSION=v1.10.1
WORKDIR /app

COPY package.json ./
RUN npm install --omit=dev

COPY server.js ./server.js
COPY block-archive.js ./block-archive.js
COPY anvil-state-persistence.js ./anvil-state-persistence.js
COPY anvil-start.js ./anvil-start.js
COPY rpc-batch.js ./rpc-batch.js
COPY recovery-write-guard.js ./recovery-write-guard.js
COPY write-gate.js ./write-gate.js
COPY archive-recovery-audit.js ./archive-recovery-audit.js
COPY anvil-rpc-timeouts.js ./anvil-rpc-timeouts.js
COPY README.md ./README.md

ENV NODE_ENV=production
ENV PORT=3000
ENV ANVIL_HOST=127.0.0.1
ENV ANVIL_PORT=8545
ENV CHAIN_ID=1
ENV DATA_DIR=/data

EXPOSE 3000
CMD ["node", "server.js"]
