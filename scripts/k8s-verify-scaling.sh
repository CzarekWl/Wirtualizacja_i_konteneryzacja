#!/usr/bin/env bash
set -euo pipefail

kubectl_args=(--context jobs --namespace jobs-helm-test)
helm_args=(--kube-context jobs --namespace jobs-helm-test)

cluster() {
  kubectl "${kubectl_args[@]}" "$@"
}

dependencies() {
  cluster get deployment/api statefulset/postgres statefulset/rabbitmq \
    service/api service/postgres service/postgres-headless service/rabbitmq service/rabbitmq-headless \
    configmap/jobs-config configmap/postgres-init pvc/postgres-data-postgres-0 pvc/rabbitmq-data-rabbitmq-0 \
    -o jsonpath='{range .items[*]}{.metadata.uid}{" "}{.spec}{" "}{.data}{"\n"}{end}' | LC_ALL=C sort
}

ready_workers() {
  cluster rollout status deployment/worker --timeout=3m
  cluster wait --for=condition=Ready pod -l app=worker --timeout=2m
  cluster get pods -l app=worker -o wide
  local addresses
  addresses=$(cluster get pods -l app=worker -o jsonpath='{.items[*].status.podIP}')
  read -ra worker_ips <<< "$addresses"
  if [[ ${#worker_ips[@]} != "$1" ]]; then
    echo "Expected $1 worker pods" >&2
    exit 1
  fi
}

# Only upgrade the default K8S-7 installation described in the chart README.
installed=$(helm get manifest jobs "${helm_args[@]}")
expected=$(helm template jobs helm/jobs --namespace jobs-helm-test)
if ! diff -Bq <(printf "%s\n" "$installed") <(printf "%s\n" "$expected"); then
  echo "Release differs from the default chart. Check the release and replica count." >&2
  exit 1
fi

ready_workers 3
before=$(dependencies)
helm upgrade jobs helm/jobs "${helm_args[@]}" --reuse-values --set worker.replicaCount=5 --wait --timeout 5m
ready_workers 5
after=$(dependencies)
diff -u <(echo "$before") <(echo "$after")
echo "API, PostgreSQL and RabbitMQ resource checks passed."

cluster exec -i deployment/api -- /nodejs/bin/node --input-type=module-typescript - "${worker_ips[@]}" \
  < apps/api/scripts/verify-scaling.ts
