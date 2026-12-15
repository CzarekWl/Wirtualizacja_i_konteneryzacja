resource "helm_release" "jobs" {
  name      = "jobs"
  chart     = "${path.module}/../helm/jobs"
  namespace = kubernetes_namespace_v1.jobs.metadata[0].name
  wait      = true

  values = [
    yamlencode({
      monitoring = {
        enabled = var.monitoring_enabled
      }
    })
  ]

  depends_on = [helm_release.kube_prometheus_stack]
}
