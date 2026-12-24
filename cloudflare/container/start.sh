set -eu
repo=${BLASTO_NODE_REPO:-${FOREMAN_REPO:-}}
if [ -n "$repo" ]; then
    GIT_TERMINAL_PROMPT=0 git clone --depth=1 "https://github.com/$repo.git" checkout || rm -rf checkout
fi
if [ ! -d checkout/.git ]; then
    git init checkout
    git -C checkout -c user.name=Blasto -c user.email=worker@example.invalid commit --allow-empty -m Initialize
fi
cd checkout
printf '{"max_jobs":%s}\n' "${BLASTO_NODE_MAX_JOBS:-${FOREMAN_MAX_JOBS:-1}}" > /tmp/worker.json
exec blasto-node worker --control-plane "${CORE_URL:-$FOREMAN_CONTROL_PLANE_URL}" \
    --token "${BLASTO_NODE_WORKER_TOKEN:-$FOREMAN_WORKER_TOKEN}" --node-id "${BLASTO_NODE_ID:-$FOREMAN_NODE_ID}" \
    --labels "${BLASTO_NODE_LABELS:-${FOREMAN_LABELS:-}}" --local-config /tmp/worker.json --execute
