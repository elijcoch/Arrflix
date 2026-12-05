package expo.modules.arrflixaccess

import android.media.audiofx.DynamicsProcessing
import android.os.Build
import android.webkit.CookieManager
import android.annotation.TargetApi
import expo.modules.kotlin.Promise
import expo.modules.kotlin.functions.Queues
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.sharedobjects.SharedObject

/**
 * Cookie helpers for the Arrflix Android app: reads the Cloudflare Access cookie after web sign-in
 * (the WebView shares Android's CookieManager) and clears a server's cookies on sign-out.
 *
 * Android playback uses the server's signed playback URLs, which need no cookie, so
 * installManifestCookie only reports success to keep one API across platforms.
 */
class ArrflixAccessModule : Module() {
  private val accessCookieName = "CF_Authorization"

  /** Compressors by audio session; holding them keeps the effect alive until it's turned off. */
  private val compressors = mutableMapOf<Int, DynamicsProcessing>()

  /**
   * "Reduce loud sounds": a single-band compressor (4:1 above -30 dB, soft knee) with makeup
   * gain, then a limiter, on the player's own audio session, so only Arrflix's audio changes.
   */
  private fun audioSession(player: SharedObject): Int? = try {
    val exoPlayer = player.javaClass.getMethod("getPlayer").invoke(player)
    exoPlayer?.javaClass?.getMethod("getAudioSessionId")?.invoke(exoPlayer) as? Int
  } catch (error: Exception) {
    null
  }

  @TargetApi(Build.VERSION_CODES.P)
  private fun compressor(session: Int): DynamicsProcessing {
    val config = DynamicsProcessing.Config.Builder(
      DynamicsProcessing.VARIANT_FAVOR_FREQUENCY_RESOLUTION,
      2, // channels
      false, 0, // pre-EQ
      true, 1, // one multiband-compressor band covering the whole range
      false, 0, // post-EQ
      true, // limiter
    ).build()
    // enabled, cutoff Hz, attack ms, release ms, ratio, threshold dB, knee dB, noise gate dB, expander ratio, pre-gain dB, post-gain dB
    val band = DynamicsProcessing.MbcBand(true, 20000f, 5f, 300f, 4f, -30f, 12f, -90f, 1f, 0f, 5f)
    // in use, enabled, link group, attack ms, release ms, ratio, threshold dB, post-gain dB
    val limiter = DynamicsProcessing.Limiter(true, true, 0, 1f, 100f, 20f, -1.5f, 0f)
    return DynamicsProcessing(0, session, config).apply {
      setMbcBandAllChannelsTo(0, band)
      setLimiterAllChannelsTo(limiter)
      setEnabled(true)
    }
  }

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

    // Returns whether compression is now in the requested state (false: unsupported, Android < 9).
    // `player` is expo-video's VideoPlayer; its ExoPlayer is read reflectively so this module
    // doesn't need to compile against expo-video and Media3.
    AsyncFunction("setDynamicRangeCompression") { player: SharedObject, enabled: Boolean ->
      if (Build.VERSION.SDK_INT < Build.VERSION_CODES.P) return@AsyncFunction false
      val session = audioSession(player) ?: return@AsyncFunction false
      if (session <= 0) return@AsyncFunction false
      if (!enabled) {
        compressors.remove(session)?.release()
        return@AsyncFunction true
      }
      if (compressors.containsKey(session)) return@AsyncFunction true
      try {
        compressors[session] = compressor(session)
        true
      } catch (error: Exception) {
        false
      }
    }.runOnQueue(Queues.MAIN)

    OnDestroy {
      compressors.values.forEach { it.release() }
      compressors.clear()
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
