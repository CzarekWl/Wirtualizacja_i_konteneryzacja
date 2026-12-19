{{- define "jobs.labels" -}}
app.kubernetes.io/name: {{ .Chart.Name }}
app.kubernetes.io/instance: {{ .Release.Name | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" | quote }}
{{- end }}

{{- define "jobs.selectorLabels" -}}
app: {{ .component }}
{{- end }}

{{- define "jobs.openbaoCommonAnnotations" -}}
vault.hashicorp.com/agent-inject: "true"
vault.hashicorp.com/agent-pre-populate: "true"
vault.hashicorp.com/agent-pre-populate-only: "true"
vault.hashicorp.com/service: {{ .root.Values.openbao.address | quote }}
vault.hashicorp.com/role: {{ .role | quote }}
vault.hashicorp.com/auth-path: {{ .root.Values.openbao.authPath | quote }}
vault.hashicorp.com/agent-service-account-token-volume-name: "openbao-token"
vault.hashicorp.com/ca-cert: {{ printf "/vault/tls/%s" .root.Values.openbao.caCertKey | quote }}
vault.hashicorp.com/agent-init-json-patch: '[{"op":"add","path":"/volumeMounts/-","value":{"name":"openbao-ca","mountPath":"/vault/tls","readOnly":true}}]'
vault.hashicorp.com/template-config-exit-on-retry-failure: "true"
vault.hashicorp.com/agent-run-as-user: {{ .runAsUser | quote }}
vault.hashicorp.com/agent-run-as-group: {{ .runAsGroup | quote }}
{{- end }}

{{- define "jobs.openbaoAppAnnotations" -}}
{{- include "jobs.openbaoCommonAnnotations" (dict "root" .root "role" .role "runAsUser" "65532" "runAsGroup" "65532") }}
vault.hashicorp.com/agent-inject-secret-jobs.json: {{ .root.Values.openbao.secrets.postgresPath | quote }}
vault.hashicorp.com/agent-inject-perms-jobs.json: "0400"
vault.hashicorp.com/error-on-missing-key-jobs.json: "true"
vault.hashicorp.com/agent-inject-template-jobs.json: |
  {{- printf "{{- $pg := secret %q -}}\n{{- $rmq := secret %q -}}\n{{- if and $pg $rmq -}}\n{\n  \"postgres\": {\n    \"username\": {{ $pg.Data.data.username | toJSON }},\n    \"password\": {{ $pg.Data.data.password | toJSON }},\n    \"database\": {{ $pg.Data.data.database | toJSON }}\n  },\n  \"rabbitmq\": {\n    \"username\": {{ $rmq.Data.data.username | toJSON }},\n    \"password\": {{ $rmq.Data.data.password | toJSON }}\n  }\n}\n{{- end -}}" .root.Values.openbao.secrets.postgresPath .root.Values.openbao.secrets.rabbitmqPath | nindent 2 }}
{{- end }}

{{- define "jobs.openbaoVolumes" -}}
- name: openbao-token
  projected:
    sources:
      - serviceAccountToken:
          path: token
          expirationSeconds: {{ .Values.openbao.tokenExpirationSeconds }}
          audience: {{ .Values.openbao.tokenAudience | quote }}
- name: openbao-ca
  configMap:
    name: {{ .Values.openbao.caConfigMapName }}
    items:
      - key: {{ .Values.openbao.caCertKey }}
        path: {{ .Values.openbao.caCertKey }}
{{- end }}
