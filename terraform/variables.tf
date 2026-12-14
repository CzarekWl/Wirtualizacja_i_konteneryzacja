variable "kubeconfig_path" {
  description = "Path to the kubeconfig file used by both providers."
  type        = string
  default     = "~/.kube/config"
}

variable "kube_context" {
  description = "Kubeconfig context to use. Required, so apply never silently targets whichever cluster is current (e.g. \"jobs\" for minikube)."
  type        = string
}
