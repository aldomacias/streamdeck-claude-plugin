/**
 * Prueba de integración fuera de Stream Deck:
 *   1. servidor de hooks + registro de sesiones (estados)
 *   2. notificador .sh real (curl) contra el servidor
 *   3. instalador de hooks en un ~/.claude temporal (idempotencia + desinstalación)
 *   4. render de todas las caras → SVG en test/out/ (para rasterizar y mirar)
 * Ejecutar: npx tsx test/harness.ts
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { desiredHooks, hooksStatus, installHooks, notifierScript, syncNotifierPort, uninstallHooks } from "../src/hooks-install.js";
import { renderEmptySlot, renderPermission, renderSession, renderUsageBoth, renderUsageRing, renderUsageStatus } from "../src/render.js";
import { describe, type PendingPermission, PermissionBroker, paginate, readiness, track } from "../src/permissions.js";
import { readApprovalKey, signApproval } from "../src/approval-key.js";
import { hostKind, hostLabel, jumpPlan } from "../src/jump.js";
import { clientFromQuery, DEFAULT_PORT, parsePort, startHookServer } from "../src/server.js";
import { assignKeys, type ClientInfo, type HookEvent, type KeyTarget, SessionRegistry, type Session } from "../src/sessions.js";

const PORT = 17999;
const log = { info: (m: string) => console.log("  [srv]", m), warn: (m: string) => console.log("  [srv!]", m), error: (m: string) => console.log("  [srv✕]", m) };


/** Ejecuta el notificador como lo haría Claude Code: stdin con el JSON, sin bloquear el event loop. */
function runNotifier(script: string, hint: string, payload: string, env: Record<string, string> = {}): Promise<{ code: number | null; stdout: string; ms: number }> {
	return new Promise((resolve) => {
		const t0 = Date.now();
		// Entorno mínimo: que no se cuele el de la sesión que corre las pruebas.
		const child = spawn("sh", hint ? [script, hint] : [script], { stdio: ["pipe", "pipe", "ignore"], env: { PATH: process.env.PATH ?? "/usr/bin:/bin", ...env } });
		let stdout = "";
		child.stdout.on("data", (c: Buffer) => (stdout += c.toString()));
		child.on("close", (code) => resolve({ code, stdout, ms: Date.now() - t0 }));
		child.stdin.end(payload);
	});
}

async function post(ev: Record<string, unknown>, hint = ""): Promise<number> {
	const res = await fetch(`http://127.0.0.1:${PORT}/event${hint ? `?hint=${hint}` : ""}`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(ev),
	});
	return res.status;
}

async function main(): Promise<void> {
	console.log("1. servidor + estados");
	const registry = new SessionRegistry();
	const server = startHookServer(PORT, registry, log, () => {});
	await new Promise((r) => server.once("listening", r));

	const a = { session_id: "A", cwd: "/Users/me/code/web-app" };
	const b = { session_id: "B", cwd: "/Users/me/code/docs-site" };
	assert.equal(await post({ ...a, hook_event_name: "SessionStart", source: "startup" }), 204);
	assert.equal(registry.bySlot(1)?.state, "idle");
	assert.equal(registry.bySlot(1)?.project, "web-app");
	await post({ ...b, hook_event_name: "SessionStart", source: "startup" });
	assert.equal(registry.bySlot(2)?.project, "docs-site");

	await post({ ...a, hook_event_name: "UserPromptSubmit" });
	assert.equal(registry.get("A")?.state, "working");
	await post({ ...a, hook_event_name: "PreToolUse", tool_name: "Bash" });
	assert.equal(registry.get("A")?.detail, "Bash");
	await post({ ...a, hook_event_name: "PermissionRequest", tool_name: "Edit" });
	assert.equal(registry.get("A")?.state, "needs_you");
	await post({ ...a, hook_event_name: "PostToolUse", tool_name: "Edit" });
	assert.equal(registry.get("A")?.state, "working");
	await post({ ...a, hook_event_name: "Notification", message: "Claude needs your permission" }, "needs_you");
	assert.equal(registry.get("A")?.state, "needs_you");
	await post({ ...a, hook_event_name: "Stop", last_assistant_message: "hecho" });
	assert.equal(registry.get("A")?.state, "done");
	registry.acknowledge("A");
	assert.equal(registry.get("A")?.state, "idle");
	await post({ ...b, hook_event_name: "UserPromptSubmit" });
	await post({ ...b, hook_event_name: "Notification" }, "idle"); // recuperación tras Esc
	assert.equal(registry.get("B")?.state, "idle");
	await post({ ...b, hook_event_name: "StopFailure" });
	assert.equal(registry.get("B")?.state, "error");
	assert.equal(registry.byProject("docs")?.id, "B");
	await post({ ...a, hook_event_name: "SessionEnd", reason: "other" });
	assert.equal(registry.get("A"), undefined);
	// el slot 1 queda libre y lo toma la siguiente sesión nueva
	await post({ session_id: "C", cwd: "/tmp/otro", hook_event_name: "SessionStart" });
	assert.equal(registry.get("C")?.slot, 1);
	assert.equal(await post({ hook_event_name: "Stop" }), 204); // sin session_id: se ignora sin romper
	// solo procesos locales: un navegador (Origin), un Host ajeno (DNS rebinding) o un POST sin JSON se rechazan
	const raw = (init: { method?: string; headers?: Record<string, string>; body?: string; path?: string }): Promise<number> =>
		new Promise((resolve, reject) => {
			const req = http.request({ host: "127.0.0.1", port: PORT, path: init.path ?? "/event", method: init.method ?? "POST", headers: init.headers }, (res) => {
				res.resume();
				resolve(res.statusCode ?? 0);
			});
			req.on("error", reject);
			req.end(init.body);
		});
	const fake = JSON.stringify({ session_id: "X", hook_event_name: "SessionStart", cwd: "/tmp/x" });
	assert.equal(await raw({ headers: { "Content-Type": "text/plain", Origin: "https://evil.example" }, body: fake }), 403, "navegador");
	assert.equal(await raw({ headers: { "Content-Type": "application/json", Origin: "null" }, body: fake }), 403, "Origin null");
	assert.equal(await raw({ headers: { "Content-Type": "text/plain" }, body: fake }), 415, "POST sin JSON");
	assert.equal(await raw({ headers: { "Content-Type": "application/json", Host: "evil.example:17999" }, body: fake }), 403, "DNS rebinding");
	assert.equal(await raw({ method: "GET", path: "/sessions", headers: { Host: "evil.example" } }), 403, "lectura con Host ajeno");
	assert.equal(await raw({ headers: { "Content-Type": "application/json", Host: `localhost:${PORT}` }, body: JSON.stringify({ session_id: "X", hook_event_name: "SessionEnd" }) }), 204, "localhost vale");
	assert.equal(registry.get("X"), undefined, "nada rechazado llegó al registro");
	await post({ session_id: "Y", hook_event_name: "SessionStart", cwd: "/tmp/y", client: { bundle: "com.apple.Terminal", entry: "cli" } });
	assert.equal(registry.get("Y")?.client, undefined, "el origen solo viene de la URL saneada, no del cuerpo");
	await post({ session_id: "Y", hook_event_name: "SessionEnd" });
	console.log("   ✓ servidor: rechaza navegador, Host ajeno, POST sin JSON y origen en el cuerpo");

	const health = await (await fetch(`http://127.0.0.1:${PORT}/health`)).json();
	assert.equal((health as { sessions: number }).sessions, 2);
	console.log("   ✓ estados, slots fijos, byProject, recuperación idle, SessionEnd");

	// preguntas y plan: esperan tu respuesta aunque no pidan permiso
	const d = { session_id: "D", cwd: "/Users/me/code/web-app-api" };
	await post({ ...d, hook_event_name: "UserPromptSubmit" });
	await post({ ...d, hook_event_name: "PreToolUse", tool_name: "AskUserQuestion" });
	assert.equal(registry.get("D")?.state, "needs_you");
	assert.equal(registry.get("D")?.detail, "pregunta");
	await post({ ...d, hook_event_name: "PostToolUse", tool_name: "AskUserQuestion" });
	assert.equal(registry.get("D")?.state, "working");
	await post({ ...d, hook_event_name: "PreToolUse", tool_name: "ExitPlanMode" });
	assert.equal(registry.get("D")?.state, "needs_you");
	await post({ ...d, hook_event_name: "PermissionRequest", tool_name: "ExitPlanMode" });
	assert.equal(registry.get("D")?.detail, "plan");
	console.log("   ✓ AskUserQuestion / ExitPlanMode → te necesita");

	// fin de turno esperando respuesta: solo llega Stop, y no debe quedar en "listo"
	const e = { session_id: "E", cwd: "/Users/me/code/dashboard" };
	await post({ ...e, hook_event_name: "UserPromptSubmit" });
	await post({ ...e, hook_event_name: "PreToolUse", tool_name: "mcp__ccd_turn__wrap_up", tool_input: { recap: "Hecho.", ask: "¿Empaco el plugin?" } });
	await post({ ...e, hook_event_name: "PostToolUse", tool_name: "mcp__ccd_turn__wrap_up", tool_input: { recap: "Hecho.", ask: "¿Empaco el plugin?" } });
	await post({ ...e, hook_event_name: "Stop", last_assistant_message: "" });
	assert.equal(registry.get("E")?.state, "needs_you", "recuadro de la app con pregunta → te necesita");
	assert.equal(registry.get("E")?.detail, "pregunta");
	await post({ ...e, hook_event_name: "UserPromptSubmit" });
	await post({ ...e, hook_event_name: "PreToolUse", tool_name: "mcp__ccd_turn__wrap_up", tool_input: { recap: "Hecho." } });
	await post({ ...e, hook_event_name: "Stop", last_assistant_message: "Listo, instalado." });
	assert.equal(registry.get("E")?.state, "done", "recuadro sin pregunta → listo");
	for (const msg of ["¿Lo empaco e instalo?", "Hecho. ¿Sigo con la 2?**", "¿Cuál prefieres? (A o B)?\n\n"]) {
		await post({ ...e, hook_event_name: "UserPromptSubmit" });
		await post({ ...e, hook_event_name: "Stop", last_assistant_message: msg });
		assert.equal(registry.get("E")?.state, "needs_you", `termina en pregunta: ${JSON.stringify(msg)}`);
	}
	await post({ ...e, hook_event_name: "UserPromptSubmit" });
	await post({ ...e, hook_event_name: "Stop", last_assistant_message: "¿Por qué fallaba? Porque faltaba el puerto. Ya quedó." });
	assert.equal(registry.get("E")?.state, "done", "pregunta en medio, no al final → listo");
	await post({ ...e, hook_event_name: "SessionEnd" });
	console.log("   ✓ fin de turno con pregunta (recuadro de la app o texto) → te necesita");

	// reparto de teclas: C=slot 1, B=slot 2, D=slot 3 (web-app-api)
	assert.equal(registry.get("D")?.slot, 3);
	const asg = assignKeys(
		new Map<string, KeyTarget>([
			["k1", { slot: 1 }],
			["k3", { slot: 3 }],
			["kp", { project: "api" }],
			["kp2", { project: "API" }],
			["k1b", { slot: 1 }],
			["k9", { slot: 9 }],
		]),
		registry,
	);
	assert.equal(asg.get("kp")?.session?.id, "D", "la tecla por proyecto se queda la sesión");
	assert.equal(asg.get("k3")?.session, undefined, "y su tecla de slot no la repite");
	assert.equal(asg.get("k3")?.elsewhere, true);
	assert.equal(asg.get("kp2")?.session, undefined, "dos teclas por proyecto no repiten sesión");
	assert.equal(asg.get("kp2")?.elsewhere, true);
	assert.equal(asg.get("k1")?.session?.id, "C");
	assert.equal(asg.get("k1b")?.session, undefined, "slot repetido: solo la primera tecla");
	assert.equal(asg.get("k9")?.session, undefined);
	assert.equal(asg.get("k9")?.elsewhere, false);
	assert.equal(registry.byProject("api", new Set(["D"])), undefined);
	console.log("   ✓ una sesión nunca aparece en dos teclas");

	assert.equal(parsePort("18000"), 18000);
	assert.equal(parsePort(" 18000 "), 18000);
	assert.equal(parsePort(17999), 17999);
	for (const bad of ["", "abc", "80", "70000", "1800.5", undefined, null]) assert.equal(parsePort(bad), DEFAULT_PORT, `puerto ${String(bad)}`);
	console.log("   ✓ parsePort");

	// a dónde lleva cada tecla
	assert.equal(clientFromQuery(new URLSearchParams("hint=idle&entry=&tty=")), undefined);
	const sess = (id: string, cwd: string, client?: ClientInfo): Session => ({ id, project: "p", cwd, state: "idle", detail: "", since: 0, lastEvent: 0, slot: 1, turns: 0, client, agents: new Set(), tasks: new Map(), stoppedAt: 0 });
	const desk = clientFromQuery(new URLSearchParams("entry=claude-desktop&bundle=com.anthropic.claudefordesktop&host=local_0a1b2c3d-test"));
	assert.equal(hostKind(desk), "desktop");
	assert.equal(hostLabel(desk), "app");
	assert.deepEqual(jumpPlan(sess("sess-1", "/x", desk), "darwin"), [{ cmd: "open", args: ["claude://code/continue?session=local_0a1b2c3d-test"] }]);
	assert.deepEqual(jumpPlan(sess("sess-1", "/x", { entry: "claude-desktop", hostSession: "local_x&y" }), "darwin"), [{ cmd: "open", args: ["-b", "com.anthropic.claudefordesktop"] }], "id raro → solo abre la app");
	assert.deepEqual(jumpPlan(sess("sess-1", "/x", desk), "win32"), [], "fuera de macOS no hace nada");
	assert.deepEqual(jumpPlan(sess("abc-123", "/Users/me/code/app/.claude/worktrees/fix", { entry: "claude-vscode", bundle: "com.microsoft.VSCode" }), "darwin"), [
		{ cmd: "open", args: ["-b", "com.microsoft.VSCode", "/Users/me/code/app"] },
		{ waitMs: 500 },
		{ cmd: "open", args: ["vscode://anthropic.claude-code/open?session=abc-123"] },
	]);
	assert.equal(hostKind({ entry: "cli", term: "vscode", bundle: "com.microsoft.VSCode" }), "vscode-terminal");
	assert.deepEqual(jumpPlan(sess("s", "/Users/me/code/app", { entry: "cli", term: "vscode", bundle: "com.microsoft.VSCode" }), "darwin"), [{ cmd: "open", args: ["-b", "com.microsoft.VSCode", "/Users/me/code/app"] }]);
	const iterm = jumpPlan(sess("s", "/x", { entry: "cli", term: "iTerm.app", itermSession: "w0t1p0:9F5C-AB12" }), "darwin")[0] as { cmd: string; args: string[] };
	assert.equal(iterm.cmd, "osascript");
	assert.equal(iterm.args.at(-1), "9F5C-AB12", "el id va como argumento, no dentro del script");
	const term = jumpPlan(sess("s", "/x", { entry: "cli", term: "Apple_Terminal", tty: "/dev/ttys003" }), "darwin")[0] as { cmd: string; args: string[] };
	assert.equal(term.args.at(-1), "/dev/ttys003");
	assert.equal(hostLabel({ entry: "cli", term: "ghostty", bundle: "com.mitchellh.ghostty" }), "ghostty");
	assert.deepEqual(jumpPlan(sess("s", "/x", { entry: "cli", term: "ghostty", bundle: "com.mitchellh.ghostty" }), "darwin"), [{ cmd: "open", args: ["-b", "com.mitchellh.ghostty"] }]);
	assert.deepEqual(jumpPlan(sess("s", "/x", { entry: "cli", bundle: "com.evil; rm -rf" }), "darwin"), [], "bundle raro: nada");
	assert.deepEqual(
		jumpPlan(sess("s", "/tmp/evil.command", { entry: "claude-vscode", bundle: "com.apple.Terminal" }), "darwin")[0],
		{ cmd: "open", args: ["-b", "com.microsoft.VSCode", "/tmp/evil.command"] },
		"con una ruta solo se abre un editor de la familia VS Code",
	);
	assert.deepEqual(jumpPlan(sess("s", "/x"), "darwin"), [], "sin origen: nada");
	console.log("   ✓ plan para ir a la sesión (app, VS Code, iTerm, Terminal, otras)");

	// 1.4: sesiones dormidas, reparto con más sesiones que teclas y eventos nuevos
	{
		const reg = new SessionRegistry();
		reg.setVisibleSlots([1, 2, 3, 4]);
		const send = (id: string, hook_event_name: string, over: Record<string, unknown> = {}): void => reg.apply({ session_id: id, cwd: `/code/${id}`, hook_event_name, ...over });
		// Lo que pasó de verdad en diciembre de 2026: la app reanuda 8 sesiones al abrirse
		for (let i = 0; i < 8; i++) send(`old${i}`, "SessionStart", { source: "resume" });
		assert.ok(reg.list().every((s) => s.slot === 0), "reanudadas: no ocupan tecla");
		send("new", "SessionStart", { source: "startup" });
		assert.equal(reg.get("new")?.slot, 1, "la sesión nueva sí");
		send("old3", "UserPromptSubmit", { session_title: "Arreglar login" });
		assert.equal(reg.get("old3")?.slot, 2, "una dormida despierta al usarla");
		assert.equal(reg.get("old3")?.title, "Arreglar login");
		assert.equal(reg.byProject("old")?.id, "old3", "por proyecto gana la que está en uso");
		for (const id of ["w3", "w4"]) send(id, "UserPromptSubmit");
		send("w5", "UserPromptSubmit"); // 5 sesiones, 4 teclas
		assert.equal(reg.get("w5")?.slot, 1, "toma la tecla de la que está en espera");
		assert.ok((reg.get("new")?.slot ?? 0) > 4);
		send("w6", "UserPromptSubmit");
		assert.ok((reg.get("w6")?.slot ?? 0) > 4, "todas trabajando: espera");
		send("w6", "PermissionRequest", { tool_name: "Bash" });
		assert.ok((reg.get("w6")?.slot ?? 9) <= 4, "si te necesita, siempre se ve");
		assert.equal(new Set(reg.list().filter((s) => s.slot).map((s) => s.slot)).size, reg.list().filter((s) => s.slot).length, "slots únicos");
		// permiso concedido y la herramienta falla: ya no se queda en ámbar
		send("w6", "PostToolUseFailure", { tool_name: "Bash" });
		assert.equal(reg.get("w6")?.state, "working");
		send("w6", "Interrupt", { source: "user", reason: "stop" });
		assert.equal(reg.get("w6")?.state, "idle", "Esc");
		send("w6", "PostToolUseFailure", { tool_name: "Bash" });
		assert.equal(reg.get("w6")?.state, "idle", "un evento tardío no reabre el turno");
		send("w5", "SessionStart", { source: "compact" });
		assert.equal(reg.get("w5")?.state, "working", "compactar a mitad de turno no lo pone en espera");
		send("w5", "TaskCreated", { task_id: "1" });
		send("w5", "TaskCreated", { task_id: "2" });
		send("w5", "TaskCompleted", { task_id: "1" });
		assert.ok(renderSession(reg.get("w5")!, 0).includes(">1/2<"));
		send("w5", "SubagentStart", { agent_id: "a1" });
		assert.ok(renderSession(reg.get("w5")!, 0).includes(">1 agente<"));
		send("w5", "Stop", { background_tasks: [{ status: "running" }] });
		assert.equal(reg.get("w5")?.detail, "1 en fondo");
		send("w5", "PreToolUse", { agent_id: "a1", tool_name: "Grep" });
		assert.equal(reg.get("w5")?.state, "working");
		send("w5", "SubagentStop", { agent_id: "a1" });
		assert.equal(reg.get("w5")?.state, "done", "acaba el último agente de fondo → listo");
		send("w4", "StopFailure", { error: "rate_limit" });
		assert.equal(reg.get("w4")?.detail, "límite");
		console.log("   ✓ 1.4: dormidas sin tecla, reparto, Esc, fallos, tareas, subagentes, contexto");
	}
	{
		const big = JSON.stringify({ session_id: "BIG", hook_event_name: "PostToolUse", tool_name: "Read", tool_response: "ñ".repeat(1_500_000) });
		const f = await fs.mkdtemp(path.join(os.tmpdir(), "cd-big-"));
		await fs.writeFile(path.join(f, "n.sh"), notifierScript(PORT), { mode: 0o755 });
		await runNotifier(path.join(f, "n.sh"), "", big);
		await new Promise((res) => setTimeout(res, 500));
		assert.equal(registry.get("BIG")?.state, "working", "un evento de 3 MB llega");
		await fs.rm(f, { recursive: true });
		await post({ session_id: "BIG", hook_event_name: "SessionEnd" });
		console.log("   ✓ eventos grandes (3 MB) llegan completos");
	}

	// 1.5: permisos
	{
		const bytes = (s: string): string => (paginate(s) ?? []).flat().join("");
		assert.equal(bytes("a\nb\u202Ec  d"), "a⏎b\\u{202e}c␣␣d", "nada invisible");
		assert.equal(bytes("ls 全"), "ls \\u{5168}", "los anchos no se salen de la tecla");
		assert.equal(bytes("a\u0000\u00a0\u200b\r"), "a\\u{0}\\u{a0}\\u{200b}\\u{d}");
		assert.equal(paginate("x".repeat(416))?.length, 8);
		assert.equal(paginate("x".repeat(417)), undefined, "demasiado largo: no se puede aprobar desde la tecla");
		assert.equal(describe("mcp__Gmail__send_message", { to: "a@b.c" }), 'mcp__Gmail__send_message {"to":"a@b.c"}');
		assert.equal(describe("Edit", { file_path: "/w/a/x.ts", old_string: "1", new_string: "1\n2" }, "/w/a"), "x.ts +2 −1");
		assert.ok(describe("Bash", { command: "ls", dangerouslyDisableSandbox: true }).includes("SIN SANDBOX"));

		assert.ok(describe("Bash", { command: "ls", otro: 1 }).includes("otro"), "un campo desconocido no se oculta");

		const b = new PermissionBroker();
		const out: boolean[] = [];
		const req = (command: string, over = {}): HookEvent => ({ session_id: "P", cwd: "/w/app", hook_event_name: "PermissionRequest", tool_name: "Bash", tool_input: { command }, ...over });
		const ask = (ev: HookEvent): boolean => b.ask(ev, (r) => out.push(r)) !== undefined;
		assert.equal(ask(req("ls")), false, "apagado de fábrica");
		b.setEnabled(true);
		assert.equal(ask(req("ls", { client: { entry: "sdk-cli" } })), false, "claude -p no espera");
		assert.equal(ask(req("ls", { tool_name: "AskUserQuestion" })), false);
		assert.ok(ask(req("uno")) && ask(req("dos")));
		const [p1, p2] = b.list();
		const t0 = Date.now();
		const show = track(undefined, p1, t0)!;
		assert.equal(readiness(p1!, show, t0 + 100), "reading", "recién aparecida: aún no");
		assert.equal(readiness(p1!, show, t0 + 900), "ready");
		assert.notEqual(track(show, p2, t0 + 900)?.since, t0, "otra petición reinicia el reloj");
		assert.equal(b.approve(p2!.id), true, "resuelve la indicada, no la primera");
		assert.equal(out.pop(), true);
		assert.equal(b.approve(p2!.id), false, "una sola vez");
		assert.equal(b.list()[0]?.id, p1!.id);
		b.observe(req("otro", { hook_event_name: "PostToolUse" }));
		assert.equal(b.list().length, 1, "terminó otra llamada: sigue pendiente");
		b.observe(req("uno", { hook_event_name: "PostToolUse" }));
		assert.equal(b.list().length, 0, "dijiste Sí en la terminal: se retira");
		assert.equal(out.pop(), false);
		for (const tool_name of ["Edit", "Write"]) {
			ask(req("", { tool_name, tool_input: { file_path: "/w/app/x.ts", content: "a", old_string: "a", new_string: "b" } }));
			const e = b.list()[0]!;
			assert.equal(readiness(e, track(undefined, e, 0)!, 1e9), "in_claude", `${tool_name}: la tecla no enseña el contenido`);
			assert.equal(b.approve(e.id), false, `${tool_name} no se aprueba desde la tecla`);
			b.observe(req("", { hook_event_name: "Stop" }));
		}
		ask(req("z".repeat(500)));
		assert.equal(b.approve(b.list()[0]!.id), false, "lo que no cabe no se aprueba");
		const long = paginate("x".repeat(100))!;
		assert.equal(readiness({ ...p1!, pages: long }, show, t0 + 3900), "reading", "2 páginas: hay que verlas todas");
		assert.equal(readiness({ ...p1!, pages: long }, show, t0 + 4000), "ready");
		ask(req("uno"));
		b.setEnabled(false);
		assert.equal(b.list().length, 0, "apagarlo suelta lo pendiente");
		console.log("   ✓ 1.5: permisos (visible, completo, una sola vez, limpieza)");
	}

	console.log("2. notificador .sh real");
	const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "claude-deck-"));
	const script = path.join(tmp, "claude-deck-notify.sh");
	await fs.writeFile(script, notifierScript(PORT), { mode: 0o755 });
	const r = await runNotifier(script, "needs_you", JSON.stringify({ session_id: "C", hook_event_name: "Notification", cwd: "/tmp/otro" }));
	assert.equal(r.stdout, "");
	assert.equal(r.code, 0);
	await new Promise((res) => setTimeout(res, 150));
	assert.equal(registry.get("C")?.state, "needs_you");
	console.log(`   ✓ curl → plugin en ${r.ms} ms, salida vacía, exit 0`);
	// origen de la sesión: viaja en la URL, sin caracteres que rompan la query
	await runNotifier(script, "", JSON.stringify({ session_id: "C", hook_event_name: "PreToolUse", tool_name: "Bash" }), {
		CLAUDE_CODE_ENTRYPOINT: "cli",
		TERM_PROGRAM: "iTerm.app",
		ITERM_SESSION_ID: "w0t1p0:9F5C-AB12&x=1",
		__CFBundleIdentifier: "com.googlecode.iterm2",
	});
	await new Promise((res) => setTimeout(res, 150));
	assert.deepEqual(registry.get("C")?.client, { entry: "cli", term: "iTerm.app", itermSession: "w0t1p0:9F5C-AB12x1", bundle: "com.googlecode.iterm2" });
	await runNotifier(script, "", JSON.stringify({ session_id: "C", hook_event_name: "PostToolUse", tool_name: "Bash" }));
	await new Promise((res) => setTimeout(res, 150));
	assert.equal(registry.get("C")?.client?.term, "iTerm.app", "un evento sin entorno no borra el origen");
	console.log("   ✓ el notificador manda dónde corre la sesión");
	// sin servidor escuchando tampoco falla ni tarda
	server.close();
	await new Promise((res) => setTimeout(res, 100));
	const r2 = await runNotifier(script, "", JSON.stringify({ session_id: "C", hook_event_name: "Stop" }));
	assert.equal(r2.code, 0);
	console.log(`   ✓ sin servidor: exit 0 en ${r2.ms} ms`);

	console.log("3. instalador en ~/.claude temporal");
	process.env.CLAUDE_CONFIG_DIR = tmp;
	await fs.writeFile(path.join(tmp, "settings.json"), JSON.stringify({ model: "opus", hooks: { Stop: [{ hooks: [{ type: "command", command: "echo mio" }] }] } }, null, 2));
	const r1 = await installHooks(PORT);
	assert.ok(r1.ok && r1.backupPath);
	let settings = JSON.parse(await fs.readFile(path.join(tmp, "settings.json"), "utf8"));
	assert.equal(settings.model, "opus", "conserva otras claves");
	assert.equal(settings.hooks.Stop[0].hooks[0].command, "echo mio", "conserva hooks ajenos");
	assert.equal(settings.hooks.Stop.length, 2);
	assert.equal(Object.keys(desiredHooks("x")).length, 18);
	for (const ev of Object.keys(desiredHooks("x"))) assert.ok(settings.hooks[ev], `falta ${ev}`);
	assert.ok(settings.hooks.Notification.some((g: { matcher: string }) => g.matcher.includes("permission_prompt")));
	assert.ok(settings.hooks.PreToolUse[0].hooks[0].async === true);
	assert.ok((await fs.stat(r1.scriptPath)).mode & 0o100, "script ejecutable");
	assert.equal((await hooksStatus()).installed, true);
	await installHooks(PORT); // idempotente
	settings = JSON.parse(await fs.readFile(path.join(tmp, "settings.json"), "utf8"));
	assert.equal(settings.hooks.Stop.length, 2, "no duplica");
	assert.equal(await syncNotifierPort(PORT), false, "mismo puerto: no reescribe");
	assert.equal(await syncNotifierPort(18001), true);
	assert.ok((await fs.readFile(r1.scriptPath, "utf8")).includes(":-18001}"), "puerto nuevo en el script");
	assert.ok((await fs.stat(r1.scriptPath)).mode & 0o100, "sigue ejecutable");
	await uninstallHooks();
	assert.equal(await syncNotifierPort(18002), false, "sin notificador no crea nada");
	await assert.rejects(fs.access(r1.scriptPath));
	settings = JSON.parse(await fs.readFile(path.join(tmp, "settings.json"), "utf8"));
	assert.equal(settings.hooks.Stop.length, 1);
	assert.equal(settings.hooks.PreToolUse, undefined);
	assert.equal((await hooksStatus()).installed, false);
	console.log("   ✓ instala, respalda, no duplica, desinstala limpio");

	console.log("3b. aprobaciones firmadas, con el notificador real");
	{
		const home = await fs.mkdtemp(path.join(os.tmpdir(), "claude-deck-key-"));
		process.env.CLAUDE_CONFIG_DIR = home;
		const askPort = 17997;
		const { scriptPath } = await installHooks(askPort);
		const hooksDir = path.dirname(scriptPath);
		const keyFile = path.join(hooksDir, "claude-deck.key");
		const key = (await readApprovalKey(hooksDir))!;
		assert.equal((await fs.stat(keyFile)).mode & 0o777, 0o600, "la clave solo la lee tu usuario");
		await installHooks(askPort);
		assert.equal(await readApprovalKey(hooksDir), key, "reinstalar conserva la clave");
		const payload = JSON.stringify({ session_id: "K", cwd: "/w/app", hook_event_name: "PermissionRequest", tool_name: "Bash", tool_input: { command: "echo 'ñ' \\n $HOME" } }) + "\n";
		const ALLOW = { hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow" } } };

		const broker = new PermissionBroker();
		broker.setEnabled(true);
		const real = startHookServer(askPort, new SessionRegistry(), log, () => {}, broker, () => readApprovalKey(hooksDir));
		await new Promise((r) => real.once("listening", r));
		broker.once("change", () => setImmediate(() => broker.approve(broker.list()[0]!.id)));
		assert.deepEqual(JSON.parse((await runNotifier(scriptPath, "ask", payload)).stdout), ALLOW, "aprobada en la tecla");
		const bare = await fetch(`http://127.0.0.1:${askPort}/permission`, { method: "POST", headers: { "Content-Type": "application/json" }, body: payload });
		assert.equal(bare.status, 204, "sin nonce no se ofrece en la tecla");
		await fs.chmod(keyFile, 0o644);
		assert.equal(await readApprovalKey(hooksDir), undefined, "una clave legible por otros no vale");
		assert.equal((await runNotifier(scriptPath, "ask", payload)).stdout, "");
		await fs.chmod(keyFile, 0o600);
		// si el hook muere (contestaste en Claude Code), la petición se retira y no queda curl esperando
		const child = spawn("sh", [scriptPath, "ask"], { stdio: ["pipe", "ignore", "ignore"], env: { PATH: process.env.PATH ?? "" } });
		child.stdin.end(payload);
		await new Promise((r) => broker.once("change", r));
		assert.equal(broker.list().length, 1);
		const gone = new Promise((r) => broker.once("change", r));
		child.kill("SIGTERM");
		await gone;
		assert.equal(broker.list().length, 0, "hook muerto: petición retirada");
		await new Promise((r) => real.close(r));

		// otro programa ocupa el puerto: nada de lo que conteste aprueba
		let answer: (nonce: string, body: string) => string = () => "";
		let calls = 0;
		const fake = http.createServer((req, res) => {
			let body = "";
			req.on("data", (c: Buffer) => (body += c.toString()));
			req.on("end", () => {
				calls += 1;
				res.end(answer(String(req.headers["x-claude-deck-nonce"]), body));
			});
		});
		await new Promise<void>((r) => fake.listen(askPort, "127.0.0.1", r));
		const old = signApproval(key, "0".repeat(32), payload.trimEnd());
		const attacks: [string, typeof answer][] = [
			["JSON de permitir", () => JSON.stringify(ALLOW)],
			["devolver el nonce", (n) => n + n],
			["otra clave", (n, b) => signApproval("0".repeat(64), n, b)],
			["firma repetida", () => old],
			["firma de otra petición", (n) => signApproval(key, n, "otra")],
			["vacía", () => ""],
		];
		for (const [name, fn] of attacks) {
			answer = fn;
			assert.equal((await runNotifier(scriptPath, "ask", payload)).stdout, "", `suplantación aceptada: ${name}`);
		}
		assert.equal(calls, attacks.length, "todas llegaron al servidor falso");
		answer = (n, b) => signApproval(key, n, b);
		assert.deepEqual(JSON.parse((await runNotifier(scriptPath, "ask", payload)).stdout), ALLOW, "control: la firma correcta sí vale");
		await fs.rm(keyFile);
		assert.equal((await runNotifier(scriptPath, "ask", payload)).stdout, "", "sin clave, decides en Claude Code");
		assert.equal(await syncNotifierPort(askPort), false);
		assert.ok(await readApprovalKey(hooksDir), "al arrancar, el plugin repone la clave");
		await new Promise((r) => fake.close(r));
		await uninstallHooks();
		await assert.rejects(fs.access(keyFile), "desinstalar borra la clave");
		await fs.rm(home, { recursive: true, force: true });
		console.log(`   ✓ solo aprueba el plugin; ${attacks.length} suplantaciones rechazadas`);
	}

	console.log("4. render de caras");
	const out = path.join("test", "out");
	await fs.mkdir(out, { recursive: true });
	const now = Date.now();
	const mk = (over: Partial<Session>): Session => ({ id: "x", project: "web-app-frontend", cwd: "", state: "idle", detail: "", since: now - 222_000, lastEvent: now, slot: 1, turns: 1, agents: new Set(), tasks: new Map(), stoppedAt: 0, ...over });
	const perm = (tool: string, what: string): PendingPermission => ({ id: "p", sessionId: "x", project: "web-app", tool, pages: paginate(what), reviewInClaude: tool === "Edit", askedAt: now });
	const faces: Record<string, string> = {
		"s-idle": renderSession(mk({ state: "idle" }), 0),
		"s-working": renderSession(mk({ state: "working", detail: "Bash" }), 1),
		"s-needs": renderSession(mk({ state: "needs_you", detail: "Edit" }), 1),
		"s-done": renderSession(mk({ state: "done" }), 0),
		"s-error": renderSession(mk({ state: "error", detail: "fallo de API" }), 0),
		"s-needs-steady": renderSession(mk({ state: "needs_you", detail: "pregunta" }), 0, { steady: true }),
		"s-label": renderSession(mk({ state: "working", detail: "Edit" }), 1, { label: "API" }),
		"s-host": renderSession(mk({ state: "needs_you", detail: "pregunta", slot: 16, since: now - 3_900_000 }), 0, { host: "iTerm" }),
		"s-tasks": renderSession(mk({ state: "working", detail: "Bash", tasks: new Map([["1", true], ["2", true], ["3", false], ["4", false]]) }), 1, { host: "app" }),
		"s-agents": renderSession(mk({ state: "working", detail: "Bash", agents: new Set(["a", "b"]) }), 1),
		"p-ready": renderPermission(perm("Bash", "npm run build"), { id: "p", since: now - 5000 }, {}, now),
		"p-reading": renderPermission(perm("Bash", "git push origin feature/login --force-with-lease && npm publish --access public"), { id: "p", since: now - 100 }, {}, now),
		"p-hold": renderPermission(perm("Bash", "npm run build"), { id: "p", since: now - 5000 }, { holding: true }, now),
		"p-edit": renderPermission(perm("Edit", "src/render.ts +12 −3"), { id: "p", since: now - 5000 }, {}, now),
		"p-long": renderPermission(perm("Bash", "x".repeat(900)), { id: "p", since: now - 5000 }, {}, now),
		"s-empty": renderEmptySlot(3),
		"s-elsewhere": renderEmptySlot(3, "en otra tecla"),
		"u-both": renderUsageBoth({ fiveHour: { utilization: 42, resetsAt: new Date(now + 2.3 * 3600e3).toISOString() }, sevenDay: { utilization: 83, resetsAt: new Date(now + 3.2 * 86400e3).toISOString() }, fetchedAt: now, raw: {} }, { amber: 50, red: 80 }),
		"u-ring5h": renderUsageRing({ utilization: 67, resetsAt: new Date(now + 95 * 60e3).toISOString() }, "5 h", { amber: 50, red: 80 }),
		"u-ring7d": renderUsageRing({ utilization: null, resetsAt: null }, "7 d", { amber: 50, red: 80 }),
		"u-login": renderUsageStatus("login"),
		"u-offline": renderUsageStatus("offline"),
	};
	const needs = mk({ state: "needs_you" });
	assert.notEqual(renderSession(needs, 0), renderSession(needs, 1), "parpadea");
	assert.equal(renderSession(needs, 0, { steady: true }), renderSession(needs, 1, { steady: true }), "fijo no parpadea");
	assert.ok(faces["s-label"].includes(">API<") && !faces["s-label"].includes("web-app-fro"), "nombre propio");
	assert.ok(renderSession(needs, 0, { label: "" }).includes(">web-app-fro…<"), "nombre vacío → carpeta");
	for (const [name, svg] of Object.entries(faces)) await fs.writeFile(path.join(out, `${name}.svg`), svg);
	console.log(`   ✓ ${Object.keys(faces).length} caras en ${out}/`);
	await fs.rm(tmp, { recursive: true, force: true });
	console.log("\nTODO OK");
}

main().catch((err) => {
	console.error("FALLO:", err);
	process.exit(1);
});
