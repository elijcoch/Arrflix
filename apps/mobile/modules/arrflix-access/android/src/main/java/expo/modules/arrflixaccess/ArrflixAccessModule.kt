package expo.modules.arrflixaccess

import android.webkit.CookieManager
import expo.modules.kotlin.Promise
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

/**
 * Cookie helpers for the Arrflix Android app: reads the Cloudflare Access cookie after web sign-in
 * (the WebView shares Android's CookieManager) and clears a server's cookies on sign-out.
 *
 * Android playback uses the server's signed playback URLs, which need no cookie, so
 * installManifestCookie only reports success to keep one API across platforms.
 */
class ArrflixAccessModule : Module() {
  private val accessCookieName = "CF_Authorization"

  override fun definition() = ModuleDefinition {
    Name("ArrflixAccess")

    AsyncFunction("readAuthorizationCookie") { host: String, promise: Promise ->
      val header = CookieManager.getInstance().getCookie("https://$host/") ?: ""
      val value = header.split(";")
        .map { it.trim() }
        .firstOrNull { it.startsWith("$accessCookieName=") }
        ?.substringAfter("=")
        ?.takeIf { it.isNotEmpty() }
      promise.resolve(value)
    }

    AsyncFunction("installManifestCookie") { _: String, _: String, _: String ->
      true
    }

    AsyncFunction("clearCookies") { host: String, promise: Promise ->
      val manager = CookieManager.getInstance()
      val url = "https://$host/"
      // Expire each cookie for this server, then flush; other sites' cookies are left alone.
      (manager.getCookie(url) ?: "").split(";")
        .map { it.trim().substringBefore("=") }
        .filter { it.isNotEmpty() }
        .forEach { name -> manager.setCookie(url, "$name=; Max-Age=0; Path=/") }
      manager.flush()
      promise.resolve(null)
    }
  }
}
