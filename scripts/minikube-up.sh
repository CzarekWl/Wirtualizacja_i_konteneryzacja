#!/usr/bin/env bash

set -euo pipefail

for tool in minikube kubectl docker; do
  command -v "$tool" >/dev/null || { echo "Missing required tool: $tool" >&2; exit 1; }
done
docker info >/dev/null 2>&1 || { echo "Docker daemon is not running" >&2; exit 1; }

# shortcut: --ports is applied only when the profile is created
# existing profile keeps its old mapping run `minikube delete -p jobs` to recreate it.
# Host 3000 maps to node 30000, the NodePort used by the API Service later.
minikube start -p jobs --driver=docker \
  --cpus="${MINIKUBE_CPUS:-2}" --memory="${MINIKUBE_MEMORY:-4096}" \
  --ports=3000:30000

docker port jobs 30000/tcp >/dev/null 2>&1 ||
  echo "Warning: port 3000 is not mapped; run 'pnpm k8s:down' and 'pnpm k8s:up' to recreate the profile" >&2

kubectl --context jobs wait --for=condition=Ready node --all --timeout=200s
kubectl --context jobs get nodes
