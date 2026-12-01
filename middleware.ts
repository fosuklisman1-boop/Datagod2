import { type NextRequest, NextResponse } from "next/server"
import { createServerClient } from "@supabase/ssr"
import { generateShopSession } from "@/lib/shop-token-edge"
import { Ratelimit } from "@upstash/ratelimit"
import { Redis } from "@upstash/redis"
import { getRedisRestEnv } from "@/lib/redis-env"
import { resolveCustomDomain } from "@/lib/custom-domain-lookup"
import { safeRedirectPath } from "@/lib/post-auth-redirect"
import { getServiceRedirect, isPageHidden, normalizeDomainHost } from "@/lib/custom-domains"
import { apiHostRewrite } from "@/lib/api-v2/host"
import { REQUEST_PATH_HEADER, SHOP_ROBOTS_TAG, SITE_KIND_HEADER, classifySiteKind, shouldNoindexRequest } from "@/lib/seo/site-kind"
import { legacyHostRedirect } from "@/lib/seo/host-redirect"
import { subagentsHostRedirect, SUBAGENTS_SUBDOMAIN } from "@/lib/sub-agents/join-host"
import { PERMISSIONS_POLICY, VOICE_CONNECT_SRC } from "@/lib/security-headers"
import { MIDDLEWARE_CALL_TIMEOUT_MS, TIMED_OUT, withinTimeout } from "@/lib/middleware-timeout"

// Per-IP cookie-issuance rate limit. Real customers refresh a handful of cookies
// per browsing session (visit, navigate to checkout, etc.). Attackers harvesting
// fresh cookies for each scripted order burn through this in seconds → 429.
const cookieIssuanceRedisEnv = getRedisRestEnv()
const cookieIssuanceRedis = cookieIssuanceRedisEnv
  ? new Redis({
      url: cookieIssuanceRedisEnv.url,
      token: cookieIssuanceRedisEnv.token,
    })
  : null
const cookieIssuanceLimiter = cookieIssuanceRedis
  ? new Ratelimit({
      redis: cookieIssuanceRedis,
      limiter: Ratelimit.slidingWindow(30, "1 h"),
      prefix: "shop_cookie_issue",
    })
  : null

// Hosts/labels that are NEVER treated as a shop subdomain (they serve the main app).
const RESERVED_SUBDOMAINS = new Set(["www", "app", "admin", "api", SUBAGENTS_SUBDOMAIN])

// Root domain the app runs under (e.g. "datagod.store"). Subdomains of this become
// shop storefronts. Falls back to the production domain when the env var is unset.
const ROOT_DOMAIN = (process.env.NEXT_PUBLIC_ROOT_DOMAIN || "datagod.store").toLowerCase()

// Matches a request for a static file (last path segment has an extension), e.g.
// /favicon_custom.ico, /sw.js, /manifest.json, /robots.txt. These live in /public
// and must NOT be rewritten into the /shop/<sub>/ tree (they'd 404).
const PUBLIC_FILE = /\.[^/]+$/

// Given a request Host header, return the shop subdomain label if the host is a
// storefront subdomain (e.g. "my-shop.datagod.store" -> "my-shop"), else null.
// Handles local dev too: "my-shop.localhost:3000" -> "my-shop".
function getShopSubdomain(host: string | null): string | null {
  if (!host) return null
  const hostname = host.split(":")[0].toLowerCase() // strip port

  let label: string | null = null
  if (hostname.endsWith(".localhost")) {
    // e.g. "my-shop.localhost" -> "my-shop"; bare "localhost" has no label.
    label = hostname.slice(0, -".localhost".length)
  } else if (hostname.endsWith(`.${ROOT_DOMAIN}`)) {
    label = hostname.slice(0, -(`.${ROOT_DOMAIN}`.length))
  }

  if (!label) return null
  // Only single-label subdomains are storefronts (reject "a.b.datagod.store").
  if (label.includes(".")) return null
  if (RESERVED_SUBDOMAINS.has(label)) return null
  return label
}

export async function middleware(request: NextRequest) {
  const nonce = btoa(crypto.randomUUID())
  const path = request.nextUrl.pathname

  // ── Canonical host redirect ──────────────────────────────────────────────
  // The bare apex (e.g. "datagod.store") and "www.datagod.store" both serve
  // the app with no redirect between them today — every page's metadataBase
  // and canonical tag hardcode the www host, so the apex was silently
  // duplicating that content under a second, uncanonicalized host. Force
  // apex -> www so search engines consolidate ranking signal onto one host.
  // Only the exact bare root domain matches here — shop subdomains, custom
  // domains, localhost, and Vercel preview URLs are untouched.
  const requestHostname = request.headers.get("host")?.split(":")[0]?.toLowerCase() ?? null
  if (requestHostname === ROOT_DOMAIN) {
    const url = request.nextUrl.clone()
    url.hostname = `www.${ROOT_DOMAIN}`
    return NextResponse.redirect(url, 308)
  }

  // ── app./admin. hosts ────────────────────────────────────────────────────
  // These reserved subdomains served the whole main site as duplicate hosts.
  // 308 them to the same path on www (see lib/seo/host-redirect.ts for what is
  // kept). The query string is preserved.
  const legacyTarget = legacyHostRedirect(request.headers.get("host"), path, ROOT_DOMAIN)
  if (legacyTarget) {
    const target = new URL(legacyTarget)
    target.search = request.nextUrl.search
    return NextResponse.redirect(target, 308)
  }

  // ── Sub-agent sign-up link host ──────────────────────────────────────────
  // https://subagents.<root>/<shop> redirects to that shop's join page on the main site.
  const subagentsTarget = subagentsHostRedirect(request.headers.get("host"), path, ROOT_DOMAIN)
  if (subagentsTarget) {
    return NextResponse.redirect(subagentsTarget, 307)
  }

  // ── Developer API host ───────────────────────────────────────────────────
  // https://api.<root>/v2/* is served by the /api/v2/* route handlers. Rewrite (not
  // redirect) so API clients never see a hop; the /api/v2 path on the main host keeps working.
  const apiRewrite = apiHostRewrite(request.headers.get("host"), path, ROOT_DOMAIN)
  if (apiRewrite) {
    const url = request.nextUrl.clone()
    url.pathname = apiRewrite
    const apiHeaders = new Headers(request.headers)
    apiHeaders.set(SITE_KIND_HEADER, classifySiteKind(request.headers.get("host"), { shopSubdomain: null, customDomain: false }, ROOT_DOMAIN))
    return NextResponse.rewrite(url, { request: { headers: apiHeaders } })
  }

  // ── Subdomain storefront rewrite ────────────────────────────────────────────
  // <shop>.datagod.store/* is rewritten internally to /shop/<shop>/* so the existing
  // app/shop/[slug] routes serve it. The browser URL stays clean (rewrite, not redirect).
  // The [slug] param then carries the SUBDOMAIN value; downstream lookups resolve a shop
  // by EITHER subdomain OR shop_slug (see lib/shop-service.ts), keeping path URLs working.
  //
  // rewritePathname is the internal target (e.g. "/shop/my-shop/checkout") or null on the
  // main host. We DON'T return early — the rewrite flows through the rest of the pipeline
  // below so storefront pages still get the CSP nonce, security headers, and __shop_sess.
  const shopSubdomain = getShopSubdomain(request.headers.get("host"))
  const rewritePathname =
    shopSubdomain &&
    !path.startsWith("/shop/") &&
    !path.startsWith("/api") &&
    !path.startsWith("/_next") &&
    !PUBLIC_FILE.test(path)
      ? `/shop/${shopSubdomain}${path === "/" ? "" : path}`
      : null

  // ── Custom domain resolution ────────────────────────────────────────────────
  // A host that isn't the root domain and isn't a shop subdomain may be an
  // admin-configured custom domain (its own branding, scoped to one service).
  // Unmapped/unknown hosts fail open to normal main-site rendering — see
  // lib/custom-domain-lookup.ts.
  //
  // isMainAppHost is a pure, synchronous check computed BEFORE resolveCustomDomain
  // is ever called, so none of the main app's own host shapes — the root domain,
  // any subdomain of it (www/app/admin/api/shop-subdomains), localhost, or a
  // Vercel preview/prod alias — pay the Redis/Supabase cost of a lookup on every
  // request, not even a cached-negative one.
  const hostname = normalizeDomainHost(request.headers.get("host"))
  const isMainAppHost =
    !hostname ||
    hostname === ROOT_DOMAIN ||
    hostname.endsWith(`.${ROOT_DOMAIN}`) ||
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname.endsWith(".vercel.app")
  //
  // Time-boxed: a slow Redis/Supabase lookup must not hang the request into a
  // 504 MIDDLEWARE_INVOCATION_TIMEOUT. On timeout, fail open to main-site
  // rendering, same as an unmapped host.
  const customDomainLookup =
    !shopSubdomain && hostname && !isMainAppHost
      ? await withinTimeout(resolveCustomDomain(hostname))
      : null
  if (customDomainLookup === TIMED_OUT) {
    console.warn(`[MIDDLEWARE] Custom domain lookup timed out after ${MIDDLEWARE_CALL_TIMEOUT_MS}ms for host=${hostname} — rendering as main site`)
  }
  const customDomainConfig = customDomainLookup === TIMED_OUT ? null : customDomainLookup

  // Shop mode: every OTHER path, including "/", rewrites into the linked
  // shop's storefront — same guard conditions as the shop-subdomain rewrite
  // above (excluding /shop/, /api, /_next, any path with a file extension
  // like /robots.txt or /sitemap.xml which have no route under
  // app/shop/[slug]/, and /auth, /dashboard, /admin — the shared
  // account-system routes, which have no shop-scoped equivalent and must
  // keep rendering normally on this host rather than 404ing via a rewrite
  // into a nonexistent /shop/<sub>/auth/... path).
  // This does NOT return early — like the shop-subdomain rewrite, it flows
  // through the rest of the pipeline below so shop-mode pages still get CSP
  // headers, the nonce, and __shop_sess.
  // Under wildcard mode (every active, non-blocked shop usable as a
  // subdomain of this one domain — see lib/custom-domain-lookup.ts), the
  // rewrite target is the REQUESTED subdomain label itself — e.g. "kofi"
  // from "kofi.clingshub.com" — not one fixed shop. resolveCustomDomain's
  // own subdomain-fallback lookup already confirmed this exact label is an
  // active, non-blocked shop's own subdomain before returning this config,
  // so middleware only re-derives the same label; it doesn't re-verify it.
  //
  // This must NOT fire for a bare-domain visit (hostname IS the domain
  // itself) or its "www." form: both resolve via resolveCustomDomain's
  // exact-host/www-toggle paths, not the subdomain-fallback path, so a
  // naive hostname.split(".")[0] there would wrongly extract "clingshub" or
  // "www" as if it were a real shop subdomain. RESERVED_SUBDOMAINS (defined
  // above for the ROOT_DOMAIN rewrite) already excludes "www" from ever
  // being a valid shop label, so reusing it here closes that case; the
  // `hostname === "<label>.<domain>"` reconstruction below is the
  // authoritative guard regardless of which label is involved.
  const strippedLabel = hostname && hostname.includes(".") ? hostname.slice(0, hostname.indexOf(".")) : null
  const wildcardLabelValid =
    !!customDomainConfig?.wildcard_shops_enabled &&
    !!strippedLabel &&
    !RESERVED_SUBDOMAINS.has(strippedLabel) &&
    hostname === `${strippedLabel}.${customDomainConfig.domain}`

  const shopModeSubdomain = wildcardLabelValid ? strippedLabel : customDomainConfig?.linked_shop_subdomain

  const customDomainShopRewritePathname =
    shopModeSubdomain &&
    !path.startsWith("/shop/") &&
    !path.startsWith("/api") &&
    !path.startsWith("/_next") &&
    !path.startsWith("/auth") &&
    !path.startsWith("/dashboard") &&
    !path.startsWith("/admin") &&
    !PUBLIC_FILE.test(path)
      ? `/shop/${shopModeSubdomain}${path === "/" ? "" : path}`
      : null

  // Account-mode checks below (landing-page-hide, service-redirect) are
  // skipped only for a path that's actually being shop-rewritten — not for
  // every request on a shop-linked domain. /auth and /dashboard are
  // deliberately excluded from the shop rewrite above (they still render
  // normally on a shop-linked domain, e.g. so a customer can still manage an
  // existing account), so hidden_pages/services must still be enforced for
  // THOSE paths even when this domain is shop-linked — otherwise a
  // dealer-tool page an admin hid via the checklist would stay reachable by
  // direct URL just because a shop happens to be linked. "/" itself is
  // always covered by customDomainShopRewritePathname on a shop-linked
  // domain, so the landing-page-hide check below naturally never fires
  // there regardless of this guard.
  if (customDomainConfig && !customDomainShopRewritePathname) {
    // Landing-page-hide: "/" skips the marketing homepage entirely and goes
    // straight to login, regardless of auth state. Checked before the
    // service-redirect below since "/" would otherwise just fall through as
    // an unrestricted account-wide path.
    if (isPageHidden("landing_page", customDomainConfig.hidden_pages) && path === "/") {
      const url = request.nextUrl.clone()
      url.pathname = "/auth/login"
      return NextResponse.redirect(url)
    }

    const serviceRedirectPath = getServiceRedirect(path, customDomainConfig.services, customDomainConfig.hidden_pages)
    if (serviceRedirectPath) {
      const url = request.nextUrl.clone()
      url.pathname = serviceRedirectPath
      return NextResponse.redirect(url)
    }
  }

  // ── Host kind ──────────────────────────────────────────────────────────────
  // One signal for "which kind of host is this" (main | shop | custom), read by
  // lib/seo/site.ts (isMainSiteRequest / isMainSiteHost). Set on every request
  // that passes through below, overwriting any client-supplied value.
  // x-domain-site-name alone can't answer this: it is only set for custom
  // domains, not for <shop>.<root> subdomains.
  const siteKind = classifySiteKind(
    request.headers.get("host"),
    { shopSubdomain, customDomain: !!customDomainConfig },
    ROOT_DOMAIN,
  )

  // Builds request headers that include the nonce for the layout server component,
  // plus the resolved custom-domain branding (if any) for app/layout.tsx to read.
  const buildRequestHeaders = () => {
    const h = new Headers(request.headers)
    h.set("x-nonce", nonce)
    h.set(SITE_KIND_HEADER, siteKind)
    // Lets the root layout answer 5xx for a product page whose live facts failed (lib/seo/product-status.ts).
    h.set(REQUEST_PATH_HEADER, path)
    // Always clear any inherited/client-supplied x-domain-* headers first, then
    // re-set them only when genuinely resolved below. Without this, a request
    // to the main site that happens to carry a client-supplied x-domain-services
    // header would pass it straight through unmodified, and app/layout.tsx
    // reading it (even with its own validation) has no protection against a
    // header that was never meant to be there in the first place.
    h.delete("x-domain-services")
    h.delete("x-domain-site-name")
    h.delete("x-domain-logo")
    h.delete("x-domain-color")
    h.delete("x-domain-hidden-pages")
    if (customDomainConfig) {
      try {
        h.set("x-domain-services", customDomainConfig.services.join(","))
        h.set("x-domain-site-name", customDomainConfig.site_name)
        if (customDomainConfig.logo_url) h.set("x-domain-logo", customDomainConfig.logo_url)
        if (customDomainConfig.primary_color) h.set("x-domain-color", customDomainConfig.primary_color)
        h.set("x-domain-hidden-pages", customDomainConfig.hidden_pages.join(","))
      } catch (e) {
        // A malformed branding value must never take down every request to this
        // domain — skip branding for this request rather than throwing out of
        // middleware.
        console.error("[MIDDLEWARE] Failed to set custom-domain branding headers:", e instanceof Error ? e.message : e)
      }
    }
    return h
  }

  // Produces the outgoing response: a rewrite to the storefront path on a shop
  // subdomain (URL bar unchanged), or a normal passthrough on the main host.
  const makeResponse = () => {
    const init = { request: { headers: buildRequestHeaders() } }
    const effectiveRewrite = rewritePathname ?? customDomainShopRewritePathname
    if (effectiveRewrite) {
      const url = request.nextUrl.clone()
      url.pathname = effectiveRewrite
      return NextResponse.rewrite(url, init)
    }
    return NextResponse.next(init)
  }

  // Start with a base response. If Supabase needs to refresh the session cookie,
  // the setAll callback below will replace this with a new response that carries
  // the refreshed cookie — so always use the `response` variable, not this initial value.
  let response = makeResponse()

  // Set to false if the session check below times out. The refresh it started
  // keeps running, and if it finishes later its setAll would replace `response`
  // after the security headers were already set on it — so late writes are ignored.
  let acceptSessionCookieWrites = true

  // SSR Supabase client — reads from and writes to request/response cookies.
  const supabase = createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      cookies: {
        getAll() {
          return request.cookies.getAll()
        },
        setAll(cookiesToSet) {
          if (!acceptSessionCookieWrites) return
          // Propagate refreshed session cookies to both the forwarded request
          // and the outgoing response so downstream components see the new token.
          cookiesToSet.forEach(({ name, value }) => request.cookies.set(name, value))
          response = makeResponse()
          cookiesToSet.forEach(({ name, value, options }) =>
            response.cookies.set(name, value, options)
          )
        },
      },
    },
  )

  // getSession() is a local JWT decode while the access token is valid, but once it
  // has expired it makes a network call to Supabase Auth to refresh it — so it is
  // time-boxed like every other network call here. If it times out the auth state
  // is unknown: protected paths get a 503 (fail closed) and other paths render
  // normally, rather than bouncing a signed-in user to login. Individual API routes still perform the
  // authoritative getUser() check before serving data.
  const sessionResult = await withinTimeout(supabase.auth.getSession())
  const sessionUnknown = sessionResult === TIMED_OUT
  if (sessionUnknown) {
    acceptSessionCookieWrites = false
    console.warn(`[MIDDLEWARE] Supabase getSession timed out after ${MIDDLEWARE_CALL_TIMEOUT_MS}ms path=${path} — protected paths get 503`)
  }
  const isAuthenticated = !sessionUnknown && !!sessionResult.data.session

  // ── Server-side route guards ────────────────────────────────────────────────
  // Unauthenticated users trying to reach protected pages are redirected to login
  // before any HTML is sent — closing the client-side-only-protection gap.
  const isProtectedPath = path.startsWith("/admin") || path.startsWith("/dashboard")

  // Auth state unknown (session check timed out): fail CLOSED on protected pages
  // with a short-lived 503 rather than serving them to a possibly signed-out visitor.
  if (sessionUnknown && isProtectedPath) {
    return new NextResponse("Service temporarily unavailable. Please try again in a few seconds.", {
      status: 503,
      headers: { "Retry-After": "5", "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
    })
  }

  if (!isAuthenticated && isProtectedPath) {
    const loginUrl = request.nextUrl.clone()
    loginUrl.pathname = "/auth/login"
    loginUrl.searchParams.set("redirect", path)
    return NextResponse.redirect(loginUrl)
  }

  // Authenticated users navigating to auth pages are bounced to the dashboard,
  // EXCEPT /auth/reset-password: Supabase's magic-link flow signs the user in
  // via the OTP token before they land on that page, so it must stay accessible.
  if (
    isAuthenticated &&
    path.startsWith("/auth") &&
    !path.startsWith("/auth/reset-password") &&
    !path.startsWith("/auth/complete-profile") &&
    !path.startsWith("/auth/callback")
  ) {
    // Honor a remembered destination (?redirect=/dashboard/x) so a user who is
    // already signed in still lands on the page they clicked, not the dashboard root.
    const target = safeRedirectPath(request.nextUrl.searchParams.get("redirect"))
    return NextResponse.redirect(new URL(target, request.nextUrl.origin))
  }

  // ── Security headers ────────────────────────────────────────────────────────
  const csp = [
    "default-src 'self'",
    // 'unsafe-inline' kept for legacy browsers; ignored by CSP2+ when nonce present.
    // 'strict-dynamic' propagates trust to scripts loaded dynamically by a nonce-d script
    // (covers GTM injected by PostHog, Paystack's Pusher loader, etc.).
    // 'unsafe-eval' intentionally removed — Next.js production builds don't need it.
    `script-src 'self' 'unsafe-inline' 'nonce-${nonce}' 'strict-dynamic' https://js.paystack.co https://checkout.paystack.com https://www.googletagmanager.com https://storage.googleapis.com https://challenges.cloudflare.com`,
    "style-src 'self' 'unsafe-inline' https://paystack.com https://checkout.paystack.com https://fonts.googleapis.com",
    "font-src 'self' data: https://fonts.gstatic.com",
    "img-src 'self' data: https: blob:",
    "frame-src https://checkout.paystack.com https://challenges.cloudflare.com https://td.doubleclick.net https://www.googletagmanager.com",
    // frame-ancestors replaces X-Frame-Options; keep both for broad compatibility.
    "frame-ancestors 'self' https://js.paystack.co",
    "worker-src 'self' blob:",
    "connect-src 'self' https://js.paystack.co https://api.paystack.co https://paystack.com https://checkout.paystack.com https://supabase.co https://*.supabase.co wss://*.supabase.co https://storage.googleapis.com https://eu.i.posthog.com https://eu-assets.i.posthog.com https://*.google-analytics.com https://analytics.google.com https://*.analytics.google.com https://www.google.com https://www.google.com.gh https://*.g.doubleclick.net https://pagead2.googlesyndication.com https://*.googletagmanager.com https://challenges.cloudflare.com " + VOICE_CONNECT_SRC.join(" "),
    // Harden against injection via object/data URIs and base-tag hijacking.
    "object-src 'none'",
    "base-uri 'self'",
  ].join("; ")

  response.headers.set("Content-Security-Policy", csp)
  // Shops (and every non-main host) stay out of search indexes so data-bundle searches land on the main site.
  if (shouldNoindexRequest(siteKind, path)) response.headers.set("X-Robots-Tag", SHOP_ROBOTS_TAG)
  // Isolates the top-level window from cross-origin pop-ups (e.g. XS-Leaks).
  // 'same-origin-allow-popups' keeps Paystack's checkout pop-up working.
  response.headers.set("Cross-Origin-Opener-Policy", "same-origin-allow-popups")
  // Mic + camera for this origin only (Clings voice/video calls); geolocation stays off.
  response.headers.set("Permissions-Policy", PERMISSIONS_POLICY)

  // ── Shop session cookie ─────────────────────────────────────────────────────
  // Set __shop_sess on any /shop/<slug>* page load, bound to that specific slug.
  // The order endpoints require this cookie to be present, signature-valid, AND
  // its embedded slug to match the order's target shop slug. This blocks both
  // (a) scripts hitting the API without loading the shop page, and (b) using one
  // harvested cookie to attack multiple shops.
  // On a shop subdomain the public path is "/", "/checkout", etc., so match against
  // the rewritten internal path ("/shop/<subdomain>/…") to bind the cookie correctly.
  const effectivePath = rewritePathname ?? customDomainShopRewritePathname ?? path
  const shopMatch = effectivePath.match(/^\/shop\/([^/]+)/)
  if (shopMatch) {
    const slug = decodeURIComponent(shopMatch[1])

    // Per-IP cookie-issuance rate limit — caps harvest throughput.
    let issuanceAllowed = true
    if (cookieIssuanceLimiter) {
      const ip =
        request.headers.get("x-vercel-forwarded-for")?.split(",")[0]?.trim() ||
        request.headers.get("x-forwarded-for")?.split(",").pop()?.trim() ||
        "unknown"
      try {
        // Time-boxed; on timeout fail open like a Redis error does.
        const limitResult = await withinTimeout(cookieIssuanceLimiter.limit(ip))
        if (limitResult === TIMED_OUT) {
          console.warn(`[MIDDLEWARE] Cookie issuance rate-limit check timed out after ${MIDDLEWARE_CALL_TIMEOUT_MS}ms — allowing`)
        } else if (!limitResult.success) {
          issuanceAllowed = false
          console.warn(`[MIDDLEWARE] Cookie issuance rate-limited for IP=${ip} slug=${slug}`)
        }
      } catch (e) {
        // Fail open — Redis hiccup shouldn't block legitimate browsing.
      }
    }

    if (issuanceAllowed) {
      try {
        const token = await generateShopSession(slug)
        response.cookies.set("__shop_sess", token, {
          httpOnly: true,
          secure: process.env.NODE_ENV === "production",
          sameSite: "lax",
          maxAge: 10 * 60,
          path: "/",
        })
      } catch (e) {
        console.error("[MIDDLEWARE] Failed to set __shop_sess cookie:", e instanceof Error ? e.message : e)
      }
    }
  }

  return response
}

export const config = {
  matcher: [
    /*
     * Match all request paths except for the ones starting with:
     * - api (API routes)
     * - _next/static (static files)
     * - _next/image (image optimization files)
     * - favicon-v2.jpeg (favicon file)
     * - public (public files)
     */
    "/((?!api|_next/static|_next/image|favicon-v2.jpeg|public).*)",
  ],
}
