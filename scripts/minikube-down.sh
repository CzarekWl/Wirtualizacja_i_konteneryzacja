#!/usr/bin/env bash

set -euo pipefail

YES=false
for arg in "$@"; do
  case "$arg" in
    -y|--yes)
      YES=true
      ;;
    -h|--help)
      echo "Usage: $0 [--yes]"
      echo "Deletes the Minikube cluster (profile: \${K8S_CONTEXT:-jobs})."
      echo "WARNING: This permanently deletes OpenBao Raft PVC data and all stored secrets."
      echo "Take a Raft snapshot first with 'pnpm openbao:snapshot'."
      exit 0
      ;;
    *)
      echo "Unknown argument: $arg" >&2
      echo "Usage: $0 [--yes]" >&2
      exit 1
      ;;
  esac
done

command -v minikube >/dev/null || { echo "Missing required tool: minikube" >&2; exit 1; }

K8S_CONTEXT="${K8S_CONTEXT:-jobs}"

cat >&2 <<EOF
WARNING: Deleting Minikube profile '${K8S_CONTEXT}' permanently destroys the entire cluster,
INCLUDING:
  - the 'openbao' namespace and Raft PVC (data-openbao-0) with all stored secrets, policies, and auth config
  - PostgreSQL and RabbitMQ persistent volumes in namespace 'jobs'

To back up OpenBao before deleting the cluster, run:
  pnpm openbao:snapshot

To pause the cluster while preserving all persistent data, run instead:
  minikube stop -p ${K8S_CONTEXT}
EOF

if [[ "$YES" != "true" ]]; then
  if [[ ! -t 0 ]]; then
    echo "" >&2
    echo "Aborted: confirmation required in non-interactive mode (re-run with '--yes' to confirm)." >&2
    exit 1
  fi
  echo "" >&2
  IFS= read -r -p "Type 'delete' to permanently delete Minikube profile '${K8S_CONTEXT}': " reply
  if [[ "$reply" != "delete" ]]; then
    echo "Aborted." >&2
    exit 1
  fi
fi

minikube delete -p "$K8S_CONTEXT"
