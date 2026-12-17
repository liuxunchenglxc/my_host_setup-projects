type CommandSpec = { cmd: string; args: string[] };
type ProjectConfig = {
  id: string;
  description?: string;
  url?: string;
  repository: string;
  branch: string;
  directory: string;
  runtime: "deno" | "python";
  entry?: string;
  port: number;
  host?: string;
  upstream_port?: number;
  env_file?: string | null;
  env?: Record<string, string>;
  build?: CommandSpec[];
  start?: CommandSpec;
  health_path?: string;
  health_timeout_ms?: number;
};

type LoadedModule = {
  handleRequest: (request: Request) => Response | Promise<Response>;
  dispose?: () => void | Promise<void>;
  healthCheck?: () => boolean | Promise<boolean>;
};
type ActiveVersion = {
  commit: string;
  directory: string;
  module: LoadedModule;
  inFlight: number;
  waiters: Array<() => void>;
  retired: boolean;
};
type Runtime = {
  state: string;
  busy: boolean;
  commit: string | null;
  pid: number | null;
  child: Deno.ChildProcess | null;
  active: ActiveVersion | null;
  last_started_at: string | null;
  last_updated_at: string | null;
  last_error: string | null;
};

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const HOST = Deno.env.get("HOST") ?? "127.0.0.1";
const PORT = Number(Deno.env.get("PORT") ?? "8901");
const UPDATE_TOKEN = Deno.env.get("UPDATE_TOKEN") ?? "";
const PROJECT_ROOT = (Deno.env.get("PROJECT_ROOT") ?? "/home/container/github").replace(/\/+$/, "");
const VERSION_ROOT = (Deno.env.get("VERSION_ROOT") ?? "/home/container/versions").replace(/\/+$/, "");
const ENV_ROOT = (Deno.env.get("ENV_DIR") ?? "/home/container/envs").replace(/\/+$/, "");
const LOG_ROOT = (Deno.env.get("LOG_DIR") ?? "/home/container").replace(/\/+$/, "");
const DATA_ROOT = (Deno.env.get("DATA_DIR") ?? "/home/container/data").replace(/\/+$/, "");
const API_PREFIX_RAW = (Deno.env.get("API_PREFIX") ?? "").trim();
const API_PREFIX = API_PREFIX_RAW ? "/" + API_PREFIX_RAW.split("/").filter(Boolean).join("/") : "";
const DRAIN_TIMEOUT_MS = Number(Deno.env.get("DRAIN_TIMEOUT_MS") ?? "30000");

if (!UPDATE_TOKEN || encoder.encode(UPDATE_TOKEN).length < 32) {
  throw new Error("UPDATE_TOKEN must be set and contain at least 32 bytes");
}
if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) throw new Error("Invalid PORT");
if (!Number.isFinite(DRAIN_TIMEOUT_MS) || DRAIN_TIMEOUT_MS < 0) throw new Error("Invalid DRAIN_TIMEOUT_MS");

const manifest = JSON.parse(await Deno.readTextFile(new URL("./projects.json", import.meta.url))) as { projects: ProjectConfig[] };
if (!Array.isArray(manifest.projects) || manifest.projects.length === 0) throw new Error("projects.json must contain projects");

const projects = new Map<string, ProjectConfig>();
const runtimes = new Map<string, Runtime>();
const listeners: Deno.HttpServer[] = [];
let shuttingDown = false;
let importQueue: Promise<void> = Promise.resolve();

for (const project of manifest.projects) {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(project.id)) throw new Error("Invalid project id: " + project.id);
  if (project.description !== undefined && (typeof project.description !== "string" || project.description.length > 240)) throw new Error("Invalid description for " + project.id);
  if (project.url !== undefined) {
    if (typeof project.url !== "string" || project.url.length > 2048) throw new Error("Invalid URL for " + project.id);
    // Allow same-site root-relative links (for example, "/store/") as well as absolute HTTP(S) URLs.
    const url = new URL(project.url, "http://localhost");
    const isRootRelative = project.url.startsWith("/") &&
      !project.url.startsWith("//") && url.origin === "http://localhost";
    const isAbsoluteHttp = /^https?:\/\//i.test(project.url) &&
      (url.protocol === "https:" || url.protocol === "http:");
    if (!isRootRelative && !isAbsoluteHttp) {
      throw new Error("Project URL must be a root-relative path or an absolute HTTP(S) URL: " + project.id);
    }
  }
  if (!/^[A-Za-z0-9._-]+$/.test(project.directory)) throw new Error("Invalid project directory: " + project.directory);
  if (projects.has(project.id)) throw new Error("Duplicate project id: " + project.id);
  if (!project.repository.startsWith("https://github.com/")) throw new Error("Only HTTPS GitHub repositories are allowed");
  if (!Number.isInteger(project.port) || project.port < 1 || project.port > 65535) throw new Error("Invalid port for " + project.id);
  if (project.runtime === "deno" && (!project.entry || !/^[A-Za-z0-9._/-]+$/.test(project.entry))) throw new Error("Invalid Deno entry for " + project.id);
  if (project.runtime === "python" && (!project.start || !project.upstream_port)) throw new Error("Python project requires start and upstream_port");
  projects.set(project.id, project);
  runtimes.set(project.id, {
    state: "pending", busy: false, commit: null, pid: null, child: null, active: null,
    last_started_at: null, last_updated_at: null, last_error: null,
  });
}
const ports = [PORT, ...[...projects.values()].map((p) => p.port)];
if (new Set(ports).size !== ports.length) throw new Error("Management and project ports must be unique");

await Deno.mkdir(PROJECT_ROOT, { recursive: true });
await Deno.mkdir(VERSION_ROOT, { recursive: true });
await Deno.mkdir(ENV_ROOT, { recursive: true });
await Deno.mkdir(LOG_ROOT, { recursive: true });
await Deno.mkdir(DATA_ROOT, { recursive: true });

function repoPath(project: ProjectConfig): string { return PROJECT_ROOT + "/" + project.directory; }
function versionsPath(project: ProjectConfig): string { return VERSION_ROOT + "/" + project.id; }
function versionPath(project: ProjectConfig, commit: string): string { return versionsPath(project) + "/" + commit; }
function logPath(project: ProjectConfig): string { return LOG_ROOT + "/" + project.id + ".log"; }

async function log(project: ProjectConfig, message: string): Promise<void> {
  const line = "[" + new Date().toISOString() + "] " + message + "\n";
  try { await Deno.writeTextFile(logPath(project), line, { append: true, create: true }); }
  catch (error) { console.error("[" + project.id + "] log write failed:", error); }
}

function parseEnv(text: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!match) continue;
    let value = match[2].trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    } else {
      value = value.replace(/\s+#.*$/, "").trim();
    }
    result[match[1]] = value.replace(/\\n/g, "\n").replace(/\\r/g, "\r");
  }
  return result;
}

async function projectEnvironment(project: ProjectConfig): Promise<Record<string, string>> {
  const env: Record<string, string> = {};
  if (project.env_file) {
    if (!/^[A-Za-z0-9._-]+$/.test(project.env_file)) throw new Error("Invalid env_file for " + project.id);
    const path = ENV_ROOT + "/" + project.env_file;
    Object.assign(env, parseEnv(await Deno.readTextFile(path)));
  }
  Object.assign(env, project.env ?? {});
  return env;
}

function childEnvironment(project: ProjectConfig, own: Record<string, string>): Record<string, string> {
  const allowed = [
    "PATH", "HOME", "USER", "LOGNAME", "LANG", "LC_ALL", "LC_CTYPE", "TZ", "TMPDIR", "TEMP", "TMP",
    "DENO_DIR", "DENO_TLS_CA_STORE", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY",
    "http_proxy", "https_proxy", "all_proxy", "no_proxy", "SSL_CERT_FILE", "SSL_CERT_DIR",
    "VIRTUAL_ENV", "PYTHONPATH", "PYTHONHOME", "LD_LIBRARY_PATH", "XDG_CACHE_HOME", "XDG_CONFIG_HOME",
    "XDG_DATA_HOME", "NIX_PROFILES", "NIX_PATH", "NIX_SSL_CERT_FILE", "CONDA_PREFIX", "CONDA_DEFAULT_ENV",
    "CONDA_SHLVL", "CONDA_EXE", "PYTHONNOUSERSITE",
  ];
  const env: Record<string, string> = {};
  for (const key of allowed) {
    const value = Deno.env.get(key);
    if (value !== undefined) env[key] = value;
  }
  env.GIT_TERMINAL_PROMPT = "0";
  Object.assign(env, own);
  delete env.UPDATE_TOKEN;
  return env;
}

async function runCommand(
  project: ProjectConfig,
  spec: CommandSpec,
  cwd: string,
  label: string,
  env: Record<string, string>,
): Promise<string> {
  await log(project, "RUN " + label + ": " + spec.cmd + " " + spec.args.join(" "));
  const result = await new Deno.Command(spec.cmd === "deno" ? Deno.execPath() : spec.cmd, {
    args: spec.args, cwd, clearEnv: true, env: childEnvironment(project, env),
    stdout: "piped", stderr: "piped",
  }).output();
  const stdout = decoder.decode(result.stdout);
  const stderr = decoder.decode(result.stderr);
  if (stdout) await log(project, stdout.trimEnd());
  if (stderr) await log(project, stderr.trimEnd());
  if (!result.success) throw new Error(label + " exited with code " + result.code + (stderr ? ": " + stderr.trim().slice(-2000) : ""));
  return stdout.trim();
}

async function ensureRepository(project: ProjectConfig): Promise<void> {
  const directory = repoPath(project);
  try {
    const stat = await Deno.stat(directory);
    if (!stat.isDirectory) throw new Error("Repository path is not a directory: " + directory);
    const check = await new Deno.Command("git", { args: ["rev-parse", "--is-inside-work-tree"], cwd: directory, stdout: "piped", stderr: "null" }).output();
    if (!check.success) throw new Error("Existing path is not a Git working tree: " + directory);
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
    await Deno.mkdir(PROJECT_ROOT, { recursive: true });
    await runCommand(project, { cmd: "git", args: ["clone", "--branch", project.branch, "--single-branch", project.repository, directory] }, PROJECT_ROOT, "git clone", {});
  }
}

async function fetchCommit(project: ProjectConfig): Promise<string> {
  const cwd = repoPath(project);
  await runCommand(project, { cmd: "git", args: ["fetch", "--prune", "origin", project.branch] }, cwd, "git fetch", {});
  return await runCommand(project, { cmd: "git", args: ["rev-parse", "FETCH_HEAD"] }, cwd, "git rev-parse", {});
}

async function extractVersion(project: ProjectConfig, commit: string, env: Record<string, string>): Promise<string> {
  const finalPath = versionPath(project, commit);
  try {
    const stat = await Deno.stat(finalPath);
    if (stat.isDirectory) return finalPath;
  } catch { /* version does not exist */ }

  await Deno.mkdir(versionsPath(project), { recursive: true });
  const staging = versionsPath(project) + "/.staging-" + commit + "-" + crypto.randomUUID();
  const archive = versionsPath(project) + "/.archive-" + crypto.randomUUID() + ".tar";
  await Deno.mkdir(staging, { recursive: true });
  try {
    await runCommand(project, { cmd: "git", args: ["archive", "--format=tar", "--output=" + archive, commit] }, repoPath(project), "git archive", {});
    await runCommand(project, { cmd: "tar", args: ["-xf", archive, "-C", staging] }, PROJECT_ROOT, "extract archive", {});
    for (let i = 0; i < (project.build ?? []).length; i++) {
      await runCommand(project, project.build![i], staging, "build " + (i + 1) + "/" + project.build!.length, env);
    }
    await Deno.rename(staging, finalPath);
    await log(project, "Prepared immutable version " + commit);
    return finalPath;
  } catch (error) {
    try { await Deno.remove(staging, { recursive: true }); } catch { /* ignore */ }
    throw error;
  } finally {
    try { await Deno.remove(archive); } catch { /* ignore */ }
  }
}

async function withImportEnvironment<T>(env: Record<string, string>, operation: () => Promise<T>): Promise<T> {
  const previous = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(env)) {
    previous.set(key, Deno.env.get(key));
    Deno.env.set(key, value);
  }
  try { return await operation(); }
  finally {
    for (const [key, value] of previous) {
      if (value === undefined) Deno.env.delete(key);
      else Deno.env.set(key, value);
    }
  }
}

function serializeImport<T>(operation: () => Promise<T>): Promise<T> {
  const result = importQueue.then(operation, operation);
  importQueue = result.then(() => undefined, () => undefined);
  return result;
}

async function importVersion(project: ProjectConfig, directory: string, env: Record<string, string>): Promise<LoadedModule> {
  return await serializeImport(async () => await withImportEnvironment(env, async () => {
    const entry = new URL(project.entry!, "file://" + directory.replace(/\\/g, "/") + "/");
    entry.searchParams.set("load", crypto.randomUUID());
    const imported = await import(entry.href) as LoadedModule;
    if (typeof imported.handleRequest !== "function") throw new Error("Entry does not export handleRequest: " + project.entry);
    return imported;
  }));
}

async function waitHealthy(project: ProjectConfig, loaded: LoadedModule): Promise<void> {
  if (loaded.healthCheck) {
    if (!await loaded.healthCheck()) throw new Error("Module healthCheck returned false");
    return;
  }
  const path = project.health_path ?? "/";
  const request = new Request("http://127.0.0.1:" + project.port + path, { method: "GET" });
  const response = await loaded.handleRequest(request);
  await response.body?.cancel();
  if (response.status >= 500) throw new Error("Health check returned HTTP " + response.status);
}

function releaseRequest(version: ActiveVersion): void {
  version.inFlight = Math.max(0, version.inFlight - 1);
  if (version.inFlight === 0) {
    for (const resolve of version.waiters.splice(0)) resolve();
  }
}

function trackedResponse(response: Response, version: ActiveVersion): Response {
  if (!response.body || response.status === 101) {
    releaseRequest(version);
    return response;
  }
  const reader = response.body.getReader();
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    try { reader.releaseLock(); } catch { /* reader may already be released */ }
    releaseRequest(version);
  };
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const result = await reader.read();
        if (result.done) { controller.close(); release(); }
        else controller.enqueue(result.value);
      } catch (error) { controller.error(error); release(); }
    },
    async cancel(reason) {
      try { await reader.cancel(reason); } finally { release(); }
    },
  });
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
}

async function dispatch(project: ProjectConfig, request: Request): Promise<Response> {
  const version = runtimes.get(project.id)!.active;
  if (!version) return new Response("Service Unavailable", { status: 503 });
  version.inFlight++;
  try {
    const response = await version.module.handleRequest(request);
    return trackedResponse(response, version);
  } catch (error) {
    releaseRequest(version);
    console.error("[" + project.id + "] request failed:", error);
    return Response.json({ error: "Internal Server Error" }, { status: 500 });
  }
}

async function drain(version: ActiveVersion): Promise<boolean> {
  if (version.inFlight === 0) return true;
  return await new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (value: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const index = version.waiters.indexOf(onDrained);
      if (index >= 0) version.waiters.splice(index, 1);
      resolve(value);
    };
    const onDrained = () => finish(true);
    const timer = setTimeout(() => finish(false), DRAIN_TIMEOUT_MS);
    version.waiters.push(onDrained);
  });
}

async function retireVersion(project: ProjectConfig, version: ActiveVersion): Promise<void> {
  const drained = await drain(version);
  if (!drained) {
    await log(project, "Old version " + version.commit + " still has " + version.inFlight + " in-flight request(s); defer cleanup");
    const retry = () => { if (version.inFlight === 0) void finalizeRetired(project, version); };
    version.waiters.push(retry);
    if (version.inFlight === 0) void finalizeRetired(project, version);
    return;
  }
  await finalizeRetired(project, version);
}

async function finalizeRetired(project: ProjectConfig, version: ActiveVersion): Promise<void> {
  if (version.retired) return;
  version.retired = true;
  try { await version.module.dispose?.(); }
  catch (error) { await log(project, "Old module dispose failed: " + String(error)); }
  if (runtimes.get(project.id)?.active?.directory !== version.directory) {
    try { await Deno.remove(version.directory, { recursive: true }); }
    catch (error) { await log(project, "Old version directory cleanup failed: " + String(error)); }
  }
}

async function deployDeno(project: ProjectConfig, targetCommit: string, env: Record<string, string>): Promise<boolean> {
  const runtime = runtimes.get(project.id)!;
  if (runtime.active?.commit === targetCommit) {
    runtime.commit = targetCommit;
    runtime.state = "running";
    return false;
  }
  runtime.state = "preparing";
  const directory = await extractVersion(project, targetCommit, env);
  let loaded: LoadedModule | null = null;
  try {
    loaded = await importVersion(project, directory, env);
    await waitHealthy(project, loaded);
  } catch (error) {
    try { await loaded?.dispose?.(); } catch { /* preserve original deployment error */ }
    if (runtime.active?.directory !== directory) {
      try { await Deno.remove(directory, { recursive: true }); } catch { /* cleanup is best effort */ }
    }
    throw error;
  }
  if (!loaded) throw new Error("Module import returned no module");
  const next: ActiveVersion = { commit: targetCommit, directory, module: loaded, inFlight: 0, waiters: [], retired: false };
  const previous = runtime.active;
  runtime.active = next;
  runtime.commit = targetCommit;
  runtime.state = "running";
  runtime.last_error = null;
  runtime.last_started_at = runtime.last_started_at ?? new Date().toISOString();
  runtime.last_updated_at = new Date().toISOString();
  try { await persistState(); } catch (error) { await log(project, "Unable to persist runtime state: " + String(error)); }
  if (previous) await retireVersion(project, previous);
  await log(project, "ACTIVE " + targetCommit);
  return true;
}

async function persistState(): Promise<void> {
  const state: Record<string, unknown> = {};
  for (const [id, runtime] of runtimes) state[id] = { commit: runtime.commit, state: runtime.state, updated_at: runtime.last_updated_at };
  const target = VERSION_ROOT + "/runtime.json";
  const temporary = target + "." + crypto.randomUUID() + ".tmp";
  await Deno.writeTextFile(temporary, JSON.stringify({ updated_at: new Date().toISOString(), projects: state }, null, 2));
  await Deno.rename(temporary, target);
}

async function startPython(project: ProjectConfig, env: Record<string, string>): Promise<Deno.ChildProcess> {
  const runtime = runtimes.get(project.id)!;
  const command = project.start!;
  const logFile = await Deno.open(logPath(project), { create: true, append: true, write: true });
  const errFile = await Deno.open(logPath(project), { create: true, append: true, write: true });
  try {
    const child = new Deno.Command(command.cmd, {
      args: command.args, cwd: repoPath(project), clearEnv: true, env: childEnvironment(project, env),
      stdin: "null", stdout: "piped", stderr: "piped",
    }).spawn();
    runtime.child = child;
    runtime.pid = child.pid;
    runtime.state = "starting";
    runtime.last_started_at = new Date().toISOString();
    void child.stdout.pipeTo(logFile.writable).catch(() => logFile.close());
    void child.stderr.pipeTo(errFile.writable).catch(() => errFile.close());
    void child.status.then((status) => {
      if (runtime.child !== child) return;
      runtime.child = null;
      runtime.pid = null;
      runtime.state = status.success ? "stopped" : "crashed";
      if (!status.success) runtime.last_error = "Python process exited with code " + status.code;
    }).catch((error) => {
      if (runtime.child === child) { runtime.child = null; runtime.pid = null; runtime.state = "crashed"; runtime.last_error = String(error); }
    });
    return child;
  } catch (error) {
    logFile.close(); errFile.close();
    throw error;
  }
}

async function stopPython(project: ProjectConfig): Promise<void> {
  const runtime = runtimes.get(project.id)!;
  const child = runtime.child;
  if (!child) return;
  try { child.kill("SIGTERM"); } catch { /* already exited */ }
  const exited = await Promise.race([child.status.then(() => true).catch(() => true), new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 10000))]);
  if (!exited) {
    try { child.kill("SIGKILL"); } catch { /* ignore */ }
    await child.status.catch(() => undefined);
  }
  if (runtime.child === child) { runtime.child = null; runtime.pid = null; }
}

async function waitPythonHealthy(project: ProjectConfig, child: Deno.ChildProcess): Promise<void> {
  const deadline = Date.now() + (project.health_timeout_ms ?? 30000);
  const url = "http://127.0.0.1:" + project.upstream_port + (project.health_path ?? "/");
  let lastError = "No health response";
  while (Date.now() < deadline) {
    if (runtimes.get(project.id)!.child !== child) throw new Error("Python process exited before healthy");
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(2000) });
      if (response.status < 500) { await response.body?.cancel(); return; }
      lastError = "HTTP " + response.status;
      await response.body?.cancel();
    } catch (error) { lastError = String(error); }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error("Python health check timed out: " + lastError);
}

async function proxyPython(project: ProjectConfig, request: Request): Promise<Response> {
  const target = new URL(request.url);
  target.hostname = "127.0.0.1";
  target.port = String(project.upstream_port);
  const headers = new Headers(request.headers);
  for (const key of ["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade", "host"]) headers.delete(key);
  try {
    const upstream = await fetch(target, {
      method: request.method,
      headers,
      body: request.method === "GET" || request.method === "HEAD" ? undefined : request.body,
      redirect: "manual",
      signal: request.signal,
    });
    const responseHeaders = new Headers(upstream.headers);
    responseHeaders.delete("connection");
    responseHeaders.delete("transfer-encoding");
    return new Response(upstream.body, { status: upstream.status, statusText: upstream.statusText, headers: responseHeaders });
  } catch (error) {
    console.error("[" + project.id + "] Python proxy failed:", error);
    return Response.json({ error: "Upstream unavailable" }, { status: 502 });
  }
}

async function initializeProject(project: ProjectConfig): Promise<void> {
  const runtime = runtimes.get(project.id)!;
  runtime.busy = true;
  runtime.state = "initializing";
  runtime.last_error = null;
  try {
    await ensureRepository(project);
    const env = await projectEnvironment(project);
    const commit = await fetchCommit(project);
    if (project.runtime === "deno") {
      await deployDeno(project, commit, env);
    } else {
      await runCommand(project, { cmd: "git", args: ["reset", "--hard", commit] }, repoPath(project), "git reset", {});
      const child = await startPython(project, env);
      await waitPythonHealthy(project, child);
      runtime.commit = commit;
      runtime.state = "running";
      runtime.last_updated_at = new Date().toISOString();
    }
    await log(project, "Initialized at " + commit);
  } catch (error) {
    runtime.state = "failed";
    runtime.last_error = error instanceof Error ? error.message : String(error);
    await log(project, "INITIALIZATION FAILED: " + runtime.last_error);
    console.error("[" + project.id + "] initialization failed:", error);
    if (runtime.child) await stopPython(project);
  } finally { runtime.busy = false; }
}

async function updateProject(project: ProjectConfig): Promise<{ changed: boolean; commit: string }> {
  const runtime = runtimes.get(project.id)!;
  if (runtime.busy) throw new Error("BUSY: project is already being updated");
  runtime.busy = true;
  runtime.state = "updating";
  runtime.last_error = null;
  const previousCommit = runtime.commit;
  let pythonStopped = false;
  try {
    await ensureRepository(project);
    const targetCommit = await fetchCommit(project);
    if (targetCommit === runtime.commit && (project.runtime === "python" ? runtime.child !== null : runtime.active !== null)) {
      runtime.state = "running";
      return { changed: false, commit: targetCommit };
    }
    const env = await projectEnvironment(project);
    if (project.runtime === "deno") {
      const changed = await deployDeno(project, targetCommit, env);
      return { changed, commit: targetCommit };
    }

    await stopPython(project);
    pythonStopped = true;
    await runCommand(project, { cmd: "git", args: ["reset", "--hard", targetCommit] }, repoPath(project), "git reset", {});
    const child = await startPython(project, env);
    await waitPythonHealthy(project, child);
    runtime.commit = targetCommit;
    runtime.state = "running";
    runtime.last_updated_at = new Date().toISOString();
    await persistState();
    return { changed: true, commit: targetCommit };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    runtime.last_error = message;
    if (project.runtime === "python" && pythonStopped) {
      try {
        await stopPython(project);
        if (previousCommit) {
          await runCommand(project, { cmd: "git", args: ["reset", "--hard", previousCommit] }, repoPath(project), "rollback git reset", {});
          const env = await projectEnvironment(project);
          const child = await startPython(project, env);
          await waitPythonHealthy(project, child);
          runtime.commit = previousCommit;
          runtime.state = "running_with_error";
        } else runtime.state = "failed";
      } catch (rollbackError) {
        runtime.state = "failed";
        runtime.last_error += "; rollback failed: " + String(rollbackError);
      }
    } else if (project.runtime === "python") {
      runtime.state = runtime.child ? "running_with_error" : "failed";
    } else {
      runtime.state = runtime.active ? "running_with_error" : "failed";
    }
    await log(project, "UPDATE FAILED: " + runtime.last_error);
    throw new Error(runtime.last_error);
  } finally { runtime.busy = false; }
}

async function reloadProject(project: ProjectConfig): Promise<void> {
  const runtime = runtimes.get(project.id)!;
  if (runtime.busy) throw new Error("BUSY: project is already being updated");
  runtime.busy = true;
  try {
    if (project.runtime === "deno") {
      if (!runtime.commit) throw new Error("No active commit to reload");
      const env = await projectEnvironment(project);
      const directory = versionPath(project, runtime.commit);
      let loaded: LoadedModule | null = null;
      try {
        loaded = await importVersion(project, directory, env);
        await waitHealthy(project, loaded);
      } catch (error) {
        try { await loaded?.dispose?.(); } catch { /* preserve original reload error */ }
        throw error;
      }
      if (!loaded) throw new Error("Module import returned no module");
      const previous = runtime.active;
      const next: ActiveVersion = { commit: runtime.commit, directory, module: loaded, inFlight: 0, waiters: [], retired: false };
      runtime.active = next;
      runtime.state = "running";
      if (previous) await retireVersion(project, previous);
    } else {
      await stopPython(project);
      const env = await projectEnvironment(project);
      const child = await startPython(project, env);
      await waitPythonHealthy(project, child);
      runtime.state = "running";
    }
    runtime.last_error = null;
    await log(project, "RELOADED");
  } catch (error) {
    runtime.state = runtime.active || runtime.child ? "running_with_error" : "failed";
    runtime.last_error = error instanceof Error ? error.message : String(error);
    throw error;
  } finally { runtime.busy = false; }
}

function safeEqual(left: string, right: string): boolean {
  const a = encoder.encode(left); const b = encoder.encode(right);
  let diff = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  return diff === 0;
}
function authorized(request: Request): boolean {
  const header = request.headers.get("authorization") ?? "";
  const bearer = header.startsWith("Bearer ") ? header.slice(7) : "";
  return safeEqual(bearer || request.headers.get("x-update-token") || "", UPDATE_TOKEN);
}
function statusOf(project: ProjectConfig): Record<string, unknown> {
  const runtime = runtimes.get(project.id)!;
  return {
    id: project.id, description: project.description ?? "", url: project.url ?? null, runtime: project.runtime, port: project.port, state: runtime.state, busy: runtime.busy,
    running: project.runtime === "deno" ? runtime.active !== null : runtime.child !== null,
    pid: runtime.pid, commit: runtime.commit, active_requests: runtime.active?.inFlight ?? 0,
    last_started_at: runtime.last_started_at, last_updated_at: runtime.last_updated_at, last_error: runtime.last_error,
  };
}
function json(data: unknown, status = 200): Response {
  return Response.json(data, { status, headers: { "cache-control": "no-store", "x-content-type-options": "nosniff" } });
}
function routePath(url: URL): string | null {
  const pathname = url.pathname;
  if (API_PREFIX) {
    if (pathname === API_PREFIX) return "/";
    if (pathname.startsWith(API_PREFIX + "/")) return pathname.slice(API_PREFIX.length) || "/";
  }

  // Support both Caddy "handle_path" (prefix already stripped) and "handle"
  // (prefix preserved). The browser keeps /deploy/ in its URL, so relative
  // API requests also arrive under /deploy/api/* when the prefix is preserved.
  if (pathname === "/deploy") return "/";
  if (pathname.startsWith("/deploy/")) return pathname.slice("/deploy".length) || "/";
  return API_PREFIX ? null : pathname;
}

for (const project of projects.values()) {
  const hostname = project.host ?? "127.0.0.1";
  const server = Deno.serve({ hostname, port: project.port, onListen: () => console.log(project.id + " listener on " + hostname + ":" + project.port) }, (request) => {
    if (project.runtime === "python") return proxyPython(project, request);
    return dispatch(project, request);
  });
  listeners.push(server);
}

const adminServer = Deno.serve({ hostname: HOST, port: PORT }, async (request) => {
  const path = routePath(new URL(request.url));
  if (path === null) return json({ error: "Not Found" }, 404);
  if (path === "/health" && request.method === "GET") return json({ ok: true, service: "deno-project-host" });
  // The management shell is public; every data/action API below still requires the Bearer token.
  if ((path === "/" || path === "/index.html") && request.method === "GET") {
    const html = await Deno.readTextFile(new URL("./deploy.html", import.meta.url));
    return new Response(html, {
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
        "x-frame-options": "DENY",
        "referrer-policy": "no-referrer",
        "content-security-policy": "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      },
    });
  }
  if (!authorized(request)) return json({ error: "Unauthorized" }, 401);
  if (path === "/api/status" && request.method === "GET") return json({ projects: [...projects.values()].map(statusOf) });
  const statusMatch = path.match(/^\/api\/status\/([a-z0-9-]+)$/);
  if (statusMatch && request.method === "GET") {
    const project = projects.get(statusMatch[1]);
    return project ? json(statusOf(project)) : json({ error: "Unknown project" }, 404);
  }
  const actionMatch = path.match(/^\/api\/(update|reload)\/([a-z0-9-]+)$/);
  if (actionMatch && request.method === "POST") {
    const project = projects.get(actionMatch[2]);
    if (!project) return json({ error: "Unknown project" }, 404);
    try {
      if (actionMatch[1] === "update") return json({ ok: true, project: project.id, ...(await updateProject(project)) });
      await reloadProject(project);
      return json({ ok: true, project: project.id, reloaded: true });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return json({ ok: false, project: project.id, error: message }, message.startsWith("BUSY:") ? 409 : 500);
    }
  }
  return json({ error: "Not Found" }, 404);
});

console.log("Deno Project Host management API listening on http://" + HOST + ":" + PORT);
console.log("Projects: " + [...projects.keys()].join(", "));

async function shutdown(signal: "SIGINT" | "SIGTERM"): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(signal + " received; shutting down");
  await adminServer.shutdown().catch(() => undefined);
  for (const server of listeners) await server.shutdown().catch(() => undefined);
  for (const project of [...projects.values()].reverse()) {
    const runtime = runtimes.get(project.id)!;
    if (runtime.active) {
      const active = runtime.active;
      runtime.active = null;
      await retireVersion(project, active);
    }
    if (runtime.child) await stopPython(project).catch((error) => console.error(error));
  }
  console.log("Deno Project Host stopped");
}
const onSigint = () => { void shutdown("SIGINT"); };
const onSigterm = () => { void shutdown("SIGTERM"); };
Deno.addSignalListener("SIGINT", onSigint);
if (Deno.build.os !== "windows") Deno.addSignalListener("SIGTERM", onSigterm);

for (const project of projects.values()) {
  if (shuttingDown) break;
  await initializeProject(project);
}
await adminServer.finished;
Deno.removeSignalListener("SIGINT", onSigint);
if (Deno.build.os !== "windows") Deno.removeSignalListener("SIGTERM", onSigterm);
