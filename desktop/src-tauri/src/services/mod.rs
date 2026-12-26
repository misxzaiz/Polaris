pub mod autolaunch;
pub mod auto_update;
pub mod config_store;
pub mod data_root;
pub mod legacy_storage_migrate;
pub mod instance;
pub mod dialog_index;
pub mod file_watcher;
pub mod session_db;
pub mod session_state;
pub mod turn_persist;
#[cfg(feature = "git")]
pub mod git;
pub mod logger;
pub mod mcp_config_service;
pub mod mcp_server_common;
pub mod plugin_service;
pub mod plugin_service_manager;
pub mod plugin_state_service;
pub mod plugin_capability_assembly;
pub mod plugin_skills;
pub mod plugin_events;
pub mod adapter_discovery;
pub mod hook_registry;
pub mod mcp_tool_gates;
pub mod prompt_store;
pub mod storage;
pub mod memory;
pub mod cloud_sync;
pub mod ask_listener_meta;
pub mod ask_mcp_server;
pub mod ask_listener;
pub mod browser_mcp_server;
pub mod bus_mcp_server;
pub mod dispatch_mcp_server;
pub mod nexus_verdict;
pub mod nexus_pipeline;
pub mod prd_preview_mcp_server;
pub mod scheduler;
pub mod scheduler_daemon;
pub mod scheduler_mcp_server;
pub mod executor;
pub mod unified_requirement_repository;
pub mod unified_scheduler_repository;
pub mod requirements_mcp_server;
pub mod ai_chat_core;
pub mod context_core;
pub mod form_core;
pub mod form_flow;
pub mod form_template;
pub mod ai_history_core;
pub mod router;
pub mod agnes_mcp_server;
pub mod personal_hub_crypto;
pub mod personal_hub_mcp_server;

pub mod usage_db;
pub use usage_db::UsageDb;

#[cfg(windows)]
pub mod computer_control;
#[cfg(windows)]
pub mod computer_mcp_server;


pub mod cli_info_service;
pub use cli_info_service::CliInfoService;

pub mod cli_resolver;

pub mod lsp;
pub mod lsp_config_repository;
#[cfg(feature = "lsp-index")]
pub mod lsp_index;

pub mod mcp_manager_service;
pub use mcp_manager_service::McpManagerService;

pub mod model_profile_service;
pub use model_profile_service::{ConnectionTestResult, ModelProfileService};

pub mod provider_router;
pub use provider_router::{FailoverError, ProviderRouter, RouteLogEntry, RouteLogKind, RouteSelection, TriedPair};

pub mod provider_stats_collector;
pub use provider_stats_collector::{
    FailedCallCollector, FailedCallFilter, FailedCallKind, FailedCallLog,
    ProfileStatsCollector, ProviderStatsSnapshot,
};

pub mod proxy;
pub use proxy::ProxyManager;
