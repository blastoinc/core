FROM python:3.12-slim
LABEL org.opencontainers.image.source="https://github.com/blastoinc/core"
RUN apt-get update && apt-get install -y --no-install-recommends \
    git ca-certificates curl unzip xz-utils zip libglu1-mesa \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /build
COPY pyproject.toml README.md LICENSE ./
COPY blasto_node blasto_node
COPY agent_foreman agent_foreman
RUN pip install --no-cache-dir . && useradd -m -d /workspace worker
COPY cloudflare/container/start.sh /start.sh
USER worker
WORKDIR /workspace
ENV PATH="/workspace/flutter/bin:${PATH}" CI=true
RUN git clone --depth 1 --branch stable https://github.com/flutter/flutter.git flutter \
    && flutter --version && dart --version
CMD ["sh", "/start.sh"]
