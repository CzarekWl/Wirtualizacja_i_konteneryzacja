variable "kubeconfig_path" {
  description = "Path to the kubeconfig file used by both providers."
  type        = string
  default     = "~/.kube/config"
}

variable "kube_context" {
  description = "Kubeconfig context to use. Null uses the current context."
  type        = string
  default     = null
}
