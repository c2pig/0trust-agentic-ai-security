variable "cloudflare_account_id" {
  type        = string
  description = "Cloudflare account ID."
}

variable "cloudflare_zone_id" {
  type        = string
  description = "Cloudflare zone ID for 0trust.dev."
}

variable "state_kv_namespace_id" {
  type        = string
  description = "Shared STATE_KV namespace ID."
}

variable "environment" {
  type        = string
  default     = "production"
  description = "Deployment environment."
}

variable "gcp_project_id" {
  type        = string
  description = "GCP project ID."
}

variable "gcp_region" {
  type        = string
  default     = "us-central1"
  description = "GCP region."
}

variable "cloud_run_image" {
  type        = string
  description = "Container image URI for zerotrust-lab-agentic-ai (Agent Runtime + Control Plane BFF)."
}

variable "mcp_gateway_image" {
  type        = string
  default     = ""
  description = "Container image URI for zerotrust-mcp-gateway (defaults to cloud_run_image if unset during bootstrap)."
}

variable "mcp_erp_server_image" {
  type        = string
  default     = ""
  description = "Container image URI for zerotrust-mcp-erp-server (defaults to cloud_run_image if unset during bootstrap)."
}

variable "firestore_collection" {
  type        = string
  default     = "kv_state"
  description = "Firestore Native collection for session state storage."
}

variable "deployer_service_account_email" {
  type        = string
  description = "Deployer service account email."
}

variable "otlp_endpoint" {
  type        = string
  default     = ""
  description = "Optional OTLP endpoint (Grafana Cloud)."
}

variable "otlp_auth_header_secret_id" {
  type        = string
  default     = ""
  description = "Optional Secret Manager secret ID for OTLP_AUTH_HEADER."
}

variable "vertex_model" {
  type        = string
  default     = "gemini-2.5-flash"
  description = "Google Vertex AI model ID routed through Cloudflare AI Gateway."
}

variable "model_armor_template" {
  type        = string
  default     = "agentic-ai-prompt-shield"
  description = "Google Cloud Model Armor template ID for prompt injection and jailbreak screening."
}

variable "cloudflare_ai_gateway_id" {
  type        = string
  default     = "0trust-agentic-ai-gateway"
  description = "Cloudflare AI Gateway slug ID."
}

variable "llm_sandbox_fallback" {
  type        = bool
  default     = false
  description = "Deterministic sandbox fallback toggle for offline/CI runs."
}

variable "agent_api_enabled" {
  type        = bool
  default     = true
  description = "J08: serve the agent-only MCP endpoint /agent-api/mcp (platform-native comparison). Needs agent_engine_resource. Set false to roll back."
}

variable "agent_engine_resource" {
  type        = string
  default     = "projects/157608776247/locations/us-central1/reasoningEngines/6566161120409681920"
  description = "Agent Runtime engine of the WB1 comparison agent (changes on every new engine; empty = endpoint off). Keep in step with agents.json in managed-infrastructure."
}

variable "agent_identity_audience" {
  type        = string
  default     = "https://zerotrust-lab-agentic-ai-cgiulaam4q-uc.a.run.app"
  description = "Audience the agent mints its ID token for and /agent-api/mcp requires (the WB1 Cloud Run URL)."
}
