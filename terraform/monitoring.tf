resource "helm_release" "kube_prometheus_stack" {
  count = var.monitoring_enabled ? 1 : 0

  name             = "kube-prometheus-stack"
  repository       = "https://prometheus-community.github.io/helm-charts"
  chart            = "kube-prometheus-stack"
  version          = var.monitoring_chart_version
  namespace        = var.monitoring_namespace
  create_namespace = true
  wait             = true
  timeout          = 600

  values = [
    yamlencode({
      # Disable Alertmanager and Grafana to keep the local Minikube footprint lean.
      alertmanager = { enabled = false }
      grafana      = { enabled = false }
      # Minikube binds control-plane metrics to 127.0.0.1, so cluster scrapes fail.
      kubeControllerManager = { enabled = false }
      kubeScheduler         = { enabled = false }
      kubeEtcd              = { enabled = false }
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
