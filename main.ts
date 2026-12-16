type CommandSpec = {
  cmd: string;
  args: string[];
};

type ProjectConfig = {
  id: string;
  repository: string;
  branch: string;
  directory: string;
  port: number;
  env_file?: string | null;
  env?: Record<string, string>;
  build?: CommandSpec[];
  start: CommandSpec;
  health_path?: string;
  health_timeout_ms?: number;
};

type Runtime = {
  state: string;
  busy: boolean;
  child: Deno.ChildProcess | null;
  commit: string | null;
  pid: number | null;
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
const ENV_ROOT = (Deno.env.get("ENV_DIR") ?? "/home/container/envs").replace(/\/+$/, "");
const LOG_ROOT = (Deno.env.get("LOG_DIR") ?? "/home/container").replace(/\/+$/, "");
const API_PREFIX_RAW = (Deno.env.get("API_PREFIX") ?? "").trim();
const API_PREFIX = API_PREFIX_RAW
  ? "/" + API_PREFIX_RAW.split("/").filter(Boolean).join("/")
  : "";

if (!UPDATE_TOKEN) {
  throw new Error("UPDATE_TOKEN is required");
}
if (encoder.encode(UPDATE_TOKEN).length < 32) {
  throw new Error("UPDATE_TOKEN must contain at least 32 bytes");
}
if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) {
  throw new Error("PORT must be a valid TCP port");
}

const manifest = JSON.parse(
  await Deno.readTextFile(new URL("./projects.json", import.meta.url)),
) as { projects: ProjectConfig[] };

if (!Array.isArray(manifest.projects) || manifest.projects.length === 0) {
  throw new Error("projects.json must contain a non-empty projects array");
}

const projects = new Map<string, ProjectConfig>();
const runtimes = new Map<string, Runtime>();
let shuttingDown = false;

for (const project of manifest.projects) {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(project.id)) {
    throw new Error("Invalid project id: " + project.id);
  }
  if (!/^[A-Za-z0-9._-]+$/.test(project.directory)) {
    throw new Error("Invalid project directory: " + project.directory);
  }
  if (projects.has(project.id)) {
    throw new Error("Duplicate project id: " + project.id);
  }
  if (!project.repository.startsWith("https://github.com/")) {
    throw new Error("Only HTTPS GitHub repositories are allowed: " + project.id);
  }
  projects.set(project.id, project);
  runtimes.set(project.id, {
    state: "pending",
    busy: false,
    child: null,
    commit: null,
    pid: null,
    last_started_at: null,
    last_updated_at: null,
    last_error: null,
  });
}

await Deno.mkdir(PROJECT_ROOT, { recursive: true });
await Deno.mkdir(ENV_ROOT, { recursive: true });
await Deno.mkdir(LOG_ROOT, { recursive: true });

function projectDirectory(project: ProjectConfig): string {
  return PROJECT_ROOT + "/" + project.directory;
}

function logPath(project: ProjectConfig): string {
  return LOG_ROOT + "/" + project.id + ".log";
}

async function appendLog(project: ProjectConfig, message: string): Promise<void> {
  const line = "[" + new Date().toISOString() + "] " + message + "\n";
  try {
    await Deno.writeTextFile(logPath(project), line, { append: true, create: true });
  } catch (error) {
    console.error("[" + project.id + "] unable to write project log:", error);
  }
}

function commandPath(command: string): string {
  return command === "deno" ? Deno.execPath() : command;
}

function childEnvironment(project: ProjectConfig): Record<string, string> {
  const allowed = [
    "PATH", "HOME", "USER", "LOGNAME", "LANG", "LC_ALL", "LC_CTYPE", "TZ",
    "TMPDIR", "TEMP", "TMP", "DENO_DIR", "DENO_TLS_CA_STORE",
    "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY",
    "http_proxy", "https_proxy", "all_proxy", "no_proxy",
    "SSL_CERT_FILE", "SSL_CERT_DIR", "VIRTUAL_ENV", "PYTHONPATH", "PYTHONHOME",
    "LD_LIBRARY_PATH", "LD_PRELOAD", "XDG_CACHE_HOME", "XDG_CONFIG_HOME",
    "XDG_DATA_HOME", "NIX_PROFILES", "NIX_PATH", "NIX_SSL_CERT_FILE",
    "CONDA_PREFIX", "CONDA_DEFAULT_ENV", "CONDA_SHLVL", "CONDA_EXE",
    "PYTHONNOUSERSITE", "GIT_TERMINAL_PROMPT",
  ];
  const env: Record<string, string> = {};
  for (const key of allowed) {
    const value = Deno.env.get(key);
    if (value !== undefined) env[key] = value;
  }
  env.GIT_TERMINAL_PROMPT = "0";
  Object.assign(env, project.env ?? {});
  return env;
}

async function runCommand(
  project: ProjectConfig,
  spec: CommandSpec,
  cwd: string,
  label: string,
): Promise<string> {
  await appendLog(project, "RUN " + label + ": " + spec.cmd + " " + spec.args.join(" "));
  const result = await new Deno.Command(commandPath(spec.cmd), {
    args: spec.args,
    cwd,
    clearEnv: true,
    env: childEnvironment(project),
    stdout: "piped",
    stderr: "piped",
  }).output();

  const stdout = decoder.decode(result.stdout);
  const stderr = decoder.decode(result.stderr);
  if (stdout) await appendLog(project, stdout.replace(/\s+$/, ""));
  if (stderr) await appendLog(project, stderr.replace(/\s+$/, ""));

  if (!result.success) {
    throw new Error(
      label + " exited with code " + result.code + (stderr ? ": " + stderr.trim().slice(-2000) : ""),
    );
  }
  return stdout.trim();
}

async function git(project: ProjectConfig, args: string[]): Promise<string> {
  return await runCommand(
    project,
    { cmd: "git", args },
    projectDirectory(project),
    "git " + args.join(" "),
  );
}

async function currentCommit(project: ProjectConfig): Promise<string | null> {
  try {
    return await git(project, ["rev-parse", "HEAD"]);
  } catch {
    return null;
  }
}

async function ensureCheckout(project: ProjectConfig): Promise<void> {
  const directory = projectDirectory(project);
  let exists = false;
  try {
    await Deno.stat(directory);
    exists = true;
  } catch {
    exists = false;
  }

  if (exists) {
    try {
      await git(project, ["rev-parse", "--is-inside-work-tree"]);
      return;
    } catch {
      throw new Error(
        "Project directory exists but is not a Git working tree; refusing to overwrite it: " + directory,
      );
    }
  }

  await appendLog(project, "Cloning " + project.repository);
  try {
    await runCommand(
      project,
      {
        cmd: "git",
        args: [
          "clone",
          "--branch",
          project.branch,
          "--single-branch",
          project.repository,
          directory,
        ],
      },
      PROJECT_ROOT,
      "git clone",
    );
  } catch (error) {
    try {
      await Deno.remove(directory, { recursive: true });
    } catch {
      // The failed clone may not have created the destination.
    }
    throw error;
  }
}

async function fetchRemoteCommit(project: ProjectConfig): Promise<string> {
  await git(project, ["fetch", "--prune", "origin", project.branch]);
  return await git(project, ["rev-parse", "FETCH_HEAD"]);
}

async function restoreCommit(project: ProjectConfig, commit: string | null): Promise<void> {
  if (!commit) return;
  await git(project, ["reset", "--hard", commit]);
}

async function copyEnvironment(project: ProjectConfig): Promise<void> {
  if (!project.env_file) return;
  if (!/^[A-Za-z0-9._-]+$/.test(project.env_file)) {
    throw new Error("Invalid env_file for project " + project.id);
  }
  const source = ENV_ROOT + "/" + project.env_file;
  const destination = projectDirectory(project) + "/.env";
  const data = await Deno.readFile(source);
  await Deno.writeFile(destination, data, { create: true, mode: 0o600 });
  try {
    await Deno.chmod(destination, 0o600);
  } catch {
    // chmod may be unavailable on non-POSIX filesystems.
  }
}

async function buildProject(project: ProjectConfig): Promise<void> {
  const steps = project.build ?? [];
  for (let index = 0; index < steps.length; index++) {
    await runCommand(
      project,
      steps[index],
      projectDirectory(project),
      "build " + (index + 1) + "/" + steps.length,
    );
  }
}

function markChildExit(project: ProjectConfig, child: Deno.ChildProcess): void {
  const runtime = runtimes.get(project.id)!;
  void child.status.then((status) => {
    if (runtime.child !== child) return;
    runtime.child = null;
    runtime.pid = null;
    runtime.state = status.success ? "stopped" : "crashed";
    if (!status.success) {
      runtime.last_error = "Service process exited with code " + status.code;
    }
  }).catch((error) => {
    if (runtime.child === child) {
      runtime.child = null;
      runtime.pid = null;
      runtime.state = "crashed";
      runtime.last_error = String(error);
    }
  });
}

async function pipeToLog(
  stream: ReadableStream<Uint8Array> | null,
  file: Deno.FsFile,
  project: ProjectConfig,
  streamName: string,
): Promise<void> {
  if (!stream) {
    file.close();
    return;
  }

  const reader = stream.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      let offset = 0;
      while (offset < value.byteLength) {
        const written = await file.write(value.subarray(offset));
        if (written <= 0) throw new Error("Unable to write " + streamName + " log stream");
        offset += written;
      }
    }
  } catch (error) {
    console.error("[" + project.id + "] " + streamName + " log pipe failed:", error);
  } finally {
    reader.releaseLock();
    file.close();
  }
}

async function startChild(project: ProjectConfig): Promise<Deno.ChildProcess> {
  const runtime = runtimes.get(project.id)!;
  const stdoutLog = await Deno.open(logPath(project), { create: true, append: true, write: true });
  let stderrLog: Deno.FsFile;
  try {
    stderrLog = await Deno.open(logPath(project), { create: true, append: true, write: true });
  } catch (error) {
    stdoutLog.close();
    throw error;
  }

  try {
    const child = new Deno.Command(commandPath(project.start.cmd), {
      args: project.start.args,
      cwd: projectDirectory(project),
      clearEnv: true,
      env: childEnvironment(project),
      stdin: "null",
      stdout: "piped",
      stderr: "piped",
    }).spawn();

    runtime.child = child;
    runtime.pid = child.pid;
    runtime.state = "starting";
    runtime.last_started_at = new Date().toISOString();
    markChildExit(project, child);
    void pipeToLog(child.stdout, stdoutLog, project, "stdout");
    void pipeToLog(child.stderr, stderrLog, project, "stderr");
    await appendLog(project, "START pid=" + child.pid + ": " + project.start.cmd + " " + project.start.args.join(" "));
    return child;
  } catch (error) {
    stdoutLog.close();
    stderrLog.close();
    throw error;
  }
}

async function stopChild(project: ProjectConfig): Promise<void> {
  const runtime = runtimes.get(project.id)!;
  const child = runtime.child;
  if (!child) return;

  await appendLog(project, "Stopping pid=" + child.pid);
  try {
    child.kill("SIGTERM");
  } catch {
    // The process may already have exited.
  }

  const exited = await Promise.race([
    child.status.then(() => true).catch(() => true),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 10_000)),
  ]);

  if (!exited) {
    try {
      child.kill("SIGKILL");
    } catch {
      // The process may already have exited.
    }
    await child.status.catch(() => undefined);
  }

  if (runtime.child === child) {
    runtime.child = null;
    runtime.pid = null;
  }
  await appendLog(project, "Stopped pid=" + child.pid);
}

async function waitHealthy(project: ProjectConfig, child: Deno.ChildProcess): Promise<void> {
  const path = project.health_path ?? "/";
  const url = "http://127.0.0.1:" + project.port + path;
  const timeout = project.health_timeout_ms ?? 30_000;
  const deadline = Date.now() + timeout;
  let lastError = "No health response";

  while (Date.now() < deadline) {
    const runtime = runtimes.get(project.id)!;
    if (runtime.child !== child) {
      throw new Error("Service process exited before becoming healthy");
    }

    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(2000) });
      if (response.status < 500) {
        await appendLog(project, "Health check passed: " + url + " -> " + response.status);
        return;
      }
      lastError = "HTTP " + response.status;
      await response.body?.cancel();
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error("Health check timed out for " + project.id + ": " + lastError);
}

async function initializeProject(project: ProjectConfig): Promise<void> {
  const runtime = runtimes.get(project.id)!;
  if (shuttingDown) {
    runtime.state = "stopped";
    return;
  }
  runtime.busy = true;
  runtime.state = "initializing";
  runtime.last_error = null;
  try {
    await ensureCheckout(project);
    if (shuttingDown) return;
    await copyEnvironment(project);
    await buildProject(project);
    if (shuttingDown) {
      runtime.state = "stopped";
      return;
    }
    const child = await startChild(project);
    await waitHealthy(project, child);
    runtime.commit = await currentCommit(project);
    runtime.state = "running";
    await appendLog(project, "Initialized at " + (runtime.commit ?? "unknown"));
  } catch (error) {
    if (runtime.child) await stopChild(project);
    runtime.state = "failed";
    runtime.last_error = error instanceof Error ? error.message : String(error);
    await appendLog(project, "INITIALIZATION FAILED: " + runtime.last_error);
    console.error("[" + project.id + "] initialization failed:", runtime.last_error);
  } finally {
    runtime.busy = false;
  }
}

async function updateProject(project: ProjectConfig): Promise<{ changed: boolean; commit: string | null }> {
  const runtime = runtimes.get(project.id)!;
  if (runtime.busy) throw new Error("BUSY: project is already being updated or reloaded");

  runtime.busy = true;
  runtime.state = "updating";
  runtime.last_error = null;

  const previousChild = runtime.child;
  const wasRunning = previousChild !== null;
  let previousCommit: string | null = null;
  let targetCommit: string | null = null;
  let deploymentStarted = false;
  let newChild: Deno.ChildProcess | null = null;

  try {
    await ensureCheckout(project);
    previousCommit = await currentCommit(project);
    targetCommit = await fetchRemoteCommit(project);
    const changed = previousCommit !== targetCommit;

    if (!changed && wasRunning) {
      runtime.commit = targetCommit;
      runtime.state = "running";
      await appendLog(project, "Already up to date at " + targetCommit);
      return { changed: false, commit: targetCommit };
    }

    // Keep the old service running during the network fetch. Once the target
    // commit is known, stop this project before changing its working tree or
    // generated assets, so it never serves a partially updated release.
    deploymentStarted = true;
    if (previousChild) await stopChild(project);
    await git(project, ["reset", "--hard", targetCommit]);
    await copyEnvironment(project);
    await buildProject(project);

    newChild = await startChild(project);
    await waitHealthy(project, newChild);

    runtime.commit = targetCommit;
    runtime.state = "running";
    runtime.last_updated_at = new Date().toISOString();
    await appendLog(project, "DEPLOYED " + targetCommit);
    return { changed, commit: targetCommit };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await appendLog(project, "UPDATE FAILED: " + message);

    try {
      if (newChild && runtime.child === newChild) {
        await stopChild(project);
      }

      if (deploymentStarted) {
        if (runtime.child) await stopChild(project);
        await restoreCommit(project, previousCommit);
        await copyEnvironment(project);
        if (previousCommit) await buildProject(project);

        if (wasRunning) {
          const rollbackChild = await startChild(project);
          await waitHealthy(project, rollbackChild);
        }
      }

      runtime.commit = previousCommit;
      runtime.state = runtime.child ? "running" : "failed";
      runtime.last_error = message + (runtime.child ? " (previous service retained/restored)" : "");
      await appendLog(project, "ROLLBACK FINISHED; active=" + Boolean(runtime.child));
    } catch (rollbackError) {
      runtime.state = runtime.child ? "running_with_error" : "failed";
      runtime.last_error = message + "; rollback failed: " +
        (rollbackError instanceof Error ? rollbackError.message : String(rollbackError));
      await appendLog(project, "ROLLBACK FAILED: " + runtime.last_error);
    }
    throw new Error(runtime.last_error ?? message);
  } finally {
    runtime.busy = false;
  }
}

async function reloadProject(project: ProjectConfig): Promise<void> {
  const runtime = runtimes.get(project.id)!;
  if (runtime.busy) throw new Error("BUSY: project is already being updated or reloaded");

  runtime.busy = true;
  runtime.state = "reloading";
  runtime.last_error = null;
  const wasRunning = runtime.child !== null;

  try {
    await copyEnvironment(project);
    if (runtime.child) await stopChild(project);
    const child = await startChild(project);
    await waitHealthy(project, child);
    runtime.commit = await currentCommit(project);
    runtime.state = "running";
    await appendLog(project, "RELOADED");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (runtime.child) await stopChild(project);
    runtime.state = "failed";
    runtime.last_error = message;

    if (wasRunning) {
      try {
        const rollbackChild = await startChild(project);
        await waitHealthy(project, rollbackChild);
        runtime.state = "running_with_error";
        runtime.last_error = message + " (previous revision restarted)";
      } catch (rollbackError) {
        runtime.last_error += "; restart recovery failed: " +
          (rollbackError instanceof Error ? rollbackError.message : String(rollbackError));
      }
    }
    await appendLog(project, "RELOAD FAILED: " + runtime.last_error);
    throw new Error(runtime.last_error);
  } finally {
    runtime.busy = false;
  }
}

function safeEqual(left: string, right: string): boolean {
  const a = encoder.encode(left);
  const b = encoder.encode(right);
  let diff = a.length ^ b.length;
  const length = Math.max(a.length, b.length);
  for (let index = 0; index < length; index++) {
    diff |= (a[index] ?? 0) ^ (b[index] ?? 0);
  }
  return diff === 0;
}

function isAuthorized(request: Request): boolean {
  const authorization = request.headers.get("authorization") ?? "";
  const bearer = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
  const headerToken = request.headers.get("x-update-token") ?? "";
  return safeEqual(bearer || headerToken, UPDATE_TOKEN);
}

function statusOf(project: ProjectConfig): Record<string, unknown> {
  const runtime = runtimes.get(project.id)!;
  return {
    id: project.id,
    port: project.port,
    state: runtime.state,
    busy: runtime.busy,
    running: runtime.child !== null,
    pid: runtime.pid,
    commit: runtime.commit,
    last_started_at: runtime.last_started_at,
    last_updated_at: runtime.last_updated_at,
    last_error: runtime.last_error,
  };
}

function json(data: unknown, status = 200): Response {
  return Response.json(data, {
    status,
    headers: {
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  });
}

function routePath(url: URL): string | null {
  if (!API_PREFIX) return url.pathname;
  if (url.pathname === API_PREFIX) return "/";
  if (!url.pathname.startsWith(API_PREFIX + "/")) return null;
  return url.pathname.slice(API_PREFIX.length);
}

const server = Deno.serve({ hostname: HOST, port: PORT }, async (request) => {
  const url = new URL(request.url);
  const path = routePath(url);
  if (path === null) return json({ error: "Not Found" }, 404);

  if (path === "/health" && request.method === "GET") {
    return json({ ok: true, service: "deno-project-host" });
  }

  if (!isAuthorized(request)) {
    return json({ error: "Unauthorized" }, 401);
  }

  if (path === "/api/status" && request.method === "GET") {
    return json({ projects: [...projects.values()].map(statusOf) });
  }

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
      if (actionMatch[1] === "update") {
        const result = await updateProject(project);
        return json({ ok: true, project: project.id, ...result });
      }
      await reloadProject(project);
      return json({ ok: true, project: project.id, reloaded: true });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return json({ ok: false, project: project.id, error: message }, message.startsWith("BUSY:") ? 409 : 500);
    }
  }

  return json({ error: "Not Found" }, 404);
});

console.log("Deno Project Host listening on http://" + HOST + ":" + PORT + (API_PREFIX || ""));
console.log("Projects: " + [...projects.keys()].join(", "));

// Install signal handlers before initializing projects so shutdown during
// a long build cannot leave newly launched services behind.
async function shutdown(signal: "SIGINT" | "SIGTERM"): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(signal + " received; draining management API");
  try {
    await server.shutdown();
  } catch (error) {
    console.error("Management API shutdown failed:", error);
  }
  for (const project of [...projects.values()].reverse()) {
    try {
      await stopChild(project);
    } catch (error) {
      console.error("[" + project.id + "] shutdown failed:", error);
    }
  }
  console.log("Deno Project Host stopped");
}

const onSigint = () => { void shutdown("SIGINT"); };
const onSigterm = () => { void shutdown("SIGTERM"); };
Deno.addSignalListener("SIGINT", onSigint);
if (Deno.build.os !== "windows") Deno.addSignalListener("SIGTERM", onSigterm);

// The listener is available before builds begin, so a failed project cannot
// prevent the management API or the other projects from starting.
for (const project of projects.values()) {
  if (shuttingDown) break;
  await initializeProject(project);
}

await server.finished;
Deno.removeSignalListener("SIGINT", onSigint);
if (Deno.build.os !== "windows") Deno.removeSignalListener("SIGTERM", onSigterm);
