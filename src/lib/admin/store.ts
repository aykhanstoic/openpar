import { promises as fs } from "node:fs";
import path from "node:path";
import { getSecret } from "astro:env/server";
import { ID_PATTERN } from "./frontmatter";

/**
 * Where the editable files are read from and written to.
 *
 * On Vercel: the GitHub repo, through the contents API, with GITHUB_TOKEN (a
 * fine-grained token limited to this one repo, Contents: read and write).
 * Every save is a commit on GITHUB_BRANCH, and Vercel rebuilds the site from
 * it. Members never see GitHub.
 *
 * In `astro dev` without a token: the files on this machine, so the editor
 * can be tried locally without touching the repo.
 */

export interface StoredFile {
  id: string;
  content: string;
  /** GitHub blob sha: guards against overwriting someone else's newer save. */
  sha?: string;
}

export class ConflictError extends Error {}
export class StoreError extends Error {}

export interface Store {
  kind: "github" | "local";
  list(): Promise<StoredFile[]>;
  get(id: string): Promise<StoredFile | null>;
  /** Create a new file. Fails if one with this id exists. */
  create(id: string, content: string, message: string): Promise<void>;
  /** Replace a file. `sha` is the version the editor opened. */
  update(id: string, content: string, message: string, sha?: string): Promise<void>;
  remove(id: string, message: string, sha?: string): Promise<void>;
  /**
   * Write and delete several repo files in one commit (an entry plus its
   * photo). `content: null` deletes. `expect` refuses the commit if that file
   * changed since the editor opened it (sha), or exists when it should not.
   */
  commit(changes: Change[], message: string, expect?: Expect | Expect[]): Promise<void>;
  /** Raw bytes of a repo file (for photo previews in /admin). */
  readRaw(repoPath: string): Promise<Buffer | null>;
  /** The branch's past saves, for /admin/history. Only on GitHub. */
  history?: History;
}

export interface Change {
  /** Path from the repo root, e.g. src/assets/uploads/board/x.jpg */
  path: string;
  content: Buffer | string | null;
  /** Sha of a blob already in the repo: the file gets that content and `content` is ignored (undo). */
  blob?: string;
}

/** A file's state the commit is built on: this blob sha, or absent. Anything else refuses the commit. */
export interface Expect {
  path: string;
  sha?: string;
  mustNotExist?: boolean;
}

export interface CommitInfo {
  sha: string;
  message: string;
  /** ISO time the commit was made. */
  date: string;
  parents: string[];
}

export interface CommitFile {
  path: string;
  /** Blob sha right after the commit; null when the commit removed the file. */
  after: string | null;
}

export interface History {
  /** The branch saves go to. */
  branch: string;
  /** The commit the branch points at now. */
  head(): Promise<string>;
  /** Commits on the branch, newest first, 100 a page (pages count from 1). */
  log(page: number): Promise<CommitInfo[]>;
  /** One commit and the files it touched. `files: null` when GitHub's list cannot be relied on. */
  files(sha: string): Promise<{ info: CommitInfo; files: CommitFile[] | null }>;
  /** Every file at a commit: path → blob sha. */
  tree(commit: string): Promise<Map<string, string>>;
  blob(sha: string): Promise<Buffer>;
}

/** Repo path of an entry's file. */
export const pathOf = (folder: Folder, id: string) => fileFor(folder, id);

/** A folder of files, e.g. `src/content/sessions` with extension `md`. */
export interface Folder {
  dir: string;
  ext: "md" | "json";
}

const fileFor = (folder: Folder, id: string) => {
  if (!ID_PATTERN.test(id)) throw new StoreError("Invalid id");
  return `${folder.dir}/${id}.${folder.ext}`;
};

const idsFrom = (names: string[], folder: Folder) =>
  names
    .filter((n) => n.endsWith(`.${folder.ext}`))
    .map((n) => n.slice(0, -(folder.ext.length + 1)))
    .filter((id) => ID_PATTERN.test(id));

/* ---------------------------------------------------------------- GitHub */

/* A save's message is one line: a line break typed into a name or a title
   would hide the save from /admin/history. The one thing allowed after it
   is the trailer an undo adds. U+2028 and U+2029 count as breaks too, since
   the `.` history matches with stops at them. */
const oneLine = (message: string) => {
  const trailer = /\n\nUndoes [0-9a-f]{40}\n?$/.exec(message)?.[0] ?? "";
  const head = message.slice(0, message.length - trailer.length);
  if (!/[\r\n\u2028\u2029]/.test(head)) return message;
  return head.replace(/[ \t\r\n\u2028\u2029]+/g, (run) => (/[^ \t]/.test(run) ? " " : run)).trim() + trailer;
};

/* File contents by git blob sha. A sha names exactly one content, so this never
   goes stale; it saves one request per file each time a list is opened. */
const blobs = new Map<string, string>();
/* Commits never change either, so what one touched is kept for the life of the function instance. */
const commitFiles = new Map<string, { info: CommitInfo; files: CommitFile[] | null }>();

/* GitHub names the day a token with an end date stops working in a response
   header (changelog of 26 July 2021). The value's format is not documented and
   was never seen here, so one that cannot be read counts as "not known". */
let tokenExpiry = "";

/** When the website's GitHub token stops working, if GitHub has said so on a request in this instance. */
export function tokenExpires(): Date | null {
  if (!tokenExpiry) return null;
  for (const text of [tokenExpiry, tokenExpiry.replace(" ", "T").replace(/ ?UTC$/, "Z").replace(/ ([+-]\d{2}):?(\d{2})$/, "$1:$2")]) {
    const d = new Date(text);
    if (!Number.isNaN(d.getTime())) return d;
  }
  return null;
}

function githubStore(folder: Folder, token: string, repo: string, branch: string): Store {
  const repoApi = `https://api.github.com/repos/${repo}`;
  const api = `${repoApi}/contents`;
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "eyp-az-admin",
  };
  const ref = `ref=${encodeURIComponent(branch)}`;

  async function call(url: string, init?: Omit<RequestInit, "headers"> & { headers?: Record<string, string> }) {
    const res = await fetch(url, { ...init, headers: { ...headers, ...init?.headers } });
    tokenExpiry = res.headers.get("github-authentication-token-expiration") ?? tokenExpiry;
    if (res.status === 401 || res.status === 403 || res.status === 429) {
      const detail = await detailOf(res);
      const limited = res.status === 429 || res.headers.get("x-ratelimit-remaining") === "0" || /rate limit/i.test(detail);
      throw new StoreError(
        limited
          ? "GitHub is limiting requests right now. Wait a minute, then reload the page and try again."
          : `The editor could not reach the website's files (error ${res.status}), so nothing was saved. Tell whoever manages the website: the GITHUB_TOKEN in Vercel is missing, expired, or lacks "Contents: Read and write" on ${repo}.`,
        { cause: causeOf(res, detail) },
      );
    }
    return res;
  }

  const CHANGED = "Someone else changed this after you opened it. Go back, open it again, and redo your change.";
  const GONE = "Someone else deleted this after you opened it. Go back to the list to check.";
  const detailOf = async (res: Response) => ((await res.json().catch(() => ({}))) as { message?: string }).message ?? "";
  const causeOf = (res: Response, detail: string) => `${res.status} ${res.url}: ${detail || "no message"}`;
  /** Editors see a plain sentence; GitHub's own message goes to the function log via `cause`. */
  const refused = (res: Response, detail: string) =>
    new StoreError(
      res.status >= 500
        ? `GitHub had a problem (error ${res.status}), so the change may or may not have gone through. Reload the page and check before saving again.`
        : `GitHub refused the change (error ${res.status}). Nothing changed on the website. Tell whoever manages the website: the details are in the Vercel function log.`,
      { cause: causeOf(res, detail) },
    );
  /** Same for reads: a plain sentence for the editor, GitHub's message in `cause`. */
  const unreadable = async (res: Response, what: string) =>
    new StoreError(
      res.status >= 500
        ? `GitHub had a problem (error ${res.status}) loading ${what}. Reload the page in a minute.`
        : `GitHub could not load ${what} (error ${res.status}). Tell whoever manages the website: the details are in the Vercel function log.`,
      { cause: causeOf(res, await detailOf(res)) },
    );
  /** A 409/422 from the contents API is a version conflict only when GitHub's message is about the sha. */
  const isShaConflict = (res: Response, detail: string) =>
    (res.status === 409 || res.status === 422) && /does not match|but expected|\bsha\b/i.test(detail);

  async function get(id: string): Promise<StoredFile | null> {
    const res = await call(`${api}/${fileFor(folder, id)}?${ref}`);
    if (res.status === 404) return null;
    if (!res.ok) throw await unreadable(res, id);
    const j = (await res.json()) as { content: string; sha: string };
    const content = Buffer.from(j.content, "base64").toString("utf8");
    blobs.set(j.sha, content);
    return { id, content, sha: j.sha };
  }

  async function put(id: string, content: string, message: string, sha?: string, again = true): Promise<void> {
    const res = await call(`${api}/${fileFor(folder, id)}`, {
      method: "PUT",
      body: JSON.stringify({
        message: oneLine(message),
        content: Buffer.from(content, "utf8").toString("base64"),
        branch,
        ...(sha ? { sha } : {}),
      }),
    });
    if (res.ok) return;
    if (sha && res.status === 404) throw new ConflictError(GONE);
    const detail = await detailOf(res);
    if (isShaConflict(res, detail)) {
      /* GitHub gives this answer too when a different file was saved at the same
         moment (seen 2 Jan 2027: two pages saved together, one refused). Someone
         else changed this only if the file itself is not what the editor opened. */
      if (again && (await get(id))?.sha === sha) return put(id, content, message, sha, false);
      // With a sha: it is stale. Without one (a create): the file already exists.
      throw new ConflictError(sha ? CHANGED : "Something with this name already exists.");
    }
    throw refused(res, detail);
  }

  return {
    kind: "github",
    get,
    async list() {
      const res = await call(`${api}/${folder.dir}?${ref}`);
      if (res.status === 404) return [];
      if (!res.ok) throw await unreadable(res, folder.dir);
      const entries = (await res.json()) as { name: string; type: string; sha: string }[];
      const ids = idsFrom(entries.filter((e) => e.type === "file").map((e) => e.name), folder);
      const shas = new Map(entries.map((e) => [e.name, e.sha]));
      const files = await Promise.all(
        ids.map((id) => {
          const sha = shas.get(`${id}.${folder.ext}`)!;
          const content = blobs.get(sha);
          return content === undefined ? get(id) : { id, content, sha };
        }),
      );
      return files.filter((f): f is StoredFile => f !== null);
    },
    create: (id, content, message) => put(id, content, message),
    update: (id, content, message, sha) => {
      if (!sha) throw new StoreError("Missing version for an update");
      return put(id, content, message, sha);
    },
    async remove(id, message, sha) {
      if (!sha) throw new StoreError("Missing version for a delete");
      for (let attempt = 0; ; attempt++) {
        const res = await call(`${api}/${fileFor(folder, id)}`, {
          method: "DELETE",
          body: JSON.stringify({ message: oneLine(message), sha, branch }),
        });
        if (res.ok) return;
        if (res.status === 404) throw new ConflictError(GONE);
        const detail = await detailOf(res);
        if (!isShaConflict(res, detail)) throw refused(res, detail);
        // As in put(): another file saved at the same moment looks the same. Try once more if this one is untouched.
        const now = attempt === 0 ? await get(id) : undefined;
        if (now === null) throw new ConflictError(GONE);
        if (now?.sha !== sha) throw new ConflictError(CHANGED);
      }
    },
    async readRaw(repoPath) {
      const res = await call(`${api}/${repoPath}?${ref}`, { headers: { Accept: "application/vnd.github.raw" } });
      if (res.status === 404) return null;
      if (!res.ok) throw await unreadable(res, repoPath);
      return Buffer.from(await res.arrayBuffer());
    },
    async commit(changes, message, expect) {
      const git = `https://api.github.com/repos/${repo}/git`;
      const json = async (url: string, init?: Parameters<typeof call>[1]) => {
        const res = await call(url, init);
        if (res.ok) return res.json();
        const detail = await detailOf(res);
        // These steps never touch the branch (only the ref update below does), so nothing was saved.
        if (res.status >= 500) {
          throw new StoreError(`GitHub had a problem (error ${res.status}). Nothing was saved: try again in a minute.`, { cause: causeOf(res, detail) });
        }
        throw refused(res, detail);
      };

      /* Checked at `head`, the commit the new one is built on. The ref update below
         is fast-forward only, so if the tip moved after this check it fails and the
         next attempt checks again. A missing sha never matches, so a form that lost
         its sha fails safe; callers saving a file that did not exist pass mustNotExist. */
      const checkOne = async (head: string, expect: Expect) => {
        const res = await call(`${api}/${expect.path}?ref=${head}`);
        if (!res.ok && res.status !== 404) throw await unreadable(res, expect.path);
        const found = res.status === 404 ? null : ((await res.json()) as { sha: string }).sha;
        if (expect.mustNotExist ? found !== null : found !== expect.sha) {
          throw new ConflictError(
            expect.mustNotExist
              ? "Something with this name already exists."
              : CHANGED,
          );
        }
      };
      const check = async (head: string) => {
        for (const e of expect ? [expect].flat() : []) await checkOne(head, e);
      };

      // Two tries: if someone else committed in between, start again from the new tip.
      for (let attempt = 0; attempt < 2; attempt++) {
        const head = (await json(`${git}/ref/heads/${encodeURIComponent(branch)}`)).object.sha as string;
        await check(head);
        const baseTree = (await json(`${git}/commits/${head}`)).tree.sha as string;
        const tree = await Promise.all(
          changes.map(async (c) => {
            if (c.blob) return { path: c.path, mode: "100644", type: "blob", sha: c.blob };
            if (c.content === null) return { path: c.path, mode: "100644", type: "blob", sha: null };
            const buf = typeof c.content === "string" ? Buffer.from(c.content, "utf8") : c.content;
            const blob = await json(`${git}/blobs`, { method: "POST", body: JSON.stringify({ content: buf.toString("base64"), encoding: "base64" }) });
            return { path: c.path, mode: "100644", type: "blob", sha: blob.sha as string };
          }),
        );
        const newTree = await json(`${git}/trees`, { method: "POST", body: JSON.stringify({ base_tree: baseTree, tree }) });
        const commit = await json(`${git}/commits`, { method: "POST", body: JSON.stringify({ message: oneLine(message), tree: newTree.sha, parents: [head] }) });
        const res = await call(`${git}/refs/heads/${encodeURIComponent(branch)}`, {
          method: "PATCH",
          body: JSON.stringify({ sha: commit.sha, force: false }),
        });
        if (res.ok) return;
        const detail = await detailOf(res);
        /* "Not a fast forward" means the tip moved. Two updates landing together get
           "Reference cannot be updated" instead (seen 1 Jan 2027, two undo requests
           0 ms apart). Both are worth one more try from the new tip; other 422s are
           branch rules or bad input. */
        const busy = /cannot be updated/i.test(detail);
        if (res.status !== 422 || !(busy || /fast.?forward/i.test(detail))) throw refused(res, detail);
        if (attempt === 1) {
          if (busy) throw refused(res, detail);
          throw new ConflictError("Other changes were being saved at the same moment. Nothing was saved: save again.");
        }
      }
    },
    history: {
      branch,
      async head() {
        const res = await call(`${repoApi}/git/ref/heads/${encodeURIComponent(branch)}`);
        if (!res.ok) throw await unreadable(res, "the history");
        return ((await res.json()) as { object: { sha: string } }).object.sha;
      },
      async log(page) {
        const res = await call(`${repoApi}/commits?sha=${encodeURIComponent(branch)}&per_page=100&page=${page}`);
        if (!res.ok) throw await unreadable(res, "the history");
        return ((await res.json()) as GitHubCommit[]).map(infoOf);
      },
      async files(sha) {
        const known = commitFiles.get(sha);
        if (known) return known;
        const res = await call(`${repoApi}/commits/${sha}`);
        if (!res.ok) throw await unreadable(res, "that change");
        const j = (await res.json()) as GitHubCommit & { files?: { filename: string; status: string; sha: string; previous_filename?: string }[] };
        const rows = j.files ?? [];
        const files: CommitFile[] = [];
        /* GitHub lists at most 300 files here, and may show a delete plus an add
           of alike files as one "renamed" row: that is two paths. */
        let reliable = rows.length > 0 && rows.length < 300;
        for (const f of rows) {
          if (f.status === "added" || f.status === "modified") files.push({ path: f.filename, after: f.sha });
          else if (f.status === "removed") files.push({ path: f.filename, after: null });
          else if (f.status === "renamed" && f.previous_filename) files.push({ path: f.previous_filename, after: null }, { path: f.filename, after: f.sha });
          else reliable = false;
        }
        const out = { info: infoOf(j), files: reliable ? files : null };
        commitFiles.set(sha, out);
        return out;
      },
      async tree(commit) {
        const res = await call(`${repoApi}/git/trees/${commit}?recursive=1`);
        if (!res.ok) throw await unreadable(res, "the history");
        const j = (await res.json()) as { truncated: boolean; tree: { path: string; type: string; sha: string }[] };
        if (j.truncated) throw new StoreError("The website has too many files to read its history here. Tell whoever manages the website.");
        return new Map(j.tree.filter((t) => t.type === "blob").map((t) => [t.path, t.sha]));
      },
      async blob(sha) {
        const res = await call(`${repoApi}/git/blobs/${sha}`, { headers: { Accept: "application/vnd.github.raw" } });
        if (!res.ok) throw await unreadable(res, "an earlier version");
        return Buffer.from(await res.arrayBuffer());
      },
    },
  };
}

interface GitHubCommit {
  sha: string;
  parents: { sha: string }[];
  commit: { message: string; committer: { date: string } };
}

const infoOf = (c: GitHubCommit): CommitInfo => ({
  sha: c.sha,
  message: c.commit.message,
  date: c.commit.committer.date,
  parents: c.parents.map((p) => p.sha),
});

/* ----------------------------------------------------------------- local */

function localStore(folder: Folder): Store {
  const abs = (id: string) => path.resolve(process.cwd(), fileFor(folder, id));

  async function get(id: string): Promise<StoredFile | null> {
    try {
      return { id, content: await fs.readFile(abs(id), "utf8") };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw e;
    }
  }

  return {
    kind: "local",
    get,
    async list() {
      let names: string[] = [];
      try {
        names = await fs.readdir(path.resolve(process.cwd(), folder.dir));
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
      }
      const files = await Promise.all(idsFrom(names, folder).map(get));
      return files.filter((f): f is StoredFile => f !== null);
    },
    async create(id, content) {
      try {
        await fs.writeFile(abs(id), content, { encoding: "utf8", flag: "wx" });
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "EEXIST") throw new ConflictError("Something with this name already exists.");
        throw e;
      }
    },
    async update(id, content) {
      await fs.writeFile(abs(id), content, "utf8");
    },
    async remove(id) {
      await fs.unlink(abs(id));
    },
    async readRaw(repoPath) {
      try {
        return await fs.readFile(path.resolve(process.cwd(), repoPath));
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw e;
      }
    },
    async commit(changes, _message, expect) {
      for (const e of expect ? [expect].flat() : []) {
        if (!e.mustNotExist) continue;
        const exists = await fs.access(path.resolve(process.cwd(), e.path)).then(() => true, () => false);
        if (exists) throw new ConflictError("Something with this name already exists.");
      }
      for (const c of changes) {
        const target = path.resolve(process.cwd(), c.path);
        if (c.content === null) await fs.rm(target, { force: true });
        else {
          await fs.mkdir(path.dirname(target), { recursive: true });
          await fs.writeFile(target, c.content);
        }
      }
    },
  };
}

/** null = not configured (deployed without a token). */
export function getStore(folder: Folder): Store | null {
  const token = getSecret("GITHUB_TOKEN");
  if (token) {
    return githubStore(folder, token, getSecret("GITHUB_REPO") ?? "aykhanstoic/openpar", getSecret("GITHUB_BRANCH") ?? "dev");
  }
  return import.meta.env.DEV ? localStore(folder) : null;
}

/** "Saved." follow-up line: where the change went. */
export function publishNote(kind: Store["kind"] | undefined): string {
  return kind === "local"
    ? "Local mode: only the files on this computer changed. Nothing was sent to GitHub."
    : "The website updates in about two minutes.";
}
