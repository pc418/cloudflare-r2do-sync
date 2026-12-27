import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { loadWorkerDeployConfig } from "../worker-config.mjs";

const mode = process.env.MODE;
const vault = mode === "default" ? loadWorkerDeployConfig() : { scriptName: "notes", bucket: "notes" };
const lock = mode === "default" ? "DEPLOY-CREDENTIALS.txt.lock" : "DEPLOY-CREDENTIALS.notes.txt.lock";
const locked = () => assert.ok(fs.existsSync(lock), "deployment lock released early");
const rename = fs.renameSync;
fs.renameSync = (...args) => {
  locked();
  if (mode === "record-failure") throw new Error("disk full");
  return rename(...args);
};
syncBuiltinESMExports();
const snapshot = JSON.parse(fs.readFileSync("snapshot.json"));
const tokens = [];
function pair(prefix) {
  tokens.push({ id: `${prefix}-r`, scopes: ["read"] }, { id: `${prefix}-w`, scopes: ["sync"] });
}
if (mode !== "revoked") pair("old");
if (mode === "retry") pair("new");
const installedDir = fs.existsSync("uploaded-dir") ? fs.readFileSync("uploaded-dir", "utf8") :
  mode === "record-failure" ? ".obsidian" : ".custom";
let bindings = [{ name: "VAULT_CONFIG_DIR", text: installedDir }];
const result = (value) => Response.json({ result: value });
globalThis.fetch = async (url, { method = "GET", body, headers } = {}) => {
  locked();
  if (method !== "GET") fs.appendFileSync("mutations", method + " " + new URL(url).pathname + "\n");
  const { pathname } = new URL(url);
  const route = pathname.replace(/^\/client\/v4\/accounts\/a{32}/, "");
  switch (`${method} ${route}`) {
    case "GET /workers/subdomain": return result({ subdomain: "team" });
    case `GET /workers/scripts/${vault.scriptName}/settings`:
      if (mode === "absent") return Response.json({}, { status: 404 });
      return result({ bindings: [{ name: "VAULT", type: "r2_bucket", bucket_name: mode === "other-bucket" ? "other" : vault.bucket }] });
    case "GET /workers/scripts/notes-agent/settings": return result({ bindings });
    case "GET /workers/scripts/notes-agent/secrets": return result([{ name: "SYNC_TOKEN" }, { name: "SYNC_WRITE_TOKEN" }]);
    case `GET /r2/buckets/${vault.bucket}`: return result({});
    case "GET /r2/buckets/notes/objects/head.json": return Response.json({ head: snapshot.id });
    case `GET /r2/buckets/notes/objects/manifests/${snapshot.id}.json`: return Response.json(snapshot);
    case "PUT /workers/scripts/notes-agent": {
      if (mode === "uncertain") throw new Error("connection lost after PUT");
      if (mode === "reject") return Response.json({}, { status: 400 });
      bindings = JSON.parse(await body.get("metadata").text()).bindings;
      const dir = bindings.find((b) => b.name === "VAULT_CONFIG_DIR").text;
      fs.writeFileSync("uploaded-dir", dir);
      assert.equal(dir, ".custom");
      return result({});
    }
    case "POST /workers/scripts/notes-agent/subdomain":
      return mode === "route-failure" ? Response.json({}, { status: 503 }) : result({});
    case `GET /workers/scripts/${vault.scriptName}/secrets`: return result([{ name: "ADMIN_TOKEN" }]);
    case `PUT /workers/scripts/${vault.scriptName}`:
    case `PUT /workers/scripts/${vault.scriptName}/secrets`:
    case `PUT /workers/scripts/${vault.scriptName}/schedules`:
    case `POST /workers/scripts/${vault.scriptName}/subdomain`: return result({});
    case "GET /health": return Response.json({ ok: true });
    case "POST /mcp":
      assert.equal(headers.authorization, "Bearer private-bearer");
      assert.equal(JSON.parse(body).params.name, "list");
      if (mode === "auth-failure") return result({ isError: true, content: [{ type: "text", text: "private-token" }] });
      return result({ content: [{ type: "text", text: "ok" }] });
    case "GET /api/tokens": return Response.json({ tokens });
    case "POST /api/tokens": {
      const { scopes } = JSON.parse(body);
      if (scopes) assert.ok(["revoked", "route-failure", "reject", "uncertain", "auth-failure"].includes(mode), "unexpected agent issuance");
      const id = !scopes ? "device" : scopes[0] === "read" ? "new-r" : "new-w";
      tokens.push({ id, scopes });
      return Response.json({ id, token: "private-token" }, { status: 201 });
    }
    default:
      if (method === "DELETE" && route.startsWith("/api/tokens/")) {
        fs.appendFileSync("revoked", `${route.split("/").at(-1)}\n`);
        return new Response(null, { status: 204 });
      }
      throw new Error(`unexpected ${method} ${route}`);
  }
};
