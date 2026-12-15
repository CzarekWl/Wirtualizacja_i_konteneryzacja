resource "helm_release" "jobs" {
  name      = "jobs"
  chart     = "${path.module}/../helm/jobs"
  namespace = kubernetes_namespace_v1.jobs.metadata[0].name
  wait      = true

  values = [
    yamlencode({
      api = {
        image = {
          digest = var.api_image_digest
        }
      }
      worker = {
        image = {
          digest = var.worker_image_digest
        }
      }
      monitoring = {
        enabled = var.monitoring_enabled
      }
    })
  ]

  depends_on = [helm_release.kube_prometheus_stack]
}
