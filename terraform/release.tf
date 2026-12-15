resource "helm_release" "jobs" {
  name             = var.release_name
  chart            = abspath("${path.module}/../helm/jobs")
  namespace        = kubernetes_namespace_v1.jobs.metadata[0].name
  create_namespace = false
  wait             = true

  set = [{
    name  = "worker.replicaCount"
    value = tostring(var.worker_replicas)
  }]

  depends_on = [kubernetes_namespace_v1.jobs]
}
