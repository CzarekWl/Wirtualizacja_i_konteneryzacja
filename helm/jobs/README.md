# Jobs Helm chart

The chart installs the API and worker, PostgreSQL, RabbitMQ, their dedicated
ServiceAccounts (`jobs-api`, `jobs-worker`, `jobs-postgres`, `jobs-rabbitmq`),
Services, `jobs-config`, and the PostgreSQL migration ConfigMap. All four
workloads receive credentials exclusively from OpenBao via init-only Agent
Injection; the chart does not create or store credentials in Kubernetes Secrets.

## Local Minikube

For the full local Minikube + Terraform + Helm deployment into the `jobs` namespace (including building/loading local images and installing Prometheus), bootstrap OpenBao as documented in [docs/openbao/README.md](../../docs/openbao/README.md) and then run `pnpm k8s:up` from the repository root.

To install the chart manually, ensure OpenBao is initialized, unsealed, configured, and populated (`pnpm openbao:init`, `pnpm openbao:unseal`, `pnpm openbao:configure`, `pnpm openbao:secrets`), and build/load the local application images. The API and worker use `imagePullPolicy: Never`, so Minikube must have both images before the pods are created:

```sh
minikube start -p jobs
docker build -f apps/api/Dockerfile -t jobs-api:local .
docker build -f apps/worker/Dockerfile -t jobs-worker:local .
minikube -p jobs image load jobs-api:local
minikube -p jobs image load jobs-worker:local
```

Ensure the target namespace has the public OpenBao CA ConfigMap (`openbao-ca`). Note that by default the OpenBao Agent Injector webhook (`terraform/openbao/values.yaml`) and Kubernetes Auth roles (`scripts/openbao-configure.sh`) are scoped to namespace `jobs`; if installing into another namespace such as `jobs-helm-test`, update the injector's `namespaceSelector` and bind the four OpenBao roles to that namespace first:

```sh
kubectl --context jobs create namespace jobs-helm-test
K8S_CONTEXT=jobs JOBS_NAMESPACE=jobs-helm-test bash scripts/openbao-tls.sh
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

## Verify worker scaling (K8S-8)

Use an isolated, idle Minikube installation from the steps above. Run from
the repository root with Bash, the same Helm version used for installation,
and the default chart settings. Keep other producers stopped. The check uses
the API container's Node 24 runtime and existing environment, the RabbitMQ
management Service on port 15672, and direct pod IPs visible to RabbitMQ.

```sh
bash scripts/k8s-verify-scaling.sh
```

The script compares the installed manifest with the default render, checks
three Ready workers and runs the following upgrade internally. To scale
without the test, run this command separately on the default installation:

```sh
helm upgrade jobs helm/jobs --kube-context jobs -n jobs-helm-test \
  --reuse-values --set worker.replicaCount=5 --wait --timeout 5m
```

Expect five distinct worker IPs and five Ready pods. The script compares
UIDs, specs and ConfigMap data for the API, PostgreSQL, RabbitMQ, Services,
configuration and PVCs before and after the upgrade. Pod readiness alone
does not establish an AMQP connection or successful processing.

The script waits for five matching consumers on `jobs` and empty job,
retry and dead queues. It submits ten shared `JobRequest` sum requests
through the API, which builds the shared `JobMessage` envelopes. Expect
positive acknowledgement deltas for each IP on the same consumer channels,
ten acknowledgements in total, empty queues and ten correct first-attempt
results in PostgreSQL. Management statistics can take several seconds to update.

Expect `Removed terminal test rows: 10`. Cleanup targets only terminal sum
jobs with the random payload printed for this run. If interrupted, inspect
the queues and the matching rows before repeating. To clean up after processing
settles, paste the exact printed JSON at the prompt:

```sh
read -r -p 'Test payload: ' payload
kubectl --context jobs -n jobs-helm-test exec -i postgres-0 -- \
  sh -c 'psql -X -v ON_ERROR_STOP=1 -U "$(cat "$POSTGRES_USER_FILE")" -d "$(cat "$POSTGRES_DB_FILE")" -v payload="$1"' sh "$payload" <<'SQL'
SELECT id, status FROM jobs WHERE type = 'sum' AND payload = :'payload'::jsonb;
DELETE FROM jobs WHERE type = 'sum' AND payload = :'payload'::jsonb
  AND status IN ('completed', 'failed') RETURNING id;
SQL
```

Investigate unfinished rows or messages in retry/dead queues individually.
The check never purges queues. It leaves the scaled release in place.
After an upgrade, including a failed verification, restore three replicas
with the same chart before repeating:

```sh
helm upgrade jobs helm/jobs --kube-context jobs -n jobs-helm-test \
  --reuse-values --set worker.replicaCount=3 --wait --timeout 5m
kubectl --context jobs -n jobs-helm-test rollout status deployment/worker
kubectl --context jobs -n jobs-helm-test get deployment worker
```

Expect `3/3` Ready. Allow terminating pods to finish before rerunning.
No namespace, release or PVC removal is necessary.
