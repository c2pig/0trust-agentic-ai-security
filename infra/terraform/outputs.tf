output "pages_project_name" {
  value = module.agentic_ai_pages.pages_project_name
}

output "cloud_run_service_url" {
  value = module.cloud_run_lab.service_uri
}

output "mcp_gateway_service_url" {
  value       = module.mcp_gateway.service_uri
  description = "IAM-locked zerotrust-mcp-gateway Cloud Run v2 URI."
}

output "mcp_erp_server_service_url" {
  value       = module.mcp_erp_server.service_uri
  description = "IAM-locked zerotrust-mcp-erp-server Cloud Run v2 URI (invocable ONLY by sa-mcp-gateway)."
}

output "kms_crypto_key_id" {
  value       = module.kms_signer.key_ids["obo_caep"]
  description = "GCP Cloud KMS ECDSA P-256 signing key resource ID."
}

output "cloudflare_ai_gateway_id" {
  value       = cloudflare_ai_gateway.agentic_ai.id
  description = "Cloudflare AI Gateway ID fronting Google Vertex AI Gemini 2.5 Flash."
}
