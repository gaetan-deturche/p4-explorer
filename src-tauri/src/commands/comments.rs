//! Swarm comments: reading a review's discussion, and taking part in it.
//!
//! Measured against Swarm 2023.1 (comments are a v9-only API here — `/api/v10`
//! and `/api/v11` have no comments route):
//!
//!   GET   /api/v9/comments?topic=reviews/{id}   every comment on the review
//!   POST  /comments/add                         a new comment or a reply (the
//!                                               website's route: the API's
//!                                               POST refuses anchored comments)
//!   PATCH /api/v9/comments/{id}                 edit the body, move the task
//!                                               state, archive the thread
//!
//! `/api/v9/comments/notify` is 404 on this server, so there is no way to batch
//! the mail: every comment notifies immediately. The UI says so rather than
//! letting the user discover it by surprise.
//!
//! A line-anchored comment carries its own context, read back verbatim from a
//! real one (review 202116):
//!
//! ```json
//! {"file":"//CuriosityP4/.../3DFlowBase.cpp","leftLine":null,"rightLine":57,
//!  "content":[" \t\tmanager->UnregisterFlowPiece(this);"," \t}"," }"," ",
//!             "+void A3DFlowBase::OnLoadedActorRemovedFromLevel()"],
//!  "type":"text+C","review":202116,"version":2}
//! ```
//!
//! So the anchor is (file, version, left or right line) plus the five diff lines
//! ending at that line, prefixes included. A REPLY adds `"comment": <parent id>`
//! to the same context. Swarm re-validates the context against p4 when it is
//! posted — a bad path comes back as "Provided context could not be filtered",
//! so a wrong anchor fails loudly rather than landing somewhere odd.

use super::review::swarm_conn;
use crate::p4::P4Conn;
use serde::{Deserialize, Serialize};

/// Where a comment is anchored. Absent for a comment on the review as a whole.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommentAnchor {
    pub file: String,
    /// The review version the line numbers belong to.
    pub version: u64,
    /// Exactly one of these: a line on the left (the version's base) or on the
    /// right (the version itself), as Swarm numbers its own diff.
    #[serde(default)]
    pub left_line: u64,
    #[serde(default)]
    pub right_line: u64,
    /// The five diff lines ending at the anchored one, each keeping its `+`, `-`
    /// or space prefix. Swarm stores this so a comment still reads correctly
    /// after the file moves under it.
    #[serde(default)]
    pub content: Vec<String>,
    /// The comment this one replies to (0 = a new thread).
    #[serde(default)]
    pub parent: u64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Comment {
    pub id: u64,
    /// The body as the user should read it: the UE plugin's trailing metadata
    /// blocks are taken out (see `split_body`).
    pub body: String,
    pub user: String,
    pub time: u64,
    pub updated: u64,
    pub edited: bool,
    /// "comment" | "open" | "addressed" | "verified".
    pub task_state: String,
    /// Swarm's `closed` flag: the thread is archived.
    pub closed: bool,
    /// Anchor, when the comment has one.
    pub file: String,
    pub version: u64,
    pub left_line: u64,
    pub right_line: u64,
    pub content: Vec<String>,
    pub parent: u64,
    /// A comment that carries nothing but the Unreal plugin's own bookkeeping
    /// (read/liked ids). Not something a person wrote: the UI hides these.
    pub bookkeeping: bool,
    /// The asset the Unreal plugin's comment was made on, and its category —
    /// those comments have no line anchor, only this.
    pub asset_file: String,
    pub asset_category: String,
    /// The Swarm topic it lives on: `reviews/<id>`, or `changes/<n>` for a comment
    /// left on a changelist's own page. A reply has to go to the same one.
    pub topic: String,
}

/// Split a comment body into what a person wrote and what the Unreal review
/// plugin appended.
///
/// Measured on this server: the plugin stores its state in the comment body,
/// e.g. `"\n\n[UE_Userdata]\nLikedComments=\nReadComments=14313,14315"` (pure
/// bookkeeping, no prose at all — 4 of review 202012's 11 comments) and
/// `"<prose>\n\n[UE_Metadata]\nFile=//...uasset\nCategory=ActivationBlocked\n"`
/// (a real comment on an asset). Rendering those blocks verbatim would look like
/// the app is broken, and listing the pure-bookkeeping ones would show empty
/// comments from people who never wrote any.
fn split_body(raw: &str) -> (String, String, String, bool) {
    let mut prose = raw;
    let mut file = String::new();
    let mut category = String::new();
    let mut had_block = false;

    for tag in ["[UE_Metadata]", "[UE_Userdata]"] {
        if let Some(at) = prose.find(tag) {
            had_block = true;
            let block = &prose[at + tag.len()..];
            for line in block.lines() {
                let line = line.trim();
                if line.starts_with('[') {
                    break; // the next block begins
                }
                if let Some(v) = line.strip_prefix("File=") {
                    file = v.trim().to_string();
                } else if let Some(v) = line.strip_prefix("Category=") {
                    category = v.trim().to_string();
                }
            }
            prose = &prose[..at];
        }
    }
    let prose = prose.trim().to_string();
    // Nothing but a metadata block: the plugin talking to itself.
    let bookkeeping = had_block && prose.is_empty() && file.is_empty();
    (prose, file, category, bookkeeping)
}

fn as_u64(v: Option<&serde_json::Value>) -> u64 {
    v.and_then(|x| x.as_u64())
        .or_else(|| v.and_then(|x| x.as_str()).and_then(|s| s.parse().ok()))
        .unwrap_or(0)
}
fn as_str(v: Option<&serde_json::Value>) -> String {
    v.and_then(|x| x.as_str()).unwrap_or("").to_string()
}

fn parse_comment(c: &serde_json::Value) -> Comment {
    // `context` is an object on an anchored comment and an empty ARRAY on one
    // without an anchor — measured, and the reason this reads it defensively
    // rather than deserializing into a struct.
    let empty = serde_json::Value::Null;
    let ctx = c.get("context").unwrap_or(&empty);
    let raw = as_str(c.get("body"));
    let (body, asset_file, asset_category, bookkeeping) = split_body(&raw);
    let edited = c.get("edited").map(|e| !e.is_null()).unwrap_or(false);
    Comment {
        id: as_u64(c.get("id")),
        body,
        user: as_str(c.get("user")),
        time: as_u64(c.get("time")),
        updated: as_u64(c.get("updated")),
        edited,
        task_state: as_str(c.get("taskState")),
        closed: c
            .get("flags")
            .and_then(|f| f.as_array())
            .map(|a| a.iter().any(|f| f.as_str() == Some("closed")))
            .unwrap_or(false),
        file: as_str(ctx.get("file")),
        version: as_u64(ctx.get("version")),
        left_line: as_u64(ctx.get("leftLine")),
        right_line: as_u64(ctx.get("rightLine")),
        content: ctx
            .get("content")
            .and_then(|c| c.as_array())
            .map(|a| a.iter().filter_map(|l| l.as_str().map(String::from)).collect())
            .unwrap_or_default(),
        parent: as_u64(ctx.get("comment")),
        bookkeeping,
        asset_file,
        asset_category,
        topic: as_str(c.get("topic")),
    }
}

/// One topic's comments, and the newest one this user has seen there (Swarm
/// keeps that per user and topic; 0 when it has none).
fn topic_comments(sw: &super::review::Swarm, topic: &str) -> Result<(Vec<Comment>, u64), String> {
    let body = sw.get(&format!("/api/v9/comments?topic={topic}&max=500"))?;
    let list = body
        .get("comments")
        .and_then(|c| c.as_array())
        .map(|a| a.iter().map(parse_comment).collect())
        .unwrap_or_default();
    Ok((list, as_u64(body.get("lastSeen"))))
}

/// The version a changelist-page comment was written against: the newest review
/// version that existed then. Swarm anchors those by line alone, on the shelf of
/// the time, which is what that version holds.
fn version_at(version_times: &[u64], time: u64) -> u64 {
    version_times.iter().filter(|&&t| t <= time).count().max(1) as u64
}

/// Every comment on a review, oldest first (which is the order a thread reads in).
#[tauri::command]
pub async fn swarm_comments(conn: P4Conn, review: u64) -> Result<Vec<Comment>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let sw = swarm_conn(&conn)?;
        let (mut out, _) = topic_comments(&sw, &format!("reviews/{review}"))?;
        // Comments left on the page of a changelist the review covers belong to
        // the same discussion, though Swarm files them apart.
        let detail = sw.get(&format!("/api/v9/reviews/{review}?fields=changes,versions"))?;
        let rv = detail.get("review").unwrap_or(&detail);
        let times: Vec<u64> = rv
            .get("versions")
            .and_then(|v| v.as_array())
            .map(|a| a.iter().map(|v| as_u64(v.get("time"))).collect())
            .unwrap_or_default();
        for change in rv.get("changes").and_then(|c| c.as_array()).into_iter().flatten() {
            let (list, _) = topic_comments(&sw, &format!("changes/{}", as_u64(Some(change))))?;
            out.extend(list.into_iter().map(|mut c| {
                c.version = version_at(&times, c.time);
                c
            }));
        }
        out.sort_by_key(|c| (c.time, c.id));
        Ok(out)
    })
    .await
    .map_err(|e| format!("swarm task failed: {e}"))?
}

/// A pending changelist to watch: its own page and, when it has one, its review.
#[derive(Deserialize)]
pub struct Watched {
    pub change: String,
    #[serde(default)]
    pub review: u64,
}

/// Every comment on a watched changelist, and what this user has seen of each
/// topic, for the Pending tab's badges.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WatchedComments {
    pub change: String,
    pub comments: Vec<Comment>,
    /// Topic → the newest comment id the user has seen there in Swarm.
    pub last_seen: std::collections::HashMap<String, u64>,
}

/// One call for every watched changelist; a topic Swarm cannot answer is left
/// out rather than failing the rest.
#[tauri::command]
pub async fn swarm_watched_comments(conn: P4Conn, watched: Vec<Watched>) -> Result<Vec<WatchedComments>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut sw = swarm_conn(&conn)?;
        sw.reads = super::review::Req::Poll; // the badge poll
        let mut out = Vec::new();
        for w in watched {
            let mut topics = vec![format!("changes/{}", w.change)];
            if w.review > 0 {
                topics.push(format!("reviews/{}", w.review));
            }
            let mut entry = WatchedComments { change: w.change, comments: Vec::new(), last_seen: Default::default() };
            for topic in topics {
                if let Ok((list, seen)) = topic_comments(&sw, &topic) {
                    entry.comments.extend(list);
                    entry.last_seen.insert(topic, seen);
                }
            }
            out.push(entry);
        }
        Ok(out)
    })
    .await
    .map_err(|e| format!("swarm task failed: {e}"))?
}

/// The comment context as the website sends it, read back from a reply it
/// posted (comment 17541): the anchor plus `review`, `md5` (of the depot path),
/// `name` and `line`.
fn web_context(a: &CommentAnchor, review: u64, on_change: bool) -> serde_json::Map<String, serde_json::Value> {
    use serde_json::json;
    let mut c = serde_json::Map::new();
    if !a.file.is_empty() {
        c.insert("file".into(), json!(a.file));
        c.insert("md5".into(), json!(format!("{:x}", md5::compute(a.file.as_bytes()))));
        c.insert("name".into(), json!(a.file.rsplit('/').next().unwrap_or(&a.file)));
        if !on_change {
            c.insert("version".into(), json!(a.version));
            c.insert("review".into(), json!(review));
        }
    }
    if a.left_line > 0 {
        c.insert("leftLine".into(), json!(a.left_line));
    }
    if a.right_line > 0 {
        c.insert("rightLine".into(), json!(a.right_line));
    }
    let line = if a.right_line > 0 { a.right_line } else { a.left_line };
    if line > 0 {
        c.insert("line".into(), json!(line));
    }
    if !a.content.is_empty() {
        c.insert("content".into(), json!(a.content));
    }
    if a.parent > 0 {
        c.insert("comment".into(), json!(a.parent));
    }
    c
}

/// The website route's refusal: `{"isValid":false,"messages":{"body":{"isEmpty":
/// "Value is required and can't be empty"}}}` (measured).
fn web_messages(v: &serde_json::Value) -> String {
    let mut out = Vec::new();
    if let Some(m) = v.get("messages").and_then(|m| m.as_object()) {
        for (field, msgs) in m {
            match msgs {
                serde_json::Value::Object(o) => {
                    out.extend(o.values().filter_map(|t| t.as_str()).map(|t| format!("{field}: {t}")))
                }
                serde_json::Value::String(t) => out.push(format!("{field}: {t}")),
                other => out.push(format!("{field}: {other}")),
            }
        }
    }
    if out.is_empty() {
        "the comment was not saved".into()
    } else {
        out.join("; ")
    }
}

/// Post a comment: on the review as a whole, on a line of one version's diff, or
/// as a reply in an existing thread.
#[tauri::command]
pub async fn swarm_add_comment(
    conn: P4Conn,
    review: u64,
    body: String,
    anchor: Option<CommentAnchor>,
    task_state: String,
    topic: Option<String>,
) -> Result<Comment, String> {
    tauri::async_runtime::spawn_blocking(move || {
        if body.trim().is_empty() {
            return Err("A comment needs something in it.".into());
        }
        let sw = swarm_conn(&conn)?;
        // A reply to a changelist-page comment goes back to that page.
        let topic = topic.filter(|t| t.starts_with("changes/")).unwrap_or_else(|| format!("reviews/{review}"));
        let on_change = topic.starts_with("changes/");
        let mut form: Vec<(String, String)> = vec![
            ("topic".into(), topic),
            ("user".into(), sw.user.clone()),
            ("body".into(), body),
        ];
        // "comment" is the default; only a real task state is worth sending, and
        // Swarm rejects a transition it does not allow (it names the legal ones).
        if !task_state.is_empty() && task_state != "comment" {
            form.push(("taskState".into(), task_state));
        }
        if let Some(a) = anchor {
            let context = web_context(&a, review, on_change);
            if !context.is_empty() {
                form.push(("context".into(), serde_json::Value::Object(context).to_string()));
            }
        }
        // The website's route, not `POST /api/v9/comments`: on this server the API
        // route refuses ANY file-anchored comment ("You don't have permission for
        // this operation", even for a path that does not exist), while the
        // website posts the same reply fine.
        let v = sw.post_web("/comments/add", &form)?;
        if v.get("isValid").and_then(|b| b.as_bool()) == Some(false) {
            return Err(format!("Swarm refused: {}", web_messages(&v)));
        }
        match v.get("comment") {
            Some(c) if c.is_object() => Ok(parse_comment(c)),
            _ => Err("Swarm did not return the comment it saved.".into()),
        }
    })
    .await
    .map_err(|e| format!("swarm task failed: {e}"))?
}

/// Edit a comment, move its task state, or archive/unarchive the thread.
///
/// Every field is optional: whatever is `None` is left alone. An empty `body`
/// would delete what someone wrote, so it is refused rather than sent.
#[tauri::command]
pub async fn swarm_edit_comment(
    conn: P4Conn,
    id: u64,
    body: Option<String>,
    task_state: Option<String>,
    closed: Option<bool>,
) -> Result<Comment, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let sw = swarm_conn(&conn)?;
        let mut form: Vec<(String, String)> = Vec::new();
        if let Some(b) = body {
            if b.trim().is_empty() {
                return Err("A comment needs something in it.".into());
            }
            form.push(("body".into(), b));
        }
        if let Some(s) = task_state {
            form.push(("taskState".into(), s));
        }
        if let Some(c) = closed {
            // Swarm's flags are a list; an empty one clears `closed`, and the
            // empty-array form is how a list is emptied over form encoding.
            if c {
                form.push(("flags[]".into(), "closed".into()));
            } else {
                form.push(("flags".into(), String::new()));
            }
        }
        if form.is_empty() {
            return Err("Nothing to change on this comment.".into());
        }
        let v = sw.patch(&format!("/api/v9/comments/{id}"), &form)?;
        let c = v.get("comment").cloned().unwrap_or(v);
        Ok(parse_comment(&c))
    })
    .await
    .map_err(|e| format!("swarm task failed: {e}"))?
}

/// The task states this comment may move to, according to Swarm.
///
/// There is no endpoint that lists them, but the PATCH route names them when it
/// refuses one: `taskState=?` on a plain comment answers "Invalid task state
/// transition specified. Valid transitions are: open" (measured on comment
/// 14343). A rejected PATCH changes nothing, so asking costs nothing — and the
/// UI then offers exactly what the server will accept, as it does for the
/// review's own state transitions.
#[tauri::command]
pub async fn swarm_task_transitions(conn: P4Conn, id: u64) -> Result<Vec<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let sw = swarm_conn(&conn)?;
        let form = vec![("taskState".to_string(), "?".to_string())];
        match sw.patch(&format!("/api/v9/comments/{id}"), &form) {
            // A server that ACCEPTS "?" is one this trick does not work on; say
            // nothing rather than pretend to know.
            Ok(_) => Ok(Vec::new()),
            Err(e) => Ok(parse_valid_transitions(&e)),
        }
    })
    .await
    .map_err(|e| format!("swarm task failed: {e}"))?
}

/// Pull the state list out of Swarm's refusal.
fn parse_valid_transitions(msg: &str) -> Vec<String> {
    let Some(at) = msg.find("Valid transitions are:") else {
        return Vec::new();
    };
    msg[at + "Valid transitions are:".len()..]
        .split(&[',', ';', '"'][..])
        .map(|s| s.trim().trim_end_matches('.').to_string())
        .filter(|s| !s.is_empty() && s.chars().all(|c| c.is_ascii_alphabetic()))
        .collect()
}

/// Swarm mails everyone on the review as soon as a comment is posted: this
/// server has no `/comments/notify` route, so there is nothing to batch with.
/// The UI shows this so the user knows a comment is not a private note.
#[tauri::command]
pub fn comments_notify_immediately() -> bool {
    true
}

#[cfg(test)]
mod comment_tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_reply_carries_the_websites_context() {
        // Comment 17541, a reply the website posted on review 229358.
        let file = "//CuriosityP4/Dev/Main/Engine/Plugins/Sloclap/SCCore/Source/SCCore/Private/Validation/SCScreenMessages.cpp";
        let a = CommentAnchor {
            file: file.into(),
            version: 2,
            left_line: 48,
            right_line: 91,
            content: vec!["+}".into()],
            parent: 17540,
        };
        let c = serde_json::Value::Object(web_context(&a, 229358, false));
        assert_eq!(c["md5"], "5524b15e370e91c43428d890f328f427");
        assert_eq!(c["name"], "SCScreenMessages.cpp");
        assert_eq!((c["line"].as_u64(), c["leftLine"].as_u64(), c["rightLine"].as_u64()), (Some(91), Some(48), Some(91)));
        assert_eq!((c["version"].as_u64(), c["review"].as_u64(), c["comment"].as_u64()), (Some(2), Some(229358), Some(17540)));
        // A changelist page has no review version.
        let on_change = serde_json::Value::Object(web_context(&a, 229358, true));
        assert!(on_change.get("version").is_none() && on_change.get("review").is_none());
        assert_eq!(
            web_messages(&json!({"isValid": false, "messages": {"body": {"isEmpty": "Value is required and can't be empty"}}})),
            "body: Value is required and can't be empty"
        );
    }

    #[test]
    fn a_line_comment_keeps_its_anchor() {
        // The exact shape read back from review 202116.
        let c = parse_comment(&json!({
            "id": 14340,
            "body": "override inutile?",
            "user": "simon.odwyer",
            "time": 1787900000,
            "updated": 1787900000,
            "edited": null,
            "taskState": "comment",
            "flags": [],
            "context": {
                "file": "//d/3DFlowBase.cpp",
                "leftLine": null,
                "rightLine": 57,
                "content": [" \t}", " }", " ", "+void A3DFlowBase::OnLoaded()"],
                "type": "text+C",
                "review": 202116,
                "version": 2
            }
        }));
        assert_eq!((c.right_line, c.left_line, c.version), (57, 0, 2));
        assert_eq!(c.file, "//d/3DFlowBase.cpp");
        assert_eq!(c.content.len(), 4);
        assert!(!c.edited && !c.closed && !c.bookkeeping);
    }

    #[test]
    fn a_reply_carries_its_parent() {
        let c = parse_comment(&json!({
            "id": 14344,
            "body": "j'ai récup ça du proxy",
            "context": { "file": "//d/f.cpp", "rightLine": 36, "version": 2, "comment": 14343 }
        }));
        assert_eq!(c.parent, 14343);
    }

    #[test]
    fn an_unanchored_comment_has_an_empty_array_for_context() {
        // Measured: Swarm sends `"context": []` — not an object, not null.
        let c = parse_comment(&json!({ "id": 1, "body": "hello", "context": [] }));
        assert_eq!(c.file, "");
        assert_eq!(c.version, 0);
        assert_eq!(c.body, "hello");
    }

    #[test]
    fn the_unreal_plugins_bookkeeping_is_not_a_comment() {
        // Review 202012, comment 14300: no prose at all.
        let c = parse_comment(&json!({
            "id": 14300,
            "body": "\n\n[UE_Userdata]\nLikedComments=\nReadComments=14313,14315",
            "flags": ["closed"],
            "context": []
        }));
        assert!(c.bookkeeping);
        assert_eq!(c.body, "");
        assert!(c.closed);
    }

    #[test]
    fn an_unreal_asset_comment_keeps_its_prose_and_its_asset() {
        // Review 202012, comment 14313.
        let c = parse_comment(&json!({
            "id": 14313,
            "body": "le cas de 2 geysers n'est pas géré\n\n[UE_Metadata]\nFile=//d/BP_Windser.uasset\nCategory=ActivationBlocked\n",
            "context": []
        }));
        assert_eq!(c.body, "le cas de 2 geysers n'est pas géré");
        assert_eq!(c.asset_file, "//d/BP_Windser.uasset");
        assert_eq!(c.asset_category, "ActivationBlocked");
        assert!(!c.bookkeeping);
    }

    #[test]
    fn a_changelist_comment_takes_the_version_current_when_written() {
        assert_eq!(version_at(&[100, 200, 300], 250), 2);
        assert_eq!(version_at(&[100, 200], 50), 1);
        assert_eq!(version_at(&[], 50), 1);
    }

    #[test]
    fn an_edited_comment_says_so() {
        let c = parse_comment(&json!({ "id": 2, "body": "x", "edited": 1787908240 }));
        assert!(c.edited);
    }

    #[test]
    fn swarm_names_the_task_states_it_will_accept() {
        // The real refusal, measured on comment 14343.
        let msg = "Swarm refused: Invalid task state transition specified. \
                   Valid transitions are: open";
        assert_eq!(parse_valid_transitions(msg), vec!["open"]);
        let msg = "Valid transitions are: addressed, verified.";
        assert_eq!(parse_valid_transitions(msg), vec!["addressed", "verified"]);
        // Some other failure: no list to be had, and none invented.
        assert!(parse_valid_transitions("Swarm unreachable").is_empty());
    }
}
