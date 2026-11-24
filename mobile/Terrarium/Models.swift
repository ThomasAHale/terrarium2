import Foundation

/// A saved terrarium. The whole list lives in the Keychain because `token` is a secret.
struct Office: Codable, Identifiable, Hashable {
    var id = UUID()
    var name: String
    var baseURL: String
    var token: String
}

// Decoded from GET /api/state (CONTRACTS.md §6, §9). Only `id`/`name`/`title`/`text` are required;
// everything else is optional so a new or missing field never breaks the app.
struct Snapshot: Decodable {
    let state: OfficeState
    let progress: GoalProgress?
    let columns: [String: String]
}

struct OfficeState: Decodable {
    let rev: Int?
    let office: OfficeInfo
    let goal: Goal?
    let staff: [String: Staff]
    let tasks: [String: TaskItem]
    let inbox: [String: InboxItem]
}

struct OfficeInfo: Decodable {
    let name: String?
    let stopped: Bool?
    let gate: String?
}

struct Goal: Decodable { let title: String? }

struct GoalProgress: Decodable {
    let pct: Int
    let done: Int?
    let inProgress: Int?
    let blocked: Int?
    let total: Int?
}

struct Requirement: Decodable, Hashable {
    let text: String
    let done: Bool?
    let evidence: String?
}

struct TaskProgress: Decodable {
    let done: String?
    let left: String?
    let tried: String?
}

struct HistoryLine: Decodable, Hashable {
    let ts: Double?
    let by: String?
    let text: String?
}

struct TaskItem: Decodable, Identifiable {
    let id: String
    let title: String
    let priority: Int?
    let assignee: String?
    let status: String?
    let role: String?
    let route: [String]?
    let stage: Int?
    let description: String?
    let summary: String?
    let requirements: [Requirement]?
    let progress: TaskProgress?
    let history: [HistoryLine]?
    let updatedAt: Double?

    var reqDone: Int { requirements?.filter { $0.done == true }.count ?? 0 }
    var reqTotal: Int { requirements?.count ?? 0 }
    var stageRole: String? {
        guard let route, let stage, stage >= 0, stage < route.count else { return nil }
        return route[stage]
    }
}

struct Staff: Decodable, Identifiable {
    let id: String
    let name: String
    let role: String?
    let model: String?
    let status: String?
    let paused: Bool?
    let runError: String?
}

struct InboxItem: Decodable, Identifiable {
    let id: String
    let kind: String?
    let taskId: String?
    let from: String?
    let text: String?
    let options: [String]?
    let answer: String?
    let createdAt: Double?
}

/// One page of a task's long record: GET /api/tasks/:id/long
struct LongPage: Decodable {
    let text: String
    let offset: Int
    let total: Int
    let more: Bool
}
