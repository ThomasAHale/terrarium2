import Foundation
import Security

struct APIError: LocalizedError {
    let message: String
    var errorDescription: String? { message }
}

/// Talks to one office. Remote access: `Authorization: Bearer <remote token>` (CONTRACTS.md §13).
struct API {
    let office: Office

    private func url(_ path: String) throws -> URL {
        var base = office.baseURL.trimmingCharacters(in: .whitespacesAndNewlines)
        while base.hasSuffix("/") { base.removeLast() }
        guard let u = URL(string: base + path), u.scheme == "http" || u.scheme == "https", u.host != nil else {
            throw APIError(message: "Bad address: \(office.baseURL)")
        }
        return u
    }

    private func request(_ method: String, _ path: String, body: [String: Any]? = nil) async throws -> (Data, Int) {
        var req = URLRequest(url: try url(path), cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 10)
        req.httpMethod = method
        req.setValue("Bearer \(office.token)", forHTTPHeaderField: "Authorization")
        req.setValue("1", forHTTPHeaderField: "x-terrarium")
        if let body {
            req.httpBody = try JSONSerialization.data(withJSONObject: body)
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }
        let (data, resp) = try await URLSession.shared.data(for: req)
        let status = (resp as? HTTPURLResponse)?.statusCode ?? 0
        if status == 401 { throw APIError(message: "Wrong remote token") }
        if status >= 400 {
            let msg = (try? JSONDecoder().decode([String: String].self, from: data))?["error"]
            throw APIError(message: msg ?? "HTTP \(status)")
        }
        return (data, status)
    }

    static func seg(_ s: String) -> String {
        s.addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? s
    }

    /// nil when nothing changed since `rev` (204).
    func state(rev: Int?) async throws -> Snapshot? {
        let (data, status) = try await request("GET", "/api/state" + (rev.map { "?rev=\($0)" } ?? ""))
        if status == 204 { return nil }
        return try JSONDecoder().decode(Snapshot.self, from: data)
    }

    func send(_ method: String, _ path: String, _ body: [String: Any]? = nil) async throws {
        _ = try await request(method, path, body: body)
    }

    func long(_ taskId: String, offset: Int) async throws -> LongPage {
        let (data, _) = try await request("GET", "/api/tasks/\(API.seg(taskId))/long?offset=\(offset)")
        return try JSONDecoder().decode(LongPage.self, from: data)
    }
}

/// The saved office list, as one Keychain item.
enum Keychain {
    private static let base: [String: Any] = [
        kSecClass as String: kSecClassGenericPassword,
        kSecAttrService as String: "terrarium.offices",
        kSecAttrAccount as String: "list",
    ]

    static func load() -> [Office] {
        var q = base
        q[kSecReturnData as String] = true
        q[kSecMatchLimit as String] = kSecMatchLimitOne
        var out: CFTypeRef?
        guard SecItemCopyMatching(q as CFDictionary, &out) == errSecSuccess, let data = out as? Data else { return [] }
        return (try? JSONDecoder().decode([Office].self, from: data)) ?? []
    }

    @discardableResult
    static func save(_ offices: [Office]) -> Bool {
        guard let data = try? JSONEncoder().encode(offices) else { return false }
        let attrs: [String: Any] = [
            kSecValueData as String: data,
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
        ]
        let status = SecItemUpdate(base as CFDictionary, attrs as CFDictionary)
        if status == errSecItemNotFound {
            return SecItemAdd(base.merging(attrs) { $1 } as CFDictionary, nil) == errSecSuccess
        }
        return status == errSecSuccess
    }
}
