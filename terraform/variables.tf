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
  description = "Namespace the jobs stack is deployed into."
  type        = string
  default     = "jobs"
}

variable "monitoring_enabled" {
  description = "Install kube-prometheus-stack and enable Prometheus scraping in the jobs chart."
  type        = bool
  default     = true
}

variable "monitoring_namespace" {
  description = "Namespace for kube-prometheus-stack."
  type        = string
  default     = "monitoring"
}

variable "monitoring_chart_version" {
  description = "Pinned kube-prometheus-stack Helm chart version."
  type        = string
  default     = "96.2.1"
}

variable "api_image_digest" {
  description = "Optional local image ID/digest to trigger an API rolling update when :local images are rebuilt."
  type        = string
  default     = ""
}

variable "worker_image_digest" {
  description = "Optional local image ID/digest to trigger a worker rolling update when :local images are rebuilt."
  type        = string
  default     = ""
}
