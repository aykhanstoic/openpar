import { COLLECTIONS, imageFields, parseEntry, repoPathOfImage, validate, valuesFrom, type CollectionId, type Values } from "./collections";
import { isUploadPath } from "./images";
import { referencedBy } from "./references";
import { ConflictError, getStore, type Change, type CommitFile, type CommitInfo, type Expect, type History, type Store } from "./store";
import { getPage, problems, type PageText } from "../page-text";
import type { PhotosFile } from "../page-photos";

/**
 * /admin/history: the saves made through the editor, and undoing one.
 *
 * A save is one commit, and an entry travels with its photo, so an undo puts
 * back every file that save touched, in one new commit. The branch is never
 * moved back. What may be undone is decided here, from the commit itself:
 * only saves the editor made, only the editor's own files, and only while
 * nothing has changed those files since.
 */

export type HistoryStore = Store & { history: History };

/** null in local mode and when saving is not set up: there is no history to read. */
export function historyStore(): HistoryStore | null {
  const store = getStore({ dir: "src/data", ext: "json" });
  return store?.history ? (store as HistoryStore) : null;
}

/** A refusal the editor can read. */
export class UndoRefused extends Error {}

export interface Save {
  sha: string;
  /** ISO time. */
  when: string;
  what: string;
  who: string;
  /** The save this one undid, if it is an undo. */
  undoes?: string;
  state: "can-undo" | "undone" | "changed";
}

const MARK = /^(.*) \(via \/admin, by (.+)\)$/;
/* Only as the last line, after a blank one: an ordinary save ends in ")", so a name typed into a form cannot fake it. */
const UNDOES = /\n\nUndoes ([0-9a-f]{40})\n?$/;
const ENTRY = /^src\/content\/(sessions|news|board|partners)\/([a-z0-9][a-z0-9-]{0,79})\.md$/;
const PAGE = /^src\/data\/pages\/([a-z0-9-]+)\.json$/;
const PHOTOS = "src/data/photos.json";
const editable = (p: string) => ENTRY.test(p) || PAGE.test(p) || p === PHOTOS || isUploadPath(p);

const CHANGED_SINCE = "This was changed again after that save, so it cannot be undone here. Open it and change it by hand.";
const SHOWN = 20;

function parse(info: CommitInfo) {
  const m = MARK.exec(info.message.split("\n")[0]);
  return m ? { sha: info.sha, when: info.date, what: m[1], who: m[2], undoes: UNDOES.exec(info.message)?.[1] } : null;
}

/** A save made in the editor, as against a developer's commit. */
export const isEditorSave = (message: string) => MARK.test(message.split("\n")[0]);

/** An undo of an undo puts the change back, and reads that way in the list. */
export const isUndo = (what: string) => what.startsWith("Undo: ");
const undoTitle = (what: string) =>
  isUndo(what) ? `Put back: ${what.slice(6)}` : what.startsWith("Put back: ") ? `Undo: ${what.slice(10)}` : `Undo: ${what}`;

/* Whole trees by commit: a commit's tree never changes. The promise is kept, so the
   rows of one page view share one request. A few are enough for one page view. */
const trees = new Map<string, Promise<Map<string, string>>>();
function treeAt(h: History, commit: string) {
  let t = trees.get(commit);
  if (!t) {
    t = h.tree(commit);
    t.catch(() => trees.delete(commit));
    if (trees.size >= 8) trees.delete(trees.keys().next().value!);
    trees.set(commit, t);
  }
  return t;
}

const json = async <T>(h: History, sha: string | null | undefined, empty: T): Promise<T> =>
  sha ? (JSON.parse((await h.blob(sha)).toString("utf8")) as T) : empty;

const slot = (d: PhotosFile, spot: string, i: number) => d[spot]?.[i] ?? null;
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/**
 * The page photos share one file, but each spot is saved on its own. Undo
 * only the spots that save changed; null when one of them changed again.
 */
function photosWithout(before: PhotosFile, after: PhotosFile, now: PhotosFile): PhotosFile | null {
  const next: PhotosFile = structuredClone(now);
  for (const spot of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const n = Math.max(before[spot]?.length ?? 0, after[spot]?.length ?? 0);
    for (let i = 0; i < n; i++) {
      if (same(slot(before, spot, i), slot(after, spot, i))) continue;
      if (!same(slot(now, spot, i), slot(after, spot, i))) return null;
      const list = (next[spot] ??= []);
      while (list.length <= i) list.push(null);
      list[i] = slot(before, spot, i);
    }
  }
  return next;
}

interface Plan {
  changes: Change[];
  expects: Expect[];
  /** What the undo does, in plain words, for the confirm box. */
  lines: string[];
}

/** The files one editor save touched, or a refusal when it is not a save the editor may undo. */
async function touched(h: History, sha: string): Promise<{ info: CommitInfo; files: CommitFile[] }> {
  const { info, files } = await h.files(sha);
  if (!parse(info) || info.parents.length !== 1 || !files || !files.every((f) => editable(f.path))) {
    throw new UndoRefused("This change cannot be undone here.");
  }
  return { info, files };
}

/**
 * What undoing a save would write, built on the branch as it is at `head`.
 * With `full`, the files it would bring back are also put through the rules
 * of a normal save, so an undo cannot publish something the website rejects.
 */
async function plan(h: History, sha: string, head: string, full: boolean): Promise<Plan> {
  const { info, files } = await touched(h, sha);
  const now = await treeAt(h, head);
  /* The list only asks "can this be undone": without page photos that needs no earlier version. */
  if (!full && !files.some((f) => f.path === PHOTOS)) {
    if (files.some((f) => (now.get(f.path) ?? null) !== f.after)) throw new UndoRefused(CHANGED_SINCE);
    return { changes: [], expects: [], lines: [] };
  }
  const earlier = await treeAt(h, info.parents[0]);
  /* The files as they will be after the undo. */
  const view = new Map(now);
  const out: Plan = { changes: [], expects: [], lines: [] };
  let photos: PhotosFile | null = null;

  for (const f of files) {
    const cur = now.get(f.path) ?? null;
    const before = earlier.get(f.path) ?? null;
    const expect: Expect = cur ? { path: f.path, sha: cur } : { path: f.path, mustNotExist: true };

    if (f.path === PHOTOS) {
      photos = photosWithout(await json<PhotosFile>(h, before, {}), await json<PhotosFile>(h, f.after, {}), await json<PhotosFile>(h, cur, {}));
      if (!photos) throw new UndoRefused(CHANGED_SINCE);
      out.changes.push({ path: f.path, content: `${JSON.stringify(photos, null, 2)}\n` });
      out.expects.push(expect);
      out.lines.push("Puts that photo spot back to how it was before.");
      continue;
    }

    if (cur !== f.after) throw new UndoRefused(CHANGED_SINCE);
    if (before === f.after) continue;
    out.expects.push(expect);
    if (before) {
      out.changes.push({ path: f.path, content: null, blob: before });
      view.set(f.path, before);
    } else {
      out.changes.push({ path: f.path, content: null });
      view.delete(f.path);
    }

    const entry = ENTRY.exec(f.path);
    const page = PAGE.exec(f.path);
    if (entry) {
      const kind = COLLECTIONS[entry[1] as CollectionId].singular;
      out.lines.push(!before ? `Removes the ${kind} again.` : !f.after ? `Brings the ${kind} back.` : `Puts back the earlier version of the ${kind}.`);
    } else if (page) {
      if (!before || !getPage(page[1])) throw new UndoRefused("This change cannot be undone here.");
      out.lines.push(`Puts back the earlier text of "${getPage(page[1])!.label}".`);
    } else {
      out.lines.push(before ? "Brings its earlier photo back." : "Removes the photo added with it.");
    }
  }
  if (!out.changes.length) throw new UndoRefused("There is nothing to undo in that change.");
  if (!full) return out;

  for (const c of out.changes) {
    const entry = ENTRY.exec(c.path);
    const page = PAGE.exec(c.path);
    if (entry && c.blob) {
      const col = COLLECTIONS[entry[1] as CollectionId];
      const values: Values = { ...valuesFrom(col, parseEntry((await h.blob(c.blob)).toString("utf8"))), editor: "undo" };
      /* "Related session" must point at something that exists after the undo. */
      const refIds: Record<string, string[]> = {};
      for (const f of col.fields) {
        if (f.type !== "reference" || !f.ref) continue;
        const dir = `${COLLECTIONS[f.ref].folder.dir}/`;
        refIds[f.ref] = [...view.keys()].filter((p) => p.startsWith(dir) && p.endsWith(".md")).map((p) => p.slice(dir.length, -3));
      }
      const result = validate(col, values, refIds);
      if (!result.ok) {
        const [name, message] = Object.entries(result.errors)[0];
        const label = col.fields.find((f) => f.name === name)?.label ?? name;
        throw new UndoRefused(`The earlier version no longer fits the website (${label}: ${message}). Change it by hand instead.`);
      }
      for (const f of imageFields(col)) {
        if (values[f.name] && !view.has(repoPathOfImage(values[f.name]))) {
          throw new UndoRefused("The earlier version uses a photo that is no longer there. Change it by hand instead.");
        }
      }
    } else if (entry) {
      const col = COLLECTIONS[entry[1] as CollectionId];
      const users = await referencedBy(col, entry[2]);
      if (users.length) {
        throw new UndoRefused(
          `Undoing this removes a ${col.singular} that is linked from ${users.map((t) => `"${t}"`).join(", ")}. Remove that link there first ("Related ${col.singular}").`,
        );
      }
    } else if (page && c.blob) {
      const text = JSON.parse((await h.blob(c.blob)).toString("utf8")) as PageText;
      if (problems(page[1], text).length) {
        throw new UndoRefused("The earlier text no longer fits the page. Change it by hand instead.");
      }
    }
  }
  for (const list of Object.values(photos ?? {})) {
    for (const s of list) {
      if (s && !view.has(`src/assets/uploads/${s.file}`)) {
        throw new UndoRefused("The earlier photo is no longer there. Upload it again instead.");
      }
    }
  }
  return out;
}

/** The latest saves made through the editor, newest first, each with whether it can be undone now. */
export async function listSaves(h: History): Promise<Save[]> {
  const found: NonNullable<ReturnType<typeof parse>>[] = [];
  for (let page = 1; page <= 3 && found.length < SHOWN; page++) {
    const log = await h.log(page);
    for (const c of log) {
      const s = parse(c);
      if (s) found.push(s);
    }
    if (log.length < 100) break;
  }
  const shown = found.slice(0, SHOWN);

  /* Newest first: an undo that was itself undone no longer counts. */
  const undone = new Set<string>();
  for (const s of shown) if (s.undoes && !undone.has(s.sha)) undone.add(s.undoes);

  const head = await h.head();
  return Promise.all(
    shown.map(async (s): Promise<Save> => {
      if (undone.has(s.sha)) return { ...s, state: "undone" };
      try {
        await plan(h, s.sha, head, false);
        return { ...s, state: "can-undo" };
      } catch (e) {
        if (e instanceof UndoRefused) return { ...s, state: "changed" };
        throw e;
      }
    }),
  );
}

/** What undoing this save would do, in plain words. Throws UndoRefused with the reason when it cannot. */
export async function previewUndo(h: History, sha: string): Promise<string[]> {
  return [...new Set((await plan(h, sha, await h.head(), true)).lines)];
}

/** Undo one save as a new save. Only a row the list offers to undo is accepted. */
export async function undo(store: HistoryStore, sha: string, editor: string): Promise<void> {
  const row = /^[0-9a-f]{40}$/.test(sha) ? (await listSaves(store.history)).find((s) => s.sha === sha) : undefined;
  if (!row) throw new UndoRefused("That change is not in the list. Open History again.");
  if (row.state === "undone") throw new UndoRefused("That change is already undone.");
  if (row.state !== "can-undo") throw new UndoRefused(CHANGED_SINCE);

  try {
    const p = await plan(store.history, sha, await store.history.head(), true);
    await store.commit(p.changes, `${undoTitle(row.what)} (via /admin, by ${editor})\n\nUndoes ${sha}`, p.expects);
  } catch (e) {
    if (!(e instanceof ConflictError) && !(e instanceof UndoRefused)) throw e;
    /* A second press of the same button loses to the first: that is done, not failed. */
    if ((await listSaves(store.history)).find((s) => s.sha === sha)?.state === "undone") return;
    if (e instanceof ConflictError) throw new UndoRefused("Someone saved another change at the same moment. Nothing was undone: open History again and check.");
    throw e;
  }
}
