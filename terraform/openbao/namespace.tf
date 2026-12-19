resource "kubernetes_namespace_v1" "openbao" {
  metadata {
    name = var.namespace
    labels = {
      "app.kubernetes.io/part-of"    = "openbao"
      "app.kubernetes.io/managed-by" = "terraform"
    }
  }

  lifecycle {
    prevent_destroy = true
  }
}

