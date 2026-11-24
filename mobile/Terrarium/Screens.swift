import SwiftUI

// MARK: Board (mockup A): one section per column, one line per task.

struct BoardView: View {
    @EnvironmentObject var m: OfficeModel
    private static let columns = ["ready", "in_progress", "testing", "review", "blocked", "done"]
    private static let labels = ["ready": "Ready", "in_progress": "In progress", "testing": "Testing", "review": "Review", "blocked": "Blocked", "done": "Done"]

    var body: some View {
        List {
            if let goal = m.state?.goal, let p = m.snap?.progress {
                Section {
                    GoalBanner(title: goal.title ?? "Goal", pct: p.pct).listRowBackground(Color(hex: 0x232846))
                }
            }
            ForEach(Self.columns, id: \.self) { key in
                let tasks = m.tasks(in: key)
                if !tasks.isEmpty {
                    Section {
                        ForEach(tasks) { t in
                            NavigationLink {
                                TaskDetailView(taskId: t.id).environmentObject(m)
                            } label: {
                                TaskRow(task: t)
                            }
                            .listRowBackground(Theme.card)
                        }
                    } header: {
                        Text("\(Self.labels[key] ?? key) · \(tasks.count)")
                    }
                }
            }
        }
        .darkList()
        .refreshable { await m.refresh() }
    }
}

struct GoalBanner: View {
    let title: String
    let pct: Int
    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .firstTextBaseline) {
                Text(title).font(.headline)
                Spacer()
                Text("\(pct)%").font(.title2.bold()).foregroundStyle(Color(hex: 0xc8d3ff))
            }
            ProgressTrack(pct: pct, height: 12)
        }
        .padding(.vertical, 6)
    }
}

struct TaskRow: View {
    @EnvironmentObject var m: OfficeModel
    let task: TaskItem
    var body: some View {
        HStack(spacing: 8) {
            PriorityChip(priority: task.priority)
            Text(task.title).lineLimit(1)
            Spacer(minLength: 4)
            if task.status == "needs_user" {
                Text("needs you").font(.caption).foregroundStyle(Color(hex: 0xf3d26a))
            } else if let id = task.assignee, let s = m.state?.staff[id] {
                Avatar(staff: s)
                if s.status == "working" { Dot(color: Theme.ok) }
            }
            if task.reqTotal > 0 {
                Text("\(task.reqDone)/\(task.reqTotal)").font(.caption.monospacedDigit()).foregroundStyle(Theme.mu)
            }
        }
        .opacity(m.column(task) == "done" ? 0.7 : 1)
    }
}

// MARK: Task detail (mockup C)

struct TaskDetailView: View {
    @EnvironmentObject var m: OfficeModel
    let taskId: String

    var body: some View {
        Group {
            if let t = m.state?.tasks[taskId] {
                content(t)
            } else {
                Text("\(taskId) is no longer on the board.").foregroundStyle(Theme.mu)
            }
        }
        .background(Theme.bg)
        .navigationTitle(taskId)
        .navigationBarTitleDisplayMode(.inline)
    }

    private func content(_ t: TaskItem) -> some View {
        List {
            Section {
                HStack(spacing: 8) {
                    PriorityChip(priority: t.priority)
                    Text("\(t.id) · \(m.column(t).replacingOccurrences(of: "_", with: " ").capitalized)").foregroundStyle(Theme.dim)
                }
                Text(t.title).font(.title3.weight(.semibold))
                if let a = t.assignee, let s = m.state?.staff[a] {
                    HStack(spacing: 8) { Avatar(staff: s); Text(s.name); Dot(color: Theme.status(s.status)) }
                }
                if let role = t.stageRole {
                    Text("Waiting on: \(role)").font(.footnote).foregroundStyle(Theme.mu)
                }
                if let s = t.summary, !s.isEmpty {
                    Text(s).font(.footnote).foregroundStyle(Theme.mu)
                }
            }
            if let reqs = t.requirements, !reqs.isEmpty {
                Section("Done when · \(t.reqDone)/\(t.reqTotal)") {
                    ForEach(Array(reqs.enumerated()), id: \.offset) { _, r in
                        HStack(alignment: .top, spacing: 8) {
                            Image(systemName: r.done == true ? "checkmark.square.fill" : "square")
                                .foregroundStyle(r.done == true ? Theme.ok : Theme.dim)
                            VStack(alignment: .leading, spacing: 2) {
                                Text(r.text)
                                if let ev = r.evidence, !ev.isEmpty {
                                    Text(ev).font(.caption).foregroundStyle(Theme.mu).lineLimit(3)
                                }
                            }
                        }
                    }
                }
            }
            if let p = t.progress, [p.done, p.left, p.tried].contains(where: { !($0 ?? "").isEmpty }) {
                Section("Progress") {
                    progressLine("Done", p.done)
                    progressLine("Left", p.left)
                    progressLine("Tried", p.tried)
                }
            }
            Section {
                if let d = t.description, !d.isEmpty {
                    DisclosureGroup("Description") { Text(d).font(.footnote) }
                }
                if let h = t.history, !h.isEmpty {
                    DisclosureGroup("History") {
                        ForEach(Array(h.reversed().enumerated()), id: \.offset) { _, line in
                            Text("\(m.staffName(line.by) ?? "?"): \(line.text ?? "")").font(.caption)
                        }
                    }
                }
                NavigationLink { LongDocView(taskId: t.id).environmentObject(m) } label: { Text("Full record") }
            }
        }
        .darkList()
    }

    @ViewBuilder
    private func progressLine(_ label: String, _ text: String?) -> some View {
        if let text, !text.isEmpty {
            (Text("\(label): ").foregroundColor(Theme.mu) + Text(text)).font(.footnote)
        }
    }
}

/// Paged long record: GET /api/tasks/:id/long?offset=
struct LongDocView: View {
    @EnvironmentObject var m: OfficeModel
    let taskId: String
    @State private var text = ""
    @State private var next: Int? = 0
    @State private var loading = false
    @State private var error: String?

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 12) {
                Text(text.isEmpty && next == nil ? "No record yet." : text)
                    .font(.system(.footnote, design: .monospaced))
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
                if let error { Text(error).foregroundStyle(Theme.red) }
                if next != nil && !text.isEmpty {
                    Button(loading ? "Loading…" : "Load more") { Task { await load() } }
                        .buttonStyle(Pill())
                        .disabled(loading)
                }
            }
            .padding()
        }
        .background(Theme.bg)
        .navigationTitle("\(taskId) record")
        .navigationBarTitleDisplayMode(.inline)
        .task { if text.isEmpty { await load() } }
    }

    private func load() async {
        guard let offset = next, !loading else { return }
        loading = true
        defer { loading = false }
        do {
            let page = try await m.long(taskId, offset: offset)
            text += page.text
            // offsets are JavaScript string indexes (UTF-16 units)
            next = page.more && !page.text.isEmpty ? page.offset + page.text.utf16.count : nil
            error = nil
        } catch {
            self.error = error.localizedDescription
        }
    }
}

// MARK: Inbox (mockup E)

struct InboxView: View {
    @EnvironmentObject var m: OfficeModel
    @State private var replying: InboxItem?
    @State private var reply = ""

    var body: some View {
        List {
            ForEach(m.openInbox) { item in
                InboxRow(item: item) { reply = ""; replying = item }
                    .listRowBackground(Theme.panel)
            }
        }
        .darkList()
        .overlay {
            if m.state != nil && m.openInbox.isEmpty { Text("Nothing is waiting on you").foregroundStyle(Theme.mu) }
        }
        .refreshable { await m.refresh() }
        .alert("Reply", isPresented: Binding(get: { replying != nil }, set: { if !$0 { replying = nil } })) {
            TextField("Your answer", text: $reply)
            Button("Send") {
                if let item = replying {
                    let answer = reply
                    Task { await m.act("POST", "/api/inbox/\(API.seg(item.id))/answer", ["answer": answer]) }
                }
            }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text(replying?.text ?? "")
        }
    }
}

struct InboxRow: View {
    @EnvironmentObject var m: OfficeModel
    let item: InboxItem
    let onReply: () -> Void
    @State private var sending = false

    private var options: [String] {
        if let o = item.options, !o.isEmpty { return o }
        return item.kind == "signoff" ? ["approve", "reject"] : []
    }

    private var meta: String {
        [m.staffName(item.from), item.taskId].compactMap { $0 }.joined(separator: " · ")
    }

    var body: some View {
        let k = Theme.kind(item.kind)
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text(k.label)
                    .font(.system(size: 10, weight: .bold))
                    .padding(.horizontal, 7).padding(.vertical, 2)
                    .background(k.bg, in: RoundedRectangle(cornerRadius: 5))
                    .foregroundStyle(k.fg)
                Text(item.text ?? "").font(.subheadline)
            }
            if !meta.isEmpty { Text(meta).font(.caption).foregroundStyle(Theme.dim) }
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 8) {
                    ForEach(Array(options.enumerated()), id: \.offset) { i, o in
                        Button(Self.cap(o)) { answer(o) }.buttonStyle(Pill(kind: Self.style(i, o)))
                    }
                    Button("Reply", action: onReply).buttonStyle(Pill())
                }
            }
        }
        .padding(.vertical, 4)
        .disabled(sending)
        .opacity(sending ? 0.5 : 1)
    }

    private func answer(_ o: String) {
        sending = true
        Task {
            await m.act("POST", "/api/inbox/\(API.seg(item.id))/answer", ["answer": o])
            sending = false
        }
    }

    static func cap(_ s: String) -> String { s.prefix(1).uppercased() + s.dropFirst() }

    static func style(_ i: Int, _ o: String) -> Pill.Kind {
        if ["reject", "stop", "cancel"].contains(o.lowercased()) { return .no }
        return i == 0 ? .ok : .neutral
    }
}

// MARK: Team (mockup D, as a list)

struct TeamView: View {
    @EnvironmentObject var m: OfficeModel
    var body: some View {
        List {
            ForEach(m.staff) { s in
                StaffRow(staff: s).listRowBackground(Theme.panel)
            }
        }
        .darkList()
        .overlay {
            if m.state != nil && m.staff.isEmpty { Text("No staff hired yet").foregroundStyle(Theme.mu) }
        }
        .refreshable { await m.refresh() }
    }
}

struct StaffRow: View {
    @EnvironmentObject var m: OfficeModel
    let staff: Staff

    var body: some View {
        let paused = staff.paused == true
        let current = m.state?.tasks.values.first { $0.assignee == staff.id && $0.status == "in_progress" }
        HStack(spacing: 10) {
            Avatar(staff: staff)
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 6) {
                    Text(staff.name).font(.body.weight(.semibold))
                    Dot(color: Theme.status(staff.status))
                    Text(paused ? "paused" : (staff.status ?? "")).font(.caption).foregroundStyle(Theme.mu)
                }
                Text([staff.role, staff.model].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · "))
                    .font(.caption).foregroundStyle(Theme.mu).lineLimit(1)
                if let t = current {
                    Text("On \(t.id) · \(t.title)").font(.caption).lineLimit(1)
                }
                if let e = staff.runError, !e.isEmpty {
                    Text(e).font(.caption).foregroundStyle(Theme.red).lineLimit(2)
                }
            }
            Spacer()
            Button(paused ? "Resume" : "Pause") {
                Task { await m.act("PATCH", "/api/staff/\(API.seg(staff.id))", ["paused": !paused]) }
            }
            .buttonStyle(Pill(kind: paused ? .ok : .neutral))
        }
    }
}
