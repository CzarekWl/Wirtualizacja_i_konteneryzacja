#!/usr/bin/env bash

set -euo pipefail

K8S_CONTEXT="${K8S_CONTEXT:-jobs}"
K8S_NAMESPACE="${K8S_NAMESPACE:-jobs}"
MONITORING_ENABLED="${MONITORING_ENABLED:-true}"

for tool in minikube kubectl docker terraform; do
  command -v "$tool" >/dev/null || { echo "Missing required tool: $tool" >&2; exit 1; }
done
docker info >/dev/null 2>&1 || { echo "Docker daemon is not running" >&2; exit 1; }
[ -f .env ] || { echo "Missing .env (copy .env.example and fill it in)" >&2; exit 1; }

minikube start -p "$K8S_CONTEXT" --driver=docker \
  --cpus="${MINIKUBE_CPUS:-2}" --memory="${MINIKUBE_MEMORY:-6144}"

kubectl --context "$K8S_CONTEXT" wait --for=condition=Ready node --all --timeout=200s

# Build directly inside Minikube's Docker daemon so `:local` tags always update in place.
eval "$(minikube -p "$K8S_CONTEXT" docker-env)"
docker build -f apps/api/Dockerfile -t jobs-api:local .
docker build -f apps/worker/Dockerfile -t jobs-worker:local .
API_IMAGE_DIGEST="$(docker image inspect -f '{{.Id}}' jobs-api:local)"
WORKER_IMAGE_DIGEST="$(docker image inspect -f '{{.Id}}' jobs-worker:local)"

tf_vars=(
  -var="kube_context=${K8S_CONTEXT}"
  -var="namespace=${K8S_NAMESPACE}"
  -var="monitoring_enabled=${MONITORING_ENABLED}"
  -var="api_image_digest=${API_IMAGE_DIGEST}"
  -var="worker_image_digest=${WORKER_IMAGE_DIGEST}"
)

terraform -chdir=terraform init -input=false
# Create the namespace first so credentials go straight into a Kubernetes Secret, never into tfstate.
terraform -chdir=terraform apply -input=false -auto-approve -target=kubernetes_namespace_v1.jobs "${tf_vars[@]}"
K8S_CONTEXT="$K8S_CONTEXT" K8S_NAMESPACE="$K8S_NAMESPACE" bash scripts/k8s-secrets.sh
terraform -chdir=terraform apply -input=false -auto-approve "${tf_vars[@]}"

echo ""
echo "Stack is ready in namespace '${K8S_NAMESPACE}' (context '${K8S_CONTEXT}')."
echo "  API:        kubectl --context ${K8S_CONTEXT} -n ${K8S_NAMESPACE} port-forward svc/api 8080:3000"
echo "  RabbitMQ:   kubectl --context ${K8S_CONTEXT} -n ${K8S_NAMESPACE} port-forward svc/rabbitmq 15672:15672"
if [[ "$MONITORING_ENABLED" == "true" ]]; then
  echo "  Prometheus: kubectl --context ${K8S_CONTEXT} -n monitoring port-forward svc/kube-prometheus-stack-prometheus 9090:9090"
fi
