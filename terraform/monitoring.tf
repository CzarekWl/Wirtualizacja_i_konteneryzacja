resource "helm_release" "kube_prometheus_stack" {
  count = var.monitoring_enabled ? 1 : 0

  name             = "kube-prometheus-stack"
  repository       = "https://prometheus-community.github.io/helm-charts"
  chart            = "kube-prometheus-stack"
  version          = var.monitoring_chart_version
  namespace        = var.monitoring_namespace
  create_namespace = true
  wait             = true

  values = [
    yamlencode({
      # Keep the local Minikube footprint lean; enable only Prometheus + Operator.
      alertmanager = { enabled = false }
      grafana      = { enabled = false }
      prometheus = {
        prometheusSpec = {
          serviceMonitorSelectorNilUsesHelmValues = false
          podMonitorSelectorNilUsesHelmValues     = false
          serviceMonitorNamespaceSelector         = {}
          podMonitorNamespaceSelector             = {}
        }
      }
    })
  ]
}
