//! What the control plane tells a self-hosted gateway about a workspace.
//!
//! The deployment's own proxy reads a workspace's rules, caps, spend and run
//! status from the Valkey the control plane writes. A self-hosted gateway has a
//! Valkey of its own, so it asks for the same values with the key check it
//! makes for every request (`workspaceState` on `GET /api/v1/auth/key-context`),
//! and [`super::ValkeyControlPlaneCache`] answers that request's reads from
//! them. Nothing is kept for the next request, so nothing goes stale.

use std::collections::HashMap;

use serde::Deserialize;

use crate::credential::VirtualKey;

/// The `workspaceState` of a key-context answer.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceState {
    /// Raw values by the Valkey key the deployment's own proxy reads. `None`:
    /// not set. A key that is missing altogether was not sent.
    pub values: HashMap<String, Option<String>>,
    /// The fields of `workspace:provider_models:{ws}`.
    #[serde(default)]
    pub provider_models: HashMap<String, String>,
    #[serde(default)]
    pub cards: QueuedCards,
}

/// Governance cards waiting for the next response.
#[derive(Debug, Clone, Default, Deserialize)]
pub struct QueuedCards {
    #[serde(default)]
    pub session: Vec<String>,
    #[serde(default)]
    pub workspace: Vec<String>,
}

/// One request's answer, and what it takes to fetch a rule binary it names.
pub struct ToldWorkspace {
    pub workspace_id: String,
    /// `None` when the control plane could not read the state. Every read then
    /// fails as it does on a Valkey that is down.
    pub state: Option<WorkspaceState>,
    pub client: reqwest::Client,
    pub control_plane_url: String,
    pub virtual_key: VirtualKey,
}

/// `workspaceState` of a key-context body: `None` when the answer has no such
/// field (a control plane older than it), `Some(None)` when it is there and
/// could not be read, by the control plane or here.
pub fn told_state(body: &serde_json::Value) -> Option<Option<WorkspaceState>> {
    let raw = body.get("workspaceState")?;
    if raw.is_null() {
        return Some(None);
    }
    Some(
        WorkspaceState::deserialize(raw)
            .inspect_err(
                |e| tracing::warn!(error = %e, "The control plane's workspace state did not parse"),
            )
            .ok(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_state_that_cannot_be_read_is_not_a_state_that_was_not_sent() {
        assert!(told_state(&json!({"workspaceId": "ws"})).is_none());
        assert!(told_state(&json!({"workspaceState": null}))
            .unwrap()
            .is_none());
        assert!(told_state(&json!({"workspaceState": {"values": 1}}))
            .unwrap()
            .is_none());
        let told = told_state(&json!({"workspaceState": {"values": {"a": "1", "b": null}}}));
        let state = told.unwrap().unwrap();
        assert_eq!(state.values["a"].as_deref(), Some("1"));
        assert_eq!(state.values["b"], None);
    }
}
