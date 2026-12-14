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
