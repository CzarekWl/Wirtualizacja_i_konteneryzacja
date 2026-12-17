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
      alertmanager = { enabled = false }
      grafana = {
        enabled = true
        sidecar = {
          dashboards = {
            enabled    = true
            label      = "grafana_dashboard"
            labelValue = "1"
          }
        }
      }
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

resource "kubernetes_config_map_v1" "jobs_dashboard" {
  count = var.monitoring_enabled ? 1 : 0

  metadata {
    name      = "jobs-dashboard"
    namespace = helm_release.kube_prometheus_stack[0].namespace
    labels    = { grafana_dashboard = "1" }
  }

  data = {
    "jobs.json" = templatefile("${path.module}/../monitoring/dashboards/jobs.json", {
      namespace = var.namespace
    })
  }
}
