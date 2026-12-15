resource "kubernetes_namespace_v1" "jobs" {
  metadata {
    name = var.namespace
    labels = {
      "app.kubernetes.io/part-of"    = "jobs"
      "app.kubernetes.io/managed-by" = "terraform"
    }
  }

  # To prevent accidental namespace deletion, uncomment this lifecycle block.
  # Terraform destroy will then fail until the block is removed again.
  # lifecycle {
  #   prevent_destroy = true
  # }
}
