//! The Intutic config/state directory — one definition, shared by every
//! module that reads or writes something under it.
//!
//! `~/.intutic` on every platform, as `getIntuticDirFor` in
//! `tools/cli/src/config/paths.ts`, the gates, the sync daemon and the SDKs
//! have it. None of them reads this source: change them together.

use std::path::PathBuf;

/// The variable that names the user's home directory. Windows does not set
/// `HOME`; Git Bash does, in its own spelling.
pub const HOME_VAR: &str = if cfg!(windows) { "USERPROFILE" } else { "HOME" };

/// The current user's home directory.
pub fn home_dir() -> Option<PathBuf> {
    std::env::var(HOME_VAR).ok().map(PathBuf::from)
}

/// The Intutic config/state directory for the current user: `~/.intutic`.
pub fn intutic_dir() -> PathBuf {
    home_dir()
        .unwrap_or_else(|| PathBuf::from(if cfg!(windows) { "C:\\" } else { "/tmp" }))
        .join(".intutic")
}

/// Up to 3.3.0 the CLI and the proxy kept their files in `%APPDATA%\intutic`
/// on Windows. Moves what is there to [`intutic_dir`], leaving anything that
/// already has a newer namesake, as `moveFromAppData` in the CLI does.
#[cfg(windows)]
pub fn move_from_appdata() {
    let Some(from) = std::env::var_os("APPDATA").map(|dir| PathBuf::from(dir).join("intutic"))
    else {
        return;
    };
    let Ok(entries) = std::fs::read_dir(from) else {
        return;
    };
    let to = intutic_dir();
    let _ = std::fs::create_dir_all(&to);
    for entry in entries.flatten() {
        let target = to.join(entry.file_name());
        if !target.exists() {
            let _ = std::fs::rename(entry.path(), target);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::HOME_LOCK;

    #[test]
    fn resolves_under_the_home_directory() {
        let _lock = HOME_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let home = std::env::temp_dir().join("intutic_paths_test_home");
        std::env::set_var(HOME_VAR, &home);
        let dir = intutic_dir();
        std::env::remove_var(HOME_VAR);
        assert_eq!(dir, home.join(".intutic"));
    }

    #[cfg(windows)]
    #[test]
    fn moves_an_earlier_release_s_files_and_keeps_newer_ones() {
        let _lock = HOME_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let home = std::env::temp_dir().join(format!("intutic_move_{}", std::process::id()));
        let old = home.join("Roaming").join("intutic");
        std::fs::create_dir_all(old.join("logs")).unwrap();
        std::fs::write(old.join("ca.crt"), "old").unwrap();
        std::fs::write(old.join("config.json"), "old").unwrap();
        let new = home.join(".intutic");
        std::fs::create_dir_all(&new).unwrap();
        std::fs::write(new.join("config.json"), "new").unwrap();
        std::env::set_var("APPDATA", home.join("Roaming"));
        std::env::set_var(HOME_VAR, &home);
        move_from_appdata();
        std::env::remove_var(HOME_VAR);
        std::env::remove_var("APPDATA");
        assert_eq!(std::fs::read_to_string(new.join("ca.crt")).unwrap(), "old");
        assert_eq!(
            std::fs::read_to_string(new.join("config.json")).unwrap(),
            "new"
        );
        assert!(new.join("logs").is_dir());
        let _ = std::fs::remove_dir_all(&home);
    }
}
