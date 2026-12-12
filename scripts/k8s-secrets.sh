#!/usr/bin/env bash

set -euo pipefail

[ -f .env ] || { echo "Missing .env (copy .env.example and fill it in)" >&2; exit 1; }

required_keys=(POSTGRES_USER POSTGRES_DB POSTGRES_PASSWORD RABBITMQ_USER RABBITMQ_PASSWORD)
for key in "${required_keys[@]}"; do
  grep -q "^${key}=." .env || { echo "Missing or empty ${key} in .env" >&2; exit 1; }
done

kubectl_args=(--context "${K8S_CONTEXT:-jobs}")
if [[ -n "${K8S_NAMESPACE:-}" ]]; then
  kubectl_args+=(--namespace "$K8S_NAMESPACE")
fi

apply_configmap=${K8S_APPLY_CONFIGMAP:-true}
case "$apply_configmap" in
  true|false) ;;
  *) echo "K8S_APPLY_CONFIGMAP must be true or false" >&2; exit 1 ;;
esac

# Credentials go through a process substitution, not --from-literal, so they never appear in `ps`.
kubectl "${kubectl_args[@]}" create secret generic jobs-secrets \
  --from-env-file=<(grep -E '^(POSTGRES|RABBITMQ)_(USER|DB|PASSWORD)=' .env) \
  --dry-run=client -o yaml | kubectl "${kubectl_args[@]}" apply -f -

if [[ "$apply_configmap" == true ]]; then
  kubectl "${kubectl_args[@]}" apply -f k8s/configmap.yaml
fi
