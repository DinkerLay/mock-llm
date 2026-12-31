FROM node:22-bookworm-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    git \
    python3 \
    python3-numpy \
    python3-pytest \
  && rm -rf /var/lib/apt/lists/*

RUN npm install -g pnpm@12.21.0

WORKDIR /app
COPY package.json pnpm-lock.yaml tsconfig.json ./
RUN pnpm install --frozen-lockfile

COPY src/ ./src/
COPY scripts/ ./scripts/
COPY cassettes/.gitkeep ./cassettes/.gitkeep
RUN pnpm run build && chmod +x scripts/sync_datasets.py

ENV NODE_ENV=production \
    MOCK_LLM_HOST=0.0.0.0 \
    MOCK_LLM_PORT=4900 \
    MOCK_LLM_MODEL=mock-llm-v1 \
    MOCK_LLM_TOK_PER_SEC=200 \
    MOCK_LLM_TTFT_MS=320 \
    MOCK_LLM_PROFILE=balanced \
    MOCK_LLM_CATALOG_DIR=/app/data/catalog

VOLUME ["/app/data", "/app/cassettes"]
EXPOSE 4900

HEALTHCHECK --interval=10s --timeout=3s --start-period=5s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.MOCK_LLM_PORT || 4900) + '/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "dist/src/cli.js", "serve"]
