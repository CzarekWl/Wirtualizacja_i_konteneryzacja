resource "kubernetes_namespace_v1" "jobs" {
  metadata {
    name = var.namespace
    labels = {
      "app.kubernetes.io/part-of"    = "jobs"
      "app.kubernetes.io/managed-by" = "terraform"
    }
  }
}
