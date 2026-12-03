import ExpoModulesCore
import Foundation
import WebKit

/// Cookie helpers for the Arrflix iOS app: reads the Cloudflare Access cookie after web sign-in,
/// and scopes a session cookie to the HLS playlist route so AVPlayer can load private playlists.
public final class ArrflixAccessModule: Module {
  private let accessCookieName = "CF_Authorization"
  private let manifestPath = "/api/stream/hls/"

  private func normalized(_ domain: String) -> String {
    domain.trimmingCharacters(in: CharacterSet(charactersIn: ".")).lowercased()
  }

  public func definition() -> ModuleDefinition {
    Name("ArrflixAccess")

    AsyncFunction("readAuthorizationCookie") { (host: String, promise: Promise) in
      let store = WKWebsiteDataStore.default().httpCookieStore
      store.getAllCookies { cookies in
        let cookie = cookies.first {
          $0.name == self.accessCookieName && self.normalized($0.domain) == host.lowercased()
            && $0.isSecure && ($0.expiresDate.map { $0 > Date() } ?? true)
        }
        promise.resolve(cookie?.value)
      }
    }.runOnQueue(.main)

    AsyncFunction("installManifestCookie") { (host: String, name: String, token: String) -> Bool in
      // AVPlayer reads the system cookie store. Scope the cookie to the playlist route so it is
      // never sent to the CDN that serves the video segments.
      guard let url = URL(string: "https://\(host)\(self.manifestPath)"),
            let cookie = HTTPCookie(properties: [
              .name: name, .value: token, .originURL: url,
              .path: self.manifestPath, .secure: "TRUE", .discard: "TRUE"
            ]) else { return false }
      HTTPCookieStorage.shared.setCookie(cookie)
      return true
    }.runOnQueue(.main)

    AsyncFunction("clearCookies") { (host: String, promise: Promise) in
      for cookie in HTTPCookieStorage.shared.cookies ?? []
        where self.normalized(cookie.domain) == host.lowercased() {
        HTTPCookieStorage.shared.deleteCookie(cookie)
      }
      let store = WKWebsiteDataStore.default().httpCookieStore
      store.getAllCookies { cookies in
        let group = DispatchGroup()
        for cookie in cookies {
          group.enter()
          store.delete(cookie) { group.leave() }
        }
        group.notify(queue: .main) { promise.resolve(nil) }
      }
    }.runOnQueue(.main)
  }
}
