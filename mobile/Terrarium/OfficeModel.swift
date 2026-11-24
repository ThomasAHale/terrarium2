import Foundation

/// Live state of one office: polls GET /api/state?rev= every few seconds (204 = unchanged).
@MainActor
final class OfficeModel: ObservableObject {
    let office: Office
    @Published private(set) var snap: Snapshot?
    @Published var error: String?

    private var api: API { API(office: office) }

    init(office: Office) { self.office = office }

    func poll() async {
        while !Task.isCancelled {
            await refresh()
            try? await Task.sleep(nanoseconds: 3_000_000_000)
        }
    }

    func refresh() async {
        do {
            if let s = try await api.state(rev: snap?.state.rev) { snap = s }
            error = nil
        } catch is CancellationError {
        } catch let e as URLError where e.code == .cancelled {
        } catch {
            self.error = error.localizedDescription
        }
    }

    /// Any write, followed by an immediate refresh. Returns false (and sets `error`) on failure.
    @discardableResult
    func act(_ method: String, _ path: String, _ body: [String: Any]? = nil) async -> Bool {
        do {
            try await api.send(method, path, body)
            await refresh()
            return true
        } catch {
            self.error = error.localizedDescription
            return false
        }
    }

    func long(_ taskId: String, offset: Int) async throws -> LongPage {
        try await api.long(taskId, offset: offset)
    }

    // MARK: derived

    var state: OfficeState? { snap?.state }

    var title: String {
        if let n = state?.office.name, !n.isEmpty { return n }
        return office.name
    }

    func column(_ t: TaskItem) -> String { snap?.columns[t.id] ?? t.status ?? "ready" }

    /// Tasks in one board column: priority first; Done newest first, capped.
    func tasks(in column: String) -> [TaskItem] {
        let all = (state?.tasks.values.map { $0 } ?? []).filter { self.column($0) == column }
        if column == "done" {
            return Array(all.sorted { ($0.updatedAt ?? 0) > ($1.updatedAt ?? 0) }.prefix(30))
        }
        return all.sorted { a, b in
            let pa = a.priority ?? 2, pb = b.priority ?? 2
            return pa != pb ? pa < pb : a.id.localizedStandardCompare(b.id) == .orderedAscending
        }
    }

    var openInbox: [InboxItem] {
        (state?.inbox.values.filter { $0.answer == nil } ?? []).sorted { ($0.createdAt ?? 0) < ($1.createdAt ?? 0) }
    }

    var staff: [Staff] {
        (state?.staff.values.map { $0 } ?? []).sorted { $0.id.localizedStandardCompare($1.id) == .orderedAscending }
    }

    var working: Int { state?.staff.values.filter { $0.status == "working" }.count ?? 0 }

    func staffName(_ id: String?) -> String? {
        guard let id else { return nil }
        return state?.staff[id]?.name ?? id
    }
}
