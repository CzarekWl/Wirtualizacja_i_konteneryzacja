# Jobs Helm chart

The chart installs the API and worker, PostgreSQL, RabbitMQ, their Services,
`jobs-config`, and the PostgreSQL migration ConfigMap. It expects
`jobs-secrets` to exist in the release namespace before installation; the chart
does not create or store credentials.

## Local Minikube

Start the project’s Minikube profile and build/load the local application
images. The API and worker use `imagePullPolicy: Never`, so Minikube must have
both images before the pods are created:

```sh
pnpm k8s:up
docker build -f apps/api/Dockerfile -t jobs-api:local .
docker build -f apps/worker/Dockerfile -t jobs-worker:local .
minikube -p jobs image load jobs-api:local
minikube -p jobs image load jobs-worker:local
```

Create the target namespace, then use the existing K8S-6 script to generate
`jobs-secrets` from the repository’s ignored `.env` file. Set
`K8S_APPLY_CONFIGMAP=false` because the chart manages `jobs-config`:

```sh
kubectl --context jobs create namespace jobs-helm-test
K8S_CONTEXT=jobs K8S_NAMESPACE=jobs-helm-test K8S_APPLY_CONFIGMAP=false \
  bash scripts/k8s-secrets.sh
helm lint helm/jobs
helm template jobs helm/jobs
helm install jobs helm/jobs --namespace jobs-helm-test --wait
kubectl --context jobs get all,pvc -n jobs-helm-test
```

The default images, pull policies, and replica counts are in `values.yaml`.
Override them with a values file or `--set` when needed. The chart preserves
the in-cluster service names `postgres` and `rabbitmq`.

The API listens on `api.containerPort` (default `3000`), independently of
`api.service.port`. PostgreSQL and RabbitMQ retain their default listener ports
(`5432`, `5672`, and management `15672`); their Kubernetes Service ports are
configured separately. The API and worker connection ports in `jobs-config`
are derived from the PostgreSQL and RabbitMQ Service ports.

Clean up the test installation with:

```sh
helm uninstall jobs -n jobs-helm-test
kubectl --context jobs delete namespace jobs-helm-test
```
