set -eu
if [ -n "${FOREMAN_REPO:-}" ]; then
    git clone --depth=1 "https://github.com/$FOREMAN_REPO.git" checkout
else
    git init checkout
    git -C checkout -c user.name=Foreman -c user.email=worker@example.invalid commit --allow-empty -m Initialize
fi
cd checkout
printf '{"max_jobs":%s}\n' "${FOREMAN_MAX_JOBS:-1}" > /tmp/worker.json
exec agent-foreman worker --control-plane "$FOREMAN_CONTROL_PLANE_URL" \
    --token "$FOREMAN_WORKER_TOKEN" --node-id "$FOREMAN_NODE_ID" \
    --labels "${FOREMAN_LABELS:-}" --local-config /tmp/worker.json --execute
