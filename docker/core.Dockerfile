FROM python:3.12-slim AS build
WORKDIR /src
COPY pyproject.toml setup.py README.md LICENSE ./
COPY blasto_node blasto_node
COPY agent_foreman agent_foreman
RUN python -m pip install --no-cache-dir --no-compile --prefix=/opt/blasto '.[mysql]' && \
    python -m compileall -q -b /opt/blasto && \
    find /opt/blasto \( -name '*.py' -o -name '*.py[ix]' \) -delete

FROM node:22-bookworm-slim AS cli
RUN npm install --global --prefix /opt/cli @anthropic-ai/claude-code @openai/codex @google/gemini-cli

# Compile the storage helper with one fixed version of the Blasto compiler.
FROM rust:1.88-slim-bookworm AS native
ARG BLASTO_COMMIT=0d6d837413cde92888ce3a6a996b138e60a233a9
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /compiler
RUN git init -q && git fetch -q --depth 1 https://github.com/blastoinc/blasto.git "$BLASTO_COMMIT" && \
    git checkout -q FETCH_HEAD && cargo build --release --locked
COPY blasto_node/blasto/storage /build/storage
RUN target/release/blasto test /build/storage/main.blasto && \
    target/release/blasto build /build/storage/main.blasto --release -o /build/blasto-storage

FROM python:3.12-slim AS runtime
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates tzdata && \
    rm -rf /var/lib/apt/lists/* && useradd -m -u 1000 blasto && mkdir /data && chown blasto /data
COPY --from=build /opt/blasto/ /usr/local/
USER blasto
WORKDIR /data
RUN git init -q && git -c user.name=Blasto -c user.email=node@blasto.dev commit -q --allow-empty -m init && \
    printf '%s\n' '{"providers":{"codex":{},"claude":{}}}' >queue.json
ENTRYPOINT ["blasto"]
CMD ["ui","--host","0.0.0.0","--port","8765"]

FROM runtime AS worker
COPY --from=cli /usr/local/bin/node /usr/local/bin/node
COPY --from=cli /opt/cli /opt/cli
ENV PATH="/opt/cli/bin:${PATH}"

FROM runtime AS core
COPY --from=native /build/blasto-storage /usr/local/bin/blasto-storage
