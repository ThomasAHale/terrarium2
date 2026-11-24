import SwiftUI

@main
struct TerrariumApp: App {
    var body: some Scene {
        WindowGroup {
            OfficeListView()
                .preferredColorScheme(.dark)
                .tint(Theme.ac)
        }
    }
}

/// Saved terrariums: tap to open, swipe to edit or remove.
struct OfficeListView: View {
    @State private var offices = Keychain.load()
    @State private var editing: Office?
    @State private var saveFailed = false

    var body: some View {
        NavigationStack {
            List {
                ForEach(offices) { o in
                    NavigationLink(value: o) {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(o.name.isEmpty ? "Terrarium" : o.name).font(.body.weight(.semibold))
                            Text(o.baseURL).font(.caption).foregroundStyle(Theme.mu)
                        }
                    }
                    .listRowBackground(Theme.panel)
                    .swipeActions {
                        Button(role: .destructive) { remove(o) } label: { Label("Remove", systemImage: "trash") }
                        Button { editing = o } label: { Label("Edit", systemImage: "pencil") }.tint(Theme.ac)
                    }
                }
            }
            .darkList()
            .overlay {
                if offices.isEmpty {
                    VStack(spacing: 8) {
                        Text("No terrariums yet").font(.headline)
                        Text("Tap + and enter the address and remote token shown in Terrarium → Team → 📱 Phone.")
                            .font(.footnote).foregroundStyle(Theme.mu).multilineTextAlignment(.center)
                    }
                    .padding(32)
                }
            }
            .navigationTitle("Terrariums")
            .navigationDestination(for: Office.self) { OfficeView(office: $0) }
            .toolbar {
                Button { editing = Office(name: "", baseURL: "http://", token: "") } label: { Image(systemName: "plus") }
            }
            .sheet(item: $editing) { o in
                OfficeEditor(office: o) { upsert($0) }
            }
            .alert("Could not save to the Keychain", isPresented: $saveFailed) { Button("OK", role: .cancel) {} }
        }
    }

    private func upsert(_ o: Office) {
        if let i = offices.firstIndex(where: { $0.id == o.id }) { offices[i] = o } else { offices.append(o) }
        saveFailed = !Keychain.save(offices)
    }

    private func remove(_ o: Office) {
        offices.removeAll { $0.id == o.id }
        saveFailed = !Keychain.save(offices)
    }
}

struct OfficeEditor: View {
    @State var office: Office
    let onSave: (Office) -> Void
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextField("Name", text: $office.name)
                    TextField("http://100.x.y.z:47900", text: $office.baseURL)
                        .keyboardType(.URL).textInputAutocapitalization(.never).autocorrectionDisabled()
                    SecureField("Remote token", text: $office.token)
                        .textInputAutocapitalization(.never).autocorrectionDisabled()
                } footer: {
                    Text("Address: your PC's Tailscale IP or MagicDNS name and the Terrarium port. The token is stored in the iOS Keychain.")
                }
            }
            .darkList()
            .navigationTitle(office.name.isEmpty ? "New terrarium" : office.name)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Save") {
                        office.name = office.name.trimmingCharacters(in: .whitespaces)
                        office.baseURL = office.baseURL.trimmingCharacters(in: .whitespaces)
                        office.token = office.token.trimmingCharacters(in: .whitespacesAndNewlines)
                        onSave(office)
                        dismiss()
                    }
                    .disabled(URL(string: office.baseURL)?.host == nil || office.token.isEmpty)
                }
            }
        }
    }
}

/// One office: Board / Inbox / Team tabs with the office bar above the tab bar.
struct OfficeView: View {
    @StateObject private var model: OfficeModel

    init(office: Office) { _model = StateObject(wrappedValue: OfficeModel(office: office)) }

    var body: some View {
        TabView {
            BoardView().withOfficeBar()
                .tabItem { Label("Board", systemImage: "square.grid.3x2") }
            InboxView().withOfficeBar()
                .tabItem { Label("Inbox", systemImage: "tray") }
                .badge(model.openInbox.count)
            TeamView().withOfficeBar()
                .tabItem { Label("Team", systemImage: "person.3") }
        }
        .environmentObject(model)
        .navigationTitle(model.title)
        .navigationBarTitleDisplayMode(.inline)
        .task { await model.poll() }
    }
}

extension View {
    func withOfficeBar() -> some View {
        safeAreaInset(edge: .bottom, spacing: 0) { OfficeBar() }
    }
}

/// Bottom strip: working count, goal progress, STOP / Resume (mockup I).
struct OfficeBar: View {
    @EnvironmentObject var m: OfficeModel
    @State private var confirmStop = false

    var body: some View {
        let stopped = m.state?.office.stopped == true
        HStack(spacing: 12) {
            if let e = m.error {
                Label(e, systemImage: "wifi.exclamationmark").foregroundStyle(Theme.red).lineLimit(2)
                Spacer()
            } else if m.state == nil {
                ProgressView()
                Text("Connecting…").foregroundStyle(Theme.mu)
                Spacer()
            } else if stopped {
                Text("STOPPED").bold().foregroundStyle(Theme.red)
                Spacer()
                Button("▶ Resume") { Task { await m.act("POST", "/api/resume") } }.buttonStyle(Pill(kind: .ok))
            } else {
                HStack(spacing: 6) { Dot(color: Theme.ok); Text("\(m.working) working") }
                if let p = m.snap?.progress {
                    ProgressTrack(pct: p.pct).frame(maxWidth: 140)
                    Text("\(p.pct)%").bold()
                }
                Spacer()
                Button("■ STOP") { confirmStop = true }.buttonStyle(Pill(kind: .no))
            }
        }
        .font(.footnote)
        .foregroundStyle(Theme.tx)
        .padding(.horizontal, 14).padding(.vertical, 8)
        .background(stopped ? Theme.stoppedBar : Theme.bar)
        .confirmationDialog("Stop the office? Agents start nothing new until you resume.", isPresented: $confirmStop, titleVisibility: .visible) {
            Button("Stop office", role: .destructive) { Task { await m.act("POST", "/api/stop") } }
        }
    }
}
