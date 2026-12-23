FROM python:3.12-slim
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /build
COPY pyproject.toml README.md LICENSE ./
COPY blasto_node blasto_node
COPY agent_foreman agent_foreman
RUN pip install --no-cache-dir . && useradd -m -d /workspace worker
COPY cloudflare/container/start.sh /start.sh
USER worker
WORKDIR /workspace
CMD ["sh", "/start.sh"]
