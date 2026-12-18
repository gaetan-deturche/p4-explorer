pub mod commands; // pub: the uediscover dev bin exercises unreal_remote directly
mod index;
mod wingeom;
mod winfocus;
mod merge3;
mod p4;
pub mod uasset; // pub: the uassetdump example compares it against the Python reader

use tauri::Manager;

/// `Document-Policy: js-profiling` on the app's own responses: without it the
/// page cannot sample its own call stacks when it stalls (see stallwatch.ts).
pub(crate) fn allow_js_profiling(
    _req: tauri::http::Request<Vec<u8>>,
    res: &mut tauri::http::Response<std::borrow::Cow<'static, [u8]>>,
) {
    res.headers_mut()
        .insert("Document-Policy", tauri::http::HeaderValue::from_static("js-profiling"));
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            p4::set_app_handle(app.handle().clone()); // for p4-command log events
            // SQLite DB in the app data dir: file index (+ future caches).
            // AUGER_DATA_DIR: dev aid — run against a copy of the app data so
            // a dev instance never contends with the installed app's live DB.
            let dir = match std::env::var("AUGER_DATA_DIR") {
                Ok(d) if !d.is_empty() => std::path::PathBuf::from(d),
                _ => app.path().app_data_dir()?,
            };
            std::fs::create_dir_all(&dir).ok();
            // One command log per session, next to the data. The Commands tab is
            // in-memory, so without this a report of "it hung" or "it did nothing"
            // arrives with no record of what p4 was asked.
            p4::init_session_log(
                dir.join("logs"),
                app.package_info().version.to_string().as_str(),
                20,
            );
            // TWO connections to the same file, in WAL mode: the tiny cache
            // table (source of truth for every view) must never queue behind
            // the multi-million-row file index. One mutex-guarded connection
            // made every cache read wait ~1s at boot while the index counted
            // or loaded; WAL lets the pair read/write concurrently.
            //
            // A cache must never brick the app: if the file won't open cleanly
            // (seen live: a second process got SQLITE_CORRUPT from the WAL
            // handshake while the first ran fine), boot on an in-memory pair —
            // everything works, refilled from the server, nothing persists
            // that session, and the real file is left untouched for the next
            // clean start.
            let open_pair = || -> Result<(rusqlite::Connection, rusqlite::Connection), String> {
                let db = rusqlite::Connection::open(dir.join("p4gui.db"))
                    .map_err(|e| format!("open(index): {e}"))?;
                index::init_conn(&db).map_err(|e| format!("init_conn(index): {e}"))?;
                index::init_schema(&db).map_err(|e| format!("init_schema: {e}"))?;
                let cache_db = rusqlite::Connection::open(dir.join("p4gui.db"))
                    .map_err(|e| format!("open(cache): {e}"))?;
                index::init_conn(&cache_db).map_err(|e| format!("init_conn(cache): {e}"))?;
                Ok((db, cache_db))
            };
            let (db, cache_db) = open_pair()
                .or_else(|e| {
                    eprintln!("cache DB open failed ({e}); retrying once");
                    std::thread::sleep(std::time::Duration::from_millis(500));
                    open_pair()
                })
                .unwrap_or_else(|e| {
                    eprintln!("cache DB unavailable ({e}); running on an in-memory cache");
                    let mk = || {
                        let c = rusqlite::Connection::open_in_memory().expect("in-memory sqlite");
                        let _ = index::init_schema(&c);
                        c
                    };
                    (mk(), mk())
                });
            app.manage(index::AppState::new(db, cache_db));
            // Built here rather than by the config ("create": false) so its pages
            // carry the header the in-app stall profiler needs.
            if let Some(cfg) = app.config().app.windows.first().cloned() {
                tauri::WebviewWindowBuilder::from_config(app.handle(), &cfg)?
                    .on_web_resource_request(allow_js_profiling)
                    .build()?;
            }
            // Put the main window back where it was (config has visible=false so
            // this never shows as a jump), then reveal it.
            if let Some(win) = app.get_webview_window("main") {
                wingeom::apply(&win, "main");
            }
            // Idle janitor: a TRUNCATE checkpoint every 10 minutes on its own
            // connection, so the WAL returns to zero whenever the app quiets
            // down. Best-effort — busy readers just defer it to the next tick.
            let janitor_db = dir.join("p4gui.db");
            std::thread::spawn(move || loop {
                std::thread::sleep(std::time::Duration::from_secs(600));
                if let Ok(c) = rusqlite::Connection::open(&janitor_db) {
                    let _ = c.pragma_update(None, "busy_timeout", 2000);
                    index::checkpoint(&c);
                }
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::p4_info,
            commands::p4_clients,
            commands::p4_new_client,
            commands::p4_client_spec,
            commands::p4_client_save,
            commands::p4_client_delete,
            commands::p4_client_rename,
            commands::p4_users,
            commands::swarm_reviews,
            commands::swarm_review_detail,
            commands::swarm_comments,
            commands::open_diff_placeholder,
            commands::fail_diff_placeholder,
            commands::take_diff_redirect,
            commands::swarm_watched_comments,
            commands::swarm_add_comment,
            commands::swarm_edit_comment,
            commands::swarm_task_transitions,
            commands::comments_notify_immediately,
            commands::swarm_transitions,
            commands::swarm_set_state,
            commands::review_version_files,
            commands::diff_pair_versions,
            commands::open_review_window,
            commands::review_job,
            commands::swarm_shelved_no_review,
            commands::review_patch,
            commands::review_copy_files,
            commands::export_patch,
            commands::stash_save,
            commands::stash_list,
            commands::stash_patch_file,
            commands::stash_patch,
            commands::stash_delete,
            commands::stash_rename,
            commands::pick_patch_file,
            commands::preview_patch,
            commands::apply_patch,
            commands::merge_start_patch,
            commands::merge_start_resolve,
            commands::merge_data,
            commands::merge_save,
            commands::merge_write,
            commands::merge_cancel,
            commands::merge_external,
            commands::open_merge_window,
            commands::resolve_needed,
            commands::watch_file,
            commands::open_workspace_window,
            commands::note_workspace_window,
            commands::workspace_session,
            commands::unwatch_file,
            commands::file_digest,
            commands::merge_reload,
            commands::pick_folder,
            commands::p4_dirs,
            commands::p4_files,
            commands::p4_changes,
            commands::p4_pending,
            commands::p4_have_change,
            commands::p4_changes_exact,
            commands::p4_describe,
            commands::p4_filelog,
            commands::p4_fstat,
            commands::p4_sync,
            commands::p4_resync,
            commands::p4_new_files,
            commands::p4_reconcile,
            commands::p4_reconcile_files,
            commands::p4_clean,
            commands::p4_status,
            commands::p4_flush,
            commands::cancel_offline_scan,
            commands::p4_sync_blockers,
            commands::p4_revert_local,
            commands::session_log_path,
            commands::app_log,
            commands::p4_case_twins,
            commands::p4_sync_stream,
            commands::sync_cancel,
            commands::p4_search,
            commands::p4_diff2,
            commands::open_diff,
            commands::p4_describe_shelved,
            commands::p4_diff_shelved,
            commands::open_diff_shelved,
            commands::p4_opened,
            commands::p4_restore_shelved,
            commands::p4_diff_local,
            commands::p4_diff_local_forced,
            commands::open_diff_local,
            commands::open_diff_local_shelf,
            commands::set_clipboard,
            commands::detect_editors,
            commands::default_editor_id,
            commands::open_in_editor,
            commands::print_to_temp,
            commands::diff_pair_rev,
            commands::diff_pair_shelved,
            commands::diff_pair_local,
            commands::diff_pair_local_shelf,
            commands::diff_pair_specs,
            commands::open_diff_specs,
            commands::read_text_file,
            commands::open_diff_window,
            commands::text_diff_pair,
            commands::diff_job,
            commands::write_local_file,
            commands::open_unreal_diff,
            commands::asset_diff,
            commands::asset_diff_job,
            commands::print_revision,
            commands::open_asset_diff_window,
            commands::texture_pixels,
            commands::texture_layout,
            commands::mesh_view,
            commands::history_search,
            commands::history_warm,
            commands::p4_submit,
            commands::p4_shelve,
            commands::p4_shelve_delete,
            commands::p4_request_review,
            commands::p4_set_description,
            commands::p4_revert,
            commands::p4_shelved_changes,
            commands::p4_unchanged_open,
            commands::p4_file_holders,
            commands::pick_files_to_add,
            commands::p4_open_files,
            commands::p4_move_file,
            commands::p4_annotate,
            commands::open_blame_window,
            commands::open_revgraph_window,
            commands::revision_graph,
            commands::p4_unshelve,
            commands::p4_unshelve_mapping,
            commands::p4_delete_change,
            commands::p4_revert_change,
            commands::p4_undo_change,
            commands::open_file_history_window,
            commands::file_history_job,
            commands::p4_undo_preview,
            commands::p4_revert_keep,
            commands::p4_revert_keep_change,
            commands::p4_reopen,
            commands::p4_new_changelist,
            commands::swarm_url,
            commands::swarm_reviews_for,
            commands::p4_login_status,
            commands::p4_login,
            commands::p4_ticket_user,
            commands::p4_ticket_value,
            commands::p4_trust,
            commands::paths_exist,
            commands::p4_streams,
            commands::p4_depots,
            commands::p4_switch,
            commands::p4_park_changelists,
            commands::list_local_dir,
            commands::is_release_build,
            commands::p4_env_port,
            index::cache_get,
            index::cache_get_scope,
            index::cache_set,
            index::cache_clear,
            index::cache_del,
            index::index_status,
            index::index_build,
            index::index_build_depot,
            index::index_build_local,
            index::index_search,
            index::index_preload,
            index::index_scan_plan,
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app, event| match event {
            // A workspace window has gone. Whether it counts towards the session
            // is decided at exit, by how recently this happened — see workwin.
            tauri::RunEvent::WindowEvent { label, event: tauri::WindowEvent::Destroyed, .. } => {
                commands::note_closed(&label);
            }
            // Everything still open, plus whatever this shutdown has just closed.
            // Tauri reports this only once the windows are destroyed, which is why
            // they are remembered rather than forgotten on the way out.
            tauri::RunEvent::ExitRequested { .. } => {
                wingeom::flush(app);
                commands::save_session(app);
            }
            _ => {}
        });
}
