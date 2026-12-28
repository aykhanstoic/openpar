import { defineMiddleware } from "astro:middleware";
import { middleware as i18n } from "astro:i18n";

/**
 * Locale routing for the public site (every page under /en/ or /az/), as
 * `prefixDefaultLocale: true` did before routing went manual. /admin is
 * English-only and outside the locale tree, so it skips this.
 */
const localeRouting = i18n({ prefixDefaultLocale: true, redirectToDefaultLocale: true });

export const onRequest = defineMiddleware((context, next) => {
  /* Every image is made at build time. Left open, the resizing endpoint lets
     anyone make the server produce huge images. The dev server needs it. */
  if (import.meta.env.PROD && context.routePattern === "/_image") return new Response("Not found", { status: 404 });
  const p = context.url.pathname;
  if (p === "/admin" || p.startsWith("/admin/")) return next();
  return localeRouting(context, next);
});
