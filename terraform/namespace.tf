resource "kubernetes_namespace_v1" "jobs" {
  metadata {
    name = var.namespace
    labels = {
      "app.kubernetes.io/part-of"    = "jobs"
      "app.kubernetes.io/managed-by" = "terraform"
    }
  }

  # Deleting a namespace removes everything in it, including resources Terraform
  # does not manage. Remove this block deliberately to destroy or rename.
  lifecycle {
    prevent_destroy = true
  }
}
