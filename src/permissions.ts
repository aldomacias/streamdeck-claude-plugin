import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import path from "node:path";
import type { HookEvent } from "./sessions.js";

/** Caracteres por línea, líneas por página y páginas que caben en una tecla. */
const COLS = 13;
const ROWS = 4;
const MAX_PAGES = 8;
/** Las teclas se repintan cada segundo: con 2 s, cada página se pinta al menos una vez. */
export const PAGE_MS = 2000;
/** Lo mínimo que una petición tiene que llevar a la vista: evita aprobar otra que apareció justo al pulsar. */
export const SETTLE_MS = 800;
/** Un poco menos que el timeout del hook (600 s): pasado esto se contesta solo en Claude Code. */
const EXPIRE_MS = 570_000;

/** Necesitan una respuesta tuya, no un sí o un no. */
const NEEDS_ANSWER = new Set(["AskUserQuestion", "ExitPlanMode"]);

/** La tecla solo resume qué archivo tocan, no el contenido: se revisan y aprueban en Claude Code. */
const REVIEW_IN_CLAUDE = new Set(["Edit", "Write"]);

/** Campos de Bash que la tecla enseña o que no cambian lo que se ejecuta. Con cualquier otro, se muestra todo. */
const BASH_FIELDS = new Set(["command", "description", "timeout", "run_in_background", "dangerouslyDisableSandbox"]);

export interface PendingPermission {
	id: string;
	sessionId: string;
	project: string;
	tool: string;
	/** Lo que se pide, partido en páginas. `undefined` = no cabe: hay que verlo en Claude Code. */
	pages?: string[][];
	/** La tecla no lo enseña todo: se ve aquí, pero se aprueba en Claude Code. */
	reviewInClaude?: boolean;
	askedAt: number;
}

interface Entry extends PendingPermission {
	inputKey: string;
	agentId?: string;
	timer: NodeJS.Timeout;
	/** Responde al hook que espera; `false` = sin decisión, decides en Claude Code. */
	reply: (approved: boolean) => void;
}

/**
 * Peticiones de permiso que esperan respuesta. Cada una vive lo que la conexión HTTP de su hook, y la
 * decisión solo puede salir de una tecla: ningún endpoint del servidor aprueba nada.
 */
export class PermissionBroker extends EventEmitter {
	/** Apagado de fábrica: se activa en el inspector. */
	enabled = false;
	private readonly entries = new Map<string, Entry>();

	setEnabled(on: boolean): void {
		if (on === this.enabled) return;
		this.enabled = on;
		if (!on) for (const e of [...this.entries.values()]) this.close(e, false);
		this.emit("change");
	}

	/** Registra la petición. Devuelve cómo cancelarla (el hook murió), o `undefined` si no la atendemos. */
	ask(ev: HookEvent, reply: (approved: boolean) => void): (() => void) | undefined {
		const tool = String(ev.tool_name ?? "");
		// claude -p y el SDK: nadie mira un diálogo, y esperar aquí frenaría un script desatendido.
		const unattended = ev.client?.entry?.startsWith("sdk") === true;
		if (!this.enabled || !ev.session_id || !tool || unattended || NEEDS_ANSWER.has(tool)) return undefined;
		const id = randomUUID();
		const entry: Entry = {
			id,
			sessionId: ev.session_id,
			project: path.basename(ev.cwd ?? "") || "claude",
			tool: tool.startsWith("mcp__") ? (tool.split("__").pop() ?? tool) : tool,
			pages: paginate(describe(tool, ev.tool_input, ev.cwd)),
			reviewInClaude: REVIEW_IN_CLAUDE.has(tool),
			askedAt: Date.now(),
			inputKey: inputKey(ev),
			agentId: ev.agent_id,
			timer: setTimeout(() => this.close(entry, false), EXPIRE_MS),
			reply,
		};
		entry.timer.unref();
		this.entries.set(id, entry);
		this.emit("change");
		return () => this.close(entry, false);
	}

	/** La más antigua primero. */
	list(): PendingPermission[] {
		return [...this.entries.values()];
	}

	forSession(sessionId: string | undefined): PendingPermission | undefined {
		return this.list().find((p) => p.sessionId === sessionId);
	}

	/** Aprueba esa petición y ninguna otra. `false` si ya no estaba pendiente o no cabe en la tecla. */
	approve(id: string): boolean {
		const entry = this.entries.get(id);
		if (!entry?.pages || entry.reviewInClaude) return false;
		this.close(entry, true);
		this.emit("resolved", entry.sessionId);
		return true;
	}

	/**
	 * Si contestas "Sí" en Claude Code, el hook sigue vivo sin que nadie lo escuche: se retira la petición
	 * cuando esa misma llamada termina, o cuando el turno se cierra.
	 */
	observe(ev: HookEvent): void {
		const name = ev.hook_event_name ?? "";
		const mine = [...this.entries.values()].filter((e) => e.sessionId === ev.session_id);
		if (mine.length === 0) return;
		if (name === "SessionEnd" || name === "UserPromptSubmit") {
			for (const e of mine) this.close(e, false);
		} else if (name === "Stop" || name === "StopFailure" || name === "Interrupt") {
			for (const e of mine) if (!e.agentId) this.close(e, false);
		} else if (name === "SubagentStop") {
			for (const e of mine) if (e.agentId === ev.agent_id) this.close(e, false);
		} else if (name === "PostToolUse" || name === "PostToolUseFailure" || name === "PermissionDenied") {
			const key = inputKey(ev);
			const e = mine.find((m) => m.inputKey === key);
			if (e) this.close(e, false);
		}
	}

	private close(entry: Entry, approved: boolean): void {
		if (!this.entries.delete(entry.id)) return;
		clearTimeout(entry.timer);
		entry.reply(approved);
		this.emit("change");
	}
}

function inputKey(ev: HookEvent): string {
	return `${ev.agent_id ?? ""}|${ev.tool_name}|${JSON.stringify(ev.tool_input ?? null)}`;
}

/** Qué se está pidiendo, en una línea. Lo que no se conoce se enseña entero: nombre completo y JSON. */
export function describe(tool: string, input: unknown, cwd = ""): string {
	const i = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
	const str = (v: unknown): string => (typeof v === "string" ? v : "");
	const lines = (v: unknown): number => (str(v) ? str(v).split("\n").length : 0);
	const rel = (p: string): string => (cwd && p.startsWith(`${cwd}/`) ? p.slice(cwd.length + 1) : p);
	if (tool === "Bash" && str(i.command) && Object.keys(i).every((k) => BASH_FIELDS.has(k))) return str(i.command) + (i.dangerouslyDisableSandbox === true ? " [SIN SANDBOX]" : "") + (i.run_in_background === true ? " [en fondo]" : "");
	if (tool === "Write" && str(i.file_path)) return `${rel(str(i.file_path))} (${lines(i.content)} líneas)`;
	if (tool === "Edit" && str(i.file_path)) return `${rel(str(i.file_path))} +${lines(i.new_string)} −${lines(i.old_string)}${i.replace_all === true ? " (todas)" : ""}`;
	return `${tool} ${JSON.stringify(input ?? {})}`;
}

/** Parte el texto en páginas de tecla; `undefined` si no cabe entero. */
export function paginate(raw: string): string[][] | undefined {
	const chars = [...visible(raw)];
	if (chars.length === 0 || chars.length > COLS * ROWS * MAX_PAGES) return undefined;
	const rows: string[] = [];
	for (let i = 0; i < chars.length; i += COLS) rows.push(chars.slice(i, i + COLS).join(""));
	const pages: string[][] = [];
	for (let i = 0; i < rows.length; i += ROWS) pages.push(rows.slice(i, i + ROWS));
	return pages;
}

/**
 * Nada invisible ni que se salga de la tecla: saltos, controles, marcas que invierten el texto y todo carácter
 * que no sea latino de ancho normal se muestran como código.
 */
function visible(s: string): string {
	return s
		.normalize("NFC")
		.replace(/[^\x20-\x7e\u00a1-\u00ac\u00ae-\u017f\n\t−–—…“”‘’•→]/gu, (c) => `\\u{${c.codePointAt(0)!.toString(16)}}`)
		.replace(/\n/g, "⏎")
		.replace(/\t/g, "⇥")
		.replace(/ {2,}/g, (m) => "␣".repeat(m.length));
}

/** Qué petición lleva a la vista una tecla y desde cuándo. */
export interface Showing {
	id: string;
	since: number;
}

export function track(prev: Showing | undefined, p: PendingPermission | undefined, now = Date.now()): Showing | undefined {
	if (!p) return undefined;
	return prev?.id === p.id ? prev : { id: p.id, since: now };
}

export type Readiness = "ready" | "reading" | "in_claude";

/** ¿Se puede aprobar ya? Solo cuando la tecla ha mostrado la petición completa. */
export function readiness(p: PendingPermission, showing: Showing, now = Date.now()): Readiness {
	if (!p.pages || p.reviewInClaude) return "in_claude";
	const need = p.pages.length > 1 ? p.pages.length * PAGE_MS : SETTLE_MS;
	return now - showing.since >= need ? "ready" : "reading";
}

export function pageIndex(p: PendingPermission, showing: Showing, now = Date.now()): number {
	return p.pages ? Math.floor(Math.max(0, now - showing.since) / PAGE_MS) % p.pages.length : 0;
}
