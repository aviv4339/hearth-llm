FROM oven/bun:1.3.11-slim
RUN apt-get update \
  && apt-get install -y --no-install-recommends python3-venv ca-certificates \
  && rm -rf /var/lib/apt/lists/* \
  && python3 -m venv /opt/hf \
  && /opt/hf/bin/pip install --no-cache-dir huggingface_hub==2.8.0
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile
COPY . .
RUN bun run build
CMD ["bun", "run", "server/index.ts"]
