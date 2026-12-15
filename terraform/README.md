# Terraform deployment

Terraform installs the local chart from `../helm/jobs`. The `namespace` and
`release_name` inputs are configurable; the defaults are `jobs`. The
`worker_replicas` input defaults to the chart's three workers and must be a
positive integer.

The chart requires the externally generated `jobs-secrets` Secret in its
release namespace. It does not create credentials, and Terraform does not
manage them. The namespace must exist before the Secret script can apply the
Secret, so bootstrap the Terraform-managed namespace first. Both Terraform
commands below use the same `terraform/` working directory and state.

For a clean local test namespace, from the repository root, start the Minikube
profile and prepare the local images. Ensure the ignored `.env` file contains
the required credentials. Starting Minikube directly does not apply or change
resources in the profile's default `jobs` namespace:

```sh
minikube -p jobs start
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
  -var="namespace=jobs-terraform-test" \
  -var="release_name=jobs-terraform-test"
```

Generate `jobs-secrets` in that namespace using the existing K8S-6 script.
`K8S_APPLY_CONFIGMAP=false` leaves ConfigMap creation to Helm:

```sh
K8S_CONTEXT=jobs \
K8S_NAMESPACE=jobs-terraform-test \
K8S_APPLY_CONFIGMAP=false \
  bash scripts/k8s-secrets.sh
```

Review the plan, then deploy and scale the release through Terraform:

```sh
terraform -chdir=terraform plan \
  -var="kube_context=jobs" \
  -var="namespace=jobs-terraform-test" \
  -var="release_name=jobs-terraform-test" \
  -var="worker_replicas=2"
terraform -chdir=terraform apply \
  -var="kube_context=jobs" \
  -var="namespace=jobs-terraform-test" \
  -var="release_name=jobs-terraform-test" \
  -var="worker_replicas=2"

terraform -chdir=terraform apply \
  -var="kube_context=jobs" \
  -var="namespace=jobs-terraform-test" \
  -var="release_name=jobs-terraform-test" \
  -var="worker_replicas=3"
```

Check the release and resources with `helm list -A` and
`kubectl --context jobs get all,pvc -n jobs-terraform-test`. Terraform waits
for the chart resources during apply. Inspect readiness and replica counts
with:

```sh
kubectl --context jobs rollout status deployment/api -n jobs-terraform-test
kubectl --context jobs rollout status deployment/worker -n jobs-terraform-test
kubectl --context jobs get statefulsets,pods -n jobs-terraform-test
```

After verification, destroy both the release and namespace using the same
state and input values. The dependency ensures Terraform removes the release
before the namespace; no `helm uninstall` or namespace deletion is required:

```sh
terraform -chdir=terraform destroy \
  -var="kube_context=jobs" \
  -var="namespace=jobs-terraform-test" \
  -var="release_name=jobs-terraform-test" \
  -var="worker_replicas=3"
helm list -A
kubectl --context jobs get namespaces
```

Credentials must remain in the ignored `.env` file and Kubernetes Secret. Do
not add them to Terraform inputs, state, or committed tfvars files.
