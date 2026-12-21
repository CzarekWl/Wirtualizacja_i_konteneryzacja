resource "helm_release" "openbao" {
  name             = var.release_name
  repository       = "https://openbao.github.io/openbao-helm"
  chart            = "openbao"
  version          = var.chart_version
  namespace        = kubernetes_namespace_v1.openbao.metadata[0].name
  create_namespace = false

  # openbao-0 remains NotReady until the operator initializes and unseals it.
  wait = false

  values = [
    file("${path.module}/values.yaml"),
    yamlencode({
      injector = {
        image = {
          tag = var.injector_image_tag
        }
        agentImage = {
          tag = var.openbao_image_tag
        }
        webhook = {
          namespaceSelector = {
            matchLabels = {
              "kubernetes.io/metadata.name" = var.jobs_namespace
            }
          }
        }
      }
      server = {
        image = {
          tag = var.openbao_image_tag
        }
        dataStorage = {
          size = var.storage_size
        }
        volumes = [
          {
            name = "openbao-tls"
            secret = {
              secretName  = var.tls_secret_name
              defaultMode = 420
            }
          }
        ]
        ha = {
          apiAddr = "https://${var.release_name}.${var.namespace}.svc:8200"
        }
      }
    })
  ]

  depends_on = [
    kubernetes_namespace_v1.openbao,
  ]
}

