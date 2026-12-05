import ExpoModulesCore
import Foundation
import WebKit

/// Cookie helpers for the Arrflix iOS app: reads the Cloudflare Access cookie after web sign-in,
/// and scopes a session cookie to the playback relay so AVPlayer can authenticate its requests.
public final class ArrflixAccessModule: Module {
  private let accessCookieName = "CF_Authorization"

  private func normalized(_ domain: String) -> String {
    domain.trimmingCharacters(in: CharacterSet(charactersIn: ".")).lowercased()
  }

  private func installCookie(host: String, name: String, token: String, path: String) -> Bool {
    // Keep the cookie on the Arrflix relay path used by AVPlayer.
    guard let url = URL(string: "https://\(host)\(path)"),
          let cookie = HTTPCookie(properties: [
            .name: name, .value: token, .originURL: url,
            .path: path, .secure: "TRUE", .discard: "TRUE"
          ]) else { return false }
    HTTPCookieStorage.shared.setCookie(cookie)
    return true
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
      self.installCookie(host: host, name: name, token: token, path: "/api/stream/hls/")
    }.runOnQueue(.main)

    AsyncFunction("installLiveCookie") { (host: String, name: String, token: String) -> Bool in
      self.installCookie(host: host, name: name, token: token, path: "/api/live/relay/")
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
