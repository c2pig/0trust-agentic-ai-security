provider "cloudflare" {}

provider "google" {
  project = var.gcp_project_id
  region  = var.gcp_region
}

locals {
  resolved_mcp_gateway_image    = var.mcp_gateway_image != "" ? var.mcp_gateway_image : var.cloud_run_image
  resolved_mcp_erp_server_image = var.mcp_erp_server_image != "" ? var.mcp_erp_server_image : var.cloud_run_image
  kms_key_version_id            = module.kms_signer.key_version_ids["obo_caep"]
  # J08: Agent Identity trust domain of this project (no organization), used to verify the comparison agent's ID token.
  agent_trust_domain = "agents.global.proj-${data.google_project.this.number}.system.id.goog"
  agent_issuer       = "https://sts.googleapis.com/v1/projects/${data.google_project.this.number}/locations/global/workloadIdentityPools/${local.agent_trust_domain}"
  agent_real         = var.agent_api_enabled && var.agent_engine_resource != ""
}

data "google_project" "this" {
  project_id = var.gcp_project_id
}

# ==============================================================================
# Plane 1 · Static SPA Hosting (Cloudflare Pages)
# Edge Access + 0trust-lab-router (lab.0trust.dev/*) remain untouched.
# ==============================================================================
module "agentic_ai_pages" {
  source = "git::https://github.com/c2pig/managed-infrastructure.git//modules/cloudflare-pages-lab?ref=v1.2.0"

  cloudflare_account_id = var.cloudflare_account_id
  cloudflare_zone_id    = var.cloudflare_zone_id
  state_kv_namespace_id = var.state_kv_namespace_id
  pages_project_name    = "0trust-agentic-ai-security"
  enable_custom_domain  = false

  plain_env_vars = {
    ENVIRONMENT = var.environment
  }

  secret_env_vars = {}
}

# ==============================================================================
# Plane 2 · Cryptographic Identity & GCP Cloud KMS (ECDSA P-256 · ~$0.06/mo)
# Signs RFC 8693 OBO JWTs, OpenID CAEP session-revoked SETs, and MCP attestations.
# ==============================================================================
module "kms_signer" {
  source = "git::https://github.com/c2pig/managed-infrastructure.git//modules/kms-signer?ref=v1.2.0"

  gcp_project_id = var.gcp_project_id
  gcp_region     = var.gcp_region
  key_ring_name  = "kr-agentic-ai"

  keys = {
    obo_caep = {
      name = "key-obo-caep-es256"
    }
  }

  iam_bindings = {
    mcp-gateway-signer = {
      key    = "obo_caep"
      role   = "roles/cloudkms.signerVerifier"
      member = "serviceAccount:${module.mcp_gateway.service_account_email}"
    }
    mcp-gateway-pubkey = {
      key    = "obo_caep"
      role   = "roles/cloudkms.publicKeyViewer"
      member = "serviceAccount:${module.mcp_gateway.service_account_email}"
    }
    agent-runtime-signer = {
      key    = "obo_caep"
      role   = "roles/cloudkms.signerVerifier"
      member = "serviceAccount:${module.cloud_run_lab.service_account_email}"
    }
  }

  labels = {
    environment = var.environment
    lab         = "agentic-ai"
  }
}

moved {
  from = google_kms_key_ring.agentic_ai
  to   = module.kms_signer.google_kms_key_ring.this
}

moved {
  from = google_kms_crypto_key.obo_caep_signer
  to   = module.kms_signer.google_kms_crypto_key.this["obo_caep"]
}

moved {
  from = google_kms_crypto_key_iam_member.mcp_gateway_signer
  to   = module.kms_signer.google_kms_crypto_key_iam_member.bindings["mcp-gateway-signer"]
}

moved {
  from = google_kms_crypto_key_iam_member.mcp_gateway_pubkey_viewer
  to   = module.kms_signer.google_kms_crypto_key_iam_member.bindings["mcp-gateway-pubkey"]
}

moved {
  from = google_kms_crypto_key_iam_member.agent_runtime_kms_signer
  to   = module.kms_signer.google_kms_crypto_key_iam_member.bindings["agent-runtime-signer"]
}

# ==============================================================================
# Plane 4 · Cloudflare AI Gateway -> Vertex AI Gemini 2.5 Flash + Model Armor
# ==============================================================================
resource "cloudflare_ai_gateway" "agentic_ai" {
  account_id                 = var.cloudflare_account_id
  id                         = var.cloudflare_ai_gateway_id
  cache_invalidate_on_update = true
  cache_ttl                  = 300
  collect_logs               = true
  rate_limiting_interval     = 60
  rate_limiting_limit        = 60
  rate_limiting_technique    = "sliding"
}

# ==============================================================================
# Plane 6 · Downstream MCP Server (zerotrust-mcp-erp-server · min=0)
# IAM-locked EXCLUSIVELY to sa-mcp-gateway (NO allUsers, NO sa-lab-agentic-ai).
# ==============================================================================
module "mcp_erp_server" {
  source = "git::https://github.com/c2pig/managed-infrastructure.git//modules/cloud-run-service?ref=v1.2.0"

  gcp_project_id                 = var.gcp_project_id
  gcp_region                     = var.gcp_region
  service_name                   = "zerotrust-mcp-erp-server"
  service_account_id             = "sa-mcp-erp-server"
  service_account_display_name   = "0trust.dev MCP ERP Server (agentic-ai)"
  service_account_description    = "Least-privilege runtime identity for zerotrust-mcp-erp-server (zero project IAM)."
  image                          = local.resolved_mcp_erp_server_image
  deployer_service_account_email = var.deployer_service_account_email

  labels = {
    managed-by  = "terraform"
    environment = var.environment
    lab         = "agentic-ai"
    plane       = "mcp-tool-server"
  }

  plain_env_vars = merge(
    {
      ENVIRONMENT       = var.environment
      OTEL_SERVICE_NAME = "zerotrust-mcp-erp-server"
    },
    var.otlp_endpoint != "" ? { OTLP_ENDPOINT = var.otlp_endpoint } : {}
  )
}

moved {
  from = google_service_account.mcp_erp_server
  to   = module.mcp_erp_server.google_service_account.this
}

moved {
  from = google_cloud_run_v2_service.mcp_erp_server
  to   = module.mcp_erp_server.google_cloud_run_v2_service.this
}

moved {
  from = google_service_account_iam_member.deployer_act_as_mcp_erp
  to   = module.mcp_erp_server.google_service_account_iam_member.deployer_act_as
}

moved {
  from = google_cloud_run_v2_service_iam_member.deployer_run_developer_mcp_erp
  to   = module.mcp_erp_server.google_cloud_run_v2_service_iam_member.deployer_run_developer
}

# ==============================================================================
# Plane 5 · MCP Security Gateway (zerotrust-mcp-gateway · sa-mcp-gateway · min=0)
# ONLY service account granted roles/run.invoker on zerotrust-mcp-erp-server.
# ==============================================================================
module "mcp_gateway" {
  source = "git::https://github.com/c2pig/managed-infrastructure.git//modules/cloud-run-service?ref=v1.2.0"

  gcp_project_id                 = var.gcp_project_id
  gcp_region                     = var.gcp_region
  service_name                   = "zerotrust-mcp-gateway"
  service_account_id             = "sa-mcp-gateway"
  service_account_display_name   = "0trust.dev MCP Security Gateway (agentic-ai)"
  service_account_description    = "Trusted MCP Control Plane identity; sole invoker of zerotrust-mcp-erp-server."
  image                          = local.resolved_mcp_gateway_image
  memory                         = "512Mi"
  enable_datastore               = true
  deployer_service_account_email = var.deployer_service_account_email

  labels = {
    managed-by  = "terraform"
    environment = var.environment
    lab         = "agentic-ai"
    plane       = "mcp-security-gateway"
  }

  plain_env_vars = merge(
    {
      ENVIRONMENT                       = var.environment
      OTEL_SERVICE_NAME                 = "zerotrust-mcp-gateway"
      MCP_ERP_SERVER_URL                = module.mcp_erp_server.service_uri
      GCP_KMS_KEY_VERSION               = local.kms_key_version_id
      FIRESTORE_MCP_REGISTRY_COLLECTION = "mcp_registry"
      FIRESTORE_CAEP_COLLECTION         = "caep_revocations"
    },
    var.otlp_endpoint != "" ? { OTLP_ENDPOINT = var.otlp_endpoint } : {}
  )
}

# CRITICAL IAM ISOLATION BOUNDARY:
# ONLY sa-mcp-gateway can invoke zerotrust-mcp-erp-server.
resource "google_cloud_run_v2_service_iam_member" "mcp_gateway_invokes_erp" {
  project  = var.gcp_project_id
  location = var.gcp_region
  name     = module.mcp_erp_server.service_name
  role     = "roles/run.invoker"
  member   = "serviceAccount:${module.mcp_gateway.service_account_email}"
}

moved {
  from = google_service_account.mcp_gateway
  to   = module.mcp_gateway.google_service_account.this
}

moved {
  from = google_project_iam_member.mcp_gateway_datastore_user
  to   = module.mcp_gateway.google_project_iam_member.datastore_user[0]
}

moved {
  from = google_cloud_run_v2_service.mcp_gateway
  to   = module.mcp_gateway.google_cloud_run_v2_service.this
}

moved {
  from = google_service_account_iam_member.deployer_act_as_mcp_gateway
  to   = module.mcp_gateway.google_service_account_iam_member.deployer_act_as
}

moved {
  from = google_cloud_run_v2_service_iam_member.deployer_run_developer_mcp_gateway
  to   = module.mcp_gateway.google_cloud_run_v2_service_iam_member.deployer_run_developer
}

# ==============================================================================
# Plane 3 · Untrusted Agent Runtime & Control Plane BFF (zerotrust-lab-agentic-ai)
# Preserves existing entry service called by 0trust-lab-router.
# Physically CANNOT invoke zerotrust-mcp-erp-server (no roles/run.invoker).
# ==============================================================================
module "cloud_run_lab" {
  source = "git::https://github.com/c2pig/managed-infrastructure.git//modules/cloud-run-lab?ref=v1.2.0"

  gcp_project_id                 = var.gcp_project_id
  gcp_region                     = var.gcp_region
  lab_slug                       = "agentic-ai"
  image                          = var.cloud_run_image
  environment                    = var.environment
  firestore_collection           = var.firestore_collection
  lab_router_secret_id           = var.lab_router_secret_id
  deployer_service_account_email = var.deployer_service_account_email

  plain_env_vars = merge(
    {
      GCP_PROJECT_ID       = var.gcp_project_id
      GCP_REGION           = var.gcp_region
      VERTEX_MODEL         = var.vertex_model
      MODEL_ARMOR_TEMPLATE = var.model_armor_template
      CF_ACCOUNT_ID        = var.cloudflare_account_id
      CF_AI_GATEWAY_ID     = cloudflare_ai_gateway.agentic_ai.id
      GCP_KMS_KEY_VERSION  = local.kms_key_version_id
      MCP_GATEWAY_URL      = module.mcp_gateway.service_uri
      LLM_SANDBOX_FALLBACK = var.llm_sandbox_fallback ? "true" : "false"
    },
    var.otlp_endpoint != "" ? { OTLP_ENDPOINT = var.otlp_endpoint } : {},
    local.agent_real ? {
      AGENT_API_ENABLED       = "true"
      AGENT_IDENTITY_ISSUER   = local.agent_issuer
      AGENT_IDENTITY_AUDIENCE = var.agent_identity_audience
      AGENT_ENGINE_RESOURCE   = var.agent_engine_resource
    } : {}
  )

  secret_env_vars = merge(
    var.otlp_auth_header_secret_id != "" ? {
      OTLP_AUTH_HEADER = var.otlp_auth_header_secret_id
    } : {}
  )
}

# Agent Runtime SA IAM bindings:
# 1. Can invoke zerotrust-mcp-gateway ONLY (never zerotrust-mcp-erp-server).
resource "google_cloud_run_v2_service_iam_member" "agent_runtime_invokes_gateway" {
  project  = var.gcp_project_id
  location = var.gcp_region
  name     = module.mcp_gateway.service_name
  role     = "roles/run.invoker"
  member   = "serviceAccount:${module.cloud_run_lab.service_account_email}"
}

# 2. Keyless GCP Vertex AI (Gemini 2.5 Flash) & Model Armor access.
resource "google_project_iam_member" "agent_runtime_vertex_ai" {
  project = var.gcp_project_id
  role    = "roles/aiplatform.user"
  member  = "serviceAccount:${module.cloud_run_lab.service_account_email}"
}

resource "google_project_iam_member" "agent_runtime_model_armor" {
  project = var.gcp_project_id
  role    = "roles/modelarmor.user"
  member  = "serviceAccount:${module.cloud_run_lab.service_account_email}"
}

# ==============================================================================
# Firestore Native TTL Policies for mcp_registry & caep_revocations (1h TTL)
# ==============================================================================
module "mcp_registry_ttl" {
  source = "git::https://github.com/c2pig/managed-infrastructure.git//modules/firestore-ttl?ref=v1.2.0"

  gcp_project_id = var.gcp_project_id
  collection     = "mcp_registry"
}

module "caep_revocations_ttl" {
  source = "git::https://github.com/c2pig/managed-infrastructure.git//modules/firestore-ttl?ref=v1.2.0"

  gcp_project_id = var.gcp_project_id
  collection     = "caep_revocations"
}

moved {
  from = google_firestore_field.mcp_registry_ttl
  to   = module.mcp_registry_ttl.google_firestore_field.this
}

moved {
  from = google_firestore_field.caep_revocations_ttl
  to   = module.caep_revocations_ttl.google_firestore_field.this
}
