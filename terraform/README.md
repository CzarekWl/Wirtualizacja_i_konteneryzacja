# Terraform deployment

Terraform installs the local chart from `../helm/jobs`. The `namespace` and
`release_name` inputs are configurable; the defaults are `jobs`. The
`worker_replicas` input defaults to the chart's three workers and must be a
positive integer.

The chart relies on OpenBao (deployed independently via `terraform/openbao/`)
and the public `openbao-ca` ConfigMap in its release namespace to inject
credentials at pod startup. It does not create credentials, and Terraform does
not manage them. The namespace must exist before `scripts/openbao-tls.sh` can
sync the `openbao-ca` ConfigMap into it, so bootstrap the Terraform-managed
namespace first. See [docs/openbao/README.md](../docs/openbao/README.md) for
the full OpenBao setup workflow. Both Terraform commands below use the same
`terraform/` working directory and state.

For the local deployment, from the repository root, start the Minikube `jobs`
profile with its agreed memory allocation and prepare the local images. Ensure
the ignored `.env` file contains the required credentials:

```sh
minikube -p jobs start --memory=6144
docker build -f apps/api/Dockerfile -t jobs-api:local .
docker build -f apps/worker/Dockerfile -t jobs-worker:local .
minikube -p jobs image load jobs-api:local
minikube -p jobs image load jobs-worker:local
```

Initialize Terraform and create only the namespace first. This targeted apply
uses the same state as the full deployment; do not create the namespace
manually:

```sh
terraform -chdir=terraform init
terraform -chdir=terraform apply \
  -target=kubernetes_namespace_v1.jobs \
  -var="kube_context=jobs" \
  -var="namespace=jobs" \
  -var="release_name=jobs"
```

Sync the public OpenBao CA ConfigMap (`openbao-ca`) into that namespace and
ensure OpenBao is unsealed and populated (`pnpm openbao:unseal`,
`pnpm openbao:configure`, `pnpm openbao:secrets`):

```sh
K8S_CONTEXT=jobs \
JOBS_NAMESPACE=jobs \
  bash scripts/openbao-tls.sh
```

Review the plan, then deploy and scale the release through Terraform:

```sh
terraform -chdir=terraform plan \
  -var="kube_context=jobs" \
  -var="namespace=jobs" \
  -var="release_name=jobs" \
  -var="worker_replicas=2"
terraform -chdir=terraform apply \
  -var="kube_context=jobs" \
  -var="namespace=jobs" \
  -var="release_name=jobs" \
  -var="worker_replicas=2"

terraform -chdir=terraform apply \
  -var="kube_context=jobs" \
  -var="namespace=jobs" \
  -var="release_name=jobs" \
  -var="worker_replicas=3"
```

Check the release and resources with `helm list -A` and
`kubectl --context jobs get all,pvc -n jobs`. Terraform waits
for the chart resources during apply. Inspect readiness and replica counts
with:

```sh
kubectl --context jobs rollout status deployment/api -n jobs
kubectl --context jobs rollout status deployment/worker -n jobs
kubectl --context jobs get statefulsets,pods -n jobs
```

After verification, destroy both the release and namespace using the same
state and input values. The dependency ensures Terraform removes the release
before the namespace; no `helm uninstall` or namespace deletion is required:

```sh
terraform -chdir=terraform destroy \
  -var="kube_context=jobs" \
  -var="namespace=jobs" \
  -var="release_name=jobs" \
  -var="worker_replicas=3"
helm list -A
kubectl --context jobs get namespaces
```

Credentials must remain in OpenBao (and the ignored `.env` file for local
Docker Compose). Do not add them to Kubernetes Secrets, Terraform inputs,
state, or committed tfvars files.
