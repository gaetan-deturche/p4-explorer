//! One path for "open a diff outside the list": the asset diff (Auger's or
//! Unreal's) for a `.uasset`, else the in-app diff window or the external P4DIFF
//! tool, per Options → Editor. History, Pending and Reviews all double-click into this;
//! they differ ONLY in where the two sides come from, which is what `DiffSource`
//! carries. Keeping a copy per tab is how the Reviews tab shipped without the
//! Unreal branch (v0.15.0).

import {
  p4,
  appLog,
  openDiffWindow,
  openDiffPlaceholder,
  failDiffPlaceholder,
  openAssetDiffWindow,
  type CommentTarget,
  type DiffPair,
  type P4Conn,
  type VersionRef,
  type WaitKind,
} from "$lib/p4";
import { editor, isUnrealAsset, unrealAssetName } from "$lib/editor.svelte";

/** Which two sides to diff — `rev`: a submitted revision vs its predecessor
 *  (empty left side when it was added); `shelved`: the shelf vs its base
 *  revision; `local`: the live workspace file vs the synced (#have) revision;
 *  `localShelf`: the live workspace file vs its shelved copy. */
export type DiffSource =
  | { kind: "rev"; file: string; rev: number }
  | { kind: "shelved"; file: string; rev: number; change: string }
  | { kind: "local"; file: string }
  | { kind: "localShelf"; file: string; change: string }
  /** Two revisions by spec, possibly of two paths; `file` names the asset. */
  | { kind: "specs"; file: string; left: string; right: string }
  | {
      kind: "versions";
      file: string;
      a: VersionRef;
      b: VersionRef;
      /** The review these versions belong to, and the version number each side
       *  shows (0 on the left = the base of the right one). With these the diff
       *  window can join the review's discussion. */
      review: number;
      aVersion: number;
      bVersion: number;
    };

/** Materialize both sides on disk (the asset diffs and the in-app window all
 *  take files, not a command). */
function diffPair(conn: P4Conn, src: DiffSource): Promise<DiffPair> {
  switch (src.kind) {
    case "rev":
      return p4.diffPairRev(conn, src.file, src.rev);
    case "shelved":
      return p4.diffPairShelved(conn, src.file, src.rev, src.change);
    case "local":
      return p4.diffPairLocal(conn, src.file);
    case "localShelf":
      return p4.diffPairLocalShelf(conn, src.file, src.change);
    case "specs":
      return p4.diffPairSpecs(conn, src.left, src.right);
    case "versions":
      return p4.diffPairVersions(conn, src.file, src.a, src.b);
  }
}

/** Prepare the two sides and show them in one of Auger's diff windows (the text
 *  diff, or the asset diff when `asset`). When the sides take more than half a
 *  second (a slow `p4 print`, a busy disk), a waiting window with a spinner opens
 *  at once and the diff loads into it. A slow open is logged by stage. */
export async function openInApp(
  conn: P4Conn,
  src: DiffSource,
  comments: CommentTarget | null,
  asset = false,
): Promise<void> {
  const name = src.file.split("/").pop() || src.file;
  await inWaitingWindow(
    name,
    asset ? "asset" : "diff",
    () => diffPair(conn, src),
    (pair, into) =>
      asset
        ? openAssetDiffWindow(pair, conn, unrealAssetName(src.file), into, src.file)
        : openDiffWindow(pair, conn, comments, into),
  );
}

/** Prepare, then show: the one way every diff and resolve window opens. When
 *  `prepare` takes more than half a second, a waiting window with a spinner
 *  opens at once and `show` loads into it (`into`); a failure is shown there.
 *  A slow open is logged by stage. */
export async function inWaitingWindow<T>(
  name: string,
  kind: WaitKind,
  prepare: () => Promise<T>,
  show: (value: T, into: string | null) => Promise<void>,
): Promise<void> {
  const t0 = performance.now();
  let waiting: Promise<string | null> | null = null;
  const timer = window.setTimeout(() => {
    waiting = openDiffPlaceholder(name, kind).catch(() => null);
  }, 500);
  let value: T;
  try {
    value = await prepare();
  } catch (e) {
    window.clearTimeout(timer);
    const into = waiting ? await waiting : null;
    if (!into) throw e;
    await failDiffPlaceholder(into, name, String(e), kind).catch(() => {});
    return; // the waiting window says why
  }
  window.clearTimeout(timer);
  const t1 = performance.now();
  const into = waiting ? await (waiting as Promise<string | null>) : null;
  await show(value, into);
  const t2 = performance.now();
  if (t2 - t0 > 1000) {
    appLog(
      `${kind} ${name}: prepared in ${Math.round(t1 - t0)} ms, window ${Math.round(t2 - t1)} ms${into ? " (into the waiting window)" : ""}`,
    );
  }
}

/** Hand the same two sides to the configured external P4DIFF tool instead. */
async function openExternal(conn: P4Conn, src: DiffSource): Promise<void> {
  switch (src.kind) {
    case "rev":
      return p4.openDiff(conn, src.file, src.rev);
    case "shelved":
      return p4.openDiffShelved(conn, src.file, src.rev, src.change);
    case "local":
      return p4.openDiffLocal(conn, src.file);
    case "localShelf":
      return p4.openDiffLocalShelf(conn, src.file, src.change);
    case "specs":
      return p4.openDiffSpecs(conn, src.left, src.right);
    case "versions":
      // No p4 command compares two arbitrary shelves, so there is nothing to
      // hand an external tool: the in-app window is the only path for this one.
      return openInApp(conn, src, commentTarget(src));
  }
}

/** The review discussion this diff belongs to, when it belongs to one. Only a
 *  review-version diff does: Swarm anchors comments to (review, version, line),
 *  and nothing else on screen has those. */
function commentTarget(src: DiffSource): CommentTarget | null {
  if (src.kind !== "versions" || !src.review) return null;
  return {
    review: src.review,
    file: src.file,
    leftVersion: src.aVersion,
    // A base pane belongs to the version it is the base of.
    leftOf: src.aVersion === 0 ? src.bVersion : src.aVersion,
    rightVersion: src.bVersion,
  };
}

/** Open a file's diff in whichever tool applies. Never throws: a failure goes to
 *  `setError` when the caller has one (so it reads as an error), else to
 *  `setNotice`. */
export async function openDiff(
  conn: P4Conn,
  src: DiffSource,
  setNotice: (m: string, ms?: number) => void,
  setError?: (m: string) => void,
): Promise<void> {
  try {
    if (isUnrealAsset(src.file) && editor.assetDiffTool === "auger") {
      await openInApp(conn, src, null, true);
    } else if (isUnrealAsset(src.file)) {
      setNotice("Opening Unreal diff…", 15000); // instant feedback; replaced on completion
      const pair = await diffPair(conn, src);
      const mode = await p4.openUnrealDiff(
        conn, pair.left, pair.right, unrealAssetName(src.file), pair.leftLabel, pair.rightLabel,
      );
      setNotice(
        mode === "single-remote" || mode === "single-launched"
          ? // Nothing to compare against (an add has no previous revision), so
            // the asset itself was opened instead of refusing outright.
            mode === "single-remote"
            ? "No earlier revision — opened the asset in the running Unreal Editor."
            : "No earlier revision — launching Unreal to open the asset…"
          : mode === "nocompare"
          ? // Empty counterpart: the asset is new (or gone) in this change, so
            // there is nothing for Unreal's asset diff to compare.
            "No earlier revision of this asset to compare."
          : mode === "remote"
            ? "Diff opened in the running Unreal Editor."
            : "Launching Unreal Editor for the diff — this takes a moment…",
        8000,
      );
    } else if (editor.diffTool === "inapp") {
      await openInApp(conn, src, commentTarget(src));
    } else {
      await openExternal(conn, src);
    }
  } catch (e) {
    if (setError) setError(String(e));
    else setNotice(String(e), 5000);
  }
}
