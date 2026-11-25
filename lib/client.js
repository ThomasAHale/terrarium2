// Terrarium office UI for DeepSeek Harness. Hand-written bundle in the dsh module-loader
// shape (no build step, no JSX, no imports). Screens follow mockups/index.html:
// A Board (+ C task pane), B New task, D Team, E Inbox, F Desk tab, G Models (+ H setting
// editor), I office bar. Data comes from the Terrarium host on loopback (lib/api.js).
window.__ModuleLoader__.load({
	id: "terrarium",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
		const { useState, useEffect, useRef } = require("react");
		const { jsx } = require("react/jsx-runtime");

		// ---------------------------------------------------------------- constants

		// Transport (SPEC 8.2, 9): every call goes over dsh's own authenticated /api bridge as
		// POST /api/terrarium { method, path, body } — the desktop app's IPC carrier and the dsh web client
		// (a phone over remote access) both reach it with dsh's login. Only when this dsh build has no bridge
		// does the page fall back to Terrarium's local API, which needs a paired token.
		const lsGet = (k) => { try { return localStorage.getItem(k); } catch (e) { return null; } };
		const lsSet = (k, v) => { try { localStorage.setItem(k, v); } catch (e) { /* storage blocked */ } };
		const loc = () => (typeof location !== "undefined" && location) || {};
		const isRemote = () => !!loc().hostname && loc().protocol !== "dsh-app:" && loc().hostname !== "localhost" && loc().hostname !== "127.0.0.1";
		const apiPort = () => Number(lsGet("terrarium.port")) || 47900;
		const apiBase = () => (isRemote() ? loc().protocol + "//" + loc().hostname : "http://127.0.0.1") + ":" + apiPort();
		let bridge = true; // false once dsh answered that it has no Terrarium route
		let unpaired = false; // a fallback call got 401
		const needsPair = () => !bridge && (!lsGet("terrarium.token") || unpaired);
		async function hfetch(path, init) {
			init = init || {};
			if (bridge) {
				const res = await fetch("/api/terrarium", {
					method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" },
					body: JSON.stringify({ method: init.method || "GET", path, body: init.body === undefined ? undefined : JSON.parse(init.body) }),
				});
				// dsh's plain-text 404 means no Terrarium route here; Terrarium's own 404s are JSON answers
				if (res.status !== 404 || String(res.headers.get("content-type") || "").includes("application/json")) return res;
				bridge = false;
			}
			const headers = Object.assign({ "x-terrarium": "1" }, init.headers || {});
			const token = lsGet("terrarium.token");
			if (!token) throw new Error("Pair this device");
			headers.authorization = "Bearer " + token;
			const res = await fetch(apiBase() + path, Object.assign({}, init, { headers }));
			if (res.status === 401) { unpaired = true; throw new Error("Pair this device"); }
			return res;
		}
		const OFFLINE = "Can't reach the Terrarium host. If this lasts, restart DeepSeek Harness.";
		const PRIORITY = ["P0", "P1", "P2", "P3"];
		const STATUS_LABEL = {
			proposed: "Proposed", ready: "Ready", in_progress: "In progress", blocked: "Blocked",
			needs_user: "Needs you", done: "Done", failed: "Failed", cancelled: "Cancelled",
		};
		// Mirrors ENGINES in lib/models.js (CONTRACTS §4), used only for the "Show command" preview.
		const ENGINES = {
			"llama.cpp": { cmd: "", args: ["--host", "127.0.0.1", "--port", "{port}", "-m", "{file}"] },
			vllm: { cmd: "vllm", args: ["serve", "{file}", "--port", "{port}"] },
			ollama: { cmd: "ollama", args: ["serve"] },
			strata: { cmd: "", args: ["--host", "127.0.0.1", "--port", "{port}", "-m", "{file}"] },
			custom: { cmd: "", args: [] },
		};
		const ROLE_COLOR = {
			Advisor: "#c4b5fd", Lead: "#a5b4fc", Coder: "#7dd3fc", Builder: "#fcd34d",
			Tester: "#f9a8d4", Reviewer: "#fdba74", Researcher: "#86efac", General: "#d4d4d8",
		};

		const CSS = `
.tr{--bg:#1c1c1d;--side:#161617;--panel:#232325;--card:#2a2a2d;--line:#323236;--line2:#3c3c41;--tx:#e8e8ea;--mu:#9b9ba2;--dim:#6e6e75;--ac:#5b7cfa;--ac2:#3d56c9;--ok:#46a758;--warn:#e2b93b;font-family:"Segoe UI",system-ui,-apple-system,sans-serif;font-size:13px;color:var(--tx);box-sizing:border-box}
.tr *{box-sizing:border-box}
.tr-main{padding:16px 20px;min-width:0;background:var(--bg);color:var(--tx);height:100%;box-sizing:border-box;overflow-y:auto}
.tr button,.tr input,.tr select{font:inherit;color:inherit}
.tr-row{display:flex;align-items:center;gap:8px;min-width:0;flex-wrap:wrap}
.tr-btn{background:var(--card);border:1px solid var(--line2);color:var(--tx);border-radius:7px;padding:5px 11px;font-size:12px;white-space:nowrap;cursor:pointer}
.tr-btn:disabled{opacity:.5;cursor:default}
.tr-btn:hover:not(:disabled){border-color:#56565d}
.tr-pri{background:var(--ac);border-color:var(--ac);color:#fff}
.tr-pri:hover:not(:disabled){background:#6a88ff;border-color:#6a88ff}
.tr-link:hover,.tr-more:hover{color:var(--tx)}
.tr button:focus-visible,.tr-card:focus-visible{outline:2px solid var(--ac);outline-offset:1px}
.tr-input:focus,.tr-select:focus{outline:none;border-color:var(--ac)}
.tr textarea{font:inherit;resize:vertical}
.tr-empty{border:1px dashed var(--line2);border-radius:10px;padding:18px 20px;margin-bottom:14px;background:#1f1f22;display:flex;flex-direction:column;align-items:flex-start;gap:10px}
.tr-empty b{font-size:14px}
.tr-empty p{margin:0;color:var(--mu);line-height:1.5;max-width:600px}
.tr-ok{background:#1f3324;border-color:#2f5a38;color:#8fdc9d}
.tr-no{background:#351e20;border-color:#5f2a2e;color:#ff9ea1}
.tr-ghost{background:transparent}
.tr-link{background:none;border:1px solid var(--line2);color:var(--mu);border-radius:6px;padding:2px 9px;font-size:12px;cursor:pointer}
.tr-more{color:var(--mu);font-size:12px;background:none;border:0;cursor:pointer;padding:0}
.tr-input{background:#1a1a1c;border:1px solid var(--line2);border-radius:7px;padding:6px 10px;color:var(--tx);width:100%;min-width:0}
.tr-select{background:#1a1a1c;border:1px solid var(--line2);border-radius:7px;padding:6px 8px;color:var(--tx);width:100%}
.tr-mono{font-family:Consolas,"Cascadia Mono",monospace;font-size:12px}
.tr-muted{color:var(--mu)} .tr-dim{color:var(--dim)}
.tr-h1{font-size:18px;font-weight:650}
.tr-err{color:#ff9ea1;font-size:12px;margin-top:6px}
.tr-note{color:var(--mu);font-size:12px;line-height:1.5;margin-top:10px}
.tr-warn-line{color:#f3d26a;font-size:12px}
.tr-fld{display:flex;flex-direction:column;min-width:0}
.tr-fld label{color:var(--mu);font-size:11px;margin-bottom:4px}
.tr-chip{display:inline-flex;align-items:center;border-radius:5px;padding:1px 6px;font-size:11px;font-weight:600;line-height:17px;flex:none}
.tr-P0{background:#3d1c1e;color:#ff8e91}.tr-P1{background:#3b2717;color:#ffb27a}.tr-P2{background:#1f2a40;color:#a5bbf0}.tr-P3{background:#2a2a2e;color:#a9a9b0}
.tr-dot{width:7px;height:7px;border-radius:50%;display:inline-block;flex:none;background:var(--dim)}
.tr-d-work{background:var(--ok)} .tr-d-wait{background:var(--warn)}
.tr-d-off{background:transparent;border:1.5px solid #5a5a62}
.tr-cmt{border-left:2px solid var(--ac);padding-left:7px;margin:3px 0;color:#c8d3ff}
.tr-clamp{display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden;white-space:pre-wrap}
.tr-handle{margin-left:auto;color:var(--dim);cursor:crosshair;padding:0 2px;font-size:13px;touch-action:none}
.tr-av{width:20px;height:20px;border-radius:50%;display:inline-grid;place-items:center;font-size:10px;font-weight:700;color:#111;flex:none}
.tr-seg{display:flex;border:1px solid var(--line2);border-radius:7px;overflow:hidden}
.tr-seg button{flex:1;background:none;border:0;border-right:1px solid var(--line2);padding:5px 0;color:var(--mu);cursor:pointer}
.tr-seg button:last-child{border-right:0}
.tr-seg button.on{background:#2f3550;color:#fff}
.tr-seg button:disabled{opacity:.35;cursor:default}
.tr-banner{background:linear-gradient(180deg,#232846,#1f2234);border:1px solid #333b66;border-radius:10px;padding:12px 16px;margin-bottom:14px}
.tr-banner .t{display:flex;align-items:baseline;gap:10px;margin-bottom:8px}
.tr-banner .t b{font-size:15px}
.tr-pct{margin-left:auto;font-size:22px;font-weight:700;color:#c8d3ff}
.tr-track{height:6px;background:#2d2d31;border-radius:999px;overflow:hidden;flex:1;min-width:60px}
.tr-banner .tr-track{height:12px;background:#2a2f4d;flex:none}
.tr-fill{display:block;height:100%;background:linear-gradient(90deg,var(--ac2),var(--ac));border-radius:999px}
.tr-split{display:grid;align-items:start}
.tr-cols{display:grid;grid-template-columns:repeat(5,minmax(0,1fr));gap:10px}
.tr-col{background:#202022;border:1px solid var(--line);border-radius:9px;padding:8px;min-height:240px;min-width:0}
.tr-col h4{margin:2px 4px 8px;font-size:12px;color:#cfcfd4;font-weight:600}
.tr-col h4 span{color:var(--dim);font-weight:500}
.tr-card{background:var(--card);border:1px solid var(--line2);border-radius:8px;padding:8px 9px;margin-bottom:8px;cursor:pointer;position:relative}
.tr-card.sel{outline:2px solid var(--ac)}
.tr-card.blk{border-color:#5d4a1e}
.tr-card.done{opacity:.7}
.tr-card .ttl{font-weight:600;line-height:1.35;margin:5px 22px 6px 0}
.tr-meta{display:flex;align-items:center;gap:6px;color:var(--mu);font-size:11px}
.tr-minibar{height:3px;background:#3a3a3f;border-radius:9px;margin-top:7px;overflow:hidden}
.tr-minibar i{display:block;height:100%;background:var(--ac)}
.tr-minibar i.warn{background:var(--warn)}
.tr-minibar i.over{background:#e5484d}
.tr-meta .r{margin-left:auto}
.tr-more-btn{position:absolute;top:4px;right:4px;background:none;border:0;color:var(--mu);cursor:pointer;padding:2px 6px;font-size:14px}
.tr-menu{position:absolute;top:26px;right:4px;z-index:5;background:#262629;border:1px solid var(--line2);border-radius:9px;padding:5px;width:110px;box-shadow:0 10px 30px rgba(0,0,0,.4)}
.tr-menu button{display:block;width:100%;text-align:left;background:none;border:0;padding:6px 10px;border-radius:6px;cursor:pointer;color:var(--tx)}
.tr-menu button:hover{background:#33333a}
.tr-ctx{position:fixed;z-index:1000;min-width:180px;background:#262629;border:1px solid var(--line2);border-radius:9px;padding:5px;box-shadow:0 10px 30px rgba(0,0,0,.45)}
.tr-ctx button{display:block;width:100%;text-align:left;background:none;border:0;padding:6px 10px;border-radius:6px;cursor:pointer;color:var(--tx);font:inherit;font-size:13px}
.tr-ctx button:hover:not(:disabled){background:#33333a}
.tr-ctx button:disabled{color:var(--dim);cursor:default}
.tr-ctx button.danger{color:#ff9ea1}
.tr-ctx hr{border:0;border-top:1px solid var(--line);margin:4px 0}
.tr-ctx-toast{position:fixed;z-index:1001;right:16px;bottom:48px;background:#351e20;border:1px solid #5f2a2e;color:#ff9ea1;border-radius:8px;padding:8px 28px 8px 12px;font-size:12px;max-width:420px}
.tr-ctx-toast.ok{background:#1f3324;border-color:#2f5a38;color:#8fdc9d}
.tr-late{background:#3d1c1e;color:#ff8e91}
.tr-node.off{opacity:.6}
.tr-pane{background:#1f1f21;border-left:1px solid var(--line);min-height:420px}
.tr-pane .body{padding:14px}
.tr-sect{margin:0 0 16px}
.tr-sect h5{margin:0 0 7px;font-size:11px;text-transform:uppercase;letter-spacing:.6px;color:var(--dim);font-weight:600}
.tr-notes{background:#18181a;border:1px solid var(--line);border-radius:7px;padding:9px 11px;line-height:1.55;font-size:12px}
.tr-chk{display:flex;align-items:center;gap:8px;padding:4px 0}
.tr-box{width:14px;height:14px;border:1.5px solid var(--line2);border-radius:4px;flex:none;display:grid;place-items:center;font-size:10px}
.tr-box.on{background:var(--ok);border-color:var(--ok);color:#0b1a0e}
.tr-scrim{position:fixed;inset:0;background:rgba(10,10,12,.55);display:grid;place-items:center;z-index:50;padding:16px}
.tr-modal{background:var(--panel);border:1px solid var(--line2);border-radius:12px;width:min(520px,100%);max-height:90vh;overflow:auto;box-shadow:0 20px 60px rgba(0,0,0,.5)}
.tr-modal .hd{padding:14px 18px;border-bottom:1px solid var(--line);display:flex;align-items:center}
.tr-modal .hd b{font-size:15px}
.tr-modal .bd{padding:14px 18px;display:flex;flex-direction:column;gap:12px}
.tr-modal .ft{padding:12px 18px;border-top:1px solid var(--line);display:flex;gap:8px;justify-content:flex-end;align-items:center}
.tr-pop{background:var(--panel);border:1px solid var(--line2);border-radius:12px;box-shadow:0 16px 40px rgba(0,0,0,.45);padding:14px 16px;width:min(440px,100%);margin:10px 0}
.tr-team{display:grid;grid-template-columns:minmax(0,1fr) 250px;border:1px solid var(--line);border-radius:10px;overflow:hidden;background:#1b1b1d}
.tr-canvas{position:relative;height:560px;overflow:auto;background:radial-gradient(circle,#2a2a2e 1px,transparent 1.2px) 0 0/18px 18px,#1b1b1d;border-right:1px solid var(--line)}
.tr-stage{position:relative;transform-origin:0 0}
.tr-wb{overflow:hidden;cursor:grab;touch-action:none}
.tr-wb:active{cursor:grabbing}
.tr-wb-tools{position:absolute;right:10px;bottom:10px;display:flex;align-items:center;gap:4px;background:#1f1f22e6;border:1px solid var(--line2);border-radius:8px;padding:3px;cursor:default}
.tr-node.drag{opacity:.85;box-shadow:0 6px 18px #0008;z-index:2;cursor:grabbing}
.tr-node.target{border-color:#7d8fe0;box-shadow:0 0 0 2px #7d8fe055}
.tr-stage svg{position:absolute;left:0;top:0;pointer-events:none}
.tr-node{position:absolute;width:150px;background:var(--card);border:1px solid var(--line2);border-radius:10px;padding:8px 11px;display:flex;align-items:center;gap:8px;cursor:grab;user-select:none;height:54px}
.tr-node .nm{font-weight:650;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.tr-node .rl{color:var(--mu);font-size:11px}
.tr-node.adv{border-color:#6e5cc4;background:#262238}
.tr-node.lead{border-color:#4a57a8}
.tr-node.sel{outline:2px solid var(--ac);outline-offset:1px}
.tr-node.drag{opacity:.55;border-style:dashed}
.tr-insp{padding:14px;background:#1f1f21;min-width:0}
.tr-kv{display:grid;grid-template-columns:90px 1fr;gap:7px 10px;font-size:12px}
.tr-kv div:nth-child(odd){color:var(--mu)}
.tr-item{background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:12px 14px;margin-bottom:10px}
.tr-item-head{display:flex;align-items:center;gap:8px;margin-bottom:6px;font-size:11px}
.tr-item .q,.tr-toast .q{font-size:13.5px;line-height:1.5;white-space:pre-wrap;overflow-wrap:anywhere;max-width:760px}
.tr-toast .q{font-size:13px;max-height:180px;overflow-y:auto}
.tr-acts{display:flex;flex-wrap:wrap;gap:6px;margin-top:10px}
.tr-acts .tr-btn{white-space:normal;text-align:left;height:auto;line-height:1.35;padding:6px 11px;max-width:100%}
.tr-acts .tr-row{flex-basis:100%}
.tr-kind{font-size:10px;font-weight:700;letter-spacing:.4px;text-transform:uppercase;border-radius:5px;padding:2px 7px;flex:none}
.tr-k-sign{background:#232a45;color:#a8b9ff}
.tr-k-q{background:#3b3216;color:#f3d26a}
.tr-k-bud{background:#3d1c1e;color:#ff8e91}
.tr-comp{background:#2a2540;color:#c4b5fd}
.tr-viewpop{position:absolute;right:0;top:32px;z-index:6;width:300px;margin:0}
.tr-toast{position:fixed;z-index:1002;right:16px;bottom:48px;width:360px;background:var(--panel);border:1px solid var(--line2);border-radius:10px;box-shadow:0 10px 30px rgba(0,0,0,.4);padding:10px 12px}
.tr-toast-x{position:absolute;top:4px;right:6px;background:none;border:0;color:var(--mu);font-size:17px;line-height:1;cursor:pointer;padding:2px 5px;border-radius:4px}
.tr-toast-x:hover{color:var(--tx);background:#ffffff14}
.tr-toast .q{flex:1;font-size:13px;line-height:1.4;min-width:0}
.tr-solar{background:#18181a;border:1px solid var(--line);border-radius:10px}
.tr-setrow{display:flex;gap:12px;align-items:center;padding:9px 12px;border:1px solid var(--line);border-radius:8px;margin-bottom:6px;background:#1f1f22}
.tr-setrow b{font-weight:600;flex:1}
.tr-setrow.off{opacity:.55}
.tr-grip{cursor:grab;color:var(--dim)}
.tr-tgl{width:30px;height:17px;border-radius:999px;background:#3a3a40;position:relative;flex:none;border:0;padding:0;cursor:pointer}
.tr-tgl::after{content:"";position:absolute;width:13px;height:13px;border-radius:50%;background:#bbb;top:2px;left:2px}
.tr-tgl.on{background:var(--ac)}
.tr-tgl.on::after{left:15px;background:#fff}
.tr-cmd{background:#121214;border:1px solid var(--line);border-radius:8px;padding:8px 11px;line-height:1.6;color:#cfd6ff;word-break:break-all;margin-top:10px}
.tr-mgrid{display:grid;grid-template-columns:minmax(0,240px) minmax(0,1fr);gap:20px;align-items:start}
.tr-mi{display:flex;align-items:center;gap:8px;padding:8px 10px;border-radius:8px;border:1px solid transparent;cursor:pointer}
.tr-mi.on{background:#25252a;border-color:var(--line2)}
.tr-desk{display:grid;grid-template-columns:minmax(0,1.4fr) minmax(0,1fr);gap:16px;padding:16px;align-items:start}
.tr-boxp{background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:12px 14px}
.tr-obar{display:flex;align-items:center;gap:18px;padding:7px 14px;background:#141415;border-top:1px solid var(--line);font-size:12px;color:#cfcfd4;flex-wrap:wrap}
.tr-obar.tr-stopped{background:#2a1416;color:#ff9ea1}
.tr-stop{margin-left:auto;background:#3a1d1f;border:1px solid #6b2a2e;color:#ff8f92;border-radius:6px;padding:3px 10px;font-weight:600;cursor:pointer}
.tr-ic{display:inline-block;width:1.25em;text-align:center;position:relative;line-height:1}
.tr-badge{position:absolute;top:-6px;right:-9px;background:#e5484d;color:#fff;border-radius:999px;font-size:10px;padding:0 5px;line-height:15px}
.tr-dot-badge{top:-3px;right:-5px;width:8px;height:8px;padding:0}
@media (max-width:820px){
  .tr-team,.tr-mgrid,.tr-desk{grid-template-columns:minmax(0,1fr)}
  .tr-canvas{border-right:0;border-bottom:1px solid var(--line)}
  .tr-cols{grid-template-columns:minmax(0,1fr) minmax(0,1fr)}
  .tr-pane{border-left:0;border-top:1px solid var(--line)}
  .tr-split{grid-template-columns:minmax(0,1fr)!important}
  .tr-col{min-height:120px}
  .tr-toast{width:auto;left:16px}
}
`;

		// ---------------------------------------------------------------- helpers

		// Element builder: h(type, props, ...children). Null/false children are dropped.
		function h(type, props) {
			const kids = Array.prototype.slice.call(arguments, 2).flat(Infinity)
				.filter((k) => k !== null && k !== undefined && k !== false);
			const p = Object.assign({}, props || {});
			if (kids.length) p.children = kids.length === 1 ? kids[0] : kids;
			return jsx(type, p);
		}

		// Must match BUILD in lib/api.js. An older host (still running in the background after an update)
		// would silently ignore newer fields, so the page says so instead.
		const BUILD = 4;
		function StaleHost() {
			const d = cache && cache.data;
			if (!d || d.build === BUILD) return null;
			return h("div", { className: "tr-err", style: { marginBottom: 10 } },
				"DeepSeek Harness is still running an older Terrarium in the background, so some changes (like moving cards) won't save. Quit it completely (tray icon → Quit) and open it again.");
		}
		// The page scrolls inside the space the app gives it. Some hosts give the panel no fixed height, so
		// the box measures the clipping ancestor and sizes itself to it (and re-measures on resize).
		function MainBox(props) {
			const ref = useRef(null);
			useEffect(() => {
				const el = ref.current;
				if (!el || typeof window === "undefined" || !el.getBoundingClientRect) return undefined;
				const fit = () => {
					let a = el.parentElement;
					while (a && a !== document.body && !/hidden|auto|scroll|clip/.test(getComputedStyle(a).overflowY + getComputedStyle(a).overflow)) a = a.parentElement;
					const bottom = a && a !== document.body ? a.getBoundingClientRect().bottom : window.innerHeight;
					const h = Math.floor(bottom - el.getBoundingClientRect().top);
					if (h > 120) el.style.height = h + "px";
				};
				fit();
				window.addEventListener("resize", fit);
				return () => window.removeEventListener("resize", fit);
			}, []);
			return h("div", { ref, className: "tr tr-main" }, props.children);
		}
		function page(...kids) {
			return h(MainBox, null, h(StaleHost), ...kids, h(ContextMenuLayer));
		}
		// bare: rendered inside the Terrarium page, which already supplies the wrapper, stale warning and menu layer.
		function pageIn(bare, ...kids) {
			return bare ? h("div", { style: { display: "contents" } }, ...kids) : page(...kids);
		}

		// ---------------------------------------------------------------- right-click menus
		// Items: { label, run, danger?, disabled? } or "-" for a separator. run() may return a promise;
		// a rejection shows as a short toast, since the menu has no form of its own to show errors in.
		let ctxMenu = null;
		let ctxToast = "";
		let ctxToastOk = false;
			const ctxSubs = new Set();
		const ctxNotify = () => ctxSubs.forEach((fn) => fn());
		function openMenu(e, items) {
			e.preventDefault();
			e.stopPropagation();
			ctxMenu = { x: e.clientX, y: e.clientY, items: items.filter(Boolean) };
			ctxNotify();
		}
		function closeMenu() {
			if (!ctxMenu) return;
			ctxMenu = null;
			ctxNotify();
		}
		// In-app replacement for window.prompt, which DeepSeek Harness's desktop app does not support.
		// askText(message, value) resolves to the text, or null when cancelled; showText shows a value to copy.
		let ask = null;
		let askSeq = 0;
		const dialogHosts = [];
		function askText(message, value = "") {
			return new Promise((resolve) => { if (ask) ask.resolve(null); ask = { id: ++askSeq, message, value: String(value ?? ""), readOnly: false, resolve }; ctxNotify(); });
		}
		function showText(message, value) {
			return new Promise((resolve) => { if (ask) ask.resolve(null); ask = { id: ++askSeq, message, value: String(value ?? ""), readOnly: true, resolve }; ctxNotify(); });
		}
		function AskDialog({ a }) {
			const [v, setV] = useState(a.value);
			const [copied, setCopied] = useState(false);
			const done = (out) => { if (ask !== a) return; ask = null; ctxNotify(); a.resolve(out); };
			const copy = () => { try { navigator.clipboard.writeText(v).then(() => setCopied(true), () => {}); } catch (e) { /* no clipboard */ } };
			return h("div", { className: "tr tr-scrim", onClick: () => done(null) },
				h("div", { className: "tr-modal", style: { maxWidth: 560 }, onClick: (e) => e.stopPropagation() },
					h("div", { style: { whiteSpace: "pre-wrap", marginBottom: 10, fontSize: 13 } }, a.message),
					h("input", { className: "tr-input", autoFocus: true, value: v, readOnly: a.readOnly, style: { width: "100%" },
						onChange: (e) => setV(e.target.value), onFocus: (e) => { if (a.readOnly) e.target.select(); },
						onKeyDown: (e) => { if (e.key === "Enter") done(a.readOnly ? null : v); if (e.key === "Escape") done(null); } }),
					h("div", { className: "tr-row", style: { marginTop: 12, justifyContent: "flex-end" } },
						a.readOnly
							? h("button", { className: "tr-btn", onClick: copy }, copied ? "Copied" : "Copy")
							: h("button", { className: "tr-btn", onClick: () => done(null) }, "Cancel"),
						h("button", { className: "tr-btn tr-pri", onClick: () => done(a.readOnly ? null : v) }, a.readOnly ? "Done" : "OK"))));
		}

		function ContextMenuLayer() {
			const [, bump] = useState(0);
			const ref = useRef(null);
			// several layers can be mounted at once (page, side tab); only the first shows the dialog
			const me = useRef(null);
			if (!me.current) me.current = { id: Math.random() };
			useEffect(() => { dialogHosts.push(me.current); return () => { const i = dialogHosts.indexOf(me.current); if (i >= 0) dialogHosts.splice(i, 1); }; }, []);
			const dialog = ask && dialogHosts[0] === me.current ? h(AskDialog, { key: ask.id, a: ask }) : null;
			useEffect(() => {
				const fn = () => bump((n) => n + 1);
				ctxSubs.add(fn);
				const away = (e) => { if (ref.current && !ref.current.contains(e.target)) closeMenu(); };
				const key = (e) => { if (e.key === "Escape") closeMenu(); };
				document.addEventListener("mousedown", away, true);
				document.addEventListener("keydown", key, true);
				window.addEventListener("scroll", closeMenu, true);
				window.addEventListener("blur", closeMenu);
				return () => {
					ctxSubs.delete(fn);
					document.removeEventListener("mousedown", away, true);
					document.removeEventListener("keydown", key, true);
					window.removeEventListener("scroll", closeMenu, true);
					window.removeEventListener("blur", closeMenu);
				};
			}, []);
			const toast = ctxToast ? h("div", { className: "tr-ctx-toast" + (ctxToastOk ? " ok" : "") },
				h("button", { className: "tr-toast-x", title: "Close", "aria-label": "Close notification", onClick: () => { ctxToast = ""; ctxNotify(); } }, "×"), ctxToast) : null;
			if (!ctxMenu) return dialog || toast ? h("div", null, toast, dialog) : null;
			const { items } = ctxMenu;
			// keep the menu inside the window
			const height = items.reduce((n, it) => n + (it === "-" ? 9 : 31), 10);
			const x = Math.min(ctxMenu.x, window.innerWidth - 200);
			const y = Math.min(ctxMenu.y, window.innerHeight - height - 8);
			return h("div", null, toast, dialog, h("div", { ref, className: "tr tr-ctx", role: "menu", style: { left: Math.max(4, x), top: Math.max(4, y) },
				onContextMenu: (e) => e.preventDefault() },
				items.map((it, i) => it === "-"
					? h("hr", { key: "s" + i })
					: h("button", { key: i, role: "menuitem", className: it.danger ? "danger" : "", disabled: !!it.disabled,
						onClick: () => {
							closeMenu();
							Promise.resolve().then(it.run).catch((err) => {
								ctxToastOk = false;
									ctxToast = errText(err);
								ctxNotify();
								setTimeout(() => { ctxToast = ""; ctxNotify(); }, 5000);
							});
						} }, it.label))));
		}

		// Page-independent notice (green when ok, red otherwise) for actions that have no form to show an error in.
			function toast(text, ok) {
				ctxToast = text;
				ctxToastOk = !!ok;
				ctxNotify();
				setTimeout(() => { if (ctxToast === text) { ctxToast = ""; ctxNotify(); } }, 5000);
			}

			function errText(e) {
			if (e instanceof TypeError) return OFFLINE; // fetch failed: host not listening
			return e && e.message ? e.message : String(e);
		}

		// Runs a write, shows its error on the page, and calls onOk on success.
		function run(setErr, promise, onOk) {
			setErr("");
			return promise.then(onOk || (() => {}), (e) => setErr(errText(e)));
		}

		function splitList(text) {
			return String(text || "").split(",").map((s) => s.trim()).filter(Boolean);
		}

		// onKeyDown for a form's wrapper: Enter in a one-line field (or Ctrl+Enter anywhere) submits, Escape cancels.
		function formKeys(submit, cancel) {
			return (e) => {
				if (e.key === "Escape" && cancel) { e.stopPropagation(); cancel(); return; }
				if (e.key !== "Enter" || !submit || e.defaultPrevented) return;
				const t = e.target || {};
				if (e.ctrlKey || e.metaKey || (t.tagName === "INPUT" && t.type !== "checkbox")) { e.preventDefault(); submit(); }
			};
		}

		// Inbox answers: green for yes-like, red for no-like; the label starts with a capital ("approve" → "Approve").
		const NO_RE = /^(reject|no|stop|deny|cancel)/i;
		function optionCls(o) {
			return /^(approve|yes|buy|allow|ok|\+)/i.test(o) ? "tr-btn tr-ok" : NO_RE.test(o) ? "tr-btn tr-no" : "tr-btn";
		}
		const capFirst = (s) => String(s).charAt(0).toUpperCase() + String(s).slice(1);

		// Empty state: what this place is for, and the one thing to do next.
		function emptyState(title, text, ...actions) {
			return h("div", { className: "tr-empty" }, h("b", null, title), text ? h("p", null, text) : null,
				actions.length ? h("div", { className: "tr-row" }, ...actions) : null);
		}

		function initials(name) {
			const m = /^(\S)\S*\s+(\d+)$/.exec(name || "");
			return m ? m[1].toUpperCase() + m[2] : String(name || "?").slice(0, 1).toUpperCase();
		}

		function stageRole(task) {
			return (task.route || [])[task.stage] || null;
		}

		function reqCount(task) {
			const r = task.requirements || [];
			return { done: r.filter((x) => x.done).length, total: r.length };
		}

		function byPriority(a, b) {
			return a.priority - b.priority || (a.createdAt || 0) - (b.createdAt || 0);
		}

		function openItems(state) {
			return Object.values(state.inbox || {})
				.filter((i) => i.answer === null || i.answer === undefined)
				.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
		}

		// Placeholder detection, same rule as CONTRACTS §4 placeholders(): standalone X / Y.
		function placeholders(flag) {
			const found = String(flag || "").split(/\s+/).map((tok) => tok.slice(tok.lastIndexOf("=") + 1));
			return ["X", "Y"].filter((k) => found.includes(k));
		}

		// Same as settingArgs() in CONTRACTS §4, for the preview only.
		function settingArgs(s) {
			if (!s.enabled) return [];
			const vals = s.values || {};
			return String(s.flag || "").split(/\s+/).filter(Boolean).map((tok) => {
				if (s.type !== "variable") return tok;
				if (tok === "X" || tok === "Y") return String(vals[tok] !== undefined ? vals[tok] : "");
				const m = /^(.+)=(X|Y)$/.exec(tok);
				return m ? m[1] + "=" + String(vals[m[2]] !== undefined ? vals[m[2]] : "") : tok;
			});
		}

		// Same as buildCommand() in CONTRACTS §4, for the preview only.
		function commandOf(p) {
			const eng = ENGINES[p.engine] || ENGINES.custom;
			const port = p.port === "" || p.port === null || p.port === undefined ? "<port>" : String(p.port);
			const fill = (a) => a.split("{port}").join(port).split("{file}").join(p.file || "<file>");
			const settings = (p.settings || []).flatMap((s) => settingArgs(s));
			return { cmd: p.bin || eng.cmd || "<bin>", args: eng.args.map(fill).concat(settings) };
		}

		function commandText(p) {
			const c = commandOf(p);
			return [c.cmd].concat(c.args).map((a) => (/\s/.test(a) ? '"' + a + '"' : a)).join(" ");
		}

		function numOrBlank(v) {
			const s = String(v === undefined || v === null ? "" : v).trim();
			return s === "" ? "" : Number(s);
		}

		// Due dates are ms timestamps at local 18:00 of the chosen day.
		function dueAt(ymd) {
			const m = /^(\d{4})-(\d\d)-(\d\d)$/.exec(String(ymd || "").trim());
			return m ? new Date(+m[1], +m[2] - 1, +m[3], 18).getTime() : null;
		}
		function ymd(ms) {
			const d = new Date(ms);
			const p = (n) => String(n).padStart(2, "0");
			return d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate());
		}
		function dueText(ms) {
			const near = Math.abs(ms - Date.now()) < 6 * 86400000;
			return "due " + new Date(ms).toLocaleString(undefined, near
				? { weekday: "short", hour: "2-digit", minute: "2-digit", hour12: false }
				: { weekday: "short", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false });
		}
		function overdue(task) {
			return !!task.due && task.due < Date.now() && task.status !== "done" && task.status !== "cancelled";
		}
		function cleanAttach(list) {
			return list.map((a) => ({ ref: a.ref.trim(), name: (a.name.trim() || a.ref.trim()) })).filter((a) => a.ref);
		}

		// Quick add (SPEC 5.6): "Title · P1 · Coder · scope src/a/**, src/b.ts · due 2026-12-01".
		// Segments split on " · "; unknown segments are reported in `ignored`, never guessed at.
		function parseQuick(text, roles) {
			const parts = String(text || "").split(" · ").map((x) => x.trim());
			const out = { title: parts[0] || "", ignored: [] };
			parts.slice(1).filter(Boolean).forEach((seg) => {
				let m;
				if ((m = /^P([0-3])$/i.exec(seg))) out.priority = Number(m[1]);
				else if ((m = (roles || []).find((r) => r.toLowerCase() === seg.toLowerCase()))) out.role = m;
				else if ((m = /^scope\s+(.+)$/i.exec(seg))) out.scope = splitList(m[1]);
				else if ((m = /^due\s+(\S+)$/i.exec(seg)) && dueAt(m[1])) out.due = dueAt(m[1]);
				else out.ignored.push(seg);
			});
			return out;
		}

		// ---------------------------------------------------------------- data layer

		// One shared poller for every component: GET /api/state every 2 s while anyone is mounted.
		let cache = { data: null, text: "", error: null };
		const subs = new Set();
		let timer = null;

		async function poll() {
			let next;
			try {
				// ?rev=: the host answers 204 with no body when nothing changed since that revision
				const rev = cache.data && !cache.error ? cache.data.state.rev ?? -1 : -1;
				const res = await hfetch("/api/state?rev=" + rev);
				if (res.status === 204) return;
				if (!res.ok) throw new Error("HTTP " + res.status);
				const text = await res.text();
				next = text === cache.text && cache.data && !cache.error
					? cache
					: { data: JSON.parse(text), text, error: null };
			} catch (error) {
				next = cache.error ? cache : { data: cache.data, text: cache.text, error };
			}
			if (next !== cache) {
				cache = next;
				subs.forEach((fn) => fn());
			}
		}

		function subscribe(fn) {
			subs.add(fn);
			if (subs.size === 1) {
				poll();
				timer = setInterval(poll, 2000);
			}
			return () => {
				subs.delete(fn);
				if (!subs.size) {
					clearInterval(timer);
					timer = null;
				}
			};
		}

		function useSnapshot() {
			const [, bump] = useState(0);
			useEffect(() => subscribe(() => bump((n) => n + 1)), []);
			return cache;
		}

		// Writes: JSON body, x-terrarium header, then refresh the shared snapshot.
		async function call(method, path, body) {
			const init = { method, headers: { "content-type": "application/json" } };
			if (body !== undefined) init.body = JSON.stringify(body);
			const res = await hfetch(path, init);
			const json = await res.json().catch(() => ({}));
			if (!res.ok) throw new Error(json.error || "HTTP " + res.status);
			poll();
			return json;
		}

		// ---------------------------------------------------------------- small components

		function Offline() {
			return h("div", { className: "tr-note tr-warn-line" }, needsPair() ? "This device is not paired with the office." : OFFLINE);
		}

		// Remote origin without a (valid) token: paste the one the desktop's 📱 button shows.
		function PairForm() {
			const [token, setToken] = useState("");
			const [port, setPort] = useState(String(apiPort()));
			const pair = () => {
				if (!token.trim()) return;
				lsSet("terrarium.token", token.trim());
				lsSet("terrarium.port", String(Number(port) || 47900));
				unpaired = false;
				cache = { data: null, text: "", error: null };
				poll();
			};
			return h("div", { className: "tr-pop" },
				h("b", null, "Pair this device"),
				h("div", { className: "tr-muted", style: { fontSize: 12, margin: "6px 0 10px" } }, "On the desktop, click 📱 Phone on the Team page and copy the token."),
				h("div", { className: "tr-row", style: { alignItems: "flex-end", flexWrap: "nowrap" } },
					field("Token", { flex: 3 }, h("input", { className: "tr-input tr-mono", type: "password", autoComplete: "off", value: token, autoFocus: true,
						onChange: (e) => setToken(e.target.value), onKeyDown: (e) => { if (e.key === "Enter") pair(); } })),
					field("Port", { flex: 1 }, h("input", { className: "tr-input", value: port, onChange: (e) => setPort(e.target.value) })),
					h("button", { className: "tr-btn tr-pri", disabled: !token.trim(), onClick: pair }, "Pair")));
		}

		function gate(snap) {
			return snap.error ? (needsPair() ? h(PairForm) : h(Offline)) : h("div", { className: "tr-muted" }, "Connecting…");
		}

		function Av({ name, role }) {
			return h("span", {
				className: "tr-av",
				title: name,
				style: { background: ROLE_COLOR[role] || "#d4d4d8" },
			}, initials(name));
		}

		function Dot({ status }) {
			const cls = status === "working" ? " tr-d-work" : status === "waiting" ? " tr-d-wait" : status === "off" ? " tr-d-off" : "";
			return h("span", { className: "tr-dot" + cls });
		}

		function Chip({ p }) {
			return h("span", { className: "tr-chip tr-P" + p }, PRIORITY[p] || "P" + p);
		}

		// Segmented control; onChange receives the index of the chosen option.
		function Seg({ labels, value, onChange, disabled }) {
			return h("div", { className: "tr-seg" }, labels.map((label, i) => h("button", {
				key: label,
				type: "button",
				className: i === value ? "on" : "",
				disabled: !!(disabled && disabled[i]),
				onClick: () => onChange(i),
			}, label)));
		}

		function field(label, style, ...kids) {
			return h("div", { className: "tr-fld", style: style || undefined }, h("label", null, label), ...kids);
		}

		// ---------------------------------------------------------------- shared UI state
		// Board view settings, the selected task and the goal filter live at module level so the
		// office bar and the session header chip can steer the Board from anywhere.
		const boardState = { group: "status", pris: [], role: "", taskIds: null, solar: false, selected: "", newTask: null };
		const boardSubs = new Set();
		function boardSet(patch) {
			Object.assign(boardState, patch);
			boardSubs.forEach((fn) => fn());
		}
		function useBoard() {
			const [, bump] = useState(0);
			useEffect(() => {
				const fn = () => bump((n) => n + 1);
				boardSubs.add(fn);
				return () => boardSubs.delete(fn);
			}, []);
			return boardState;
		}
		// Captured in apply() from the optional layout service; null means navigation is unavailable.
		let openTabFn = null; // opens the right-sidebar task tab when that service exists
		let selectPanelFn = null;
		// Terrarium page tab, remembered in localStorage; ids like "terrarium-board" switch the tab.
		const TABS = ["board", "team", "inbox", "handbook", "models"];
		const tabState = { tab: TABS.includes(lsGet("terrarium.tab")) ? lsGet("terrarium.tab") : "board" };
		const tabSubs = new Set();
		function setTab(t) {
			tabState.tab = t;
			lsSet("terrarium.tab", t);
			tabSubs.forEach((fn) => fn());
		}
		function goToPanel(id) {
			const m = /^terrarium-(\w+)$/.exec(id);
			if (m && TABS.includes(m[1])) { setTab(m[1]); id = "terrarium"; }
			try { if (selectPanelFn) selectPanelFn(id); } catch (e) { /* navigation is best effort */ }
		}

		// "entry 1 of 3" on competition entries; "competition · 3 entries" / "winner T-x" on the original.
		function compChip(task, state) {
			let text = "";
			if (task.competitionOf) {
				const orig = state.tasks[task.competitionOf];
				const entries = Object.values(state.tasks || {}).filter((t) => t.competitionOf === task.competitionOf)
					.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0) || String(a.id).localeCompare(String(b.id), undefined, { numeric: true }));
				const n = Math.max(entries.findIndex((t) => t.id === task.id) + 1, 1);
				text = "entry " + n + " of " + Math.max((orig && orig.competitors) || 0, entries.length);
			} else if (task.competitors > 0) {
				text = task.winner ? "competition · winner " + task.winner : "competition · " + task.competitors + " entries";
			}
			return text ? h("span", { className: "tr-chip tr-comp", title: "Competition" }, text) : null;
		}

		function openOrders(state) {
			return Object.values(state.orders || {}).filter((o) => o.status === "open")
				.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
		}

		function orderTarget(o, state) {
			return o.to === "all" ? "everyone" : state.staff[o.to] ? state.staff[o.to].name : o.to;
		}

		// ---------------------------------------------------------------- A: Board

		// Time used against the task's budget: amber past 80%, red past 100%. Hover for minutes and spend.
		function budgetBar(task) {
			if (!task.budgetMin || task.status === "done") return null;
			const spent = (task.spentMin || 0) + (task.startedAt ? Math.max(0, Date.now() - task.startedAt) / 60000 : 0);
			if (spent <= 0) return null;
			const used = spent / task.budgetMin;
			return h("div", { className: "tr-minibar", title: Math.round(spent) + " of " + task.budgetMin + " min" + (task.spentUsd ? " · $" + task.spentUsd.toFixed(2) : "") },
				h("i", { className: used >= 1 ? "over" : used >= 0.8 ? "warn" : "", style: { width: Math.min(100, Math.round(used * 100)) + "%" } }));
		}

		// Dependencies that are not done yet (archived tasks are always done).
		function waitingOn(task, state) {
			return (task.dependsOn || []).filter((id) => state.tasks[id] && state.tasks[id].status !== "done");
		}

		// Depends-on picker: search existing tasks by id or title, chosen ones show as chips with ×.
		function DepPicker({ state, value, onChange, self }) {
			const [q, setQ] = useState("");
			const ql = q.trim().toLowerCase();
			const hits = !ql ? [] : Object.values(state.tasks || {}).filter((t) => t.id !== self && !value.includes(t.id)
				&& (t.id.toLowerCase().includes(ql) || String(t.title).toLowerCase().includes(ql))).slice(0, 6);
			return h("div", null,
				value.length ? h("div", { className: "tr-row", style: { gap: 5, marginBottom: 6 } }, value.map((id) => h("span", { key: id, className: "tr-chip tr-comp",
					title: state.tasks[id] ? state.tasks[id].title : id },
					id + (state.tasks[id] ? " · " + String(state.tasks[id].title).slice(0, 24) : ""),
					h("button", { type: "button", className: "tr-more", style: { marginLeft: 5 }, title: "Remove", onClick: () => onChange(value.filter((x) => x !== id)) }, "×")))) : null,
				h("input", { className: "tr-input", value: q, placeholder: "Search tasks by id or title", onChange: (e) => setQ(e.target.value),
					// Enter adds the first match instead of submitting the surrounding form
					onKeyDown: (e) => { if (e.key === "Enter") { e.preventDefault(); if (hits[0]) { onChange(value.concat([hits[0].id])); setQ(""); } } } }),
				hits.map((t) => h("button", { key: t.id, type: "button", className: "tr-link", style: { display: "block", width: "100%", textAlign: "left", marginTop: 4 },
					onClick: () => { onChange(value.concat([t.id])); setQ(""); } }, t.id + " · " + t.title)));
		}

		// Task description, clamped to 3 lines with a "more" toggle.
		function Desc({ text }) {
			const [open, setOpen] = useState(false);
			const long = text.length > 160 || text.split("\n").length > 3;
			return h("div", { className: "tr-sect" },
				h("div", { className: open ? "" : "tr-clamp", style: open ? { whiteSpace: "pre-wrap" } : undefined }, text),
				long ? h("button", { className: "tr-more", onClick: () => setOpen(!open) }, open ? "less" : "more") : null);
		}

		function AttachEditor({ list, setList }) {
			const edit = (i, k) => (e) => setList(list.map((x, j) => (j === i ? { ...x, [k]: e.target.value } : x)));
			return h("div", null,
				list.map((a, i) => h("div", { key: i, className: "tr-row", style: { marginBottom: 6, flexWrap: "nowrap" } },
					h("input", { className: "tr-input", style: { flex: 1 }, value: a.name, placeholder: "Name", onChange: edit(i, "name") }),
					h("input", { className: "tr-input", style: { flex: 2 }, value: a.ref, placeholder: "URL or file path", onChange: edit(i, "ref") }),
					h("button", { type: "button", className: "tr-link", title: "Remove", "aria-label": "Remove attachment", onClick: () => setList(list.filter((_, j) => j !== i)) }, "✕"))),
				h("button", { type: "button", className: "tr-link", style: { alignSelf: "flex-start" }, onClick: () => setList([...list, { name: "", ref: "" }]) }, "+ Add attachment"));
		}

		// URLs open in a new tab; file paths are text with a copy button.
		function AttachList({ list }) {
			return h("div", null, list.map((a, i) => h("div", { key: i, className: "tr-row", style: { marginBottom: 4 } },
				/^https?:\/\//i.test(a.ref)
					? h("a", { href: a.ref, target: "_blank", rel: "noopener noreferrer", style: { color: "#a5bbf0" } }, a.name || a.ref)
					: [h("span", { key: "n" }, a.name === a.ref ? "" : a.name), h("span", { key: "r", className: "tr-mono tr-dim" }, a.ref),
						h("button", { key: "c", className: "tr-link", onClick: () => navigator.clipboard && navigator.clipboard.writeText(a.ref) }, "Copy")])));
		}

		function procedure(task) {
			return call("POST", "/api/tasks/" + task.id + "/procedure").then(() => toast("Sent to the Advisor", true));
		}

		// The open sign-off inbox item for a proposed task.
		function signoffOf(task, state) {
			return Object.values(state.inbox || {}).find((i) => i.kind === "signoff" && i.taskId === task.id && (i.answer === null || i.answer === undefined)) || null;
		}

		function Card({ task, state, selected, onOpen, onPriority, onDropCard }) {
			const [menu, setMenu] = useState(false);
			const who = task.assignee ? state.staff[task.assignee] : null;
			const rc = reqCount(task);
			const cls = "tr-card" + (selected ? " sel" : "")
				+ (task.status === "blocked" || task.status === "needs_user" ? " blk" : "")
				+ (task.status === "done" ? " done" : "");
			const live = !["done", "cancelled", "proposed"].includes(task.status);
			const last = task.stage >= (task.route || []).length - 1;
				const patchTask = (body) => call("PATCH", "/api/tasks/" + task.id, body);
				const handoff = async (result) => {
					const note = result === "failed" ? await askText("What needs fixing? (goes back to the builder)") : "";
					if (note === null) return;
					return call("POST", "/api/tasks/" + task.id + "/handoff", { result, note: note || "" });
				};
				const sign = task.status === "proposed" ? signoffOf(task, state) : null;
				const answer = (a) => call("POST", "/api/inbox/" + sign.id + "/answer", { answer: a });
				const menuItems = () => [
					{ label: "Open", run: onOpen },
					sign ? { label: "Approve", run: () => answer("approve") } : null,
					sign ? { label: "Reject", danger: true, run: () => answer("reject") } : null,
					"-",
				...PRIORITY.map((label, pr) => ({ label: (pr === task.priority ? "✓ " : "") + "Priority " + label, run: () => onPriority(task, pr) })),
				"-",
				live ? { label: last ? "Sign off" : "Pass stage", run: () => handoff(last ? "passed" : "done") } : null,
				live && task.stage > 0 ? { label: "Send back", run: () => handoff("failed") } : null,
				task.assignee ? { label: "Unassign", run: () => patchTask({ assignee: null }) } : null,
				task.status === "done" ? { label: "Make this a procedure", run: () => procedure(task) } : null,
					task.status === "done" || task.status === "cancelled"
						? { label: "Reopen", run: () => patchTask({ status: "ready" }) }
					: { label: "Cancel task", danger: true, run: () => window.confirm("Cancel " + task.id + "?") && patchTask({ status: "cancelled" }) },
				"-",
				{ label: "Copy ID", run: () => navigator.clipboard && navigator.clipboard.writeText(task.id) },
			];
			return h("div", { className: cls, onClick: onOpen, onContextMenu: (e) => openMenu(e, menuItems()),
					tabIndex: 0, role: "button", "aria-label": task.id + ": " + task.title,
					onKeyDown: (e) => { if (e.target === e.currentTarget && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); onOpen(); } },
					onMouseLeave: menu ? () => setMenu(false) : undefined,
					draggable: true,
					onDragStart: (e) => { e.dataTransfer.setData("text/plain", task.id); e.dataTransfer.effectAllowed = "move"; },
					onDrop: onDropCard ? (e) => onDropCard(e, task) : undefined },
				h("button", {
					className: "tr-more-btn",
					title: "Change priority",
					"aria-label": "Change priority of " + task.id,
					onClick: (e) => { e.stopPropagation(); setMenu(!menu); },
				}, "⋯"),
				menu ? h("div", { className: "tr-menu", onClick: (e) => e.stopPropagation() },
					PRIORITY.map((label, p) => h("button", {
						key: label,
						onClick: () => { setMenu(false); onPriority(task, p); },
					}, (p === task.priority ? "✓ " : "") + label))) : null,
				h("div", { className: "tr-row" }, h(Chip, { p: task.priority }), compChip(task, state),
						task.status === "proposed" ? h("span", { className: "tr-chip tr-k-sign", title: "Waiting for sign-off" }, "proposed") : null,
						overdue(task) ? h("span", { className: "tr-chip tr-late", title: dueText(task.due) }, "overdue") : null),
				h("div", { className: "ttl" }, task.title),
				waitingOn(task, state).length && task.status !== "done"
					? h("div", { className: "tr-muted", style: { fontSize: 11, marginBottom: 4 } }, "waiting on " + waitingOn(task, state).join(", "))
					: null,
				h("div", { className: "tr-meta" },
					who ? h(Av, { name: who.name, role: who.role }) : h("span", null, stageRole(task) || task.role || ""),
					who ? h(Dot, { status: who.status }) : null,
					rc.total ? h("span", { className: "r", title: rc.done + " of " + rc.total + " done-when checks met" }, "✓ " + rc.done + "/" + rc.total) : null),
				budgetBar(task));
		}

		function TaskActions({ task, state, setErr }) {
			const live = !["done", "cancelled", "proposed"].includes(task.status);
			const role = stageRole(task);
			const handoff = async (result) => {
				const note = result === "failed" ? await askText("What needs fixing? (goes back to the builder)") : "";
				if (note === null) return;
				run(setErr, call("POST", "/api/tasks/" + task.id + "/handoff", { result, note: note || "" }));
			};
			const staff = Object.values(state.staff || {});
			return h("div", { className: "tr-row", style: { marginBottom: 14, flexWrap: "wrap", gap: 6 } },
				h("select", {
					className: "tr-select", value: task.assignee || "", style: { flex: "1 1 140px" },
					onChange: (e) => run(setErr, call("PATCH", "/api/tasks/" + task.id, { assignee: e.target.value || null })),
				}, h("option", { value: "" }, "Unassigned"), staff.map((x) => h("option", { key: x.id, value: x.id }, x.name + " · " + x.role))),
				live ? h("button", { className: "tr-btn tr-ok", title: "Mark the " + (role || "current") + " stage as done and pass it on",
					onClick: () => handoff(task.stage >= (task.route || []).length - 1 ? "passed" : "done") },
					task.stage >= (task.route || []).length - 1 ? "Sign off" : "Pass stage") : null,
				live && task.stage > 0 ? h("button", { className: "tr-btn", onClick: () => handoff("failed") }, "Send back") : null,
				task.status === "done" ? h("button", { className: "tr-btn", onClick: () => run(setErr, procedure(task)) }, "Make this a procedure") : null,
					task.status === "cancelled" || task.status === "done"
						? h("button", { className: "tr-btn", onClick: () => run(setErr, call("PATCH", "/api/tasks/" + task.id, { status: "ready" })) }, "Reopen")
					: h("button", { className: "tr-btn tr-no", onClick: () => window.confirm("Cancel " + task.id + "?") &&
						run(setErr, call("PATCH", "/api/tasks/" + task.id, { status: "cancelled" })) }, "Cancel"));
		}

		function TaskPane({ task, state, onClose, onPriority, onBeside }) {
			const [editing, setEditing] = useState(false);
			const [title, setTitle] = useState(task.title);
			const [reqs, setReqs] = useState(task.requirements || []);
			const [more, setMore] = useState("");
				const [due, setDue] = useState("");
				const [attach, setAttach] = useState([]);
					const [desc, setDesc] = useState("");
					const [deps, setDeps] = useState([]);
					const [comment, setComment] = useState("");
					const [err, setErr] = useState("");
					const who = task.assignee ? state.staff[task.assignee] : null;
			const rc = reqCount(task);
			const startEdit = () => {
				setTitle(task.title);
				setReqs((task.requirements || []).map((r) => ({ ...r })));
					setDue(task.due ? ymd(task.due) : "");
					setAttach((task.attachments || []).map((a) => ({ ...a })));
						setDesc(task.description || "");
						setDeps((task.dependsOn || []).slice());
						setEditing(true);
				setErr("");
			};
			const save = () => {
				const list = reqs.filter((r) => r.text.trim()).map((r) => ({
					text: r.text.trim(), done: !!r.done, evidence: r.evidence || "",
				}));
				if (!title.trim()) { setErr("Give the task a title."); return; }
				run(setErr, call("PATCH", "/api/tasks/" + task.id, { title: title.trim(), description: desc, dependsOn: deps, requirements: list, due: dueAt(due), attachments: cleanAttach(attach) }),
					() => { setEditing(false); toast("Saved " + task.id, true); });
			};
				const sendComment = () => {
					if (!comment.trim()) return;
					run(setErr, call("POST", "/api/tasks/" + task.id + "/comments", { text: comment.trim() }), () => { setComment(""); setMore("history"); });
				};
				const shown = task.requirements || [];
				const progress = task.progress || {};
			return h("div", { className: "tr-pane", onKeyDown: formKeys(editing ? save : null, editing ? () => setEditing(false) : onClose) }, h("div", { className: "body" },
				h("div", { className: "tr-row", style: { marginBottom: 6 } },
					h(Chip, { p: task.priority }),
					h("span", { className: "tr-dim" }, task.id + " · " + (STATUS_LABEL[task.status] || task.status)),
					h("span", { style: { flex: 1 } }),
					editing || !onBeside ? null : h("button", { className: "tr-link", title: "Open this task in the right sidebar beside the chat", onClick: onBeside }, "Open beside chat"),
					editing ? null : h("button", { className: "tr-link", onClick: startEdit }, "Edit"),
					h("button", { className: "tr-link", title: "Close (Esc)", "aria-label": "Close task", onClick: onClose }, "✕")),
				editing
					? h("input", { className: "tr-input", value: title, style: { fontWeight: 650, margin: "8px 0 10px" },
						onChange: (e) => setTitle(e.target.value) })
					: h("div", { style: { fontSize: 15, fontWeight: 650, margin: "8px 0 10px" } }, task.title),
				h("div", { className: "tr-row", style: { marginBottom: 12 } },
					who
						? [h(Av, { key: "a", name: who.name, role: who.role }), h("span", { key: "n" }, who.name), h(Dot, { key: "d", status: who.status })]
						: h("span", { className: "tr-muted" }, "Unassigned · " + (stageRole(task) || task.role || "no role"))),
				h("div", { style: { marginBottom: 10 } },
					h(Seg, { labels: PRIORITY, value: task.priority, onChange: (p) => onPriority(task, p) })),
					editing ? h("div", { style: { marginBottom: 10 } },
							field("Description", null, h("textarea", { className: "tr-input", rows: 4, value: desc, onChange: (e) => setDesc(e.target.value) })),
							h("div", { style: { height: 8 } }),
							field("Depends on", null, h(DepPicker, { state, value: deps, onChange: setDeps, self: task.id })),
							h("div", { style: { height: 8 } }),
							field("Due date", null, h("input", { className: "tr-input", type: "date", value: due, onChange: (e) => setDue(e.target.value) })),
						h("div", { style: { height: 8 } }),
						field("Attachments", null, h(AttachEditor, { list: attach, setList: setAttach })))
						: [
							task.description ? h(Desc, { key: "desc", text: task.description }) : null,
							task.due ? h("div", { key: "due", style: { marginBottom: 10, fontSize: 12, color: overdue(task) ? "#ff8e91" : "var(--mu)" } },
								dueText(task.due) + (overdue(task) ? " · overdue" : "")) : null,
							(task.attachments || []).length ? h("div", { key: "att", className: "tr-sect" }, h("h5", null, "Attachments"), h(AttachList, { list: task.attachments })) : null,
						],
editing ? null : h(TaskActions, { task, state, setErr }),
				h("div", { className: "tr-sect" },
					h("h5", null, "Done when · " + rc.done + "/" + rc.total),
					editing
						? reqs.map((r, i) => h("div", { key: i, className: "tr-row", style: { marginBottom: 6, flexWrap: "nowrap" } },
							h("span", { className: "tr-box" + (r.done ? " on" : "") }, r.done ? "✓" : ""),
							h("input", { className: "tr-input", value: r.text,
								onChange: (e) => setReqs(reqs.map((x, j) => (j === i ? { ...x, text: e.target.value } : x))) }),
							h("button", { className: "tr-link", title: "Remove", "aria-label": "Remove condition", onClick: () => setReqs(reqs.filter((_, j) => j !== i)) }, "✕")))
						: shown.length ? shown.map((r, i) => h("div", { key: i, className: "tr-chk" },
							h("span", { className: "tr-box" + (r.done ? " on" : "") }, r.done ? "✓" : ""), r.text))
						: h("div", { className: "tr-muted", style: { fontSize: 12 } }, "No conditions yet. Edit to add some."),
					editing ? h("button", { className: "tr-link", style: { marginTop: 4 },
						onClick: () => setReqs([...reqs, { text: "", done: false, evidence: "" }]) }, "+ Add condition") : null),
				editing ? null : h("div", { className: "tr-sect" }, h("h5", null, "Progress"),
					h("div", { className: "tr-notes" },
						task.summary ? h("div", null, task.summary) : null,
						progress.left ? "Left: " + progress.left : task.summary ? null : "No progress note yet.",
						progress.tried ? h("div", { className: "tr-muted" }, "Tried: " + progress.tried) : null)),
				editing ? h("div", { className: "tr-row", style: { marginTop: 10 } },
					h("button", { className: "tr-btn tr-pri", onClick: save }, "Save"),
					h("button", { className: "tr-btn", onClick: () => setEditing(false) }, "Cancel")) : null,
					err ? h("div", { className: "tr-err" }, err) : null,
					editing ? null : h("div", { className: "tr-row", style: { marginTop: 10, flexWrap: "nowrap" } },
						h("input", { className: "tr-input", value: comment, placeholder: "Comment…", onChange: (e) => setComment(e.target.value),
							onKeyDown: (e) => { if (e.key === "Enter") sendComment(); } }),
						h("button", { className: "tr-btn", disabled: !comment.trim(), onClick: sendComment }, "Send")),
					h("div", { className: "tr-row", style: { marginTop: 12, gap: 14 } },
					h("button", { className: "tr-more", onClick: () => setMore(more === "history" ? "" : "history") },
						"History " + (more === "history" ? "▾" : "▸")),
					h("button", { className: "tr-more", onClick: () => setMore(more === "details" ? "" : "details") },
						"Details " + (more === "details" ? "▾" : "▸")),
					h("button", { className: "tr-more", onClick: () => setMore(more === "record" ? "" : "record") },
						"Full record " + (more === "record" ? "▾" : "▸"))),
					more === "history" ? h("div", { className: "tr-notes", style: { marginTop: 8 } },
(task.history || []).slice(-20).reverse().map((x, i) => /^comment:/i.test(x.text)
								? h("div", { key: i, className: "tr-cmt" }, x.by + ": " + x.text.replace(/^comment:\s*/i, ""))
								: h("div", { key: i }, x.by + ": " + x.text))) : null,
						more === "record" ? h(FullRecord, { id: task.id }) : null,
				more === "details" ? h("div", { className: "tr-notes", style: { marginTop: 8 } },
					h("div", null, "Role: " + (task.role || "-")),
					h("div", null, "Route: " + ((task.route || []).join(" → ") || "-")),
					h("div", null, "Files: " + ((task.scope || []).join(", ") || "-")),
					h("div", null, "Budget: " + task.budgetMin + " min, spent " + (task.spentMin || 0)),
						h("div", null, "Depends on: " + ((task.dependsOn || []).join(", ") || "none"))) : null));
		}

		// Long layer: the task's full record (every step, report, evidence), paged from the host.
		function FullRecord({ id }) {
			const [pages, setPages] = useState([]);
			const [next, setNext] = useState(0);
			const [err, setErr] = useState("");
			const load = (offset) => hfetch("/api/tasks/" + encodeURIComponent(id) + "/long?offset=" + offset)
				.then((r) => r.json())
				.then((p) => {
					if (p.error) throw new Error(p.error);
					setPages((old) => (offset === 0 ? [p.text] : [...old, p.text]));
					setNext(p.more ? p.offset + p.text.length : -1);
				})
				.catch((e) => setErr(e.message));
			useEffect(() => { load(0); }, [id]);
			return h("div", { style: { marginTop: 8 } },
				err ? h("div", { className: "tr-err" }, err) : null,
				h("pre", { className: "tr-notes", style: { whiteSpace: "pre-wrap", maxHeight: 360, overflow: "auto", margin: 0, fontFamily: "inherit" } },
					pages.join("") || "Nothing recorded yet."),
				next > 0 ? h("button", { className: "tr-link", style: { marginTop: 4 }, onClick: () => load(next) }, "Load more") : null);
		}

		function NewTaskModal({ state, onClose, initial }) {
			const roles = Object.keys(state.roles || {});
			const [title, setTitle] = useState((initial && initial.title) || "");
				const [reqs, setReqs] = useState([""]);
			const [priority, setPriority] = useState(2);
			const [role, setRole] = useState(roles.includes("Coder") ? "Coder" : roles[0] || "");
			const [attach, setAttach] = useState((initial && initial.attachments) || []);
				const [due, setDue] = useState("");
				const [more, setMore] = useState(attach.length > 0);
				const [assignee, setAssignee] = useState("");
			const [depends, setDepends] = useState([]);
			const [desc, setDesc] = useState("");
			const [competitors, setCompetitors] = useState("0");
			const [scope, setScope] = useState("");
			const [budget, setBudget] = useState("45");
			const [route, setRoute] = useState(""); // blank: the role's default route
			const [busy, setBusy] = useState(false);
			const [err, setErr] = useState("");
			const create = () => {
				if (!title.trim()) { setErr("Give the task a title."); return; }
				setErr("");
				setBusy(true);
				call("POST", "/api/tasks", {
					title: title.trim(),
					description: desc.trim(),
					requirements: reqs.map((t) => t.trim()).filter(Boolean).map((text) => ({ text, done: false, evidence: "" })),
					priority,
					role,
					assignee: assignee || null,
					dependsOn: depends,
					...(Number(competitors) > 0 ? { competitors: Number(competitors) } : {}),
					scope: splitList(scope),
					due: dueAt(due),
					attachments: cleanAttach(attach),
					budgetMin: Number(budget) || 45,
					...(route.trim() ? { route: splitList(route) } : {}),
				}).then((j) => { toast("Created " + ((j && j.task && j.task.id) || "the task"), true); onClose(); }, (e) => { setErr(errText(e)); setBusy(false); });
			};
			return h("div", { className: "tr tr-scrim", onClick: onClose },
				h("div", { className: "tr-modal", role: "dialog", "aria-label": "New task", onClick: (e) => e.stopPropagation(), onKeyDown: formKeys(busy ? null : create, onClose) },
					h("div", { className: "hd" }, h("b", null, "New task"),
						h("button", { className: "tr-link", style: { marginLeft: "auto" }, title: "Close (Esc)", "aria-label": "Close", onClick: onClose }, "✕")),
					h("div", { className: "bd" },
						field("Title", null, h("input", { className: "tr-input", value: title, autoFocus: true,
							placeholder: "What should get done?", onChange: (e) => { setTitle(e.target.value); if (err) setErr(""); } })),
						field("Description", null, h("textarea", { className: "tr-input", rows: 3, value: desc, placeholder: "Optional: context for whoever picks this up",
							onChange: (e) => setDesc(e.target.value) })),
						field("Done when", null,
							reqs.map((t, i) => h("div", { key: i, className: "tr-row", style: { marginBottom: 6, flexWrap: "nowrap" } },
								h("input", { className: "tr-input", value: t, placeholder: "A checkable condition",
									onChange: (e) => setReqs(reqs.map((x, j) => (j === i ? e.target.value : x))) }),
								h("button", { className: "tr-link", title: "Remove", "aria-label": "Remove condition", onClick: () => setReqs(reqs.filter((_, j) => j !== i)) }, "✕"))),
							h("button", { className: "tr-link", style: { alignSelf: "flex-start" },
								onClick: () => setReqs([...reqs, ""]) }, "+ Add condition")),
						h("div", { className: "tr-row", style: { alignItems: "flex-start" } },
							field("Priority", { flex: 1 }, h(Seg, { labels: PRIORITY, value: priority, onChange: setPriority })),
							field("Role", { flex: 1 }, h("select", { className: "tr-select", value: role,
								onChange: (e) => setRole(e.target.value) },
								roles.map((r) => h("option", { key: r, value: r }, r))))),
						more ? h("div", { className: "bd", style: { padding: 0, gap: 10 } },
							field("Assignee", null, h("select", { className: "tr-select", value: assignee,
								onChange: (e) => setAssignee(e.target.value) },
								h("option", { value: "" }, "Anyone"),
								Object.values(state.staff || {}).map((s) => h("option", { key: s.id, value: s.id }, s.name)))),
field("Depends on", null, h(DepPicker, { state, value: depends, onChange: setDepends })),
								field("Competitors (0 = off; 2-5 people try it separately)", null, h("select", { className: "tr-select", value: competitors,
									onChange: (e) => setCompetitors(e.target.value) },
									["0", "2", "3", "4", "5"].map((n) => h("option", { key: n, value: n }, n === "0" ? "Off" : n)))),
							field("Files (paths, comma-separated)", null, h("input", { className: "tr-input", value: scope,
								onChange: (e) => setScope(e.target.value) })),
							field("Due date (18:00 that day)", null, h("input", { className: "tr-input", type: "date", value: due,
								onChange: (e) => setDue(e.target.value) })),
							field("Attachments", null, h(AttachEditor, { list: attach, setList: setAttach })),
							h("div", { className: "tr-row", style: { alignItems: "flex-start" } },
								field("Time budget (minutes)", { flex: 1 }, h("input", { className: "tr-input", type: "number", min: 1, value: budget,
									onChange: (e) => setBudget(e.target.value) })),
								field("Route", { flex: 2 }, h("input", { className: "tr-input", value: route, placeholder: role ? (["Coder","Builder"].includes(role) ? role + ", Tester, Advisor" : role + ", Advisor") : "",
									onChange: (e) => setRoute(e.target.value) })))) : null,
						h("button", { className: "tr-more", style: { textAlign: "left" }, onClick: () => setMore(!more) },
							more ? "More options ▾" : "More options ▸", more ? null : h("span", { className: "tr-dim" }, "  assignee, due date, files, attachments, budget…")),
						err ? h("div", { className: "tr-err" }, err) : null),
					h("div", { className: "ft" },
						h("span", { className: "tr-dim", style: { fontSize: 11, marginRight: "auto" } }, "Ctrl+Enter to create"),
						h("button", { className: "tr-btn", onClick: onClose }, "Cancel"),
						h("button", { className: "tr-btn tr-pri", disabled: busy, onClick: create }, busy ? "Creating…" : "Create task"))));
		}

		// Solar view: the Advisor in the middle, everyone else on rings by reporting depth.
		function SolarView({ state, onPick }) {
			const staff = Object.values(state.staff || {});
			const sun = staff.find((s) => s.role === "Advisor") || null;
			const depth = (s) => {
				let d = 0;
				let cur = s;
				const seen = new Set();
				while (cur && cur.reportsTo && state.staff[cur.reportsTo] && !seen.has(cur.id)) { seen.add(cur.id); d++; cur = state.staff[cur.reportsTo]; }
				return Math.max(d, 1);
			};
			const rings = {};
			staff.filter((s) => s !== sun).forEach((s) => (rings[depth(s)] = rings[depth(s)] || []).push(s));
			const levels = Object.keys(rings).map(Number).sort((a, b) => a - b);
			const W = 640;
			const H = Math.max(300, 2 * (levels.length * 80 + 70));
			const cx = W / 2;
			const cy = H / 2;
			const current = (s) => Object.values(state.tasks || {}).find((t) => t.assignee === s.id && t.status === "in_progress") || null;
			const planet = (s, x, y, r) => {
				const t = current(s);
				return h("g", { key: s.id, style: { cursor: t ? "pointer" : "default" }, onClick: () => t && onPick(t.id) },
					h("circle", { cx: x, cy: y, r, fill: ROLE_COLOR[s.role] || "#d4d4d8", opacity: s.status === "idle" || s.paused ? 0.5 : 1 }),
					h("text", { x, y: y + r + 13, textAnchor: "middle", fontSize: 11, fill: "#cfcfd4" }, s.name),
					h("text", { x, y: y + r + 25, textAnchor: "middle", fontSize: 10, fill: "#9b9ba2" }, t ? t.id : "idle"));
			};
			return h("div", { className: "tr-solar" },
				h("svg", { viewBox: "0 0 " + W + " " + H, style: { width: "100%", height: H, display: "block" } },
					levels.map((lv) => h("circle", { key: "o" + lv, cx, cy, r: lv * 80 + 20, fill: "none", stroke: "#2f2f35" })),
					sun ? planet(sun, cx, cy, 18) : null,
					levels.map((lv) => rings[lv].map((s, i) => {
						const a = (i / rings[lv].length) * Math.PI * 2 - Math.PI / 2 + lv * 0.5;
						return planet(s, cx + Math.cos(a) * (lv * 80 + 20), cy + Math.sin(a) * (lv * 80 + 20), 10);
					}))));
		}

		// One-line quick add (SPEC 5.6): the typed line is parsed live and previewed; Enter creates the task.
		function QuickAdd({ state, setErr }) {
			const [text, setText] = useState("");
			const q = parseQuick(text, Object.keys(state.roles || {}));
			const add = () => {
				if (!q.title) return;
				const body = { title: q.title };
				["priority", "role", "scope", "due"].forEach((k) => { if (q[k] !== undefined) body[k] = q[k]; });
				run(setErr, call("POST", "/api/tasks", body), (j) => { setText(""); toast("Created " + ((j && j.task && j.task.id) || q.title), true); });
			};
			const bits = [q.priority !== undefined ? PRIORITY[q.priority] : "", q.role || "", q.scope ? "scope " + q.scope.join(", ") : "", q.due ? dueText(q.due) : ""].filter(Boolean);
			return h("div", { style: { flex: "1 1 260px", maxWidth: 520, minWidth: 200 } },
				h("input", { className: "tr-input", value: text, "aria-label": "Quick add a task",
					placeholder: "Quick add: type a title, press Enter",
					title: "Optional extras after the title, separated by ' · ': priority, role, scope, due date.\nExample: Fix shop button · P1 · Coder · scope src/ui/** · due 2026-12-01",
					onChange: (e) => setText(e.target.value), onKeyDown: (e) => { if (e.key === "Enter") add(); } }),
				q.title ? h("div", { className: "tr-muted", style: { fontSize: 11, marginTop: 3 } },
					"→ " + q.title + (bits.length ? " · " + bits.join(" · ") : "") + (q.ignored.length ? "  (ignored: " + q.ignored.join(", ") + ")" : "")) : null);
		}

		// View ▾ popover: group by, priority and role filters, solar mode.
		function ViewMenu({ bs, roles, onClose }) {
			const togglePri = (p) => boardSet({ pris: bs.pris.includes(p) ? bs.pris.filter((x) => x !== p) : bs.pris.concat([p]) });
			return h("div", { className: "tr-pop tr-viewpop" },
				field("Group by", null, h(Seg, { labels: ["Status", "Role", "Assignee"], value: ["status", "role", "assignee"].indexOf(bs.group),
					onChange: (i) => boardSet({ group: ["status", "role", "assignee"][i], solar: false }) })),
				h("div", { style: { height: 10 } }),
				field("Priority", null, h("div", { className: "tr-row", style: { gap: 6 } }, PRIORITY.map((label, p) => h("button", {
					key: label, className: "tr-btn" + (bs.pris.includes(p) ? " tr-pri" : ""), onClick: () => togglePri(p),
				}, label)))),
				h("div", { style: { height: 10 } }),
				field("Role", null, h("select", { className: "tr-select", value: bs.role, onChange: (e) => boardSet({ role: e.target.value }) },
					h("option", { value: "" }, "All roles"), roles.map((r) => h("option", { key: r, value: r }, r)))),
				h("div", { className: "tr-row", style: { marginTop: 12 } },
					h("button", { className: "tr-btn" + (bs.solar ? " tr-pri" : ""), onClick: () => boardSet({ solar: !bs.solar }) }, "Solar view"),
					h("button", { className: "tr-link", onClick: () => boardSet({ pris: [], role: "", taskIds: null, group: "status", solar: false }) }, "Reset"),
					h("span", { style: { flex: 1 } }),
					h("button", { className: "tr-link", onClick: onClose }, "Close")));
		}

		function BoardPage(props) {
			const snap = useSnapshot();
			const bs = useBoard();
			const sel = bs.selected;
			const setSel = (id) => boardSet({ selected: id });
			const [adding, setAdding] = useState(false);
			const [viewOpen, setViewOpen] = useState(false);
			const [showCancelled, setShowCancelled] = useState(false);
			const [err, setErr] = useState("");
			if (!snap.data) return pageIn(props.bare, gate(snap));
			const { state, columns } = snap.data;
			const cols = {};
			const shown = (t) => (!bs.pris.length || bs.pris.includes(t.priority))
				&& (!bs.role || t.role === bs.role || stageRole(t) === bs.role)
				&& (!bs.taskIds || bs.taskIds.includes(t.id));
			const filtered = !!(bs.pris.length || bs.role || bs.taskIds);
			Object.values(state.tasks || {}).forEach((t) => {
				const c = columns[t.id];
				if (!c || !shown(t)) return;
				(cols[c === "proposed" ? "ready" : c] = cols[c === "proposed" ? "ready" : c] || []).push(t);
			});
			Object.values(cols).forEach((list) => list.sort(byPriority));
			const selected = state.tasks[sel] || null;
			const setPriority = (task, p) => run(setErr, call("PATCH", "/api/tasks/" + task.id, { priority: p }));
				// Dragging: a card onto another column changes its status (Ready / Blocked / Done only);
				// onto a card in its own column it takes that card's priority.
				const dropOn = (id, key) => {
					if (!state.tasks[id] || columns[id] === key) return;
					if (key === "ready" || key === "blocked" || key === "done") run(setErr, call("PATCH", "/api/tasks/" + id, { status: key }));
					else setErr("Can't drop there, assign it instead.");
				};
				const dropProps = (key) => ({
					onDragOver: (e) => e.preventDefault(),
					onDrop: (e) => { e.preventDefault(); e.stopPropagation(); dropOn(e.dataTransfer.getData("text/plain"), key); },
				});
				const onDropCard = (e, target) => {
					const id = e.dataTransfer.getData("text/plain");
					if (!id || id === target.id || !state.tasks[id] || columns[id] !== columns[target.id]) return; // else the column handles it
					e.preventDefault();
					e.stopPropagation();
					if (state.tasks[id].priority !== target.priority) setPriority(state.tasks[id], target.priority);
				};
				const cardsOf = (key) => (cols[key] || []).map((t) => h(Card, {
					key: t.id, task: t, state, selected: sel === t.id, onOpen: () => setSel(t.id), onPriority: setPriority, onDropCard,
				}));
			// Role / Assignee grouping: one column per group over every visible task.
			const visible = [].concat(...Object.keys(cols).filter((k) => k !== "cancelled").map((k) => cols[k]));
			const groupCols = bs.group === "role"
				? Object.keys(state.roles || {}).map((r) => [r, r, visible.filter((t) => (stageRole(t) || t.role) === r)])
				: [["", "Unassigned", visible.filter((t) => !state.staff[t.assignee])]]
					.concat(Object.values(state.staff || {}).map((x) => [x.id, x.name, visible.filter((t) => t.assignee === x.id)]));
			const groupedOut = groupCols.map(([key, label, list]) => h("div", { key: "g" + key, className: "tr-col" },
				h("h4", null, label, " ", h("span", null, list.length)),
				list.sort(byPriority).map((t) => h(Card, {
					key: t.id, task: t, state, selected: sel === t.id, onOpen: () => setSel(t.id), onPriority: setPriority }))));
			const columnsOut = [
				["ready", "Ready"], ["in_progress", "In progress"], ["testing", "Testing"], ["review", "Review"],
			].map(([key, label]) => h("div", Object.assign({ key, className: "tr-col" }, dropProps(key)),
				h("h4", null, label, " ", h("span", null, (cols[key] || []).length)),
				cardsOf(key),
				key === "review" ? h("div", dropProps("blocked"),
						h("h4", { style: { marginTop: 14 } }, "Blocked ", h("span", null, (cols.blocked || []).length)),
						cardsOf("blocked")) : null));
				columnsOut.push(h("div", Object.assign({ key: "done", className: "tr-col" }, dropProps("done")),
				h("h4", null, "Done ", h("span", null, (cols.done || []).length)), cardsOf("done")));
			const talkToAdvisor = () => {
				const adv = Object.values(state.staff || {}).find((x) => x.role === "Advisor");
				if (adv) return openStaffChat(adv.id, setErr);
				// no Advisor yet: hire one on the harness default model, then open the chat
				run(setErr, call("POST", "/api/staff", { name: "Advisor", role: "Advisor", engine: "native", model: "" }), (j) => openStaffChat(j.staff.id, setErr));
			};
			const noTasks = !Object.keys(state.tasks || {}).length && !Object.keys(state.archived || {}).length;
			const noStaff = !Object.keys(state.staff || {}).length;
			// A fresh office: say what to do first instead of showing five empty columns.
			const firstRun = noTasks && !bs.solar ? (noStaff
				? emptyState("Start by telling the Advisor what you want built",
					"The Advisor plans the work, writes the tasks and hires the staff. You approve what matters from the Inbox.",
					h("button", { className: "tr-btn tr-pri", onClick: talkToAdvisor }, "💬 Talk to the Advisor"),
					h("button", { className: "tr-link", onClick: () => setAdding(true) }, "or add a task yourself"))
				: emptyState("No tasks yet",
					"Add the first task, or ask the Advisor to plan the work for you.",
					h("button", { className: "tr-btn tr-pri", onClick: () => setAdding(true) }, "＋ New task"),
					h("button", { className: "tr-link", onClick: talkToAdvisor }, "💬 Ask the Advisor"))) : null;
			return pageIn(props.bare,
				h("div", { className: "tr-row", style: { marginBottom: 12 } },
					h("button", { className: "tr-btn tr-pri", onClick: () => setAdding(true) }, "＋ New task"),
						h(QuickAdd, { state, setErr }),
					h("button", { className: "tr-btn", title: "Open your chat with the Advisor", onClick: talkToAdvisor }, "💬 Advisor"),
					filtered ? h("span", { className: "tr-chip tr-comp" }, bs.taskIds ? "goal tasks" : "filtered") : null,
					filtered ? h("button", { className: "tr-link", onClick: () => boardSet({ pris: [], role: "", taskIds: null }) }, "Clear filter") : null,
					h("div", { style: { marginLeft: "auto", position: "relative" } },
						h("button", { className: "tr-btn tr-ghost", onClick: () => setViewOpen(!viewOpen) }, "View ▾"),
						viewOpen ? h(ViewMenu, { bs, roles: Object.keys(state.roles || {}), onClose: () => setViewOpen(false) }) : null)),
				err ? h("div", { className: "tr-err", style: { marginBottom: 8 } }, err) : null,
				firstRun || h("div", {
					className: "tr-split",
					style: { gridTemplateColumns: selected ? "minmax(0,1fr) 340px" : "minmax(0,1fr)", gap: selected ? 14 : 0 },
				},
					bs.solar ? h(SolarView, { state, onPick: setSel })
						: bs.group === "status"
							? h("div", { className: "tr-cols", style: { gridTemplateColumns: "repeat(5,minmax(0,1fr))" } }, columnsOut)
							: h("div", { className: "tr-cols", style: { gridTemplateColumns: "repeat(auto-fill,minmax(170px,1fr))" } }, groupedOut),
					selected ? h(TaskPane, { key: selected.id, task: selected, state, onClose: () => setSel(""),
						onPriority: setPriority, onBeside: openTabFn }) : null),
					(cols.cancelled || []).length ? h("div", { style: { marginTop: 14 } },
						h("button", { className: "tr-more", onClick: () => setShowCancelled(!showCancelled) },
							"Cancelled (" + cols.cancelled.length + ") " + (showCancelled ? "▾" : "▸")),
						showCancelled ? h("div", { className: "tr-cols", style: { gridTemplateColumns: "repeat(auto-fill,minmax(200px,1fr))", marginTop: 8 } },
							cols.cancelled.sort(byPriority).map((t) => h("div", { key: t.id },
								h(Card, { task: t, state, selected: sel === t.id, onOpen: () => setSel(t.id), onPriority: setPriority }),
								h("button", { className: "tr-link", style: { marginTop: -4, marginBottom: 8 },
									onClick: () => run(setErr, call("PATCH", "/api/tasks/" + t.id, { status: "ready" })) }, "Reopen")))) : null) : null,
					adding || bs.newTask ? h(NewTaskModal, { key: bs.newTask ? "pre" : "new", state, initial: bs.newTask,
						onClose: () => { setAdding(false); boardSet({ newTask: null }); } }) : null);
		}

		// ---------------------------------------------------------------- D: Team

		const NODE_W = 150;
		const NODE_H = 54;
		const GAP_X = 170;
		const GAP_Y = 120;
		const PAD = 40;

		// Simple layered layout: depth follows reportsTo; parents centred over their reports.
		function layoutTeam(list) {
			const ids = new Set(list.map((s) => s.id));
			const kids = {};
			const roots = [];
			list.forEach((s) => {
				if (s.reportsTo && ids.has(s.reportsTo) && s.reportsTo !== s.id) {
					(kids[s.reportsTo] = kids[s.reportsTo] || []).push(s.id);
				} else {
					roots.push(s.id);
				}
			});
			const pos = {};
			const seen = new Set();
			let nextCol = 0;
			const place = (id, depth) => {
				seen.add(id);
				const cols = [];
				(kids[id] || []).forEach((k) => {
					if (!seen.has(k)) { place(k, depth + 1); cols.push(pos[k].col); }
				});
				pos[id] = { col: cols.length ? (cols[0] + cols[cols.length - 1]) / 2 : nextCol++, depth };
			};
			roots.forEach((r) => { if (!seen.has(r)) place(r, 0); });
			list.forEach((s) => { if (!seen.has(s.id)) place(s.id, 0); }); // reporting cycles
			const xy = {};
			let width = 600;
			let height = 480;
			Object.keys(pos).forEach((id) => {
				const x = PAD + pos[id].col * GAP_X;
				const y = PAD + pos[id].depth * GAP_Y;
				xy[id] = { x, y, cx: x + NODE_W / 2, cy: y + NODE_H / 2 };
				width = Math.max(width, x + NODE_W + PAD);
				height = Math.max(height, y + NODE_H + PAD);
			});
			return { xy, width, height };
		}

		// A straight arrow from p to q with its head drawn as a filled triangle (no SVG markers: a marker
		// is looked up by id across the document, and DeepSeek Harness keeps hidden copies of pages around).
		function arrowPath(p, q, size = 10) {
			const len = Math.hypot(q.x - p.x, q.y - p.y) || 1;
			const ux = (q.x - p.x) / len, uy = (q.y - p.y) / len;
			const bx = q.x - ux * size, by = q.y - uy * size;
			const w = size * 0.55;
			return {
				line: "M" + p.x + " " + p.y + " L" + bx + " " + by,
				head: "M" + q.x + " " + q.y + " L" + (bx - uy * w) + " " + (by + ux * w) + " L" + (bx + uy * w) + " " + (by - ux * w) + " Z",
			};
		}

		// Point on box c's edge facing box o (so arrows stop at the node border, not its centre).
		function clip(c, o) {
			const dx = o.cx - c.cx;
			const dy = o.cy - c.cy;
			const f = Math.min(
				dx ? (NODE_W / 2 + 4) / Math.abs(dx) : Infinity,
				dy ? (NODE_H / 2 + 4) / Math.abs(dy) : Infinity);
			return { x: c.cx + dx * f, y: c.cy + dy * f };
		}

		// Saves the whole flow list; the host turns the change into an order for the Advisor.
		function saveFlows(next) {
			return call("PUT", "/api/flows", { flows: next }).then(() => toast("The Advisor has been told", true));
		}
		const sameFlow = (a, b) => a.from === b.from && a.to === b.to && a.kind === b.kind;

		// The Team whiteboard (SPEC §8.1): cards sit wherever you put them (saved in the office), arrows follow
		// them, the background pans, the wheel zooms. Dropping a card onto someone puts it under them; the ➜
		// handle draws a hand-off (Shift: loop) by dragging a live arrow onto another card.
		const loadView = () => { try { const v = JSON.parse(lsGet("terrarium.board") || "null"); return v && Number.isFinite(v.k) ? v : { x: 0, y: 0, k: 1 }; } catch (e) { return { x: 0, y: 0, k: 1 }; } };
		function Whiteboard({ state, list, selId, onSelect, nodeMenu, edgeMenu, onArrow, onReport, setErr }) {
			const auto = layoutTeam(list).xy;
			const saved = (state.office && state.office.layout) || {};
			const local = (() => { try { return JSON.parse(lsGet("terrarium.layout") || "{}") || {}; } catch (e) { return {}; } })();
			const [moved, setMoved] = useState({}); // positions saved here but not yet back in the snapshot
			const [live, setLive] = useState(null); // { id, x, y } while a card is dragged
			const [wire, setWire] = useState(null); // { from, x, y } while an arrow is drawn
			const [view, setView] = useState(loadView);
			const box = useRef(null);
			const xy = {};
			list.forEach((s) => {
				const p = (live && live.id === s.id ? live : null) || moved[s.id] || saved[s.id] || local[s.id] || auto[s.id] || { x: PAD, y: PAD };
				xy[s.id] = { x: p.x, y: p.y, cx: p.x + NODE_W / 2, cy: p.y + NODE_H / 2 };
			});
			const keepView = (v) => { setView(v); lsSet("terrarium.board", JSON.stringify(v)); };
			const rect = () => (box.current && box.current.getBoundingClientRect ? box.current.getBoundingClientRect() : { left: 0, top: 0, width: 800, height: 560 });
			const toWorld = (e) => { const r = rect(); return { x: (e.clientX - r.left - view.x) / view.k, y: (e.clientY - r.top - view.y) / view.k }; };
			const hit = (pt, except) => list.find((s) => s.id !== except && pt.x >= xy[s.id].x && pt.x <= xy[s.id].x + NODE_W && pt.y >= xy[s.id].y && pt.y <= xy[s.id].y + NODE_H);
			// pointer drags follow the window, so a fast move off the card or off the board is not lost
			const follow = (onMove, onUp) => {
				const mv = (e) => onMove(e);
				const up = (e) => { window.removeEventListener("pointermove", mv); window.removeEventListener("pointerup", up); onUp(e); };
				window.addEventListener("pointermove", mv);
				window.addEventListener("pointerup", up);
			};
			const snap = (v) => Math.round(v / 10) * 10;
			const save = (pos) => {
				setMoved((m) => Object.assign({}, m, pos));
				lsSet("terrarium.layout", JSON.stringify(Object.assign({}, local, pos)));
				call("PATCH", "/api/office", { layout: pos }).catch((er) => setErr(errText(er)));
			};
			const grabCard = (e, s) => {
				if (e.button !== 0) return;
				e.stopPropagation();
				e.preventDefault();
				const start = toWorld(e);
				const o = { x: xy[s.id].x, y: xy[s.id].y };
				let far = false;
				let last = o;
				follow((ev) => {
					const p = toWorld(ev);
					if (Math.abs(p.x - start.x) + Math.abs(p.y - start.y) > 4) far = true;
					last = { x: snap(o.x + p.x - start.x), y: snap(o.y + p.y - start.y) };
					if (far) setLive({ id: s.id, x: last.x, y: last.y });
				}, (ev) => {
					setLive(null);
					if (!far) { onSelect(s.id); return; }
					const target = hit(toWorld(ev), s.id);
					// dropped onto someone: they become the boss, and the card settles just below them
					if (target) { onReport(s.id, target.id); save({ [s.id]: { x: xy[target.id].x, y: xy[target.id].y + GAP_Y } }); return; }
					save({ [s.id]: last });
				});
			};
			const grabWire = (e, s) => {
				if (e.button !== 0) return;
				e.stopPropagation();
				e.preventDefault();
				setWire(Object.assign({ from: s.id }, toWorld(e)));
				follow((ev) => setWire(Object.assign({ from: s.id }, toWorld(ev))), (ev) => {
					setWire(null);
					const target = hit(toWorld(ev), s.id);
					if (target) onArrow(s.id, target.id, ev.shiftKey);
				});
			};
			const pan = (e) => {
				if (e.button !== 0) return;
				const s0 = { x: e.clientX, y: e.clientY };
				const v0 = view;
				let v = v0;
				follow((ev) => { v = { k: v0.k, x: v0.x + ev.clientX - s0.x, y: v0.y + ev.clientY - s0.y }; setView(v); }, () => keepView(v));
			};
			const zoomAt = (k, cx, cy) => {
				const nk = Math.min(2, Math.max(0.3, k));
				const wx = (cx - view.x) / view.k;
				const wy = (cy - view.y) / view.k;
				keepView({ k: nk, x: cx - wx * nk, y: cy - wy * nk });
			};
			// wheel zoom needs a non-passive listener to keep the page from scrolling
			useEffect(() => {
				const el = box.current;
				if (!el || !el.addEventListener) return undefined;
				const onWheel = (e) => { e.preventDefault(); const r = rect(); zoomAt(view.k * (e.deltaY < 0 ? 1.1 : 1 / 1.1), e.clientX - r.left, e.clientY - r.top); };
				el.addEventListener("wheel", onWheel, { passive: false });
				return () => el.removeEventListener("wheel", onWheel);
			});
			const fit = () => {
				const ids = Object.keys(xy);
				if (!ids.length) return;
				const r = rect();
				const minX = Math.min(...ids.map((i) => xy[i].x)) - PAD, minY = Math.min(...ids.map((i) => xy[i].y)) - PAD;
				const maxX = Math.max(...ids.map((i) => xy[i].x + NODE_W)) + PAD, maxY = Math.max(...ids.map((i) => xy[i].y + NODE_H)) + PAD;
				const k = Math.min(2, Math.max(0.3, Math.min(r.width / (maxX - minX), r.height / (maxY - minY))));
				keepView({ k, x: -minX * k + (r.width - (maxX - minX) * k) / 2, y: -minY * k + (r.height - (maxY - minY) * k) / 2 });
			};
			const tidy = () => {
				if (!window.confirm("Put every card back in the automatic layout?")) return;
				setMoved({});
				lsSet("terrarium.layout", "{}");
				call("PATCH", "/api/office", { layout: Object.fromEntries(Object.keys(saved).map((id) => [id, null])) }).catch((er) => setErr(errText(er)));
			};
			const ids = Object.keys(xy);
			// the arrow layer covers every card wherever it is, including above or left of the start corner
			const X0 = Math.min(0, ...ids.map((i) => xy[i].x - 400));
			const Y0 = Math.min(0, ...ids.map((i) => xy[i].y - 400));
			const W = Math.max(1200, ...ids.map((i) => xy[i].x + NODE_W + 400)) - X0;
			const H = Math.max(800, ...ids.map((i) => xy[i].y + NODE_H + 400)) - Y0;
			const svg = h("svg", { width: W, height: H, viewBox: X0 + " " + Y0 + " " + W + " " + H, style: { left: X0, top: Y0, overflow: "visible" } },
				teamEdges(state, list, xy).map((e) => h("g", { key: e.key },
					h("path", {
						d: e.line, fill: "none",
						stroke: e.kind === "r" ? "#5a5a62" : e.kind === "h" ? "#7d8fe0" : "#e2b93b",
						strokeWidth: e.kind === "r" ? 1.6 : 2,
						strokeDasharray: e.kind === "l" ? "6 5" : undefined,
					}),
					h("path", { d: e.head, fill: e.kind === "r" ? "#7a7a82" : e.kind === "h" ? "#7d8fe0" : "#e2b93b" }),
					e.flow ? h("path", { d: e.d, fill: "none", stroke: "transparent", strokeWidth: 14, style: { pointerEvents: "stroke", cursor: "context-menu" },
						onPointerDown: (ev) => ev.stopPropagation(),
						onContextMenu: (ev) => openMenu(ev, edgeMenu(e.flow)) }) : null,
					e.label ? h("text", { x: e.lx, y: e.ly, fill: "#e2b93b", fontSize: 12 }, e.label) : null)),
				wire && xy[wire.from] ? (() => {
					const a = arrowPath({ x: xy[wire.from].cx, y: xy[wire.from].cy }, wire);
					return h("g", null,
						h("path", { d: a.line, stroke: "#7d8fe0", strokeWidth: 2, strokeDasharray: "4 4", fill: "none" }),
						h("path", { d: a.head, fill: "#7d8fe0" }));
				})() : null);
			const nodes = list.map((s) => {
				const p = xy[s.id];
				const cls = "tr-node" + (s.role === "Advisor" ? " adv" : s.role === "Lead" ? " lead" : "")
					+ (s.status === "off" ? " off" : "") + (selId === s.id ? " sel" : "") + (live && live.id === s.id ? " drag" : "")
					+ (wire && wire.from !== s.id && hit(wire, wire.from) === s ? " target" : "");
				return h("div", {
					key: s.id, className: cls, style: { left: p.x, top: p.y },
					onPointerDown: (e) => grabCard(e, s),
					onContextMenu: (e) => openMenu(e, nodeMenu(s)),
				},
					h(Av, { name: s.name, role: s.role }),
					h("div", { style: { minWidth: 0 } },
						h("div", { className: "nm" }, s.name),
						h("div", { className: "rl" }, s.role)),
					h("span", { className: "tr-handle", title: "Drag onto someone to draw a hand-off (hold Shift for a loop)",
						onPointerDown: (e) => grabWire(e, s) }, "➜"));
			});
			return h("div", { className: "tr-canvas tr-wb", ref: box, onPointerDown: pan },
				h("div", { className: "tr-stage", style: { width: W, height: H, transform: "translate(" + view.x + "px," + view.y + "px) scale(" + view.k + ")" } }, svg, nodes),
				h("div", { className: "tr-wb-tools", onPointerDown: (e) => e.stopPropagation() },
					h("button", { className: "tr-btn tr-ghost", title: "Zoom out", "aria-label": "Zoom out", onClick: () => { const r = rect(); zoomAt(view.k / 1.2, r.width / 2, r.height / 2); } }, "−"),
					h("span", { className: "tr-muted", style: { fontSize: 11, minWidth: 34, textAlign: "center" } }, Math.round(view.k * 100) + "%"),
					h("button", { className: "tr-btn tr-ghost", title: "Zoom in", "aria-label": "Zoom in", onClick: () => { const r = rect(); zoomAt(view.k * 1.2, r.width / 2, r.height / 2); } }, "+"),
					h("button", { className: "tr-btn tr-ghost", title: "Fit everyone on screen", onClick: fit }, "Fit"),
					h("button", { className: "tr-btn tr-ghost", title: "Back to the automatic layout", onClick: tidy }, "Tidy up")));
		}

		function teamEdges(state, list, xy) {
			const raw = [];
			const link = (a, b, kind, bend, label, flow) => raw.push({ a, b, kind, label, flow });
			const finish = () => {
				const pair = (e) => [e.a.id, e.b.id].sort().join("|");
				const lanes = {};
				raw.forEach((e) => { (lanes[pair(e)] = lanes[pair(e)] || []).push(e); });
				return raw.map((e) => {
					const group = lanes[pair(e)];
					const A0 = xy[e.a.id], B0 = xy[e.b.id];
					// lanes are spaced across the line, measured in one fixed direction so A→B and B→A sit apart
					const [L, R] = e.a.id < e.b.id ? [A0, B0] : [B0, A0];
					const len = Math.hypot(R.cx - L.cx, R.cy - L.cy) || 1;
					const off = (group.indexOf(e) - (group.length - 1) / 2) * 12;
					const nx = -(R.cy - L.cy) / len * off, ny = (R.cx - L.cx) / len * off;
					const sh = (c) => ({ cx: c.cx + nx, cy: c.cy + ny });
					const p = clip(sh(A0), sh(B0));
					const q = clip(sh(B0), sh(A0));
					return {
						key: e.kind + e.a.id + ">" + e.b.id, kind: e.kind, label: e.label, flow: e.flow,
						lx: (p.x + q.x) / 2 + 6, ly: (p.y + q.y) / 2 - 6,
						d: "M" + p.x + " " + p.y + " L" + q.x + " " + q.y,
						...(() => { const a = arrowPath(p, q, e.kind === "r" ? 8 : 10); return { line: a.line, head: a.head }; })(),
					};
				});
			};
			list.forEach((s) => {
				const parent = s.reportsTo ? state.staff[s.reportsTo] : null;
				if (parent && xy[parent.id] && xy[s.id]) link(parent, s, "r", 0, "");
			});
			(state.flows || []).forEach((f) => {
				const froms = list.filter((s) => s.role === f.from);
				const tos = list.filter((s) => s.role === f.to);
				const loop = f.kind === "loop";
				froms.forEach((a) => tos.forEach((b) => {
					if (a.id !== b.id) link(a, b, loop ? "l" : "h", 0, loop ? "max " + (f.max || 1) : "", f);
				}));
			});
			return finish();
		}

		const PERM = { "read-only": "Read only", "workspace-write": "Can edit files" };
		const permLabel = (p) => (p ? PERM[p] || p : "-");
		// Claude Code / Codex staff: the engine comes from the model value, the permission is what the CLI really gets
		const cliOf = (s) => ({ "claude-code": "Claude Code", codex: "Codex" })[String(s.model || "").split("/")[0]];
		const cliPerm = (s, state) => (s.role === "Advisor" || s.role === "Lead"
			? (cliOf(s) === "Codex" ? "Office tools, read-only sandbox" : "Office tools and reading files; no shell, no edits")
			: (state.office || {}).fullAccess !== false ? "Full access (no sandbox, no prompts)"
			: ((state.roles || {})[s.role] || {}).permission === "workspace-write" ? "Edits inside the task folder" : "Read-only");

		// Node drag: dropping A on B makes A report to B. Refuses loops (B already under A).
		function Inspector({ s, state, setErr, onGone, onEditRole }) {
			const [editing, setEditing] = useState(false);
			const [role, setRole] = useState(s.role);
			const [model, setModel] = useState(s.model || "");
			const [fallback, setFallback] = useState(s.fallbackModel || "");
				const [cap, setCap] = useState(String(s.capacity || 1));
			const boss = s.reportsTo && state.staff[s.reportsTo] ? state.staff[s.reportsTo].name : "Nobody";
			const roles = Object.keys(state.roles || {});
			const save = () => run(setErr, call("PATCH", "/api/staff/" + s.id, { role, model, fallbackModel: fallback, capacity: Number(cap) || 1 }),
				() => { setEditing(false); toast("Saved " + s.name, true); });
			const pause = () => run(setErr, call("PATCH", "/api/staff/" + s.id, { paused: !s.paused }));
			const letGo = () => {
				if (!window.confirm("Let go of " + s.name + "? Their in-progress work goes back to ready.")) return;
				run(setErr, call("DELETE", "/api/staff/" + s.id), onGone);
			};
			return h("div", { className: "tr-insp" },
				h("div", { className: "tr-row", style: { marginBottom: 12 } },
					h(Av, { name: s.name, role: s.role }),
					h("b", { style: { fontSize: 15 } }, s.name),
					h(Dot, { status: s.paused ? "off" : s.status }),
					h("span", { className: "tr-muted", style: { fontSize: 12, color: s.status === "waiting" && !s.paused ? "var(--warn)" : undefined } },
						s.paused ? "paused" : s.status === "off" ? "off (not started)" : s.status),
					h("button", { className: "tr-link", style: { marginLeft: "auto" },
						onClick: () => setEditing(!editing) }, editing ? "Close" : "Edit")),
				editing ? h("div", { style: { marginBottom: 14, display: "flex", flexDirection: "column", gap: 8 }, onKeyDown: formKeys(save, () => setEditing(false)) },
					field("Role", null, h("select", { className: "tr-select", value: role,
						onChange: (e) => setRole(e.target.value) }, roles.map((r) => h("option", { key: r, value: r }, r)))),
					field("Model", null, h(ModelSelect, { value: model, onChange: setModel })),
					field("Fallback model (used if the model fails)", null, h(ModelSelect, { value: fallback, onChange: setFallback })),
						field("Capacity (tasks at once)", null, h("select", { className: "tr-select", value: cap, onChange: (e) => setCap(e.target.value) },
							[1, 2, 3, 4, 5].map((n) => h("option", { key: n, value: String(n) }, String(n))))),
					h("div", { className: "tr-row", style: { marginTop: 10 } },
						h("button", { className: "tr-btn tr-pri", onClick: save }, "Save"),
						h("button", { className: "tr-btn", onClick: () => setEditing(false) }, "Cancel"))) : null,
				h("div", { className: "tr-kv" },
					h("div", null, "Role"), h("div", null, s.role),
					h("div", null, "Reports to"), h("div", null, boss),
					h("div", null, "Model"), h("div", null, s.model || "harness default"),
					h("div", null, "Engine"), h("div", null, cliOf(s) || (s.engine === "outside" ? "Outside session" : "Native")),
						h("div", null, "Capacity"), h("div", null, String(s.capacity || 1)),
						h("div", null, "Permissions"), h("div", null, cliOf(s) ? cliPerm(s, state) : permLabel(((state.roles || {})[s.role] || {}).permission))),
					h("div", { className: "tr-notes", style: { marginTop: 10 } },
						((state.roles || {})[s.role] && state.roles[s.role].description) || "No role description yet.", " ",
						h("button", { className: "tr-link", onClick: () => onEditRole(s.role) }, "Edit role")),
				s.runError ? h("div", { className: "tr-err" }, "Could not run: " + s.runError + " ",
	h("button", { className: "tr-link", onClick: () => run(setErr, call("PATCH", "/api/staff/" + s.id, { paused: !!s.paused })) }, "Retry")) : null,
				!s.model && s.role !== "Advisor" ? h("div", { className: "tr-muted", style: { fontSize: 12, marginTop: 8 } },
					"Pick a model to have Terrarium start this person on their own and wake them when work is ready.") : null,
				h("div", { className: "tr-row", style: { marginTop: 16 } },
					h("button", { className: "tr-btn tr-pri", onClick: () => openStaffChat(s.id, setErr) }, "Open chat"),
					h("button", { className: "tr-btn", onClick: pause }, s.paused ? "Resume" : "Pause"),
					h("button", { className: "tr-btn tr-no", onClick: letGo }, "Let go")));
		}

		// Everything dsh can run (its own providers plus Terrarium's "tr-" entries), fetched once per page view.
		let catalogCache = null;
		function useCatalog() {
			const [cat, setCat] = useState(catalogCache);
			useEffect(() => {
				call("GET", "/api/catalog").then((c) => { catalogCache = c; setCat(c); }).catch(() => setCat({ groups: [], failed: true }));
			}, []);
			return cat;
		}

		// value is "provider/model"; "" means the harness default model.
		function ModelSelect({ value, onChange, style }) {
			const cat = useCatalog();
			const groups = (cat && cat.groups) || [];
			const known = groups.some((g) => g.models.some((m) => g.id + "/" + m.id === value));
			return h("select", { className: "tr-select", value: value || "", style, onChange: (e) => onChange(e.target.value) },
				h("option", { value: "" }, cat ? "Harness default" : "Loading models…"),
				value && !known ? h("option", { value }, value + " (not available)") : null,
				groups.map((g) => h("optgroup", { key: g.id + "|" + (g.name || ""), label: g.name || g.id },
					g.models.map((m) => h("option", { key: m.id, value: g.id + "/" + m.id }, m.name || m.id)))));
		}

		// Starts (or reuses) the staff member's own dsh session and opens it in the main view.
		let openSessionFn = null;
		function openStaffChat(staffId, setErr) {
			run(setErr, call("POST", "/api/staff/" + encodeURIComponent(staffId) + "/open"), (j) => {
				// Claude Code / Codex staff have no session of their own: chat with them on the Terrarium page
				if (!j.sessionId) { chatState.id = staffId; chatSubs.forEach((fn) => fn()); goToPanel("terrarium"); return; }
				if (openSessionFn) openSessionFn(j.sessionId);
				else setErr("Started. Open it from the sidebar's session list (named Terrarium · …).");
			});
		}

		const chatState = { id: "" };
		const chatSubs = new Set();
		// The user's chat with a Claude Code / Codex staff member: their message thread, oldest first.
		function CliChat() {
			const snap = useSnapshot();
			const [, bump] = useState(0);
			const [text, setText] = useState("");
			const [err, setErr] = useState("");
			const endRef = useRef(null);
			useEffect(() => { const fn = () => bump((n) => n + 1); chatSubs.add(fn); return () => chatSubs.delete(fn); }, []);
			const state = snap.data && snap.data.state;
			const me = state && chatState.id ? state.staff[chatState.id] : null;
			const thread = me ? Object.values(state.messages || {})
				.filter((m) => (m.from === "user" && (m.to === me.id || m.to === me.role)) || (m.from === me.id && m.to === "user"))
				.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0)) : [];
			useEffect(() => { if (endRef.current) endRef.current.scrollIntoView({ block: "end" }); }, [thread.length]);
			if (!me) return null;
			const close = () => { chatState.id = ""; chatSubs.forEach((fn) => fn()); };
			const send = () => {
				if (text.trim()) run(setErr, call("POST", "/api/messages", { to: me.id, text: text.trim() }), () => setText(""));
			};
			const waiting = thread.length && thread[thread.length - 1].from === "user";
			return h("div", { role: "dialog", "aria-label": "Chat with " + me.name, onKeyDown: (e) => { if (e.key === "Escape") close(); },
				style: { position: "fixed", right: 16, bottom: 16, width: "min(460px, calc(100% - 32px))", height: "min(560px, calc(100% - 32px))", zIndex: 50,
					display: "flex", flexDirection: "column", background: "var(--panel)", border: "1px solid var(--line2)", borderRadius: 12, boxShadow: "0 16px 40px rgba(0,0,0,.45)" } },
				h("div", { className: "tr-row", style: { padding: "10px 14px", borderBottom: "1px solid var(--line)", flexWrap: "nowrap" } },
					h(Av, { name: me.name, role: me.role }), h("b", null, me.name),
					h("span", { className: "tr-muted", style: { fontSize: 12 } }, me.role + " · " + cliOf(me)),
					h("button", { className: "tr-link", style: { marginLeft: "auto" }, "aria-label": "Close chat", onClick: close }, "✕")),
				h("div", { style: { flex: 1, overflowY: "auto", padding: "10px 14px" } },
					thread.length ? thread.map((m) => h("div", { key: m.id, style: { margin: "0 0 10px", textAlign: m.from === "user" ? "right" : "left" } },
						h("div", { style: { display: "inline-block", maxWidth: "85%", textAlign: "left", whiteSpace: "pre-wrap", padding: "8px 11px", borderRadius: 10,
							background: m.from === "user" ? "rgba(125,211,252,.12)" : "rgba(255,255,255,.05)" } }, m.text),
						h("div", { className: "tr-dim", style: { fontSize: 11, marginTop: 2 } }, new Date(m.createdAt).toLocaleTimeString())))
						: h("div", { className: "tr-muted" }, "Say what you want. " + me.name + " answers here."),
					waiting ? h("div", { className: "tr-muted", style: { fontSize: 12 } }, me.name + (me.status === "working" ? " is working…" : " will answer on their next turn…")) : null,
					h("div", { ref: endRef })),
				err ? h("div", { className: "tr-err", style: { margin: "0 14px" } }, err) : null,
				h("div", { className: "tr-row", style: { padding: 10, borderTop: "1px solid var(--line)", flexWrap: "nowrap" } },
					h("textarea", { className: "tr-input", rows: 2, value: text, autoFocus: true, placeholder: "Message " + me.name + "… (Enter to send)",
						onChange: (e) => setText(e.target.value),
						onKeyDown: (e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); send(); } } }),
					h("button", { className: "tr-btn tr-pri", disabled: !text.trim(), onClick: send }, "Send")));
		}

		function HireForm({ roles, setErr, onDone }) {
			const [name, setName] = useState("");
			const [role, setRole] = useState(roles.includes("Coder") ? "Coder" : roles[0] || "");
			const [model, setModel] = useState("");
			const hire = () => {
				if (!name.trim()) { setErr("Name the new hire."); return; }
				run(setErr, call("POST", "/api/staff", { name: name.trim(), role, engine: "native", model }), () => { toast("Hired " + name.trim(), true); onDone(); });
			};
			return h("div", { className: "tr-pop", onKeyDown: formKeys(hire, onDone) },
				h("b", null, "Hire someone"),
				h("div", { className: "tr-row", style: { marginTop: 10, alignItems: "flex-end", flexWrap: "nowrap" } },
					field("Name", { flex: 1 }, h("input", { className: "tr-input", value: name, autoFocus: true, placeholder: role ? role + " 1" : "",
						onChange: (e) => setName(e.target.value) })),
					field("Role", { flex: 1 }, h("select", { className: "tr-select", value: role,
						onChange: (e) => setRole(e.target.value) }, roles.map((r) => h("option", { key: r, value: r }, r)))),
					field("Model", { flex: 2 }, h(ModelSelect, { value: model, onChange: setModel }))),
				h("div", { className: "tr-row", style: { marginTop: 10, justifyContent: "flex-end" } },
					h("button", { className: "tr-btn", onClick: onDone }, "Cancel"),
					h("button", { className: "tr-btn tr-pri", disabled: !name.trim(), onClick: hire }, "Hire")));
		}

		function LoopForm({ roles, flows, setErr, onDone }) {
			const [from, setFrom] = useState(roles[0] || "");
			const [to, setTo] = useState(roles[1] || roles[0] || "");
			const [max, setMax] = useState("3");
			const add = () => {
				if (from === to) { setErr("Pick two different roles."); return; }
				run(setErr, saveFlows(flows.concat([{ from, to, kind: "loop", max: Number(max) || 3 }])), onDone);
			};
			return h("div", { className: "tr-pop", onKeyDown: formKeys(add, onDone) },
				h("b", null, "Loop"),
				h("div", { className: "tr-muted", style: { fontSize: 12, marginTop: 4 } }, "Work goes back from one role to another until it passes, at most this many times."),
				h("div", { className: "tr-row", style: { marginTop: 10, alignItems: "flex-end", flexWrap: "nowrap" } },
					field("From", { flex: 1 }, h("select", { className: "tr-select", value: from,
						onChange: (e) => setFrom(e.target.value) }, roles.map((r) => h("option", { key: r, value: r }, r)))),
					field("Back to", { flex: 1 }, h("select", { className: "tr-select", value: to,
						onChange: (e) => setTo(e.target.value) }, roles.map((r) => h("option", { key: r, value: r }, r)))),
					field("Max passes", { flex: 1 }, h("input", { className: "tr-input", type: "number", min: 1, max: 10, value: max,
						onChange: (e) => setMax(e.target.value) }))),
				h("div", { className: "tr-row", style: { marginTop: 10, justifyContent: "flex-end" } },
					h("button", { className: "tr-btn", onClick: onDone }, "Cancel"),
					h("button", { className: "tr-btn tr-pri", onClick: add }, "Add loop")));
		}

		function HandoffForm({ roles, flows, setErr, onDone }) {
			const [from, setFrom] = useState(roles[0] || "");
			const [to, setTo] = useState(roles[1] || roles[0] || "");
			const add = () => {
				if (from === to) { setErr("Pick two different roles."); return; }
				run(setErr, saveFlows(flows.concat([{ from, to, kind: "handoff", max: 3 }])), onDone);
			};
			const pick = (v, set) => h("select", { className: "tr-select", value: v, onChange: (e) => set(e.target.value) },
				roles.map((r) => h("option", { key: r, value: r }, r)));
			return h("div", { className: "tr-pop", onKeyDown: formKeys(add, onDone) },
				h("b", null, "Hand-off"),
				h("div", { className: "tr-muted", style: { fontSize: 12, marginTop: 4 } }, "When one role finishes, the work passes to the next."),
				h("div", { className: "tr-row", style: { marginTop: 10, alignItems: "flex-end", flexWrap: "nowrap" } },
					field("From role", { flex: 1 }, pick(from, setFrom)),
					field("To role", { flex: 1 }, pick(to, setTo))),
				h("div", { className: "tr-row", style: { marginTop: 10, justifyContent: "flex-end" } },
					h("button", { className: "tr-btn", onClick: onDone }, "Cancel"),
					h("button", { className: "tr-btn tr-pri", onClick: add }, "Add hand-off")));
		}

		// Flows under the diagram: one line each, ✕ removes it (writes the whole list back).
		function FlowList({ flows, setErr }) {
			if (!flows.length) return null;
			const save = (next) => run(setErr, saveFlows(next));
			return h("div", { className: "tr-sect", style: { marginTop: 14 } }, h("h5", null, "Flows"),
				flows.map((f, i) => h("div", { key: i, className: "tr-row", style: { marginBottom: 4 } },
					h("span", null, f.from + (f.kind === "loop" ? " ⟲ " : " → ") + f.to),
					h("span", { className: "tr-dim" }, f.kind === "loop" ? "loop, max " + (f.max || 1) : "hand-off"),
					h("button", { className: "tr-link", title: "Remove", onClick: () => save(flows.filter((_, j) => j !== i)) }, "✕"))));
		}

		function OrderForm({ state, setErr, onDone }) {
			const [to, setTo] = useState("all");
			const [text, setText] = useState("");
			const send = () => {
				if (!text.trim()) { setErr("Write the order."); return; }
				run(setErr, call("POST", "/api/orders", { to, text: text.trim() }), () => { toast("Order sent", true); onDone(); });
			};
			return h("div", { className: "tr-pop", onKeyDown: formKeys(send, onDone) },
				h("b", null, "Order"),
				h("div", { className: "tr-muted", style: { fontSize: 12, marginTop: 4 } }, "A standing instruction staff follow until you mark it done."),
				h("div", { className: "tr-row", style: { marginTop: 10, alignItems: "flex-end", flexWrap: "nowrap" } },
					field("To", { flex: 1 }, h("select", { className: "tr-select", value: to, onChange: (e) => setTo(e.target.value) },
						h("option", { value: "all" }, "Everyone"),
						h("optgroup", { label: "Role" }, Object.keys(state.roles || {}).map((r) => h("option", { key: "r" + r, value: r }, r))),
						h("optgroup", { label: "Person" }, Object.values(state.staff || {}).map((x) => h("option", { key: x.id, value: x.id }, x.name))))),
					field("Order", { flex: 3 }, h("input", { className: "tr-input", value: text, autoFocus: true, placeholder: "e.g. Nobody touches maps/** until T-20 lands",
						onChange: (e) => setText(e.target.value) }))),
				h("div", { className: "tr-row", style: { marginTop: 10, justifyContent: "flex-end" } },
					h("button", { className: "tr-btn", onClick: onDone }, "Cancel"),
					h("button", { className: "tr-btn tr-pri", disabled: !text.trim(), onClick: send }, "Give order")));
		}

		function OrdersList({ state, setErr }) {
			const list = openOrders(state);
			if (!list.length) return null;
			return h("div", { className: "tr-sect", style: { marginTop: 14 } }, h("h5", null, "Orders · " + list.length + " open"),
				list.map((o) => h("div", { key: o.id, className: "tr-row", style: { marginBottom: 4 } },
					h("span", { className: "tr-dim" }, o.id),
					h("span", { className: "tr-muted" }, "→ " + orderTarget(o, state)),
					h("span", { style: { flex: 1, minWidth: 120 } }, o.text),
					h("button", { className: "tr-link", title: "Mark this order done", onClick: () => run(setErr, call("POST", "/api/orders/" + encodeURIComponent(o.id) + "/done")) }, "Done"))));
		}

		// Office-wide settings in one place (PATCH /api/office). remoteBind only applies after a restart.
		function OfficeForm({ state, setErr, onDone }) {
			const o = state.office || {};
			const [f, setF] = useState({
				name: o.name || "",
				gate: o.gate || "on", projectDir: o.projectDir || "", worktreeRoot: o.worktreeRoot || "", checkCommand: o.checkCommand || "",
				providerLimit: o.providerLimit === undefined || o.providerLimit === null ? "" : String(o.providerLimit), remoteBind: o.remoteBind || "",
				fullAccess: o.fullAccess !== false, inboxTo: o.inboxTo === "advisor" ? "advisor" : "user",
			});
			const txt = (label, k, ph, style) => field(label, style, h("input", { className: "tr-input", value: f[k], placeholder: ph || "",
				onChange: (e) => setF({ ...f, [k]: e.target.value }) }));
			const save = () => {
				const body = { name: f.name.trim(), gate: f.gate, projectDir: f.projectDir.trim(), worktreeRoot: f.worktreeRoot.trim(),
					checkCommand: f.checkCommand.trim(), remoteBind: f.remoteBind.trim(), fullAccess: f.fullAccess, inboxTo: f.inboxTo };
				if (f.providerLimit.trim() !== "") {
					const n = Number(f.providerLimit);
					if (!(n >= 0)) { setErr("Enter a number for the provider limit."); return; }
					body.providerLimit = n;
				}
				run(setErr, call("PATCH", "/api/office", body), () => { toast("Office settings saved", true); onDone(); });
			};
			return h("div", { className: "tr-pop", style: { width: "min(560px,100%)" }, onKeyDown: formKeys(save, onDone) },
				h("b", null, "Office settings"),
				h("div", { className: "tr-row", style: { marginTop: 10, alignItems: "flex-end" } },
					txt("Name", "name", "", { flex: 2 }),
					field("Sign-off gate", { flex: 2 }, h("select", { className: "tr-select", value: f.gate, onChange: (e) => setF({ ...f, gate: e.target.value }) },
						h("option", { value: "on" }, "On: staff's new tasks wait for your OK"), h("option", { value: "off" }, "Off")))),
				h("div", { className: "tr-row", style: { marginTop: 10, alignItems: "flex-end" } },
					txt("Project folder", "projectDir", "harness default", { flex: 1 }),
					txt("Worktree root", "worktreeRoot", "next to the project", { flex: 1 })),
				h("div", { className: "tr-row", style: { marginTop: 10, alignItems: "flex-end" } },
					txt("Check command (run before merging)", "checkCommand", "e.g. npm test", { flex: 3 }),
					txt("Provider limit", "providerLimit", "4", { flex: 1 })),
				field("Inbox goes to", { marginTop: 10 }, h("select", { className: "tr-select", value: f.inboxTo, onChange: (e) => setF({ ...f, inboxTo: e.target.value }) },
					h("option", { value: "user" }, "You"),
					h("option", { value: "advisor" }, "The Advisor (it answers; anything it leaves stays in your Inbox)"))),
				h("label", { className: "tr-row", style: { marginTop: 10, fontSize: 12 }, title: "Staff run without approval prompts or a sandbox (also on Claude Code and Codex). Off: each role's own mode (builders edit the task folder, the rest read only). Advisor and Lead on Claude Code or Codex never get a shell or edits." },
					h("input", { type: "checkbox", checked: f.fullAccess, onChange: (e) => setF({ ...f, fullAccess: e.target.checked }) }),
					"Staff run with full access (no approval prompts)"),
				h("div", { style: { marginTop: 10 } }, txt("Phone / remote address", "remoteBind", "e.g. 100.x.y.z, blank = off")),
				h("div", { className: "tr-muted", style: { fontSize: 11, marginTop: 4 } }, "The remote address takes effect after restarting DeepSeek Harness."),
				h("div", { className: "tr-row", style: { marginTop: 12, justifyContent: "flex-end" } },
					h("button", { className: "tr-btn", onClick: onDone }, "Cancel"),
					h("button", { className: "tr-btn tr-pri", onClick: save }, "Save")));
		}

		function RoleForm({ name, state, setErr, onDone }) {
			const isNew = name === "";
			const r = (state.roles || {})[name] || {};
			const [nm, setNm] = useState(name);
			const [desc, setDesc] = useState(r.description || "");
			const [can, setCan] = useState((r.canTake || []).join(", "));
			const [perm, setPerm] = useState(r.permission || "workspace-write");
			const [model, setModel] = useState(r.model || "");
			const [boss, setBoss] = useState(r.reportsTo || "");
			const [fallback, setFallback] = useState(r.fallbackModel || "");
			const [effort, setEffort] = useState(r.effort || "");
			const save = () => {
				const n = nm.trim();
				if (!n) { setErr("Name the role."); return; }
				run(setErr, call("PUT", "/api/roles/" + encodeURIComponent(n), {
					description: desc, canTake: splitList(can), permission: perm, model, fallbackModel: fallback, effort, reportsTo: boss || null,
				}), () => { toast("Saved role " + n, true); onDone(); });
			};
			const del = () => window.confirm("Delete the " + name + " role?") && run(setErr, call("DELETE", "/api/roles/" + encodeURIComponent(name)), () => { toast("Deleted role " + name, true); onDone(); });
			return h("div", { className: "tr-pop", style: { width: "min(560px,100%)" }, onKeyDown: formKeys(save, onDone) },
				h("b", null, isNew ? "New role" : "Edit " + name),
				isNew ? field("Name", { marginTop: 10 }, h("input", { className: "tr-input", value: nm, autoFocus: true, onChange: (e) => setNm(e.target.value) })) : null,
				field("Job description (what they do, how, what they never do)", { marginTop: 10 }, h("textarea", { className: "tr-input", rows: 5, value: desc,
					onChange: (e) => setDesc(e.target.value) })),
				field("Can take (comma-separated: build, test, review, research, design, docs, config)", { marginTop: 10 }, h("input", { className: "tr-input", value: can, onChange: (e) => setCan(e.target.value) })),
				h("div", { className: "tr-row", style: { marginTop: 10, alignItems: "flex-end" } },
					field("Permission", { flex: 1 }, h("select", { className: "tr-select", value: perm, onChange: (e) => setPerm(e.target.value) },
						h("option", { value: "read-only" }, PERM["read-only"]), h("option", { value: "workspace-write" }, PERM["workspace-write"]))),
					field("Reports to", { flex: 1 }, h("select", { className: "tr-select", value: boss, onChange: (e) => setBoss(e.target.value) },
						h("option", { value: "" }, "Nobody"),
						Object.keys(state.roles || {}).filter((k) => k !== name).map((k) => h("option", { key: k, value: k }, k))))),
				h("div", { className: "tr-row", style: { marginTop: 10, alignItems: "flex-end", flexWrap: "nowrap" } },
					field("Model (blank = harness default)", { flex: 1 }, h(ModelSelect, { value: model, onChange: setModel })),
					field("Fallback model", { flex: 1 }, h(ModelSelect, { value: fallback, onChange: setFallback }))),
				h("div", { className: "tr-row", style: { marginTop: 10, alignItems: "flex-end" } },
					field("Effort", { flex: 1 }, h("select", { className: "tr-select", value: effort, onChange: (e) => setEffort(e.target.value) },
						h("option", { value: "" }, "Default"), ["low", "medium", "high"].map((x) => h("option", { key: x, value: x }, x))))),
				h("div", { className: "tr-row", style: { marginTop: 12 } },
					isNew ? null : h("button", { className: "tr-btn tr-no", onClick: del }, "Delete"),
					h("span", { style: { flex: 1 } }),
					h("button", { className: "tr-btn", onClick: onDone }, "Cancel"),
					h("button", { className: "tr-btn tr-pri", onClick: save }, "Save")));
		}

		// Roles (SPEC 4.2): one line each, details behind Edit.
		function RolesSection({ state, editRole, setEditRole, setErr }) {
			return h("div", { className: "tr-sect", style: { marginTop: 14 } },
				h("div", { className: "tr-row", style: { marginBottom: 7 } },
					h("h5", { style: { margin: 0 } }, "Roles"),
					h("button", { className: "tr-link", onClick: () => setEditRole("") }, "＋ Role")),
				Object.keys(state.roles || {}).map((n) => {
					const r = state.roles[n];
					return h("div", { key: n, className: "tr-row", style: { marginBottom: 4 } },
						h("b", { style: { minWidth: 90 } }, n),
						h("span", { className: "tr-muted" }, permLabel(r.permission)),
						h("span", { className: "tr-dim" }, r.model || "harness default"),
						h("button", { className: "tr-link", onClick: () => setEditRole(n) }, "Edit"));
				}),
				editRole !== null ? h(RoleForm, { key: editRole, name: editRole, state, setErr, onDone: () => setEditRole(null) }) : null);
		}

		function TeamPage(props) {
			const snap = useSnapshot();
			const [selId, setSelId] = useState("");
			const [tool, setTool] = useState("");
				const [editRole, setEditRole] = useState(null); // null = closed, "" = new role
				const [err, setErr] = useState("");
				if (!snap.data) return pageIn(props.bare, gate(snap));
				const { state } = snap.data;
				const list = Object.values(state.staff || {});
			const roles = Object.keys(state.roles || {});
			const sel = state.staff[selId] || null;
			const moveUnder = (fromId, toId) => {
				if (!fromId || fromId === toId) return;
				// Refuse if toId already reports (directly or not) to fromId.
				let cur = state.staff[toId];
				const seen = new Set();
				while (cur && !seen.has(cur.id)) {
					if (cur.id === fromId) { setErr("That would put someone under their own report."); return; }
					seen.add(cur.id);
					cur = cur.reportsTo ? state.staff[cur.reportsTo] : null;
				}
				run(setErr, call("PATCH", "/api/staff/" + fromId, { reportsTo: toId }));
			};
			const flowsNow = state.flows || [];
			const patchFlow = (f, patch) => saveFlows(flowsNow.map((x) => (sameFlow(x, f) ? { ...x, ...patch } : x)));
			const edgeMenu = (f) => [
				{ label: "Remove", danger: true, run: () => saveFlows(flowsNow.filter((x) => !sameFlow(x, f))) },
				f.kind === "loop" ? { label: "Make hand-off", run: () => patchFlow(f, { kind: "handoff" }) }
					: { label: "Make loop", run: () => patchFlow(f, { kind: "loop", max: f.max || 3 }) },
				{ label: "Set max rounds…", run: async () => {
					const v = await askText("Max rounds for " + f.from + (f.kind === "loop" ? " ⟲ " : " → ") + f.to, String(f.max || 3));
					if (v !== null && v.trim() !== "" && Number(v) >= 0) return patchFlow(f, { max: Math.min(10, Math.floor(Number(v))) });
				} },
			];
			// Dragging a node's ➜ handle onto another draws a hand-off between their roles; shift makes it a loop.
			const drawArrow = (fromId, toId, shift) => {
				const a = state.staff[fromId];
				const b = state.staff[toId];
				if (!a || !b) return;
				if (a.role === b.role) { setErr("Drop it on someone with a different role."); return; }
				const kind = shift ? "loop" : "handoff";
				if (flowsNow.some((f) => f.from === a.role && f.to === b.role && f.kind === kind)) { setErr("That arrow already exists."); return; }
				run(setErr, saveFlows(flowsNow.concat([{ from: a.role, to: b.role, kind, ...(shift ? { max: 3 } : {}) }])));
			};
				const nodeMenu = (s) => [
					{ label: "Select", run: () => setSelId(s.id) },
					{ label: "Open chat", run: () => openStaffChat(s.id, setErr) },
					{ label: s.paused ? "Resume" : "Pause", run: () => call("PATCH", "/api/staff/" + s.id, { paused: !s.paused }) },
					(state.flows || []).some((f) => f.from === s.role)
						? { label: "Remove hand-offs from " + s.role + "…", danger: true, run: () => window.confirm("Remove every hand-off and loop that starts at " + s.role + "?")
							&& call("PUT", "/api/flows", { flows: state.flows.filter((f) => f.from !== s.role) }) } : null,
					s.reportsTo ? { label: "Report to nobody", run: () => call("PATCH", "/api/staff/" + s.id, { reportsTo: null }) } : null,
					"-",
					{ label: "Let go", danger: true, run: () => window.confirm("Let go of " + s.name + "? Their in-progress work goes back to ready.")
						&& call("DELETE", "/api/staff/" + s.id).then(() => { if (selId === s.id) setSelId(""); }) },
				];
			return pageIn(props.bare, 
				h("div", { className: "tr-row", style: { marginBottom: 12 } },
					h("span", { className: "tr-h1" }, "Team"),
					h("span", { style: { flex: 1 } }),
					h("button", { className: "tr-btn tr-ghost", title: "Office-wide settings", onClick: () => setTool(tool === "office" ? "" : "office") }, "⚙ Office"),
					h("button", { className: "tr-btn tr-ghost", title: "Let the phone app reach this office", onClick: () => run(setErr, call("GET", "/api/remote"), async (r) => {
						if (r.enabled) {
							showText("Phone app: add a terrarium with this address and token (copy the token below).\nAddress: http://" + r.bind + ":" + r.port, r.token);
							return;
						}
						const ip = await askText("Remote access is off. Enter the address the phone can reach this PC on (your Tailscale IP, e.g. 100.x.y.z, or 0.0.0.0 for every network). Takes effect after restarting DeepSeek Harness.", "");
						if (ip && ip.trim()) run(setErr, call("PATCH", "/api/office", { remoteBind: ip.trim() }));
					}) }, "📱 Phone"),
					h("button", { className: "tr-btn tr-ghost", title: "Connect your own Claude Code / Codex to this office", onClick: () => run(setErr, call("GET", "/api/mcp"), (r) => {
						showText("Run this once in a terminal to give your own Claude Code the office tools (then ask it to join the office):", "claude mcp add --transport http terrarium " + r.url);
					}) }, "🔌 Connect agent"),
					h("button", { className: "tr-btn tr-pri", onClick: () => setTool(tool === "hire" ? "" : "hire") }, "＋ Hire"),
					h("button", { className: "tr-btn", onClick: () => setTool(tool === "loop" ? "" : "loop") }, "＋ Loop"),
					h("button", { className: "tr-btn", onClick: () => setTool(tool === "handoff" ? "" : "handoff") }, "＋ Hand-off"),
					h("button", { className: "tr-btn", onClick: () => setTool(tool === "order" ? "" : "order") }, "＋ Order")),
				tool === "office" ? h(OfficeForm, { state, setErr, onDone: () => setTool("") }) : null,
				tool === "handoff" ? h(HandoffForm, { roles, flows: state.flows || [], setErr, onDone: () => setTool("") }) : null,
				tool === "order" ? h(OrderForm, { state, setErr, onDone: () => setTool("") }) : null,
				tool === "hire" ? h(HireForm, { roles, setErr, onDone: () => setTool("") }) : null,
				tool === "loop" ? h(LoopForm, { roles, flows: state.flows || [], setErr, onDone: () => setTool("") }) : null,
				err ? h("div", { className: "tr-err", style: { marginBottom: 8 } }, err) : null,
				list.length ? h("div", { className: "tr-muted", style: { fontSize: 12, marginBottom: 8 } },
					"Drag people to arrange them. Drop someone on another person to report to them. Drag ➜ onto someone to add a hand-off (hold Shift for a loop). Right-click a person or an arrow for more.") : null,
				list.length
					? h("div", { className: "tr-team" },
						h(Whiteboard, { state, list, selId, onSelect: setSelId, nodeMenu, edgeMenu, onArrow: drawArrow, onReport: moveUnder, setErr }),
						sel
							? h(Inspector, { key: sel.id, s: sel, state, setErr, onGone: () => setSelId(""), onEditRole: setEditRole })
							: h("div", { className: "tr-insp tr-muted" }, "Click someone to see their details and controls."))
					: emptyState("No one works here yet",
						"Hire your first staff member, or talk to the Advisor on the Board and let it hire for you.",
						tool === "hire" ? null : h("button", { className: "tr-btn tr-pri", onClick: () => setTool("hire") }, "＋ Hire someone")),
				h(FlowList, { flows: state.flows || [], setErr }),
				h(OrdersList, { state, setErr }),
				h(RolesSection, { state, editRole, setEditRole, setErr }));
		}

		// ---------------------------------------------------------------- E: Inbox

		const KIND = {
			question: ["Question", "tr-k-q"],
			signoff: ["Sign-off", "tr-k-sign"],
			budget: ["Budget", "tr-k-bud"],
			pick: ["Pick", "tr-k-q"],
			mcp_import: ["MCP import", "tr-k-sign"],
		};

		function InboxItem({ item, state }) {
			const [replying, setReplying] = useState(false);
			const [text, setText] = useState("");
			const [err, setErr] = useState("");
			const [kindLabel, kindCls] = KIND[item.kind] || [item.kind, "tr-k-q"];
			const from = state.staff[item.from] ? state.staff[item.from].name : item.from;
			const answer = (value) => run(setErr, call("POST", "/api/inbox/" + item.id + "/answer", { answer: value }));
			// pick items offer task ids: show the title beside each
			const optLabel = (o) => (item.kind === "pick" && state.tasks[o] ? o + " · " + state.tasks[o].title : capFirst(o));
			const send = () => { if (text.trim()) answer(text.trim()); };
			const openTask = () => { boardSet({ selected: item.taskId, taskIds: null, solar: false }); goToPanel("terrarium-board"); };
			return h("div", { className: "tr-item", onContextMenu: (e) => openMenu(e, [
				...(item.options || []).map((o) => ({ label: optLabel(o), danger: NO_RE.test(o), run: () => call("POST", "/api/inbox/" + item.id + "/answer", { answer: o }) })),
				(item.options || []).length ? "-" : null,
				{ label: "Reply…", run: () => setReplying(true) },
				item.taskId ? { label: "Copy task ID", run: () => navigator.clipboard && navigator.clipboard.writeText(item.taskId) } : null,
			]) },
				h("div", { className: "tr-item-head" },
					h("span", { className: "tr-kind " + kindCls }, kindLabel),
					h("span", { className: "tr-dim" }, from || ""),
					item.taskId ? h("button", { className: "tr-link", style: { padding: "0 6px", fontSize: 11 },
						title: state.tasks[item.taskId] ? "Open " + state.tasks[item.taskId].title + " on the Board" : "Open on the Board", onClick: openTask }, item.taskId) : null,
					item.createdAt ? h("span", { className: "tr-dim", style: { marginLeft: "auto" } }, ago(item.createdAt)) : null),
				h("div", { className: "q" }, item.text),
				h("div", { className: "tr-acts" },
				(item.options || []).map((o) => h("button", { key: o, className: optionCls(o), onClick: () => answer(o) }, optLabel(o))),
				replying
					? h("div", { className: "tr-row", style: { flexBasis: "100%", flexWrap: "nowrap" } },
						h("input", { className: "tr-input", value: text, autoFocus: true, placeholder: "Your reply (Enter to send, Esc to cancel)",
							onChange: (e) => setText(e.target.value),
							onKeyDown: formKeys(send, () => { setReplying(false); setText(""); }) }),
						h("button", { className: "tr-btn", onClick: () => { setReplying(false); setText(""); } }, "Cancel"),
						h("button", { className: "tr-btn tr-pri", disabled: !text.trim(), onClick: send }, "Send"))
					: h("button", { className: "tr-btn tr-ghost", onClick: () => setReplying(true) }, "Reply")),
				err ? h("div", { className: "tr-err" }, err) : null);
		}

		function InboxPage(props) {
			const snap = useSnapshot();
			const [stand, setStand] = useState(false);
			if (!snap.data) return pageIn(props.bare, gate(snap));
			const { state } = snap.data;
			const items = openItems(state);
			const standups = (state.standups || []).slice().reverse();
			return pageIn(props.bare, 
				h("div", { className: "tr-row", style: { marginBottom: 14 } },
					h("span", { className: "tr-h1" }, "Inbox"),
					h("span", { className: "tr-chip", style: { background: "#2f3550" }, title: "Who answers inbox items (Office settings)" },
						"Answered by: " + (state.office.inboxTo === "advisor" ? "Advisor" : "You"))),
				items.length
					? items.map((item) => h(InboxItem, { key: item.id, item, state }))
					: emptyState("Nothing needs you right now",
						"Questions, sign-offs and choices from your staff show up here. You'll also get a notification when one arrives."),
				standups.length ? h("button", { className: "tr-more", style: { marginTop: 16 }, onClick: () => setStand(!stand) },
					"Stand-ups (" + standups.length + ") " + (stand ? "▾" : "▸")) : null,
				stand ? h("div", { className: "tr-notes", style: { marginTop: 8 } },
					standups.length ? standups.map((n) => h("div", { key: n.id, style: { marginBottom: 6 } },
						h("span", { className: "tr-muted" }, (state.staff[n.by] ? state.staff[n.by].name : n.by) + " · " + new Date(n.ts).toLocaleString() + ": "), n.text))
						: h("span", { className: "tr-muted" }, "No stand-ups yet.")) : null);
		}

		// ---------------------------------------------------------------- F: Desk tab

		// Messages to or from one person (SPEC 4.1): newest first, plus a box to message them as the user.
		function MessagesBox({ state, me }) {
			const [text, setText] = useState("");
			const [err, setErr] = useState("");
			const mine = Object.values(state.messages || {})
				.filter((m) => m.to === me.id || m.from === me.id || m.to === me.role || m.to === "all" || (me.role === "Advisor" && m.to === "Advisor"))
				.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0)).slice(0, 10);
			const who = (k) => (state.staff[k] ? state.staff[k].name : k === "user" ? "You" : k);
			const send = () => {
				if (text.trim()) run(setErr, call("POST", "/api/messages", { to: me.id, text: text.trim() }), () => setText(""));
			};
			return h("div", { className: "tr-boxp", style: { margin: "0 16px 16px" } },
				h("h5", { className: "tr-dim", style: { margin: "0 0 8px", fontWeight: 600, textTransform: "uppercase" } }, "Messages"),
				h("div", { className: "tr-row", style: { marginBottom: 8, flexWrap: "nowrap" } },
					h("input", { className: "tr-input", value: text, placeholder: "Message…", onChange: (e) => setText(e.target.value),
						onKeyDown: (e) => { if (e.key === "Enter") send(); } }),
					h("button", { className: "tr-btn tr-pri", disabled: !text.trim(), onClick: send }, "Send")),
				err ? h("div", { className: "tr-err" }, err) : null,
				mine.length ? mine.map((m) => h("div", { key: m.id, style: { marginBottom: 6 } },
					h("span", { className: "tr-dim" }, who(m.from) + " → " + who(m.to) + " · " + new Date(m.createdAt).toLocaleString() + ": "), m.text))
					: h("div", { className: "tr-muted" }, "No messages."));
		}

		function DeskTab(props) {
			const snap = useSnapshot();
			const [pick, setPick] = useState("");
			const [hist, setHist] = useState(false);
			if (!snap.data) return page(gate(snap));
			const { state } = snap.data;
			const staff = Object.values(state.staff || {});
			if (!staff.length) return page(emptyState("No staff yet", "Each staff member's desk shows what they're working on, what's next and their messages.",
				h("button", { className: "tr-btn tr-pri", onClick: () => goToPanel("terrarium-team") }, "Go to Team")));
			// A staff member's own session shows their desk; elsewhere the picker chooses.
			const owner = staff.find((s) => s.sessionId && s.sessionId === (props && props.sessionId));
			const working = staff.find((s) => s.status === "working");
			const id = state.staff[pick] ? pick : (owner || working || staff[0]).id;
			const me = state.staff[id];
			const tasks = Object.values(state.tasks || {});
			const current = tasks.find((t) => t.assignee === id && t.status === "in_progress") || null;
			const upNext = tasks
				.filter((t) => t.status === "ready" && t !== current
					&& (t.assignee === id || (!t.assignee && stageRole(t) === me.role)))
				.sort(byPriority)
				.slice(0, 3);
			const myOrders = openOrders(state).filter((o) => o.to === id || o.to === me.role || o.to === "all");
			return page(
				h("div", { className: "tr-row", style: { marginBottom: 4 } },
					h(Av, { name: me.name, role: me.role }),
					h("select", { className: "tr-select", style: { width: "auto" }, value: id,
						onChange: (e) => setPick(e.target.value) },
						staff.map((s) => h("option", { key: s.id, value: s.id }, s.name + " · " + s.role)))),
				h("div", { className: "tr-desk" },
					h("div", { className: "tr-boxp" },
						current ? [
							h("div", { key: "t", className: "tr-row", style: { marginBottom: 8 } },
								h(Chip, { p: current.priority }),
								h("b", { style: { fontSize: 15 } }, current.title),
								h(Dot, { status: me.status })),
							h("div", { key: "r" }, (current.requirements || []).map((r, i) => h("div", { key: i, className: "tr-chk" },
								h("span", { className: "tr-box" + (r.done ? " on" : "") }, r.done ? "✓" : ""), r.text))),
							h("button", { key: "h", className: "tr-more", style: { marginTop: 8 },
								onClick: () => setHist(!hist) }, "Hand-off note and activity " + (hist ? "▾" : "▸")),
							hist ? h("div", { key: "hl", className: "tr-notes", style: { marginTop: 8 } },
								(current.history || []).slice(-8).reverse().map((x, i) => h("div", { key: i }, x.by + ": " + x.text))) : null,
						] : h("div", { className: "tr-muted" }, me.name + " has nothing in progress.")),
					h("div", { className: "tr-boxp" },
						h("h5", { className: "tr-dim tr-small", style: { margin: "0 0 8px", fontWeight: 600, textTransform: "uppercase" } }, "Up next"),
						upNext.length
							? upNext.map((t) => h("div", { key: t.id, className: "tr-row", style: { marginBottom: 6 } },
								h(Chip, { p: t.priority }), t.title))
							: h("div", { className: "tr-muted" }, "Nothing queued for this role."),
						myOrders.length ? h("h5", { className: "tr-dim", style: { margin: "14px 0 8px", fontWeight: 600, textTransform: "uppercase" } }, "Orders") : null,
						myOrders.map((o) => h("div", { key: o.id, style: { marginBottom: 6 } },
							h("span", { className: "tr-dim" }, o.id + " "), o.text)))),
					h(MessagesBox, { key: id, state, me }));
		}

		// ---------------------------------------------------------------- G: Models

		// Client-side copy of the setting editor's rules (CONTRACTS §4 validateSetting).
		function SettingEditor({ setting, isNew, onCancel, onSave, onDelete }) {
			const [name, setName] = useState(setting.name || "");
			const [flag, setFlag] = useState(setting.flag || "");
			const [type, setType] = useState(setting.type || "toggle");
			const [values, setValues] = useState(setting.values || {});
			const [err, setErr] = useState("");
			const found = placeholders(flag);
			const save = () => {
				if (!name.trim()) { setErr("Name the setting."); return; }
				if (!flag.trim()) { setErr("Enter the flag."); return; }
				const kept = {};
				if (type === "variable") {
					if (!found.length) { setErr("A variable setting needs X or Y in its flag."); return; }
					const missing = found.filter((k) => !String(values[k] === undefined ? "" : values[k]).trim());
					if (missing.length) { setErr("Enter a value for " + missing.join(" and ") + "."); return; }
					found.forEach((k) => { kept[k] = String(values[k]).trim(); });
				}
				onSave({ name: name.trim(), flag: flag.trim(), type, values: kept, enabled: setting.enabled !== false });
			};
			const preview = settingArgs({
				enabled: true, flag, type,
				values: { X: values.X || "X", Y: values.Y || "Y" },
			}).join(" ");
			return h("div", { className: "tr-pop", style: { width: "100%", maxWidth: 560 }, onKeyDown: formKeys(save, onCancel) },
				h("input", { className: "tr-input", value: name, placeholder: "Setting name", autoFocus: isNew, "aria-label": "Setting name",
					style: { fontWeight: 650, fontSize: 14, marginBottom: 10 },
					onChange: (e) => setName(e.target.value) }),
				field("Flag", null, h("input", { className: "tr-input tr-mono", value: flag,
					placeholder: "--spec-type ngram-mod --draft-max X --draft-min Y",
					onChange: (e) => setFlag(e.target.value) })),
				h("div", { className: "tr-row", style: { marginTop: 10, alignItems: "flex-end", flexWrap: "nowrap" } },
					field("Type", { width: 170, flex: "none" }, h(Seg, {
						labels: ["Toggle", "Variable"],
						value: type === "variable" ? 1 : 0,
						disabled: [false, !found.length],
						onChange: (i) => setType(i ? "variable" : "toggle"),
					})),
					type === "variable" ? found.map((k) => field(k, { flex: 1 }, h("input", {
						key: k, className: "tr-input", value: values[k] === undefined ? "" : values[k],
						onChange: (e) => setValues({ ...values, [k]: e.target.value }),
					}))) : null),
				h("div", { className: "tr-cmd tr-mono", style: { marginTop: 12 } }, preview || "(no flag)"),
				err ? h("div", { className: "tr-err" }, err) : null,
				h("div", { className: "tr-row", style: { marginTop: 12 } },
					isNew ? null : h("button", { className: "tr-btn tr-no", onClick: onDelete }, "Delete"),
					h("span", { style: { flex: 1 } }),
					h("button", { className: "tr-btn", onClick: onCancel }, "Cancel"),
					h("button", { className: "tr-btn tr-pri", onClick: save }, "Save")));
		}

		function ProfileForm({ profile, taken, onCancel, onSave }) {
			const [name, setName] = useState(profile.name);
			const [engine, setEngine] = useState(profile.engine || "llama.cpp");
			const [bin, setBin] = useState(profile.bin || "");
			const [file, setFile] = useState(profile.file || "");
			const [port, setPort] = useState(String(profile.port === undefined ? "" : profile.port));
			const [slots, setSlots] = useState(String(profile.slots || 1));
			const [context, setContext] = useState(String(profile.context === undefined ? "" : profile.context));
				const [together, setTogether] = useState(!!profile.allowTogether);
			const [args, setArgs] = useState(profile.args || "");
			const [health, setHealth] = useState(profile.health || "");
			const [err, setErr] = useState("");
			const save = () => {
				if (!name.trim()) { setErr("Name the profile."); return; }
				if (taken.includes(name.trim())) { setErr("Another profile already uses that name."); return; }
				onSave({
					name: name.trim(), engine, bin: bin.trim(), file: file.trim(),
					port: numOrBlank(port), slots: Number(slots) || 1, context: numOrBlank(context), allowTogether: together,
					...(engine === "custom" ? { args: args.trim(), health: health.trim() } : {}),
				});
			};
			return h("div", { className: "tr-pop", style: { width: "100%", maxWidth: 620, marginTop: 0 }, onKeyDown: formKeys(save, onCancel) },
				h("div", { className: "tr-row", style: { alignItems: "flex-end", flexWrap: "wrap" } },
					field("Name", { flex: 2 }, h("input", { className: "tr-input", value: name,
						onChange: (e) => setName(e.target.value) })),
					field("Engine", { flex: 1 }, h("select", { className: "tr-select", value: engine,
						onChange: (e) => setEngine(e.target.value) }, Object.keys(ENGINES).map((k) => h("option", { key: k, value: k }, k)))),
					field("Port", { flex: 1 }, h("input", { className: "tr-input", value: port, placeholder: "auto",
						onChange: (e) => setPort(e.target.value) })),
					field("Parallel slots", { flex: 1 }, h("input", { className: "tr-input", value: slots,
						onChange: (e) => setSlots(e.target.value) })),
					field("Context size", { flex: 1 }, h("input", { className: "tr-input", value: context,
						onChange: (e) => setContext(e.target.value) }))),
				h("label", { className: "tr-row", style: { marginTop: 10, fontSize: 12 } },
						h("input", { type: "checkbox", checked: together, onChange: (e) => setTogether(e.target.checked) }),
						"Can run alongside other local engines"),
					h("div", { className: "tr-row", style: { alignItems: "flex-end", marginTop: 10, flexWrap: "nowrap" } },
						field("Engine binary / command", { flex: 1 }, h("input", { className: "tr-input", value: bin,
						placeholder: ENGINES[engine] && ENGINES[engine].cmd ? ENGINES[engine].cmd : "path to the server binary",
						onChange: (e) => setBin(e.target.value) })),
					field("Model file or tag", { flex: 1 }, h("input", { className: "tr-input", value: file,
						onChange: (e) => setFile(e.target.value) }))),
				engine === "custom" ? h("div", { className: "tr-row", style: { alignItems: "flex-end", marginTop: 10, flexWrap: "nowrap" } },
					field("Arguments", { flex: 2 }, h("input", { className: "tr-input", value: args, placeholder: "--port {port} -m {file}",
						onChange: (e) => setArgs(e.target.value) })),
					field("Health check", { flex: 1 }, h("input", { className: "tr-input", value: health, placeholder: "/health or a full URL",
						onChange: (e) => setHealth(e.target.value) }))) : null,
				err ? h("div", { className: "tr-err" }, err) : null,
				h("div", { className: "tr-row", style: { marginTop: 12, justifyContent: "flex-end" } },
					h("button", { className: "tr-btn", onClick: onCancel }, "Cancel"),
					h("button", { className: "tr-btn tr-pri", onClick: save }, "Save")));
		}

		// API providers (SPEC §7.2). Keys are never stored: only the env var that holds one.
		const PROVIDERS = {
			deepseek: { label: "DeepSeek", env: "DEEPSEEK_API_KEY" },
			anthropic: { label: "Anthropic", env: "ANTHROPIC_API_KEY" },
			openai: { label: "OpenAI", env: "OPENAI_API_KEY" },
			gemini: { label: "Gemini", env: "GEMINI_API_KEY" },
			openrouter: { label: "OpenRouter", env: "OPENROUTER_API_KEY" },
			"openai-compatible": { label: "OpenAI-compatible", env: "" },
		};
		const kindOf = (x) => x.kind || "local";
		const KIND_LABEL = { api: "API", local: "Local" };

		function ApiForm({ profile, taken, onCancel, onSave }) {
			const [name, setName] = useState(profile.name);
			const [provider, setProvider] = useState(profile.provider || "deepseek");
			const [model, setModel] = useState(profile.model || "");
			const [baseURL, setBaseURL] = useState(profile.baseURL || "");
			const [apiKeyEnv, setEnv] = useState(profile.apiKeyEnv || "");
			const [key, setKey] = useState(""); // write-only: sent once to the host, never read back
			const [keySet, setKeySet] = useState(null);
			const [err, setErr] = useState("");
			const envName = apiKeyEnv.trim() || PROVIDERS[provider].env;
			useEffect(() => {
				if (!envName) { setKeySet(null); return; }
				call("GET", "/api/secrets?names=" + encodeURIComponent(envName))
					.then((j) => setKeySet(Boolean(j.set && j.set[envName]))).catch(() => setKeySet(null));
			}, [envName]);
			const save = () => {
				if (!name.trim()) return setErr("Name it.");
				if (taken.includes(name.trim())) return setErr("Another entry already uses that name.");
				if (!model.trim()) return setErr("Enter the model id, e.g. deepseek-v4-pro.");
				if (key.trim() && !envName) return setErr("Name the environment variable the key goes into, e.g. MY_API_KEY.");
				const fields = { kind: "api", name: name.trim(), provider, model: model.trim(), baseURL: baseURL.trim(), apiKeyEnv: envName };
				if (!key.trim()) return onSave(fields);
				// key first: if it cannot be saved, the profile is not saved either
				run(setErr, call("POST", "/api/secrets", { name: envName, value: key.trim() }), () => { setKey(""); onSave(fields); });
			};
			return h("div", { className: "tr-pop", style: { width: "100%", maxWidth: 620, marginTop: 0 }, onKeyDown: formKeys(save, onCancel) },
				h("div", { className: "tr-row", style: { alignItems: "flex-end", flexWrap: "wrap" } },
					field("Name", { flex: 1 }, h("input", { className: "tr-input", value: name, onChange: (e) => setName(e.target.value) })),
					field("Provider", { flex: 1 }, h("select", { className: "tr-select", value: provider, onChange: (e) => setProvider(e.target.value) },
						Object.entries(PROVIDERS).map(([k, v]) => h("option", { key: k, value: k }, v.label)))),
					field("Model id", { flex: 1 }, h("input", { className: "tr-input", value: model, placeholder: "e.g. deepseek-v4-pro",
						onChange: (e) => setModel(e.target.value) }))),
				h("div", { className: "tr-row", style: { alignItems: "flex-end", marginTop: 10, flexWrap: "nowrap" } },
					provider === "openai-compatible" || provider === "openrouter"
						? field("Base URL", { flex: 1 }, h("input", { className: "tr-input", value: baseURL,
							placeholder: provider === "openrouter" ? "default" : "https://…/v1", onChange: (e) => setBaseURL(e.target.value) }))
						: null,
					field("API key environment variable", { flex: 1 }, h("input", { className: "tr-input tr-mono", value: apiKeyEnv,
						placeholder: PROVIDERS[provider].env || "e.g. MY_API_KEY", onChange: (e) => setEnv(e.target.value) }))),
					h("div", { className: "tr-row", style: { alignItems: "flex-end", marginTop: 10, flexWrap: "nowrap" } },
						field("API key", { flex: 1 }, h("input", { className: "tr-input tr-mono", type: "password", autoComplete: "off", value: key,
							placeholder: keySet ? "saved, type to replace" : "paste the key", onChange: (e) => setKey(e.target.value) }))),
					h("div", { className: "tr-muted", style: { fontSize: 11, marginTop: 6 } },
						keySet === true ? h("span", { style: { color: "#8fdc9d" } }, "✓ " + envName + " is set. ") : keySet === false ? envName + " is not set yet. " : null,
						"The key is saved as a Windows user environment variable, never in Terrarium's files, and is never shown again."),
				err ? h("div", { className: "tr-err" }, err) : null,
				h("div", { className: "tr-row", style: { marginTop: 12, justifyContent: "flex-end" } },
					h("button", { className: "tr-btn", onClick: onCancel }, "Cancel"),
					h("button", { className: "tr-btn tr-pri", onClick: save }, "Save")));
		}

		function profileSummary(x) {
			const k = kindOf(x);
			if (k === "api") return (PROVIDERS[x.provider] ? PROVIDERS[x.provider].label : x.provider) + " · " + x.model;
			return (x.engine || "llama.cpp") + " · " + (x.slots || 1) + " slot" + ((x.slots || 1) === 1 ? "" : "s");
		}

		function ModelsPage(props) {
			const [profiles, setProfiles] = useState(null);
			const [loadErr, setLoadErr] = useState("");
			const [sel, setSel] = useState("");
			const [err, setErr] = useState("");
			const [editingProfile, setEditingProfile] = useState(true);
			const [formRev, setFormRev] = useState(0); // bumped by Cancel so the form re-reads the saved entry
			const [editing, setEditing] = useState(null); // { index (-1 = new), value }
			const [showCmd, setShowCmd] = useState(false);
			const [dragIdx, setDragIdx] = useState(-1);
			const [adding, setAdding] = useState(false);
			const [copying, setCopying] = useState(null); // { idx: [setting indexes], target }
				const [status, setStatus] = useState({}); // GET /api/models/status, refreshed every 5 s while the page is open

				useEffect(() => {
					let live = true;
					const load = () => hfetch("/api/models/status").then((r) => r.json()).then((j) => { if (live && j && !j.error) setStatus(j); }).catch(() => {});
					load();
					const t = setInterval(load, 5000);
					return () => { live = false; clearInterval(t); };
				}, []);

				useEffect(() => {
					run(setLoadErr, call("GET", "/api/models"), (j) => setProfiles(j.profiles || []));
			}, []);

			if (!profiles) return pageIn(props.bare, loadErr ? h("div", { className: "tr-note tr-warn-line" }, loadErr)
				: h("div", { className: "tr-muted" }, "Loading models…"));

			const p = profiles.find((x) => x.name === sel) || profiles[0] || null;
			const idx = p ? profiles.indexOf(p) : -1;
			const local = p && kindOf(p) === "local";
			const settings = p ? p.settings || [] : [];
			// Every write sends the whole list (PUT /api/models) and only updates the screen once it succeeds.
			const saveAll = (next, onOk) => run(setErr, call("PUT", "/api/models", { profiles: next }), () => {
				setProfiles(next);
				if (onOk) onOk();
			});
			const patch = (fields, onOk) => saveAll(profiles.map((x, j) => (j === idx ? { ...x, ...fields } : x)), onOk);
			const addProfile = (kind) => {
				setAdding(false);
				const base = { api: "api", local: "model" }[kind];
				let n = 1;
				const names = profiles.map((x) => x.name);
				while (names.includes(base + "-" + n)) n += 1;
				const name = base + "-" + n;
				// new entries open straight into their form; nothing is saved until the form's Save
				const fresh = kind === "local"
					? { kind, name, engine: "llama.cpp", bin: "", file: "", port: "", slots: 1, context: "", settings: [] }
					: { kind, name, provider: "deepseek", model: "", apiKeyEnv: "" };
				setProfiles(profiles.concat([fresh]));
				setSel(name);
				setEditingProfile(true);
				setEditing(null);
			};
			const removeProfile = (target = p) => {
				if (!window.confirm("Delete " + target.name + "? Staff using it will need another model.")) return;
				const drop = () => saveAll(profiles.filter((x) => x !== target), () => { if (target === p) setSel(""); });
				// a local engine is stopped first; an unsaved new entry has nothing to stop
				if (kindOf(target) === "local") call("POST", "/api/models/" + encodeURIComponent(target.name) + "/stop").catch(() => {}).then(drop);
				else drop();
			};
			const cancelEdit = () => {
				setFormRev((n) => n + 1);
				// drop a brand-new entry that was never saved
				run(setLoadErr, call("GET", "/api/models"), (j) => setProfiles(j.profiles || []));
			};
				const act = (action) => run(setErr, call("POST", "/api/models/" + encodeURIComponent(p.name) + "/" + action));
			const toggleSetting = (i) => patch({ settings: settings.map((x, j) => (j === i ? { ...x, enabled: !x.enabled } : x)) });
			const moveSetting = (from, to) => {
				if (from < 0 || from === to) return;
				const list = settings.slice();
				const [moved] = list.splice(from, 1);
				list.splice(to, 0, moved);
				patch({ settings: list });
			};
			const saveSetting = (value) => {
				const next = editing.index < 0 ? settings.concat([value])
					: settings.map((x, j) => (j === editing.index ? value : x));
				patch({ settings: next }, () => setEditing(null));
			};
			const copyTargets = profiles.filter((x) => kindOf(x) === "local" && x !== p);
			const doCopy = () => {
				const to = copying.target || (copyTargets[0] && copyTargets[0].name);
				const add = copying.idx.map((i) => JSON.parse(JSON.stringify(settings[i])));
				saveAll(profiles.map((x) => (x.name === to ? { ...x, settings: (x.settings || []).concat(add) } : x)),
					() => { setCopying(null); toast("Copied " + add.length + " setting" + (add.length === 1 ? "" : "s") + " to " + to, true); });
			};
			const deleteSetting = () => window.confirm("Delete setting " + (settings[editing.index] && settings[editing.index].name || "") + "?")
				&& patch({ settings: settings.filter((_, j) => j !== editing.index) }, () => setEditing(null));

			const taken = p ? profiles.filter((x) => x !== p).map((x) => x.name) : [];
			const formProps = { profile: p, taken, onCancel: cancelEdit,
				onSave: (fields) => patch(fields, () => { setSel(fields.name); toast("Saved " + fields.name, true); }) };
			const Form = p ? { local: ProfileForm, api: ApiForm }[kindOf(p)] : null;

			const group = (kind) => {
				const list = profiles.filter((x) => kindOf(x) === kind);
				return [
					h("div", { key: "h-" + kind, className: "tr-muted", style: { fontSize: 11, textTransform: "uppercase", margin: "12px 4px 6px" } }, KIND_LABEL[kind]),
					list.length
						? list.map((x) => h("div", {
							key: x.name, className: "tr-mi" + (p && x.name === p.name ? " on" : ""),
							onClick: () => { setSel(x.name); setEditingProfile(true); setEditing(null); },
							onContextMenu: (e) => openMenu(e, [
								{ label: "Edit", run: () => { setSel(x.name); setEditing(null); setEditingProfile(true); } },
								kindOf(x) === "local" ? { label: "Restart", run: () => call("POST", "/api/models/" + encodeURIComponent(x.name) + "/restart") } : null,
								kindOf(x) === "local" ? { label: "Stop", run: () => call("POST", "/api/models/" + encodeURIComponent(x.name) + "/stop") } : null,
								{ label: "Duplicate", run: () => {
									let n = 2;
									while (profiles.some((y) => y.name === x.name + "-" + n)) n += 1;
									const copy = { ...JSON.parse(JSON.stringify(x)), name: x.name + "-" + n };
									return call("PUT", "/api/models", { profiles: profiles.concat([copy]) }).then(() => { setProfiles(profiles.concat([copy])); setSel(copy.name); });
								} },
								"-",
								{ label: "Delete", danger: true, run: () => removeProfile(x) },
							]),
						}, h("span", { className: "tr-dot" + (kindOf(x) === "local" && status[x.name] && status[x.name].running ? (status[x.name].healthy ? " tr-d-work" : " tr-d-wait") : ""),
								title: kindOf(x) !== "local" ? "" : !status[x.name] || !status[x.name].running ? "stopped" : status[x.name].healthy ? "running" : "running, not healthy yet" }), x.name))
						: h("div", { key: "e-" + kind, className: "tr-muted", style: { padding: "2px 10px" } }, "None yet."),
				];
			};

			return pageIn(props.bare, 
				h("div", { className: "tr-mgrid" },
					h("div", null,
						h("div", { className: "tr-row", style: { marginBottom: 10, position: "relative" } },
							h("span", { className: "tr-h1" }, "Models"),
							h("button", { className: "tr-btn tr-pri", style: { marginLeft: "auto" }, onClick: () => setAdding(!adding) }, "＋ Add ▾"),
							adding ? h("div", { className: "tr-menu", style: { right: 0, top: 34, width: 240 } },
								h("button", { onClick: () => addProfile("api") }, "API provider"),
								h("button", { onClick: () => addProfile("local") }, "Local model")) : null),
						group("api"), group("local")),
					p ? h("div", null,
						h("div", { className: "tr-row", style: { marginBottom: 14 } },
							h("span", { className: "tr-h1" }, p.name),
							h("span", { className: "tr-muted" }, profileSummary(p)),
							h("button", { className: "tr-link", style: { marginLeft: "auto" },
								onClick: () => setEditingProfile(!editingProfile) }, editingProfile ? "Hide form" : "Edit"),
							local ? h("button", { className: "tr-btn", onClick: () => act("restart") }, "Restart") : null,
							local ? h("button", { className: "tr-btn", onClick: () => act("stop") }, "Stop") : null,
							h("button", { className: "tr-btn tr-no", onClick: () => removeProfile() }, "Delete")),
							editingProfile && Form ? h(Form, { key: idx + ":" + p.name + ":" + formRev, ...formProps }) : null,
						local ? [
							h("div", { key: "sh", className: "tr-row", style: { marginBottom: 8, marginTop: 6 } },
								h("b", null, "Settings"),
								h("button", { className: "tr-btn", style: { marginLeft: "auto" },
									onClick: () => setEditing({ index: -1, value: { name: "", flag: "", type: "toggle", values: {}, enabled: true } }) },
									"＋ Add setting"),
								h("button", { className: "tr-btn", disabled: !settings.length, title: "Copy every setting of this profile to another local profile",
									onClick: () => setCopying({ idx: settings.map((_, i) => i), target: "" }) }, "Copy settings to…")),
							copying ? h("div", { key: "cp", className: "tr-pop", style: { marginTop: 0 } },
								copyTargets.length ? [
									h("b", { key: "t" }, "Copy " + copying.idx.length + " setting" + (copying.idx.length === 1 ? "" : "s") + " to"),
									h("div", { key: "r", className: "tr-row", style: { marginTop: 8, flexWrap: "nowrap" } },
										h("select", { className: "tr-select", value: copying.target || copyTargets[0].name,
											onChange: (e) => setCopying({ ...copying, target: e.target.value }) },
											copyTargets.map((x) => h("option", { key: x.name, value: x.name }, x.name))),
										h("button", { className: "tr-btn tr-pri", onClick: doCopy }, "Copy"),
										h("button", { className: "tr-btn", onClick: () => setCopying(null) }, "Cancel")),
								] : [h("div", { key: "n", className: "tr-muted" }, "There is no other local profile to copy to."),
									h("button", { key: "c", className: "tr-btn", style: { marginTop: 8 }, onClick: () => setCopying(null) }, "Close")]) : null,
							editing ? h(SettingEditor, {
								key: "edit-" + editing.index,
								setting: editing.value,
								isNew: editing.index < 0,
								onCancel: () => setEditing(null),
								onSave: saveSetting,
								onDelete: deleteSetting,
							}) : null,
							settings.map((s, i) => h("div", {
								key: "s" + i,
								className: "tr-setrow" + (s.enabled ? "" : " off"),
								draggable: true,
								onContextMenu: (e) => openMenu(e, [
									{ label: "Edit", run: () => setEditing({ index: i, value: s }) },
									{ label: s.enabled ? "Turn off" : "Turn on", run: () => toggleSetting(i) },
									{ label: "Copy to…", run: () => setCopying({ idx: [i], target: "" }) },
									{ label: "Move up", disabled: i === 0, run: () => moveSetting(i, i - 1) },
									{ label: "Move down", disabled: i === settings.length - 1, run: () => moveSetting(i, i + 1) },
									"-",
									{ label: "Delete", danger: true, run: () => window.confirm("Delete setting " + (s.name || "") + "?")
										&& patch({ settings: settings.filter((_, j) => j !== i) }) },
								]),
								onDragStart: () => setDragIdx(i),
								onDragEnd: () => setDragIdx(-1),
								onDragOver: (e) => e.preventDefault(),
								onDrop: (e) => { e.preventDefault(); moveSetting(dragIdx, i); },
							},
								h("span", { className: "tr-grip", title: "Drag to reorder" }, "⋮⋮"),
								h("b", null, s.name || "(unnamed)"),
								h("button", { className: "tr-link", onClick: () => setEditing({ index: i, value: s }) }, "Edit"),
								h("button", { className: "tr-tgl" + (s.enabled ? " on" : ""), title: s.enabled ? "On: click to turn off" : "Off: click to turn on",
									role: "switch", "aria-checked": !!s.enabled, "aria-label": (s.name || "Setting") + " on/off",
									onClick: () => toggleSetting(i) }))),
							settings.length || editing ? null : h("div", { key: "ns", className: "tr-muted", style: { fontSize: 12 } }, "No settings yet. Settings are extra command-line flags for this engine; add one to tune it."),
							h("button", { key: "sc", className: "tr-more", style: { marginTop: 10 }, onClick: () => setShowCmd(!showCmd) },
								"Show command " + (showCmd ? "▾" : "▸")),
							showCmd ? h("div", { key: "cmd", className: "tr-cmd tr-mono" }, commandText(p)) : null,
						] : null)
						: emptyState("No models yet",
							"Staff use the harness default model until you add one. Add an API provider (like DeepSeek) or a model running on this PC.",
							h("button", { className: "tr-btn tr-pri", onClick: () => addProfile("api") }, "＋ API provider"),
							h("button", { className: "tr-btn", onClick: () => addProfile("local") }, "＋ Local model")),
					err ? h("div", { className: "tr-err", style: { gridColumn: "1 / -1" } }, err) : null));
		}

		// ---------------------------------------------------------------- sidebar, desk, office bar

		// ---------------------------------------------------------------- the one Terrarium page: terrarium switcher + tabs

		function NavIcon({ size }) {
			const snap = useSnapshot();
			const n = snap.data ? openItems(snap.data.state).length : 0;
			return h("span", { className: "tr-ic", style: { fontSize: size || 16 } }, "▦", n ? h("span", { className: "tr-badge tr-dot-badge", title: n + " waiting in the Inbox" }) : null);
		}

		const offices = { active: "", list: [], switching: "" };
		const officeSubs = new Set();
		const officeNotify = () => officeSubs.forEach((fn) => fn());
		async function loadOffices() {
			try {
				const j = await (await hfetch("/api/offices")).json();
				if (j && Array.isArray(j.offices)) { offices.active = j.active; offices.list = j.offices; officeNotify(); }
			} catch (e) { /* host restarting or older host: the switcher just stays as it is */ }
		}
		// After a switch the host restarts that office: drop the old snapshot and poll until the new one answers.
		async function switchOffice(name, create) {
			const res = await hfetch(create ? "/api/offices" : "/api/offices/switch", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name }) });
			const j = await res.json().catch(() => ({}));
			if (!res.ok) throw new Error(j.error || "HTTP " + res.status);
			offices.switching = name;
			cache = { data: null, text: "", error: null };
			subs.forEach((fn) => fn());
			officeNotify();
			for (let i = 0; i < 30; i++) {
				await new Promise((r) => setTimeout(r, 1000));
				await poll();
				if (cache.data && !cache.error) break;
			}
			offices.switching = "";
			await loadOffices();
		}

		function OfficeSwitcher() {
			const [, bump] = useState(0);
			useEffect(() => {
				const fn = () => bump((n) => n + 1);
				officeSubs.add(fn);
				loadOffices();
				return () => officeSubs.delete(fn);
			}, []);
			if (!offices.active) return null;
			const openIt = (e) => {
				const r = e.currentTarget.getBoundingClientRect();
				openMenu({ preventDefault() {}, stopPropagation() {}, clientX: r.left, clientY: r.bottom + 2 }, [
					...offices.list.map((n) => ({ label: (n === offices.active ? "✓ " : "   ") + n, disabled: n === offices.active,
						run: () => switchOffice(n, false) })),
					"-",
					{ label: "New terrarium…", run: async () => {
						const n = ((await askText("Name for the new terrarium (letters, digits, space, - _; max 40)")) || "").trim();
						return n ? switchOffice(n, true) : null;
					} },
				]);
			};
			return h("button", { className: "tr-btn", title: "Switch terrarium or make a new one", onClick: openIt }, (offices.switching || offices.active) + " ▾");
		}

		// The goal bar sits at the top of the Terrarium page, above every tab.
		function GoalBanner() {
			const snap = useSnapshot();
			const [err, setErr] = useState("");
			if (!snap.data) return null;
			const { state, progress } = snap.data;
			const pct = progress ? progress.pct : 0;
			// a brand-new office has nothing to track yet; the Board's first-run note says what to do
			if (!state.goal && !Object.keys(state.tasks || {}).length) return null;
			const setGoal = async () => {
				const title = await askText("What's the goal? (e.g. Lobby v1). The bar tracks every task open right now.");
				if (!title || !title.trim()) return;
				const taskIds = Object.values(state.tasks || {}).filter((t) => t.status !== "cancelled").map((t) => t.id);
				run(setErr, call("PUT", "/api/goal", { title: title.trim(), taskIds }));
			};
			const banner = state.goal
				? h("div", { className: "tr-banner" },
					h("div", { className: "t" }, h("b", null, state.goal.title),
						progress && progress.total ? h("span", { className: "tr-muted", style: { fontSize: 12 } }, progress.done + " of " + progress.total + " tasks done") : null,
						h("button", { className: "tr-link", style: { marginLeft: 8 }, title: "Take the goal bar down (tasks are kept)",
							onClick: () => run(setErr, call("PUT", "/api/goal", null)) }, "Hide"),
						h("span", { className: "tr-pct" }, pct + "%")),
					h("div", { className: "tr-track", role: "progressbar", "aria-valuenow": pct, "aria-valuemin": 0, "aria-valuemax": 100, "aria-label": "Goal progress" },
						h("span", { className: "tr-fill", style: { width: pct + "%" } })))
				: h("div", { className: "tr-banner tr-row" }, h("span", { className: "tr-muted" }, "No goal yet. Set one to see progress across your open tasks."),
					h("button", { className: "tr-link", style: { marginLeft: "auto" }, onClick: setGoal }, "＋ Set goal"));
			return h("div", null, banner, err ? h("div", { className: "tr-err" }, err) : null);
		}

		function TerrariumPage() {
			const snap = useSnapshot();
			const [, bump] = useState(0);
			useEffect(() => {
				const fn = () => bump((n) => n + 1);
				tabSubs.add(fn); officeSubs.add(fn);
				return () => { tabSubs.delete(fn); officeSubs.delete(fn); };
			}, []);
			const tab = tabState.tab;
			const n = snap.data ? openItems(snap.data.state).length : 0;
			const labels = { board: "Board", team: "Team", inbox: "Inbox", handbook: "Handbook", models: "Models" };
			const Body = { board: BoardPage, team: TeamPage, inbox: InboxPage, handbook: HandbookPage, models: ModelsPage }[tab];
			return h(MainBox, null, h(StaleHost),
				h("div", { className: "tr-row", style: { marginBottom: 12, gap: 6 } },
					h(OfficeSwitcher),
					h("div", { className: "tr-seg", style: { marginLeft: 8 } }, TABS.map((t) => h("button", { key: t, type: "button", className: t === tab ? "on" : "", "aria-pressed": t === tab,
						style: { padding: "5px 12px" }, onClick: () => setTab(t) },
						labels[t], t === "inbox" && n ? h("span", { className: "tr-badge", style: { position: "static", marginLeft: 5 } }, String(n)) : null)))),
				h("div", { style: { marginBottom: 12, borderRadius: 8, overflow: "hidden" } }, h(BarBody)),
				offices.switching ? null : h(GoalBanner),
				offices.switching ? h("div", { className: "tr-note tr-warn-line" }, "Switching to " + offices.switching + "…")
					: h(Body, { key: tab + ":" + offices.active, bare: true }),
				h(CliChat), h(ContextMenuLayer));
		}

		// Handbook: the office's notes, grouped by section, one line each.
		const NOTE_SECTIONS = ["commands", "conventions", "gotchas", "decisions"];
		function ago(ts) {
			const s = Math.max(0, (Date.now() - ts) / 1000);
			if (s < 60) return "just now";
			if (s < 3600) return Math.floor(s / 60) + " min ago";
			if (s < 86400) return Math.floor(s / 3600) + " h ago";
			return Math.floor(s / 86400) + " d ago";
		}
		function NoteForm({ note, setErr, onDone }) {
			const [section, setSection] = useState(note ? note.section : "commands");
			const [text, setText] = useState(note ? note.text : "");
			const [roles, setRoles] = useState("");
			const save = () => {
				if (!text.trim()) { setErr("Write the note."); return; }
				run(setErr, note ? call("PATCH", "/api/notes/" + encodeURIComponent(note.id), { section, text: text.trim() })
					: call("POST", "/api/notes", { section, text: text.trim(), roles: splitList(roles) }), () => { toast("Note saved", true); onDone(); });
			};
			return h("div", { className: "tr-pop", style: { width: "min(560px,100%)", marginBottom: 10 }, onKeyDown: formKeys(save, onDone) },
				h("div", { className: "tr-row", style: { alignItems: "flex-end" } },
					field("Section", { flex: 1 }, h("select", { className: "tr-select", value: section, onChange: (e) => setSection(e.target.value) },
						NOTE_SECTIONS.map((x) => h("option", { key: x, value: x }, capFirst(x))))),
					note ? null : field("Only for roles (optional, comma-separated)", { flex: 2 }, h("input", { className: "tr-input", value: roles, placeholder: "everyone", onChange: (e) => setRoles(e.target.value) }))),
				field("Note", { marginTop: 8 }, h("textarea", { className: "tr-input", rows: 2, value: text, autoFocus: true,
					placeholder: section === "commands" ? "e.g. npm test runs every test" : section === "gotchas" ? "e.g. The join handler fires twice on reconnect" : "",
					onChange: (e) => setText(e.target.value) })),
				h("div", { className: "tr-row", style: { marginTop: 8, justifyContent: "flex-end" } },
					h("button", { className: "tr-btn", onClick: onDone }, "Cancel"),
					h("button", { className: "tr-btn tr-pri", onClick: save }, "Save")));
		}
		function HandbookPage(props) {
			const snap = useSnapshot();
			const [q, setQ] = useState("");
			const [edit, setEdit] = useState(null); // null = closed, "" = new, else note id
			const [err, setErr] = useState("");
			if (!snap.data) return pageIn(props.bare, gate(snap));
			const { state } = snap.data;
			const notes = (state.notes || []).filter((x) => !q.trim() || String(x.text).toLowerCase().includes(q.trim().toLowerCase()));
			const who = (x) => x.by === "user" ? "You" : x.by === "system" ? "System" : ((state.staff || {})[x.by] || {}).name || x.by;
			const del = (x) => window.confirm("Delete this note?") && run(setErr, call("DELETE", "/api/notes/" + encodeURIComponent(x.id)));
			const sections = NOTE_SECTIONS.concat([...new Set(notes.map((x) => x.section))].filter((x) => !NOTE_SECTIONS.includes(x)));
			const none = !(state.notes || []).length;
			return pageIn(props.bare,
				h("div", { className: "tr-row", style: { marginBottom: 12 } },
					h("span", { className: "tr-h1" }, "Handbook"),
					none ? null : h("input", { className: "tr-input", style: { width: 200 }, placeholder: "Search notes", "aria-label": "Search notes", value: q,
						onChange: (e) => setQ(e.target.value), onKeyDown: (e) => { if (e.key === "Escape") setQ(""); } }),
					h("button", { className: "tr-btn tr-pri", style: { marginLeft: "auto" }, onClick: () => setEdit("") }, "＋ Note")),
				err ? h("div", { className: "tr-err", style: { marginBottom: 8 } }, err) : null,
				edit === "" ? h(NoteForm, { key: "new", setErr, onDone: () => setEdit(null) }) : null,
				none && edit !== "" ? emptyState("No notes yet",
					"The handbook is what your staff read before they start: commands to run, conventions, gotchas and decisions. Staff add notes too.",
					h("button", { className: "tr-btn tr-pri", onClick: () => setEdit("") }, "＋ Add the first note")) : null,
				!none && q.trim() && !notes.length ? h("div", { className: "tr-muted" }, "No notes match \"" + q.trim() + "\".") : null,
				none ? null : sections.map((sec) => {
					const list = notes.filter((x) => x.section === sec);
					if (q.trim() && !list.length) return null;
					return h("div", { key: sec, className: "tr-sect", style: { marginBottom: 12 } },
						h("h5", { style: { margin: "0 0 6px" } }, sec + " (" + list.length + ")"),
						list.length ? list.map((x) => edit === x.id
							? h(NoteForm, { key: x.id, note: x, setErr, onDone: () => setEdit(null) })
							: h("div", { key: x.id, className: "tr-row", style: { marginBottom: 4 },
								onContextMenu: (e) => openMenu(e, [{ label: "Edit", run: () => setEdit(x.id) }, "-", { label: "Delete", danger: true, run: () => del(x) }]) },
								h("span", null, x.text),
								h("span", { className: "tr-dim" }, "by " + who(x) + " · " + ago(x.ts)),
								(x.roles || []).map((r) => h("span", { key: r, className: "tr-chip", style: { background: "#2f3550" } }, r)),
								h("button", { className: "tr-link", onClick: () => setEdit(x.id) }, "Edit"),
								h("button", { className: "tr-link", onClick: () => del(x) }, "Delete")))
							: h("div", { className: "tr-muted", style: { padding: "2px 10px" } }, "None yet."));
				}));
		}

		const seenInbox = new Set();
		let seeded = false;

		// "Needs you" toast: a new unanswered inbox item (not there at page load) shows for 8 s on every page.
		function NeedsYouToast() {
			const snap = useSnapshot();
			const [toast, setToast] = useState(null);
			useEffect(() => {
				if (!snap.data) return;
				const fresh = openItems(snap.data.state).filter((i) => !seenInbox.has(i.id));
				fresh.forEach((i) => seenInbox.add(i.id));
				if (!seeded) { seeded = true; return; }
				if (!fresh.length) return;
				setToast(fresh[fresh.length - 1]);
			}, [snap.data]);
			// it stays until you answer it, open the Inbox or close it; one answered elsewhere goes away by itself
			const live = toast && snap.data && snap.data.state.inbox[toast.id];
			if (!toast || !live || (live.answer !== null && live.answer !== undefined)) return null;
			const [label, cls] = KIND[toast.kind] || [toast.kind, "tr-k-q"];
			const st = snap.data.state;
			const from = st.staff[toast.from] ? st.staff[toast.from].name : toast.from;
			const optLabel = (o) => (toast.kind === "pick" && st.tasks[o] ? o + " · " + st.tasks[o].title : capFirst(o));
			const answer = (a) => { setToast(null); call("POST", "/api/inbox/" + toast.id + "/answer", { answer: a }).catch((e) => { ctxToast = errText(e); ctxToastOk = false; ctxNotify(); }); };
			const reply = async () => { const a = await askText(toast.text, ""); if (a && a.trim()) answer(a.trim()); };
			return h("div", { className: "tr tr-toast" },
				h("button", { className: "tr-toast-x", title: "Close", "aria-label": "Close notification", onClick: () => setToast(null) }, "×"),
				h("div", { className: "tr-item-head", style: { paddingRight: 18 } }, h("span", { className: "tr-kind " + cls }, label),
					h("span", { className: "tr-dim" }, [from, toast.taskId].filter(Boolean).join(" · "))),
				h("div", { className: "q" }, toast.text),
				h("div", { className: "tr-acts" },
					...(toast.options || []).map((o) => h("button", { key: o, className: optionCls(o), onClick: () => answer(o) }, optLabel(o))),
					(toast.options || []).length ? null : h("button", { className: "tr-btn tr-ok", onClick: reply }, "Reply…"),
					h("button", { className: "tr-btn tr-ghost", onClick: () => { setToast(null); goToPanel("terrarium-inbox"); } }, "Open Inbox")));
		}

		// Session header chip: in a staff member's own session, their current task; click opens it on the Board.
		function DeskChip({ sessionId }) {
			const snap = useSnapshot();
			if (!snap.data || !sessionId) return null;
			const { state } = snap.data;
			const me = Object.values(state.staff || {}).find((s) => s.sessionId === sessionId);
			if (!me) return null;
			const cur = Object.values(state.tasks || {}).find((t) => t.assignee === me.id && t.status === "in_progress");
			return h("button", { className: "tr tr-btn", title: cur ? cur.title : "No task in progress",
				onClick: () => { if (cur) boardSet({ selected: cur.id, taskIds: null, solar: false }); goToPanel("terrarium-board"); } },
				h(Dot, { status: me.status }), " ", cur ? cur.id : "idle");
		}

		function OfficeBar() {
			return h(NeedsYouToast); // the office bar itself sits on the Terrarium page only
		}

		function BarBody() {
			const snap = useSnapshot();
			const [err, setErr] = useState("");
			if (!snap.data) {
				return h("div", { className: "tr tr-obar" },
					h("span", { className: "tr-warn-line" }, snap.error ? (needsPair() ? "Not paired: open a Terrarium page to pair this device" : OFFLINE) : "Connecting…"));
			}
			const { state } = snap.data;
			const stopped = state.office.stopped;
				const working = Object.values(state.staff || {}).filter((s) => s.status === "working").length;
				const p0 = Object.values(state.tasks || {}).filter((t) => t.priority === 0 && t.status !== "done" && t.status !== "cancelled").length;
				const toggle = () => run(setErr, call("POST", stopped ? "/api/resume" : "/api/stop"));
			const note = err ? h("span", { className: "tr-err", style: { marginTop: 0 } }, err) : null;
			if (stopped) {
				return h("div", { className: "tr tr-obar tr-stopped" },
					h("b", null, "Stopped"),
					h("span", null, "Nobody picks up work until you resume."),
					h("button", { className: "tr-btn tr-ok", style: { marginLeft: "auto" }, onClick: toggle }, "▶ Resume"),
					note);
			}
			const staffN = Object.keys(state.staff || {}).length;
			return h("div", { className: "tr tr-obar" },
				h("span", { className: "tr-row" }, h(Dot, { status: working ? "working" : "idle" }),
					!staffN ? "No staff yet" : working ? working + " working" : "Nobody working"),
					p0 ? h("span", { className: "tr-err", style: { marginTop: 0 }, title: "Open P0 (most urgent) tasks" }, p0 + " urgent (P0)") : null,
					state.health && state.health.services && state.health.services.sessionController === false
					? h("span", { className: "tr-warn-line" }, "Staff can't be started in this DeepSeek Harness profile") : null,
				h("button", { className: "tr-stop", title: "Pause the whole office: every staff member stops at its next step. Resume continues where they left off.", onClick: toggle }, "■ STOP"),
				note);
		}

		// ---------------------------------------------------------------- right-sidebar task tab (SPEC 8.1, mockup C)

		function TaskTab() {
			const snap = useSnapshot();
			const bs = useBoard();
			if (!snap.data) return page(gate(snap));
			const { state } = snap.data;
			const t = state.tasks[bs.selected];
			if (t) {
				return h("div", { className: "tr" }, h(TaskPane, { key: t.id, task: t, state, onClose: () => boardSet({ selected: "" }),
					onPriority: (task, p) => call("PATCH", "/api/tasks/" + task.id, { priority: p }).catch((e) => toast(errText(e))) }), h(ContextMenuLayer));
			}
			const live = Object.values(state.tasks || {}).filter((x) => x.status === "in_progress").sort(byPriority);
			return page(
				h("div", { className: "tr-muted", style: { marginBottom: 8 } }, "Pick a task to follow beside the chat."),
				live.length ? live.map((x) => h("div", { key: x.id, className: "tr-row", style: { marginBottom: 6 } },
					h(Chip, { p: x.priority }), h("button", { className: "tr-link", onClick: () => boardSet({ selected: x.id }) }, x.id + " · " + x.title)))
					: h("div", { className: "tr-muted" }, "Nothing is in progress."));
		}

		// ---------------------------------------------------------------- registration

		const inject = ["slots"];

		function apply(ctx) {
			ctx.effect(() => {
				const el = document.getElementById("terrarium-css") || document.createElement("style");
				el.id = "terrarium-css";
				el.textContent = CSS;
				document.head.appendChild(el);
				return () => el.remove();
			}, "terrarium: styles");

			ctx.effect(() => ctx.slots.inject("sidebar.panellist", () => ctx.slots.register({
				name: "sidebar.panellist", id: "terrarium", order: 10, label: () => "Terrarium",
			}, NavIcon)), "terrarium: nav");
			ctx.effect(() => ctx.slots.inject("main", () => ctx.slots.register({
				name: "main", key: "terrarium",
			}, TerrariumPage)), "terrarium: page");

			ctx.effect(() => ctx.slots.inject("conversation.view", () => ctx.slots.register({
				name: "conversation.view", id: "terrarium-desk", order: 60, label: () => "Desk",
				inject: (sessionId) => ({ sessionId }),
			}, DeskTab)), "terrarium: desk tab");

			ctx.effect(() => ctx.slots.inject("shell.bottom", () => ctx.slots.register({
				name: "shell.bottom", id: "terrarium-bar", order: 10,
			}, OfficeBar)), "terrarium: office bar");

			ctx.effect(() => ctx.slots.inject("conversation.session.header.utilities", () => ctx.slots.register({
				name: "conversation.session.header.utilities", id: "terrarium-desk-chip", order: -6,
				inject: (sessionId) => ({ sessionId }),
			}, DeskChip)), "terrarium: session header chip");

			// Optional: panel navigation (toast, goal bar and header chip jump to a page when the layout service is there).
			if (typeof ctx.inject === "function") {
				ctx.inject(["layout"], (lctx) => {
					lctx.effect(() => {
						selectPanelFn = (id) => lctx.layout.selectPanel(id);
						return () => { selectPanelFn = null; };
					}, "terrarium: panel navigation");
				});
			}

			// Optional: the task detail as a right-sidebar tab; without the services nothing changes.
				if (typeof ctx.inject === "function") {
					ctx.inject(["sidebarRightTabs", "sidebarRight"], (sctx) => {
						const id = "terrarium/terrarium-task";
						sctx.effect(() => sctx.sidebarRightTabs.register({
							id, kind: "terrarium-task", priority: "extension", title: () => "Terrarium task",
							guide: [{ id: "open", order: 50, title: () => "Terrarium task", description: () => "Follow a Board task beside the chat" }],
						}), "terrarium: task tab type");
						sctx.effect(() => ctx.slots.inject("sidebar.right.pane.tab", () => ctx.slots.register({
							name: "sidebar.right.pane.tab", key: id,
						}, TaskTab)), "terrarium: task tab body");
						sctx.effect(() => {
							openTabFn = () => sctx.sidebarRight.openTab("terrarium-task");
							return () => { openTabFn = null; };
						}, "terrarium: open task tab");
					});
				}

				// Optional: "Make a task from this" on sessions and files in right-click menus.
				if (typeof ctx.inject === "function") {
					ctx.inject(["contextMenus"], (mctx) => {
						const make = (kind, titleOf, refOf) => mctx.effect(() => mctx.contextMenus.register({
							id: "terrarium.task-from-" + kind, target: kind, order: 900,
							resolve: (t) => [{ id: "new-task", label: "Make a task from this", run: () => {
								boardSet({ newTask: { title: titleOf(t), attachments: [{ name: titleOf(t), ref: refOf(t) }] }, solar: false });
								goToPanel("terrarium-board");
							} }],
						}), "terrarium: make a task from a " + kind);
						make("session", (t) => t.displayTitle || "Session", (t) => "dsh session " + t.sessionId);
						make("file", (t) => String(t.path).split(/[\\/]/).pop(), (t) => t.path);
					});
				}

				// Optional: when the workspace service is there, "Open chat" jumps straight to the session.
			if (typeof ctx.inject === "function") {
				ctx.inject(["uiWorkspace"], (wctx) => {
					wctx.effect(() => {
						openSessionFn = (id) => wctx.uiWorkspace.openSession(id);
						return () => { openSessionFn = null; };
					}, "terrarium: open sessions");
				});
			}
		}

		exports.parseQuick = parseQuick;
		exports.apply = apply;
		exports.inject = inject;
		return module.exports;
	},
});
