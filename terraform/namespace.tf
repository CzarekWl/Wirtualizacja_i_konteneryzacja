resource "kubernetes_namespace_v1" "jobs" {
  metadata {
    name = var.namespace
  }
}
