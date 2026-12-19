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

variable "release_name" {
  description = "Name of the Helm release for the jobs stack."
  type        = string
  default     = "jobs"
}

variable "worker_replicas" {
  description = "Number of worker replicas to run."
  type        = number
  default     = 3

  validation {
    condition     = var.worker_replicas > 0 && var.worker_replicas == floor(var.worker_replicas)
    error_message = "worker_replicas must be a positive integer."
  }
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

variable "worker_failure_test" {
  description = "Enable the TEST-4 interruption window for marked CSV jobs in isolated test clusters."
  type        = bool
  default     = false
}
