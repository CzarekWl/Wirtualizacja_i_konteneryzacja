variable "kubeconfig_path" {
  description = "Path to the kubeconfig file used by both providers."
  type        = string
  default     = "~/.kube/config"
}

variable "kube_context" {
  description = "Kubeconfig context to use. Required, so apply never silently targets whichever cluster is current. Use jobs for minikube."
  type        = string
}

variable "namespace" {
  description = "Namespace where OpenBao is deployed."
  type        = string
  default     = "openbao"
}

variable "release_name" {
  description = "Name of the OpenBao Helm release."
  type        = string
  default     = "openbao"
}

variable "chart_version" {
  description = "Pinned official openbao/openbao Helm chart version."
  type        = string
  default     = "0.30.9"
}

variable "openbao_image_tag" {
  description = "Pinned quay.io/openbao/openbao server and agent image tag."
  type        = string
  default     = "2.7.4"
}

variable "injector_image_tag" {
  description = "Pinned docker.io/hashicorp/vault-k8s agent injector image tag."
  type        = string
  default     = "1.7.6"
}

variable "tls_secret_name" {
  description = "Name of the pre-created Kubernetes Secret holding OpenBao server TLS material in the openbao namespace."
  type        = string
  default     = "openbao-server-tls"
}

variable "storage_size" {
  description = "PersistentVolumeClaim size for OpenBao Raft integrated storage."
  type        = string
  default     = "1Gi"
}

variable "jobs_namespace" {
  description = "Namespace scoped in the Agent Injector MutatingWebhookConfiguration."
  type        = string
  default     = "jobs"
}

