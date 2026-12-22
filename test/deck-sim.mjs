/**
 * Stream Deck simulado: habla el protocolo WebSocket de la app con el plugin compilado (bin/plugin.js).
 * Órdenes por HTTP en :18600 — /down?k=S /up?k=S /keys — para probar pulsaciones sin el dispositivo.
 *   node test/deck-sim.mjs [puerto-de-hooks]
 */
import { spawn } from "node:child_process";
import http from "node:http";
import path from "node:path";
import { WebSocketServer } from "ws";

const hookPort = Number(process.argv[2]) || 17875;
const dir = path.resolve(import.meta.dirname, "../com.aldomacias.claude-deck.sdPlugin");
const id = "com.aldomacias.claude-deck";
const keys = {
	S: { action: `${id}.session`, settings: { slot: 1 }, col: 0 },
};
const seen = {};
let sock;
const send = (event, k, extra = {}) =>
	sock.send(JSON.stringify({ event, context: k, device: "dev", action: keys[k].action, payload: { controller: "Keypad", coordinates: { column: keys[k].col, row: 0 }, isInMultiAction: false, settings: keys[k].settings, resources: {}, state: 0, ...extra } }));

const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" }, () => {
	const info = { application: { font: "x", language: "en", platform: "mac", platformVersion: "15", version: "8.0.0" }, colors: {}, devicePixelRatio: 2, devices: [{ id: "dev", name: "MK.2", size: { columns: 5, rows: 3 }, type: 0 }], plugin: { uuid: id, version: "1" } };
	const child = spawn(process.execPath, ["bin/plugin.js", "-port", String(wss.address().port), "-pluginUUID", id, "-registerEvent", "registerPlugin", "-info", JSON.stringify(info)], { cwd: dir, stdio: "inherit" });
	child.on("exit", (c) => process.exit(c ?? 0));
	process.on("SIGTERM", () => child.kill());
});
wss.on("connection", (ws) => {
	sock = ws;
	ws.on("message", (m) => {
		const d = JSON.parse(m);
		if (d.event === "registerPlugin") for (const k of Object.keys(keys)) send("willAppear", k);
		if (d.event === "getGlobalSettings") ws.send(JSON.stringify({ event: "didReceiveGlobalSettings", id: d.id, payload: { settings: { permissions: true, port: hookPort } } }));
		if (d.event === "setImage") seen[d.context] = { ...seen[d.context], text: [...Buffer.from(d.payload.image.split(",")[1], "base64").toString().matchAll(/>([^<>]+)<\/text>/g)].map((x) => x[1]).join(" | ") };
		if (d.event === "showOk" || d.event === "showAlert") seen[d.context] = { ...seen[d.context], last: d.event };
	});
});
http.createServer((q, r) => {
	const u = new URL(q.url, "http://x");
	const k = u.searchParams.get("k");
	if (u.pathname === "/down") send("keyDown", k);
	if (u.pathname === "/up") send("keyUp", k);
	r.end(`${JSON.stringify(seen, null, 1)}\n`);
	for (const v of Object.values(seen)) delete v.last;
}).listen(18600, "127.0.0.1");
