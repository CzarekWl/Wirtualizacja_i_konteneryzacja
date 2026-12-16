#!/usr/bin/env bash

set -euo pipefail

kubectl_args=(--context "${K8S_CONTEXT:-jobs}" -n "${MONITORING_NAMESPACE:-monitoring}")
case "${1:-}" in
  grafana)
    service=kube-prometheus-stack-grafana
    port="${GRAFANA_PORT:-3001}"
    target=80
    credentials=$(kubectl "${kubectl_args[@]}" get secret "$service" \
      -o go-template='{{index .data "admin-user" | base64decode}}{{"\n"}}{{index .data "admin-password" | base64decode}}')
    printf 'Grafana: http://127.0.0.1:%s/d/jobs-live/jobs-live\n' "$port"
    printf 'Username: %s\nPassword: %s\n' "${credentials%%$'\n'*}" "${credentials#*$'\n'}"
    ;;
  prometheus)
    service=kube-prometheus-stack-prometheus
    port=9090
    target=9090
    printf 'Prometheus: http://127.0.0.1:%s\n' "$port"
    ;;
  *)
    echo "Usage: $0 {grafana|prometheus}" >&2
    exit 1
    ;;
esac

exec kubectl "${kubectl_args[@]}" port-forward "svc/$service" "$port:$target"
