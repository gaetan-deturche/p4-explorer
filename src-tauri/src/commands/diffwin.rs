//! In-app diff window: materialize the two sides of a diff to files on disk
//! (`p4 print` for server revisions; the live workspace file for "local") and
//! open a separate webview window on the `/diff` route that renders them
//! side-by-side. The window reads the files back via `read_text_file`.

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindowBuilder};

use crate::p4::{self, P4Conn};

/// The two sides of a diff, ready to open (paths on disk + display labels).
#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct DiffPair {
    pub left: String,
    pub right: String,
    pub left_label: String,
    pub right_label: String,
    pub title: String,
    /// True when `right` is the workspace file itself rather than a printed
    /// revision — the only case where editing it in the window means anything.
    #[serde(default)]
    pub right_editable: bool,
    /// Set when the file still needs a `p4 resolve`: says which depot revision is
    /// NOT in the file yet. Empty otherwise. The diff window turns it into a
    /// warning, because in that state a plain diff is actively misleading.
    #[serde(default)]
    pub unresolved_note: String,
}

fn base_name(depot_file: &str) -> &str {
    depot_file.rsplit('/').next().unwrap_or("file")
}

/// Print `spec` to a temp file named for the diff window; empty `spec` creates
/// an EMPTY temp file (the left side of an added file's diff). Names are
/// uniquified per call — a running editor holds previously-diffed files open
/// (locked and cached), so reusing a name would collide or show stale content —
/// and the read-only attribute `p4 print` sets is cleared (UE's -diff copies
/// the file, and the copy inherits the attribute).
pub(crate) fn print_side(conn: &P4Conn, spec: &str, file_tag: &str) -> Result<String, String> {
    let uniq = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    let tmp = std::env::temp_dir().join(format!("p4gui_diff_{uniq}_{file_tag}"));
    let tmp_s = tmp.to_str().ok_or("bad temp path")?.to_string();
    if spec.is_empty() {
        std::fs::write(&tmp, "").map_err(|e| e.to_string())?;
        return Ok(tmp_s);
    }
    p4::run_raw(conn, &["print", "-q", "-o", &tmp_s, spec])?;
    if !tmp.is_file() {
        return Err(format!("p4 print produced no file for {spec}"));
    }
    if let Ok(md) = std::fs::metadata(&tmp) {
        let mut perm = md.permissions();
        if perm.readonly() {
            perm.set_readonly(false);
            let _ = std::fs::set_permissions(&tmp, perm);
        }
    }
    Ok(tmp_s)
}

/// Two texts that are not files of their own (a Custom node's HLSL out of an
/// asset), written to temp files the diff window can read. `name` gives the
/// files their extension, so the window colours them.
#[tauri::command]
pub fn text_diff_pair(
    left: String,
    right: String,
    name: String,
    left_label: String,
    right_label: String,
    title: String,
) -> Result<DiffPair, String> {
    let uniq = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    let write = |text: &str, label: &str, side: &str| -> Result<String, String> {
        // Short: a revision label can be a whole changelist description.
        let label: String = label.chars().take(24).collect();
        let tag = side_tag(&name, &label);
        let path = std::env::temp_dir().join(format!("p4gui_text_{uniq}_{side}_{tag}"));
        std::fs::write(&path, text).map_err(|e| e.to_string())?;
        path.to_str().map(str::to_string).ok_or_else(|| "bad temp path".to_string())
    };
    Ok(DiffPair {
        left: write(&left, &left_label, "a")?,
        right: write(&right, &right_label, "b")?,
        left_label,
        right_label,
        title,
        right_editable: false,
        unresolved_note: String::new(),
    })
}

/// The temp-file name for one side of a diff: the file's own name with the
/// revision label tagged in, sanitized for the filesystem.
///
/// It goes through one helper because the EXTENSION has to survive: the diff
/// window reads the language off the file name, so a side named
/// `Foo.cpp-a202011` is a file of no known type and renders uncoloured.
pub(crate) fn side_tag(name: &str, label: &str) -> String {
    sane(&tag_rev(name, label))
}

fn sane(s: &str) -> String {
    s.replace(|c: char| !c.is_alphanumeric() && c != '.' && c != '-' && c != '_' && c != '#', "_")
}

/// Temp-file tag carrying a revision label: `M_Creature_01.uasset` + `33` →
/// `M_Creature_01#33.uasset`. UE's `-diff` window derives each side's revision
/// caption by splitting the file name at the first `#`
/// (FMergeAsset::GetRevisionInfo); without one, both panels read the misleading
/// "Local Revision". `p4 print -o` writes such paths fine (verified), and the
/// in-place path re-sanitizes for /Temp package names, so the `#` never leaks
/// into a package path.
fn tag_rev(name: &str, label: &str) -> String {
    if label.is_empty() {
        return name.to_string();
    }
    match name.rfind('.') {
        Some(i) => format!("{}#{}{}", &name[..i], label, &name[i..]),
        None => format!("{name}#{label}"),
    }
}

#[cfg(test)]
mod tag_tests {
    use super::*;

    /// The window reads the language off the file name, so whatever a side is
    /// tagged with, the extension has to stay last.
    #[test]
    fn the_extension_survives_the_revision_tag() {
        assert_eq!(side_tag("Foo.cpp", "33"), "Foo#33.cpp");
        assert_eq!(side_tag("Foo.cpp", "a202011"), "Foo#a202011.cpp");
        assert_eq!(side_tag("Foo.cpp", "shelf-202011"), "Foo#shelf-202011.cpp");
        // No label (the empty left side of an added file) leaves the name alone.
        assert_eq!(side_tag("Foo.cpp", ""), "Foo.cpp");
        // No extension: nothing to protect, the tag just goes on the end.
        assert_eq!(side_tag("Makefile", "7"), "Makefile#7");
        // Characters a file name cannot hold are replaced, `#` and `.` are not.
        assert_eq!(side_tag("a b:c.cpp", "1"), "a_b_c#1.cpp");
    }

    /// A value pulled out of an asset diffs like a file: both sides on disk,
    /// whole, under the name's extension so the window colours them.
    #[test]
    fn two_texts_become_a_pair_of_files() {
        let code = "float a = 1;\nreturn a;\n";
        let pair = text_diff_pair(
            "".into(),
            code.into(),
            "MaterialExpressionCustom_0.hlsl".into(),
            "#1 · 231081 · somebody · a long changelist description".into(),
            "local".into(),
            "Code".into(),
        )
        .unwrap();
        assert!(pair.left.ends_with(".hlsl") && pair.right.ends_with(".hlsl"));
        assert_ne!(pair.left, pair.right);
        assert_eq!(std::fs::read_to_string(&pair.left).unwrap(), "");
        assert_eq!(std::fs::read_to_string(&pair.right).unwrap(), code);
        let _ = std::fs::remove_file(&pair.left);
        let _ = std::fs::remove_file(&pair.right);
    }

    #[test]
    fn a_moved_file_is_based_on_its_origin() {
        assert_eq!(moved_from("move/add", "//d/old.ush", "3"), Some(("//d/old.ush".into(), "3".into())));
        assert_eq!(moved_from("edit", "", ""), None);
        assert_eq!(moved_from("move/add", "", ""), None);
    }

    #[test]
    fn a_submitted_move_names_its_origin_in_the_filelog() {
        // As `filelog -m 1 new.h#1` answered for change 228613.
        let rec = |pairs: &[(&str, &str)]| -> p4::Record {
            pairs.iter().map(|(k, v)| (k.to_string(), serde_json::Value::from(*v))).collect()
        };
        let moved = rec(&[
            ("depotFile", "//d/new.h"),
            ("action0", "move/add"),
            ("how0,0", "moved from"),
            ("file0,0", "//d/Codex/old.h"),
            ("srev0,0", "#none"),
            ("erev0,0", "#2"),
        ]);
        assert_eq!(moved_from_filelog(&moved), Some(("//d/Codex/old.h".into(), "2".into())));
        assert_eq!(moved_from_filelog(&rec(&[("action0", "edit")])), None);
        assert_eq!(moved_from_filelog(&rec(&[("action0", "move/add")])), None);
    }
}

/// A revision vs its predecessor (history/changelist details). Rev 1 (added)
/// diffs against an empty left side.
#[tauri::command]
pub async fn diff_pair_rev(conn: P4Conn, depot_file: String, rev: i64) -> Result<DiffPair, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let name = base_name(&depot_file).to_string();
        // A moved file's base is the revision it was moved from.
        let moved = submitted_moved_from(&conn, &depot_file, rev);
        let prev = match &moved {
            Some((from, r)) => format!("{from}#{r}"),
            None if rev > 1 => format!("{depot_file}#{}", rev - 1),
            None => String::new(),
        };
        let prev_tag = match &moved {
            Some((_, r)) => r.clone(),
            None if rev > 1 => (rev - 1).to_string(),
            None => String::new(),
        };
        let left = print_side(&conn, &prev, &side_tag(&name, &prev_tag))?;
        let right = print_side(&conn, &format!("{depot_file}#{rev}"), &side_tag(&name, &rev.to_string()))?;
        if let Some((from, r)) = &moved {
            return Ok(DiffPair {
                left,
                right,
                left_label: format!("{}#{r} (moved from {from})", base_name(from)),
                right_label: format!("{name}#{rev}"),
                title: format!("{name}  #{rev} (moved)"),
                right_editable: false,
                unresolved_note: String::new(),
            });
        }
        Ok(DiffPair {
            left,
            right,
            left_label: if rev > 1 { format!("{name}#{}", rev - 1) } else { format!("{name} (added)") },
            right_label: format!("{name}#{rev}"),
            title: format!("{name}  #{}{rev}", if rev > 1 { format!("{} → #", rev - 1) } else { String::new() }),
            right_editable: false,
            unresolved_note: String::new(),
        })
    })
    .await
    .map_err(|e| format!("diff task failed: {e}"))?
}

/// Does this action have a previous revision to diff against?
///
/// It cannot be decided from the revision number. `p4 describe -S` reports
/// `rev=1` for a shelved ADD — the revision the shelf would create — while the
/// file has no revisions in the depot at all, so printing `#1` yields nothing.
/// Verified on a real review shelf: an added .uasset came back `action=add
/// rev=1` with `p4 files` answering "no such file(s)", next to an edit whose
/// `rev=14` matched the depot head exactly.
fn has_base(action: &str) -> bool {
    !matches!(action, "add" | "branch" | "import" | "move/add")
}

/// What a shelf does to one file ("add", "edit", "delete", ...); "" if unknown.
fn shelved_action(conn: &P4Conn, change: &str, depot_file: &str) -> String {
    p4::run(conn, &["describe", "-S", "-s", change])
        .ok()
        .and_then(|recs| recs.first().map(|r| p4::explode_indexed(r, "depotFile")))
        .and_then(|rows| {
            rows.into_iter().find(|r| {
                r.get("depotFile").and_then(|v| v.as_str()) == Some(depot_file)
            })
        })
        .and_then(|r| r.get("action").and_then(|v| v.as_str()).map(String::from))
        .unwrap_or_default()
}

/// The file a `move/add` came from and its revision, when p4 names them.
pub(crate) fn moved_from(action: &str, moved_file: &str, moved_rev: &str) -> Option<(String, String)> {
    (action == "move/add" && !moved_file.is_empty() && !moved_rev.is_empty())
        .then(|| (moved_file.to_string(), moved_rev.to_string()))
}

/// Where a shelved `move/add` came from: `fstat -Rs -e` reports the shelf's
/// `movedFile` and `movedRev` (measured on a shelved move in change 218841).
///
/// `movedRev` is the origin's HEAD, not the revision the move was shelved
/// against: once the move was submitted elsewhere it named the origin's own
/// move/delete (#3 on shelf 228565, base #2). The origin's row in the same shelf
/// carries the real one as `workRev`.
pub(crate) fn shelved_moved_from(conn: &P4Conn, change: &str, depot_file: &str) -> Option<(String, String)> {
    let recs = p4::run(conn, &["fstat", "-Rs", "-e", change, "-T", "action,movedFile,movedRev", depot_file]).ok()?;
    let r = recs.first()?;
    let f = |k: &str| r.get(k).and_then(|v| v.as_str()).unwrap_or("").to_string();
    let (from, head) = moved_from(&f("action"), &f("movedFile"), &f("movedRev"))?;
    let work = p4::run(conn, &["fstat", "-Rs", "-e", change, "-T", "workRev", &from])
        .ok()
        .and_then(|recs| recs.first().and_then(|r| r.get("workRev")).and_then(|v| v.as_str()).map(String::from))
        .filter(|w| !w.is_empty());
    Some((from, work.unwrap_or(head)))
}

/// Where a submitted `move/add` revision came from, per its filelog
/// (`how=moved from`, `file`, `erev=#2`); None for any other revision.
pub(crate) fn submitted_moved_from(conn: &P4Conn, depot_file: &str, rev: i64) -> Option<(String, String)> {
    let recs = p4::run(conn, &["filelog", "-m", "1", &format!("{depot_file}#{rev}")]).ok()?;
    moved_from_filelog(recs.first()?)
}

fn moved_from_filelog(r: &p4::Record) -> Option<(String, String)> {
    let f = |k: &str| r.get(k).and_then(|v| v.as_str()).unwrap_or("").to_string();
    if f("action0") != "move/add" {
        return None;
    }
    (0..)
        .map(|i| (f(&format!("how0,{i}")), f(&format!("file0,{i}")), f(&format!("erev0,{i}"))))
        .take_while(|(how, _, _)| !how.is_empty())
        .find(|(how, file, rev)| how == "moved from" && !file.is_empty() && rev.starts_with('#'))
        .map(|(_, file, rev)| (file, rev.trim_start_matches('#').to_string()))
}

/// A shelved file vs its base revision.
#[tauri::command]
pub async fn diff_pair_shelved(
    conn: P4Conn,
    depot_file: String,
    rev: i64,
    change: String,
) -> Result<DiffPair, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let name = base_name(&depot_file).to_string();
        // An add has nothing before it, whatever revision the shelf claims. The
        // empty side is then written as a 0-byte file, which the in-app diff
        // shows as a single pane and Unreal opens as the asset itself.
        let action = shelved_action(&conn, &change, &depot_file);
        // A shelved move: the base is the file it was moved from.
        let moved = if action == "move/add" { shelved_moved_from(&conn, &change, &depot_file) } else { None };
        let based = moved.is_some() || (rev >= 1 && has_base(&action));
        let (base_file, base_rev) = moved.clone().unwrap_or_else(|| (depot_file.clone(), rev.to_string()));
        let base = if based { format!("{base_file}#{base_rev}") } else { String::new() };
        let left = print_side(
            &conn,
            &base,
            &sane(&tag_rev(&name, if based { &base_rev } else { "" })),
        )?;
        let right = print_side(&conn, &format!("{depot_file}@={change}"), &side_tag(&name, &format!("shelf-{change}")))?;
        Ok(DiffPair {
            left,
            right,
            left_label: match (&moved, based) {
                (Some((from, r)), _) => format!("{}#{r} (moved from {from})", base_name(from)),
                (None, true) => format!("{name}#{rev}"),
                (None, false) => format!("{name} (added)"),
            },
            right_label: format!("{name} (shelved @{change})"),
            title: format!("{name}  shelf @{change}"),
            right_editable: false,
            unresolved_note: String::new(),
        })
    })
    .await
    .map_err(|e| format!("diff task failed: {e}"))?
}

/// The live workspace file vs the revision it is based on.
///
/// Normally that is `#have`. But a file waiting on a `p4 resolve` is based on the
/// resolve's BASE, not on `#have`: the sync already moved `have` to the incoming
/// revision while leaving the workspace file alone. Diffing against `#have` there
/// shows the incoming change INVERTED — the depot's additions appear as your
/// deletions — which reads exactly like someone reverting that change, and
/// "cleaning up" the diff silently drops it. So an unresolved file is compared to
/// its base, and the window says what is missing.
#[tauri::command]
pub async fn diff_pair_local(conn: P4Conn, depot_file: String) -> Result<DiffPair, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let recs = p4::run(&conn, &["fstat", "-T", "clientFile,haveRev,action,movedFile,movedRev", &depot_file])?;
        let first = recs.first().ok_or("file is not in this workspace")?;
        let local = first
            .get("clientFile")
            .and_then(|v| v.as_str())
            .ok_or("file is not in this workspace")?
            .to_string();
        let field = |k: &str| first.get(k).and_then(|v| v.as_str()).unwrap_or("").to_string();
        let name = base_name(&depot_file).to_string();
        // A moved file has no revision at its new path yet (`haveRev` names the
        // original's): its base is the file it was moved from.
        let (base_file, have) = match moved_from(&field("action"), &field("movedFile"), &field("movedRev")) {
            Some((from, rev)) => (from, rev),
            None => (depot_file.clone(), field("haveRev")),
        };
        let origin_name = base_name(&base_file).to_string();

        // Is a resolve pending? Then the file is based on the resolve base.
        let (mut base_rev, mut note) = (have.clone(), String::new());
        if let Ok(rr) = p4::run(&conn, &["fstat", "-Ru", "-Or", &depot_file]) {
            if let Some(rec) = rr.first() {
                if let Some(sub) = p4::pending_resolve(rec) {
                    let g = |k: &str| {
                        sub.get(k).and_then(|v| v.as_str()).unwrap_or("").to_string()
                    };
                    let (br, fr) = (g("resolveBaseRev"), g("resolveEndFromRev"));
                    if !br.is_empty() && !fr.is_empty() {
                        base_rev = br.clone();
                        note = format!(
                            "Unresolved merge: depot #{fr} is not in this file yet, so it is compared to \
                             its base #{br} — you are seeing only your own edits. Resolve the file to take \
                             the depot change."
                        );
                    }
                }
            }
        }

        // No revision to compare against (add in progress) → empty left side.
        let spec = if base_rev.is_empty() {
            String::new()
        } else {
            format!("{base_file}#{base_rev}")
        };
        let left = print_side(&conn, &spec, &side_tag(&name, &base_rev))?;
        let moved = if base_file != depot_file { format!(" (moved from {base_file})") } else { String::new() };
        Ok(DiffPair {
            left,
            right: local,
            left_label: if base_rev.is_empty() {
                format!("{name} (new)")
            } else if note.is_empty() {
                format!("{origin_name}#{base_rev}{moved}")
            } else {
                format!("{origin_name}#{base_rev} (pre-merge base){moved}")
            },
            right_label: format!("{name} (workspace)"),
            title: format!("{name}  local changes"),
            right_editable: true,
            unresolved_note: note,
        })
    })
    .await
    .map_err(|e| format!("diff task failed: {e}"))?
}

/// Any two file revisions, by spec (`//a/f.cpp#3`, `//b/f.cpp#1`): the revision
/// graph compares revisions across paths, which no other pair can name.
#[tauri::command]
pub async fn diff_pair_specs(conn: P4Conn, left: String, right: String) -> Result<DiffPair, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let label = |spec: &str| spec.rsplit('/').next().unwrap_or(spec).to_string();
        let tag = |spec: &str| {
            let l = label(spec);
            match l.split_once('#') {
                Some((name, rev)) => side_tag(name, rev),
                None => sane(&l),
            }
        };
        let l = print_side(&conn, &left, &tag(&left))?;
        let r = print_side(&conn, &right, &tag(&right))?;
        Ok(DiffPair {
            left: l,
            right: r,
            left_label: left.clone(),
            right_label: right.clone(),
            title: format!("{}  vs  {}", label(&left), label(&right)),
            right_editable: false,
            unresolved_note: String::new(),
        })
    })
    .await
    .map_err(|e| format!("diff task failed: {e}"))?
}

/// An opened file's SHELVED copy vs the live workspace file: what changed since
/// it was shelved, which is what the review does not have yet.
#[tauri::command]
pub async fn diff_pair_local_shelf(conn: P4Conn, depot_file: String, change: String) -> Result<DiffPair, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let recs = p4::run(&conn, &["fstat", "-T", "clientFile", &depot_file])?;
        let local = recs
            .first()
            .and_then(|r| r.get("clientFile"))
            .and_then(|v| v.as_str())
            .ok_or("file is not in this workspace")?
            .to_string();
        let name = base_name(&depot_file).to_string();
        let left = print_side(&conn, &format!("{depot_file}@={change}"), &side_tag(&name, &format!("shelf-{change}")))?;
        Ok(DiffPair {
            left,
            right: local,
            left_label: format!("{name} (shelved @{change})"),
            right_label: format!("{name} (workspace)"),
            title: format!("{name}  workspace vs shelf @{change}"),
            right_editable: true,
            unresolved_note: String::new(),
        })
    })
    .await
    .map_err(|e| format!("diff task failed: {e}"))?
}

/// Read a text file for the diff window (lossy UTF-8; size-capped so a huge or
/// binary file can't hang the renderer).
#[tauri::command]
pub async fn read_text_file(path: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        const CAP: u64 = 16 * 1024 * 1024; // 16 MB
        let meta = std::fs::metadata(&path).map_err(|e| e.to_string())?;
        if meta.len() > CAP {
            return Err(format!("File too large to diff in-app ({} MB).", meta.len() / (1024 * 1024)));
        }
        let bytes = std::fs::read(&path).map_err(|e| e.to_string())?;
        Ok(String::from_utf8_lossy(&bytes).into_owned())
    })
    .await
    .map_err(|e| format!("read task failed: {e}"))?
}

/// `UnrealEditor.exe` above `root` (the engine sits at or above the workspace —
/// e.g. a Games/<Project> client under the repo root).
fn find_unreal_editor(root: &std::path::Path) -> Option<std::path::PathBuf> {
    let mut dir = Some(root);
    for _ in 0..5 {
        let d = dir?;
        let exe = d.join("Engine").join("Binaries").join("Win64").join("UnrealEditor.exe");
        if exe.is_file() {
            return Some(exe);
        }
        dir = d.parent();
    }
    None
}

/// The first `.uproject` in `root`, its direct children, or `root\Games\*`.
fn find_uproject(root: &std::path::Path) -> Option<std::path::PathBuf> {
    let has_uproject = |d: &std::path::Path| -> Option<std::path::PathBuf> {
        std::fs::read_dir(d).ok()?.flatten().map(|e| e.path()).find(|p| {
            p.extension().is_some_and(|x| x.eq_ignore_ascii_case("uproject"))
        })
    };
    if let Some(p) = has_uproject(root) {
        return Some(p);
    }
    for base in [root.to_path_buf(), root.join("Games")] {
        if let Ok(rd) = std::fs::read_dir(&base) {
            for e in rd.flatten() {
                let p = e.path();
                if p.is_dir() {
                    if let Some(u) = has_uproject(&p) {
                        return Some(u);
                    }
                }
            }
        }
    }
    None
}

/// Strip characters that would break out of a Python string literal.
fn py_safe(s: &str) -> String {
    s.replace(['\'', '"', '\\', '\n', '\r'], "_")
}

/// The in-editor diff script: load both packages (LoadPackage accepts raw file
/// paths — temp files get a transient package, the workspace file resolves to
/// its mounted /Game package, i.e. the LIVE asset), find the asset by name (an
/// asset's object name == its file base name), and open the class-specific diff
/// via IAssetTools::DiffAssets (BlueprintCallable → exposed to Python).
/// Open ONE asset in the editor: what an added file (no previous revision) or a
/// deleted one (no current revision) can still usefully show. `unreal` exposes
/// the subsystem only through get_editor_subsystem — constructing
/// AssetEditorSubsystem() yields an uninitialised object whose
/// open_editor_for_assets crashes the editor outright.
fn single_script(spec: &str, name: &str) -> String {
    let s = spec.replace('\'', "_");
    let name = py_safe(name);
    format!(
        r#"import unreal
_p = unreal.load_package(r'{s}')
_a = unreal.find_object(_p, '{name}') if _p else None
if not _a:
    raise RuntimeError('Auger: asset {name} not found in {s}')
unreal.get_editor_subsystem(unreal.AssetEditorSubsystem).open_editor_for_assets([_a])
"#
    )
}

fn diff_script(left: &str, right: &str, name: &str, left_rev: &str, right_rev: &str) -> String {
    // Paths go through raw strings; quotes/newlines are stripped defensively.
    let (l, r) = (left.replace('\'', "_"), right.replace('\'', "_"));
    let (name, lrev, rrev) = (py_safe(name), py_safe(left_rev), py_safe(right_rev));
    format!(
        r#"import unreal
_lp = unreal.load_package(r'{l}')
_rp = unreal.load_package(r'{r}')
_la = unreal.find_object(_lp, '{name}') if _lp else None
_ra = unreal.find_object(_rp, '{name}') if _rp else None
if not _la or not _ra:
    raise RuntimeError('Auger: asset {name} not found (left ok=%s, right ok=%s)' % (_la is not None, _ra is not None))
_li = unreal.RevisionInfo()
_ri = unreal.RevisionInfo()
try:
    _li.revision = '{lrev}'
    _ri.revision = '{rrev}'
except Exception:
    pass
unreal.AssetToolsHelpers.get_asset_tools().diff_assets(_la, _ra, _li, _ri)
"#
    )
}

/// What to pass to `unreal.load_package` for a diff side. A file under the
/// running project's mounted Content loads by its raw path (converts to its
/// /Game package — the LIVE asset). Anything else (our temp files; Python's
/// load_package returns None for unmounted paths) is COPIED into the running
/// editor's `Saved/Diff` under a clean unique name and loaded as
/// `/Temp/Diff/<stem>` — the built-in `/Temp` package root maps to the
/// project's Saved dir (verified live).
fn loadable_spec(editor_project_dir: &std::path::Path, src: &str) -> Result<String, String> {
    let content = editor_project_dir.join("Content");
    if std::path::Path::new(src).starts_with(&content) {
        return Ok(src.to_string());
    }
    let uniq = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    // The package-name stem must avoid '.'; keep the file extension on disk.
    let fname = src.rsplit(['\\', '/']).next().unwrap_or("file");
    let (stem, ext) = match fname.rfind('.') {
        Some(i) => (&fname[..i], &fname[i..]),
        None => (fname, ""),
    };
    let stem: String = stem
        .chars()
        .map(|c| if c.is_alphanumeric() || c == '_' || c == '-' { c } else { '_' })
        .collect();
    let dir = editor_project_dir.join("Saved").join("Diff");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    // Best effort: prune day-old copies from previous diffs.
    if let Ok(rd) = std::fs::read_dir(&dir) {
        let cutoff = std::time::SystemTime::now() - std::time::Duration::from_secs(24 * 3600);
        for e in rd.flatten() {
            let name = e.file_name();
            let is_ours = name.to_str().is_some_and(|n| n.starts_with("auger_"));
            let old = e.metadata().and_then(|m| m.modified()).map(|t| t < cutoff).unwrap_or(false);
            if is_ours && old {
                let _ = std::fs::remove_file(e.path());
            }
        }
    }
    let base = format!("auger_{uniq}_{stem}");
    let dst = dir.join(format!("{base}{ext}"));
    std::fs::copy(src, &dst).map_err(|e| format!("copy for in-place diff failed: {e}"))?;
    // Freshly copied — make sure it isn't read-only (source may be a p4 print).
    if let Ok(md) = std::fs::metadata(&dst) {
        let mut p = md.permissions();
        if p.readonly() {
            p.set_readonly(false);
            let _ = std::fs::set_permissions(&dst, p);
        }
    }
    Ok(format!("/Temp/Diff/{base}"))
}

/// Per-process config overrides for an editor we launch ourselves for a diff.
/// Nothing is written to the user's own ini files — these are command-line
/// overrides, and a throwaway diff instance doesn't need what they disable.
/// Measured on a real launch (editor log timestamps):
/// - the startup map is by far the slowest part of a boot the diff never shows;
/// - Python developer mode regenerated the unreal.py stub for ~30s on frame 1;
/// - Wwise kept trying to reach a WAAPI authoring app that isn't there.
/// Remote execution stays ON on purpose: the diff editor answers the next
/// asset diff's ping, so follow-up diffs open in it instantly.
const DIFF_LAUNCH_OVERRIDES: [&str; 4] = [
    "-ini:EditorPerProjectUserSettings:[/Script/UnrealEd.EditorLoadingSavingSettings]:LoadLevelAtStartup=None",
    "-ini:Engine:[/Script/PythonScriptPlugin.PythonScriptPluginSettings]:bDeveloperMode=False",
    "-ini:EditorPerProjectUserSettings:[/Script/PythonScriptPlugin.PythonScriptPluginUserSettings]:bDeveloperMode=False",
    "-ini:EditorPerProjectUserSettings:[/Script/AkAudio.AkSettingsPerUser]:bAutoConnectToWAAPI=False",
];

/// Diff two UE asset files in Unreal's asset-diff tool. Prefers an ALREADY
/// RUNNING editor (Python remote execution → in-place DiffAssets); falls back
/// to launching `UnrealEditor.exe <project> -diff <left> <right>`. Returns
/// "remote" or "launched" for the caller's notice.
#[tauri::command]
pub async fn open_unreal_diff(
    conn: P4Conn,
    left: String,
    right: String,
    name: String,
    left_rev: String,
    right_rev: String,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let t0 = std::time::Instant::now();
        // An added asset has no previous revision, a deleted one has no current
        // revision: that side was printed as an EMPTY temp file, which Unreal
        // cannot load as a package. There is nothing to COMPARE, but the asset
        // itself is still worth looking at — a text add opens in the diff window
        // as a single pane, so an asset add should not just refuse either. The
        // solo side is opened in the asset editor instead.
        let empty = |p: &str| std::fs::metadata(p).map(|m| m.len() == 0).unwrap_or(false);
        let (l_empty, r_empty) = (empty(&left), empty(&right));
        if l_empty && r_empty {
            return Ok("nocompare".to_string());
        }
        let solo: Option<String> = if l_empty {
            Some(right.clone())
        } else if r_empty {
            Some(left.clone())
        } else {
            None
        };
        // In-place first: a running editor with remote execution enabled. Its
        // pong tells us WHICH project it runs (its Saved dir backs the /Temp
        // package root the copies load through) — no p4 round trip needed; the
        // workspace lookup only happens on the fallback-launch path.
        let in_place = || -> Result<Option<()>, String> {
            let (left, right) = (left.clone(), right.clone());
            let (name, left_rev, right_rev) = (name.clone(), left_rev.clone(), right_rev.clone());
            let solo_in = solo.clone();
            super::unreal_remote::run_python_in_editor_with(move |node| {
                let editor_dir = node
                    .get("project_root")
                    .and_then(|v| v.as_str())
                    .map(|p| {
                        let pb = std::path::PathBuf::from(p);
                        if pb.extension().is_some_and(|x| x.eq_ignore_ascii_case("uproject")) {
                            pb.parent().map(|d| d.to_path_buf()).unwrap_or(pb)
                        } else {
                            pb
                        }
                    })
                    .ok_or("editor pong carried no project_root")?;
                if let Some(one) = &solo_in {
                    let s = loadable_spec(&editor_dir, one)?;
                    return Ok(single_script(&s, &name));
                }
                let l = loadable_spec(&editor_dir, &left)?;
                let r = loadable_spec(&editor_dir, &right)?;
                Ok(diff_script(&l, &r, &name, &left_rev, &right_rev))
            })
        };
        // The editor's new window opens behind Auger unless Auger hands it the
        // foreground (see winfocus).
        let before = crate::winfocus::before_unreal_request();
        match in_place() {
            Ok(Some(())) => {
                eprintln!("[auger-timing] in-place unreal diff: {:?}", t0.elapsed());
                crate::winfocus::raise_unreal_after(before);
                return Ok(if solo.is_some() { "single-remote".to_string() } else { "remote".to_string() });
            }
            Ok(None) => {} // no running editor — launch one
            Err(e) => {
                // An editor answered but the in-place diff failed — fall back to
                // a fresh instance so the user still gets a diff.
                eprintln!("in-place Unreal diff failed, launching an instance: {e}");
            }
        }
        eprintln!("[auger-timing] in-place attempt (pre-fallback): {:?}", t0.elapsed());
        let recs = p4::run(&conn, &["info"])?;
        let root = recs
            .first()
            .and_then(|r| r.get("clientRoot"))
            .and_then(|v| v.as_str())
            .ok_or("no workspace root (p4 info clientRoot)")?
            .to_string();
        let root = std::path::PathBuf::from(root);
        let project = find_uproject(&root)
            .ok_or("No .uproject found under the workspace root")?;
        let editor = find_unreal_editor(&root)
            .ok_or("UnrealEditor.exe not found at or above the workspace root")?;
        let mut c = std::process::Command::new(editor);
        // The overrides go BEFORE -diff on purpose: the engine splits the command
        // line at `-diff` and treats everything after it as the diff's own
        // arguments. The -ini: mechanism is compiled into every non-shipping
        // build (ALLOW_INI_OVERRIDE_FROM_COMMANDLINE), and skipping the startup
        // map works because UnrealEdMisc::OnInit only loads one when the setting
        // is not ELoadLevelAtStartup::None.
        c.arg(&project);
        for flag in DIFF_LAUNCH_OVERRIDES {
            c.arg(flag);
        }
        if let Some(one) = &solo {
            // No counterpart to diff against, so ask the fresh editor to open the
            // asset: `py "<file>"` is a real console command and -ExecCmds runs
            // deferred commands once the engine is up. The script lives beside
            // the copied package under the project's Saved dir (a UE project path
            // has no spaces, which -ExecCmds could not carry).
            let proj_dir = project.parent().map(|d| d.to_path_buf()).unwrap_or(root.clone());
            let spec = loadable_spec(&proj_dir, one)?;
            let dir = proj_dir.join("Saved").join("Diff");
            std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
            let py = dir.join("auger_open_asset.py");
            std::fs::write(&py, single_script(&spec, &name))
                .map_err(|e| format!("cannot write the open-asset script: {e}"))?;
            c.arg(format!("-ExecCmds=py {}", py.display()));
            let child = c.spawn().map_err(|e| format!("failed to launch Unreal: {e}"))?;
            crate::winfocus::allow_launched(child.id());
            return Ok("single-launched".to_string());
        }
        c.arg("-diff").arg(&left).arg(&right);
        let child = c.spawn().map_err(|e| format!("failed to launch Unreal diff: {e}"))?;
        crate::winfocus::allow_launched(child.id());
        Ok("launched".to_string())
    })
    .await
    .map_err(|e| format!("unreal diff task failed: {e}"))?
}

/// Minimal percent-encoding for query-string values (RFC 3986 unreserved kept).
pub(crate) fn enc(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => out.push(b as char),
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

/// Write `text` to a workspace file, keeping its BOM, line endings and trailing
/// newline, and clearing the read-only flag p4 leaves on unopened files.
///
/// Returns what the file now READS AS — not `text`. Because the file's own line
/// endings and BOM are kept, the bytes on disk are not the text the window
/// holds, and a window that recorded `text` as "what is on disk" then saw its
/// own save as somebody else's edit on every CRLF file.
#[tauri::command]
pub async fn write_local_file(path: String, text: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let raw = std::fs::read(&path).map_err(|e| format!("cannot read {path}: {e}"))?;
        let (bom, body) = super::patch::split_bom(&raw);
        let existing = String::from_utf8(body.to_vec()).map_err(|_| "not a UTF-8 text file")?;
        let eol = if existing.contains("\r\n") { "\r\n" } else { "\n" };
        let ends = existing.ends_with('\n');
        let mut out = bom.to_vec();
        let mut joined = super::patch::split_lines(&text).join(eol);
        if ends {
            joined.push_str(eol);
        }
        out.extend_from_slice(joined.as_bytes());
        super::patch::make_writable(&path).map_err(|e| format!("cannot make {path} writable: {e}"))?;
        std::fs::write(&path, &out).map_err(|e| format!("cannot write {path}: {e}"))?;
        // Decoded exactly as read_text_file would, so the caller can compare the
        // two without knowing anything about BOMs or line endings.
        Ok(String::from_utf8_lossy(&out).into_owned())
    })
    .await
    .map_err(|e| format!("write task failed: {e}"))?
}

/// What a diff window needs in order to take part in a review's discussion: the
/// review, the file, and which review version each pane is showing (0 on the
/// left = the base of the right one, which is how Swarm anchors its own base
/// column). Absent for an ordinary diff, which has no discussion to join.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommentTarget {
    pub review: u64,
    pub file: String,
    pub left_version: u64,
    /// For a base pane: the version it is the base of.
    pub left_of: u64,
    pub right_version: u64,
    /// The panes show no review version (a workspace file against the depot):
    /// threads are placed by finding their stored context lines.
    #[serde(default)]
    pub relocate: bool,
}

/// A diff window's connection and comment target, fetched by the window itself.
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiffJob {
    pub conn: P4Conn,
    pub comments: CommentTarget,
}

fn diff_jobs() -> &'static std::sync::Mutex<std::collections::HashMap<String, DiffJob>> {
    static R: std::sync::OnceLock<std::sync::Mutex<std::collections::HashMap<String, DiffJob>>> =
        std::sync::OnceLock::new();
    R.get_or_init(|| std::sync::Mutex::new(std::collections::HashMap::new()))
}

/// The job a diff window was opened with, or an error when it has none — an
/// ordinary diff, where the window simply shows no comment layer.
#[tauri::command]
pub fn diff_job(job: String) -> Result<DiffJob, String> {
    diff_jobs()
        .lock()
        .map_err(|_| "window registry poisoned")?
        .get(&job)
        .cloned()
        .ok_or_else(|| format!("no diff job named {job}"))
}

/// Open the in-app diff window on the `/diff` route. Each call gets its own
/// window (unique label), like an external diff tool would.
///
/// `conn` + `comments` are set only for a diff of a review's versions: with them
/// the window can read and post Swarm comments on the lines it is showing.
///
/// `into` names a waiting window opened by `open_diff_placeholder`: the diff is
/// loaded into it instead of a new one.
#[tauri::command]
pub async fn open_diff_window(
    app: AppHandle,
    pair: DiffPair,
    conn: Option<P4Conn>,
    comments: Option<CommentTarget>,
    into: Option<String>,
) -> Result<(), String> {
    let label = into
        .filter(|l| app.get_webview_window(l).is_some())
        .unwrap_or_else(next_diff_label);
    let mut job = String::new();
    if let (Some(conn), Some(comments)) = (conn, comments) {
        job = label.clone();
        diff_jobs()
            .lock()
            .map_err(|_| "window registry poisoned")?
            .insert(job.clone(), DiffJob { conn, comments });
    }
    let url = format!(
        "diff?left={}&right={}&ll={}&rl={}&title={}&edit={}&note={}&job={}",
        enc(&pair.left),
        enc(&pair.right),
        enc(&pair.left_label),
        enc(&pair.right_label),
        enc(&pair.title),
        if pair.right_editable { "1" } else { "0" },
        enc(&pair.unresolved_note),
        enc(&job),
    );
    let title = format!("Diff — {}", pair.title);
    if let Some(win) = app.get_webview_window(&label) {
        let _ = win.set_title(&title);
        hand_over(&app, &label, url);
        return Ok(());
    }
    build_diff_window(&app, &label, &title, &url)?;
    Ok(())
}

fn next_diff_label() -> String {
    static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
    format!("diff-{}", NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed))
}

fn build_diff_window(app: &AppHandle, label: &str, title: &str, url: &str) -> Result<tauri::WebviewWindow, String> {
    build_window(app, label, title, url, "diff")
}

/// A diff-like window at its shared remembered spot (`geometry`: "diff", which
/// asset diffs share, or "merge"): their labels are unique, so per-window state
/// could never be restored.
pub(crate) fn build_window(
    app: &AppHandle,
    label: &str,
    title: &str,
    url: &str,
    geometry: &str,
) -> Result<tauri::WebviewWindow, String> {
    let win = WebviewWindowBuilder::new(app, label, WebviewUrl::App(url.into()))
        .title(title)
        .inner_size(1280.0, 800.0)
        .min_inner_size(700.0, 400.0)
        .visible(false) // shown by wingeom::apply, already at its remembered spot
        .build()
        .map_err(|e| format!("failed to open the {geometry} window: {e}"))?;
    crate::wingeom::apply(&win, geometry);
    Ok(win)
}

fn diff_redirects() -> &'static std::sync::Mutex<std::collections::HashMap<String, String>> {
    static R: std::sync::OnceLock<std::sync::Mutex<std::collections::HashMap<String, String>>> =
        std::sync::OnceLock::new();
    R.get_or_init(|| std::sync::Mutex::new(std::collections::HashMap::new()))
}

/// Give a waiting window the route to switch to. The page switches itself:
/// navigating it from here raced its own first load (a diff ready just past
/// the half second left the window on its spinner). Kept until the page takes
/// it, for a page that loads after this; announced for one already listening.
pub(crate) fn hand_over(app: &AppHandle, label: &str, url: String) {
    if let Ok(mut m) = diff_redirects().lock() {
        m.insert(label.to_string(), url.clone());
    }
    let _ = app.emit_to(label, "diff-redirect", url);
}

/// The route handed to this waiting window, taken once.
#[tauri::command]
pub fn take_diff_redirect(label: String) -> Option<String> {
    diff_redirects().lock().ok()?.remove(&label)
}

/// A window that waits, spinner and file name, while its content is still being
/// prepared: a slow open shows up at once instead of seconds later. `kind`
/// ("diff", "asset" or "merge") is the window it stands for: title and place.
#[tauri::command]
pub async fn open_diff_placeholder(app: AppHandle, title: String, kind: Option<String>) -> Result<String, String> {
    let label = next_diff_label();
    let kind = kind.unwrap_or_default();
    let url = format!("diff?pending=1&what={}&title={}", enc(&kind), enc(&title));
    match kind.as_str() {
        "asset" => build_window(&app, &label, &format!("Asset diff — {title}"), &url, "diff")?,
        "merge" => build_window(&app, &label, &format!("Resolve — {title}"), &url, "merge")?,
        _ => build_diff_window(&app, &label, &format!("Diff — {title}"), &url)?,
    };
    Ok(label)
}

/// Preparing failed: the waiting window says why instead of spinning.
#[tauri::command]
pub async fn fail_diff_placeholder(
    app: AppHandle,
    label: String,
    title: String,
    error: String,
    kind: Option<String>,
) -> Result<(), String> {
    if app.get_webview_window(&label).is_some() {
        let url = format!(
            "diff?pending=1&what={}&title={}&error={}",
            enc(&kind.unwrap_or_default()),
            enc(&title),
            enc(&error)
        );
        hand_over(&app, &label, url);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::has_base;

    #[test]
    fn an_added_file_has_nothing_before_it() {
        // The bug: `describe -S` says rev=1 for a shelved add, and #1 does not
        // exist, so printing it failed the whole diff instead of showing the new
        // asset on its own.
        assert!(!has_base("add"));
        assert!(!has_base("branch"));
        assert!(!has_base("import"));
        assert!(!has_base("move/add"));
    }

    #[test]
    fn an_edit_or_delete_diffs_against_its_revision() {
        // Live: a shelved edit reported rev=14 and the depot head WAS #14.
        assert!(has_base("edit"));
        assert!(has_base("delete"));
        assert!(has_base("integrate"));
        assert!(has_base("move/delete"));
    }

    #[test]
    fn an_unknown_action_still_tries_its_revision() {
        // Unknown means describe told us nothing; the revision is the better
        // guess, and a genuine failure to print it should still be reported.
        assert!(has_base(""));
    }
}
