import { historyStore, isEditorSave } from "./history";
import { StoreError, tokenExpires } from "./store";

/**
 * What the dashboard says about the website itself: whether the latest save
 * has been published, and whether the GitHub token is about to stop working.
 *
 * "Published" is read from the deployment answering this request: Vercel
 * gives a function the commit it was built from (VERCEL_GIT_COMMIT_SHA, with
 * "Enable access to System Environment Variables" on in the project). /admin
 * is always served by the newest build that succeeded, so when that commit is
 * not the tip of the branch, a newer save is still building or its build
 * failed. Without the variable, or outside production, nothing is said.
 *
 * A commit's date is when it was made, not when it reached the branch, and a
 * developer's push can carry older commits. Only an editor save is known to
 * have been committed at the moment it was saved, so only one is called stuck.
 */
export interface SiteStatus {
  /** current: the newest save is live. publishing: it is on its way. stuck: it should be live by now and is not. */
  live?: "current" | "publishing" | "stuck";
  /** ISO time of the newest save, when it is not live yet. */
  savedAt?: string;
  /** The token stops working on this day, which is close. */
  tokenExpires?: Date;
  /** The website's files cannot be reached at all; the sentence says why. */
  problem?: string;
}

const PUBLISH_MINUTES = 10;
const WARN_DAYS = 30;

export async function siteStatus(now = Date.now()): Promise<SiteStatus> {
  const store = historyStore();
  if (!store) return {};
  const out: SiteStatus = {};
  try {
    const head = await store.history.head();
    const built = process.env.VERCEL_GIT_COMMIT_SHA;
    const onBranch = process.env.VERCEL_ENV === "production" && process.env.VERCEL_GIT_COMMIT_REF === store.history.branch;
    if (built && onBranch) {
      if (built === head) out.live = "current";
      else {
        const { info } = await store.history.files(head);
        const young = now - Date.parse(info.date) < PUBLISH_MINUTES * 60_000;
        if (young || isEditorSave(info.message)) {
          out.savedAt = info.date;
          out.live = young ? "publishing" : "stuck";
        }
      }
    }
  } catch (e) {
    console.error(e);
    if (e instanceof StoreError) out.problem = e.message;
  }
  const expires = tokenExpires();
  if (expires && expires.getTime() - now < WARN_DAYS * 86_400_000) out.tokenExpires = expires;
  return out;
}
