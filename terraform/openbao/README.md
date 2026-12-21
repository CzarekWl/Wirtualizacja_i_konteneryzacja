# OpenBao Terraform Deployment

This independent Terraform configuration deploys OpenBao into the `openbao` namespace using the
official `openbao/openbao` Helm chart (pinned to `0.30.9` / OpenBao `v2.7.4` with Agent Injector
`hashicorp/vault-k8s:1.7.6`).

It maintains its own local state (`terraform/openbao/terraform.tfstate`, git-ignored) completely
separate from the Jobs stack in `terraform/`. The Jobs Terraform configuration never manages or
destroys OpenBao.

> **Not High Availability**: OpenBao runs as a **single-node Integrated Storage (Raft)** StatefulSet
> (`replicas = 1`) with a Shamir seal. This provides persistent Raft storage and native Raft
> snapshots for local Kubernetes development, **not** HA failover. Manual unsealing is required
> after every OpenBao pod restart or cluster reboot.

## Prerequisites

- Minikube profile `jobs` running (`minikube -p jobs start --memory=6144`)
- `terraform`, `kubectl`, `openssl`, `python3` installed locally

## Apply & Bootstrap

1. Initialize Terraform and create the `openbao` namespace first (so Terraform owns it before TLS
   material is loaded):

   ```sh
   terraform -chdir=terraform/openbao init
   terraform -chdir=terraform/openbao apply \
     -target=kubernetes_namespace_v1.openbao \
     -var="kube_context=jobs"
   ```

2. Generate the local CA and server TLS certificate into `~/.openbao/jobs/tls/` (mode `0700`/`0600`)
   and load Secret `openbao-server-tls` into namespace `openbao` (plus public ConfigMap `openbao-ca`
   into `jobs` when that namespace exists):

   ```sh
   pnpm openbao:tls
   ```

3. Review the plan and deploy OpenBao:

   ```sh
   terraform -chdir=terraform/openbao plan -var="kube_context=jobs"
   terraform -chdir=terraform/openbao apply -var="kube_context=jobs"
   ```

   `helm_release.openbao` sets `wait = false` because `openbao-0` stays `NotReady` until initialized
   and unsealed.

4. Initialize OpenBao (one-time; writes Shamir unseal keys and initial root token to
   `~/.openbao/jobs/init.json` mode `0600` without echoing them):

   ```sh
   pnpm openbao:init
   ```

5. Unseal OpenBao and configure KV v2 + verify declarative stdout auditing:

   ```sh
   pnpm openbao:unseal
   pnpm openbao:configure
   ```

> **Root token hygiene**: `scripts/openbao-configure.sh` reads the initial root token from
> `~/.openbao/jobs/init.json` for initial bootstrap only. For ongoing operations beyond initial
> setup, create a dedicated least-privilege admin policy and short-lived admin token, and revoke the
> root token (`bao token revoke -self`). A new root token can always be generated later from the
> Shamir unseal keys via `bao operator generate-root`.

## Recovery After Pod Restart or Cluster Reboot

Because OpenBao uses Shamir sealing without an external KMS, `openbao-0` starts sealed after any
pod deletion or `minikube stop`/`start`. Existing running workload pods continue working, while new
workload pods wait in `Init:0/1` until OpenBao is unsealed:

```sh
pnpm openbao:unseal
kubectl --context jobs -n openbao get pods
```

If `~/.openbao/jobs/init.json` is not present on the workstation, `scripts/openbao-unseal.sh`
prompts interactively with hidden input for the Shamir unseal shares.

> **Cluster teardown warning**: `pnpm k8s:down` (`scripts/minikube-down.sh` ->
> `minikube delete -p jobs`) deletes the entire Minikube cluster **including** the OpenBao Raft PVC
> (`data-openbao-0`) and all stored secrets. Run `pnpm openbao:snapshot` first if you need a backup.
> For the full operational guide (rotation, snapshots, restore, security, and troubleshooting), see
> [docs/openbao/README.md](../../docs/openbao/README.md).

## Intentional Teardown & PVC Behavior

`kubernetes_namespace_v1.openbao` sets `lifecycle { prevent_destroy = true }` to guard against
accidental `terraform destroy`. However, **the Raft PVC (`data-openbao-0`) is created dynamically by
the StatefulSet's `volumeClaimTemplates`, not directly by Terraform**, so `prevent_destroy` on the
namespace does **not** protect the PVC from direct `kubectl delete pvc` or cluster deletion.

- **Uninstalling the Helm release (`helm uninstall openbao -n openbao` or targeted Terraform
  removal of `helm_release.openbao`)** removes the StatefulSet and injector, while Kubernetes
  **retains** the `data-openbao-0` PVC by default. Re-installing the chart later re-attaches to the
  existing Raft data and existing Shamir keys.
- **Keeping the PVC during a reinstall**: remove only `helm_release.openbao`:
  ```sh
  terraform -chdir=terraform/openbao destroy \
    -target=helm_release.openbao \
    -var="kube_context=jobs"
  ```
- **Fully deleting OpenBao including all stored secrets (destructive)**:
  1. Remove `helm_release.openbao` (above).
  2. Explicitly delete the retained PVC and TLS secret:
     ```sh
     kubectl --context jobs -n openbao delete pvc data-openbao-0
     kubectl --context jobs -n openbao delete secret openbao-server-tls
     ```
  3. Only if you also want to delete the `openbao` namespace itself, temporarily remove the
     `lifecycle { prevent_destroy = true }` block in `namespace.tf` and run
     `terraform -chdir=terraform/openbao destroy -var="kube_context=jobs"`.
  4. Optionally remove local bootstrap artifacts in `~/.openbao/jobs/` once you are certain no
     recovery is needed.
