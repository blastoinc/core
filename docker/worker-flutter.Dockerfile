FROM python:3.12-slim AS build
WORKDIR /src
COPY pyproject.toml setup.py README.md LICENSE ./
COPY blasto_node blasto_node
COPY agent_foreman agent_foreman
RUN python -m pip install --no-cache-dir --no-compile --prefix=/opt/blasto . && \
    python -m compileall -q -b /opt/blasto && \
    find /opt/blasto \( -name '*.py' -o -name '*.py[ix]' \) -delete

FROM python:3.12-slim
LABEL org.opencontainers.image.source="https://github.com/blastoinc/core"
RUN apt-get update && apt-get install -y --no-install-recommends \
    git ca-certificates curl unzip xz-utils zip libglu1-mesa \
    && rm -rf /var/lib/apt/lists/*
RUN useradd -m -d /workspace worker
COPY --from=build /opt/blasto/ /usr/local/
COPY cloudflare/container/start.sh /start.sh
USER worker
WORKDIR /workspace
ENV PATH="/workspace/flutter/bin:${PATH}" CI=true
RUN git clone --depth 1 --branch stable https://github.com/flutter/flutter.git flutter \
    && flutter --version && dart --version
CMD ["sh", "/start.sh"]
