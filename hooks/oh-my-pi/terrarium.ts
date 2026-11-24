// Terrarium hook bridge for Oh My Pi (SPEC §7.3). Copy this folder to ~/.omp/agent/extensions/terrarium
// and set TERRARIUM_HOOK_URL to your office's hook URL (Team → 🔌 shows it, with ?staff=<your staff id>).
// Every tool call is a heartbeat and shows on the Board; writes outside your task's scope are blocked.
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";

const URL_ = process.env.TERRARIUM_HOOK_URL;

async function post(event: Record<string, unknown>): Promise<{ decision?: string; reason?: string }> {
	if (!URL_) return {};
	try {
		const res = await fetch(URL_, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(event), signal: AbortSignal.timeout(5000) });
		return (await res.json()) as { decision?: string; reason?: string };
	} catch {
		return {}; // Terrarium unreachable: work on; the hand-off diff check still guards the scope
	}
}

// Oh My Pi tool names → the Claude Code names Terrarium checks for writes
const NAMES: Record<string, string> = { write: "Write", edit: "Edit", multiedit: "MultiEdit" };

export default function terrarium(pi: ExtensionAPI) {
	if (!URL_) return;
	pi.on("session_start", async () => { await post({ hook_event_name: "SessionStart" }); });
	pi.on("tool_call", async (event: any) => {
		const name = String(event.toolName ?? "");
		const out = await post({ hook_event_name: "PreToolUse", tool_name: NAMES[name] ?? name, tool_input: { file_path: event.input?.path ?? event.input?.file_path, ...event.input } });
		if (out.decision === "deny") return { block: true, reason: out.reason ?? "Terrarium blocked this action." };
	});
	pi.on("tool_result", async (event: any) => { await post({ hook_event_name: "PostToolUse", tool_name: String(event.toolName ?? "") }); });
	pi.on("agent_end", async () => { await post({ hook_event_name: "Stop" }); });
}
