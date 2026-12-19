resource "helm_release" "jobs" {
  name             = var.release_name
  chart            = "../helm/jobs"
  namespace        = kubernetes_namespace_v1.jobs.metadata[0].name
  create_namespace = false
  wait             = true

  set = [{
    name  = "worker.replicaCount"
    value = tostring(var.worker_replicas)
  }]

  values = [
    yamlencode({
      worker = { failureTest = var.worker_failure_test }
      monitoring = {
        enabled        = var.monitoring_enabled
        scrapeInterval = "5s"
      }
    })
  ]

  depends_on = [
    kubernetes_namespace_v1.jobs,
    helm_release.kube_prometheus_stack,
  ]
}
