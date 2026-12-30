/**
 * Opening a connection to a configured server.
 *
 * Protocol revision 2026-07-28 removed the `initialize` handshake: a modern server is stateless
 * and must implement `server/discover`, while servers on 2025-11-25 and earlier still expect the
 * handshake. The SDK can probe for this, but defaults to legacy, so `auto` is set explicitly --
 * without it a modern-only server would look unreachable.
 */
import { Client, SSEClientTransport, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { getDefaultEnvironment, StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import type { Transport } from "@modelcontextprotocol/client";
import type { ConfiguredServer } from "../config/types";
import { createAuthProvider } from "./oauth";
import { endServer, groupServerProcesses, serverPid } from "./processes";
import { USER_AGENT, VERSION } from "../lib/version";
import { visibleControls } from "../lib/ui";
import { redactArgs } from "../lock/credentials";
import { boundReason, MAX_REASON_CHARS, UnreachableServerError } from "./types";
import { describeNetworkFailure } from "./network";
import { addressGuardedFetch, ForbiddenAddressError } from "../plugins/http";
import { localSourcesAllowed } from "../plugins/resolve";

export const DEFAULT_TIMEOUT_MS = 30_000;

/** Enough of a server's own diagnostics to act on, without pasting a log into the terminal. */
const STDERR_KEEP_BYTES = 2_000;

export interface Connection {
  client: Client;
  /** Whatever the server wrote to stderr, for stdio servers that failed to answer. */
  stderr(): string;
  /**
   * Why this connection stopped reading the server, when it did: a reply this tool cannot read
   * as sent, or more than a server may send. Takes precedence over whatever error the pending
   * request then fails with, which only says the connection closed.
   */
  refused(): string | undefined;
  /**
   * Which lists the server said changed since the last `watchChanges()`: `tools`, `resources`,
   * `prompts`. A listing read while one of these arrived may not be the list the server now has.
   */
  watchChanges(): void;
  changed(): string[];
  close(): Promise<void>;
}

/**
 * Everything one server may send during an audit, all replies together.
 *
 * A server answering 64 pages of 60,000 tools ran the audit out of memory in 29 seconds, inside
 * the default timeout: the process died with exit 134 rather than reporting the server, and in
 * the crawl one listed server killed the whole run. A surface a hundred times the largest
 * published one is still well under this.
 */
export const MAX_SURFACE_BYTES = 32 * 1024 * 1024;

/** Counts what a server sends, and stops reading it when it says something this tool must not pin. */
class SurfaceGuard {
  private messageBytes = 0;
  private wireBytes = 0;
  refusal: string | undefined;

  constructor(private readonly stop: () => void) {}

  refuse(reason: string): void {
    if (this.refusal !== undefined) return;
    this.refusal = reason;
    this.stop();
  }

  /** Bytes as they arrive over HTTP, before anything is parsed. */
  received(bytes: number): boolean {
    this.wireBytes += bytes;
    if (this.wireBytes <= MAX_SURFACE_BYTES) return true;
    this.refuse(tooLarge());
    return false;
  }

  /** A parsed message, before the client library sees it. False when it must not be passed on. */
  admit(message: unknown): boolean {
    if (this.refusal !== undefined) return false;
    const { bytes, prototypeKey } = inspectMessage(message);
    /*
     * The client library validates every reply against the specification's schemas, and in
     * rebuilding the objects drops any own key named `__proto__`. A tool parameter by that name
     * never reached the lock, so changing its description -- text a client that keeps raw keys
     * does show the model -- compared clean. It is not a name anything legitimate uses, and a
     * surface that cannot be read as it was sent cannot be pinned.
     */
    if (prototypeKey) {
      this.refuse("the server's reply contains a key named `__proto__`, which the MCP client library drops before it can be read; a surface that cannot be read as it was sent cannot be pinned");
      return false;
    }
    this.messageBytes += bytes;
    if (this.messageBytes > MAX_SURFACE_BYTES) {
      this.refuse(tooLarge());
      return false;
    }
    return true;
  }
}

function tooLarge(): string {
  return `the server sent more than ${MAX_SURFACE_BYTES / 1024 / 1024} MB while being audited, so it was stopped there; nothing was pinned`;
}

/** Approximate size, and whether any object has an own key named `__proto__`. Iterative: depth is the server's to choose. */
function inspectMessage(message: unknown): { bytes: number; prototypeKey: boolean } {
  let bytes = 0;
  let prototypeKey = false;
  const pending: unknown[] = [message];
  while (pending.length > 0) {
    const node = pending.pop();
    if (typeof node === "string") bytes += node.length + 2;
    else if (Array.isArray(node)) {
      bytes += 2;
      for (const member of node) pending.push(member);
    } else if (node !== null && typeof node === "object") {
      bytes += 2;
      if (Object.hasOwn(node, "__proto__")) prototypeKey = true;
      for (const key of Object.keys(node)) {
        bytes += key.length + 3;
        pending.push((node as Record<string, unknown>)[key]);
      }
    } else bytes += 5;
  }
  return { bytes, prototypeKey };
}

const INSPECTED = Symbol("stanchit.inspected");
type MessageHandler = NonNullable<Transport["onmessage"]> & { [INSPECTED]?: true };

/**
 * Puts the guard in front of whatever handler the client library installs, every time it
 * installs one. The library replaces `onmessage` during version negotiation and puts its saved
 * handler back afterwards, so this wraps on assignment, and a handler it already wrapped is kept
 * as it is rather than counted twice.
 */
function guardMessages(transport: Transport, guard: SurfaceGuard): void {
  let current: MessageHandler | undefined;
  Object.defineProperty(transport, "onmessage", {
    configurable: true,
    enumerable: true,
    get: () => current,
    set: (handler: MessageHandler | undefined) => {
      if (handler === undefined || handler[INSPECTED]) {
        current = handler;
        return;
      }
      const wrapped: MessageHandler = ((message: Parameters<MessageHandler>[0], extra?: Parameters<MessageHandler>[1]) => {
        if (guard.admit(message)) handler(message, extra);
      }) as MessageHandler;
      wrapped[INSPECTED] = true;
      current = wrapped;
    },
  });
}

/** A refusal of the address itself, anywhere in the chain of causes the SDK wraps it in. */
function forbiddenIn(error: unknown): ForbiddenAddressError | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 8 && current !== null && typeof current === "object"; depth += 1) {
    if (current instanceof ForbiddenAddressError) return current;
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

/** `fetch`, with what each response may add to the guard's count checked as it streams in. */
function guardedFetch(guard: SurfaceGuard, base: typeof fetch = fetch): typeof fetch {
  return (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const response = await base(input, init);
    if (!response.body) return response;
    const reader = response.body.getReader();
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        const { done, value } = await reader.read();
        if (done) {
          controller.close();
          return;
        }
        if (!guard.received(value.byteLength)) {
          await reader.cancel().catch(() => {});
          controller.error(new Error(guard.refusal));
          return;
        }
        controller.enqueue(value);
      },
      cancel: (reason) => reader.cancel(reason),
    });
    return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
  }) as typeof fetch;
}

/*
 * A line break or NUL in a header value or an environment value is refused before anything
 * is sent or started, and the refusal names the header or variable and never the value. Node's
 * own refusal quotes the whole value -- `Headers.append: "Token acme\n:sk-live-..." is an
 * invalid header value` -- and that message went into the reason, the pull request comment and
 * the reading. A secret read from a file with a trailing newline, beside another, was enough.
 */
const UNSENDABLE = /[\r\n\0]/;

export function refuseUnsendable(server: ConfiguredServer): void {
  const { transport } = server;
  if (transport.type === "stdio") {
    for (const [name, value] of Object.entries(transport.env)) {
      if (value.includes("\0")) throw new UnreachableServerError(server.name, `the environment variable ${name} contains a NUL character, which a process cannot be given; check where its value comes from`);
    }
    transport.args.forEach((arg, index) => {
      if (arg.includes("\0")) throw new UnreachableServerError(server.name, `argument ${index + 1} contains a NUL character, which a process cannot be given`);
    });
    return;
  }
  for (const [name, value] of Object.entries(transport.headers)) {
    if (UNSENDABLE.test(value)) {
      throw new UnreachableServerError(
        server.name,
        `the value of the ${name} header contains a line break or NUL, which HTTP does not allow; check the variable it is read from (a secret saved with a trailing newline is the usual cause)`,
      );
    }
  }
}

export function buildTransport(
  server: ConfiguredServer,
  captureStderr: (chunk: string) => void = () => {},
  options: { interactive?: boolean; fetch?: typeof fetch } = {},
): Transport {
  const { transport } = server;

  if (transport.type === "stdio") {
    // Before the first one starts: it, and everything it starts, can then be ended together.
    groupServerProcesses();
    const child = new StdioClientTransport({
      command: transport.command,
      args: transport.args,
      // The server's own environment plus whatever the config sets. Never the auditor's full env.
      env: { ...getDefaultEnvironment(), ...transport.env },
      cwd: transport.cwd,
      // Piped rather than inherited: a chatty server must not interleave with our report, but its
      // last words are the most useful thing we can show when it fails to answer.
      stderr: "pipe",
    });
    child.stderr?.on("data", (chunk: Buffer) => captureStderr(chunk.toString("utf8")));
    return child;
  }

  /*
   * A config that sets its own `user-agent` keeps it: some servers key on it, and overriding a
   * deliberate choice would audit a server under conditions the owner never configured. Header
   * names are not case-sensitive, so the default is left out whatever case the config writes it
   * in: spread after it as `User-Agent`, it was a second header, and the server received the two
   * joined -- "stanchit/0.10.0 (...), Custom/1.0" -- which is neither.
   */
  const ownAgent = Object.keys(transport.headers).some((name) => name.toLowerCase() === "user-agent");
  const headers = { ...(ownAgent ? {} : { "user-agent": USER_AGENT }), ...transport.headers };
  const url = new URL(transport.url);

  /*
   * HTTP+SSE has been deprecated since revision 2025-03-26 and is now Deprecated under the
   * feature lifecycle policy. A config that still declares it is audited on its own transport
   * rather than silently over Streamable HTTP, which would fail in a way that looked like the
   * server was down. `init` says so in its output.
   */
  // Present only when the config asked for OAuth or a prior `login` stored tokens; the SDK
  // refreshes them and retries a 401 on its own.
  const authProvider = createAuthProvider(server, options);

  const custom = options.fetch ? { fetch: options.fetch } : {};
  if (transport.type === "sse") return new SSEClientTransport(url, { requestInit: { headers }, authProvider, ...custom });

  return new StreamableHTTPClientTransport(url, { requestInit: { headers }, authProvider, ...custom });
}

/**
 * How long a server has to leave on its own once the audit is done with it, as long as the SDK's
 * close waits before it signals. Then the server is ended, with whatever it started (`endServer`).
 */
const CLOSE_GRACE_MS = 2_000;

/** Resolves when the promise settles or the time is up, whichever is first. */
async function settledWithin(promise: Promise<unknown>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const elapsed = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms);
    timer.unref();
  });
  await Promise.race([promise, elapsed]);
  clearTimeout(timer);
}

/**
 * The lines of a crash worth showing, which are almost never the last ones.
 *
 * This used to take `slice(-3)`. A Node process that dies on startup ends with the closing brace
 * of its own stack frame, a blank line and its version banner, so the tail is reliably the three
 * least informative lines it produced, and the reason was cut off above them. Against a real
 * server whose entry point had not been built, the report read:
 *
 *     server stderr: }
 *
 *     Node.js v26.7.0
 *
 * while the line that explained it, `Error: Cannot find module '.../dist/index.js'`, was dropped.
 *
 * So: keep the lines that name a failure, drop stack frames and the interpreter's own furniture,
 * and fall back to the first real lines rather than the last.
 */
export function diagnosticLines(stderr: string, limit = 3): string[] {
  const lines = stderr
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => line.trim().length > 0)
    // Stack frames, the caret a syntax error points with, a lone brace, and `Node.js vNN.N.N`.
    .filter((line) => !/^\s*(at\s|\^+$|[}\])]+$|Node\.js v[\d.]+$)/.test(line));

  const named = lines.filter((line) => /\b(error|exception|cannot|failed|refused|denied|not found|enoent|eacces)\b/i.test(line));
  const chosen = named.length > 0 ? named : lines;
  return chosen.slice(0, limit).map((line) => line.trim());
}

/** How much of one line of a server's stderr a reason keeps. Three lines of this fit a reason with room left. */
export const STDERR_LINE_CHARS = 300;

/**
 * Credentials in one line of stderr replaced, by the redaction the lock applies to a server's
 * arguments: the line whole first, which reads JSON log lines, `Name: value` headers and
 * `name=value` pairs, and then word by word, which reads `--api-key VALUE`, a URL's password and
 * a bare random token.
 */
function redactLine(line: string): string {
  const whole = redactArgs([line])[0] ?? line;
  const parts = whole.split(/(\s+)/);
  // `split` with a captured separator alternates: words at even positions, whitespace at odd.
  const words = redactArgs(parts.filter((_, index) => index % 2 === 0));
  return parts.map((part, index) => (index % 2 === 0 ? (words[index / 2] ?? part) : part)).join("");
}

/**
 * The lines of a server's stderr that go into a failure reason, made fit to leave the process.
 *
 * A reason is printed, posted in the pull request comment, written into `--json` and SARIF, and
 * `push` used to be the only one that cut stderr out, on the grounds that "stderr is where a
 * server prints its tokens and paths". A server that printed its arguments on the way out put an
 * `--aws-secret-access-key` value into a pull request comment. Found in a security review. So the
 * lines are redacted, escaped so no control or invisible character survives into any of those
 * outputs, and each is bounded, before they are joined to anything. The values this run was
 * given to reach the server are taken out of the whole reason later, by `withoutSecrets`.
 */
export function stderrForReason(stderr: string): string[] {
  return diagnosticLines(stderr).map((line) => boundReason(visibleControls(redactLine(line)), STDERR_LINE_CHARS));
}

/**
 * How long the version probe waits for a stdio server: half its deadline.
 *
 * The SDK falls back to the 2025 handshake on stdio when `server/discover` goes unanswered, and
 * it knows it went unanswered only when the probe times out. The probe had the whole deadline, so
 * a 2025 server that ignores a request it does not know, rather than answering it with an error,
 * timed out the probe at the moment the audit gave up: "did not finish within 4000ms", and at
 * 8000ms the same, its log showing one request, `server/discover`. Half leaves the other half for
 * the fallback, which starts the server again; a modern server still has half its deadline to
 * answer the probe, fifteen seconds at the default, before it would be taken for an old one.
 *
 * Over HTTP the probe keeps the whole deadline: there, a probe that times out is an outage rather
 * than a fallback, and a shorter one would only fail a slow server sooner.
 */
export function probeTimeout(server: ConfiguredServer, timeoutMs: number): number {
  return server.transport.type === "stdio" ? Math.max(1, Math.floor(timeoutMs / 2)) : timeoutMs;
}

export async function connect(
  server: ConfiguredServer,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  options: {
    interactive?: boolean;
    /** Aborted when the caller gives up on the server: it is stopped there and then, process and all. */
    signal?: AbortSignal;
  } = {},
): Promise<Connection> {
  let stderrBuffer = "";
  const captureStderr = (chunk: string): void => {
    stderrBuffer = (stderrBuffer + chunk).slice(-STDERR_KEEP_BYTES);
  };

  const client = new Client(
    { name: "stanchit", title: "stanchit", version: VERSION },
    {
      /*
       * We advertise nothing. An auditor never calls a tool, so it has no business offering
       * elicitation, sampling or roots -- a server that asks for them gets nothing to work with.
       */
      capabilities: {},
      versionNegotiation: { mode: "auto", probe: { timeoutMs: probeTimeout(server, timeoutMs) } },
    },
  );

  refuseUnsendable(server);

  /*
   * Each list's `list_changed` notification, recorded rather than acted on. Registered before the
   * connection opens, so one sent the moment it does is not missed; what counts is whether one
   * arrives while the lists are being read, which capture asks after each pass.
   */
  const changes = new Set<string>();
  for (const [list, method] of [
    ["tools", "notifications/tools/list_changed"],
    ["resources", "notifications/resources/list_changed"],
    ["prompts", "notifications/prompts/list_changed"],
  ] as const) {
    client.setNotificationHandler(method, () => {
      changes.add(list);
    });
  }

  let transport: Transport | undefined;
  /*
   * Stopped, not asked to leave: at the deadline, and when the guard stops reading a server. The
   * server and what it started first, then the transport; closing it as well ends a version probe
   * in progress, whose process is ended as the SDK disposes of it.
   */
  const stop = (): void => {
    const pid = serverPid(transport);
    if (pid !== undefined) endServer(pid);
    void transport?.close().catch(() => {});
  };
  const guard = new SurfaceGuard(stop);
  try {
    /*
     * A plugin's server is at an address a third party chose, and is held to the rules a plugin's
     * own download is: no loopback, link-local or metadata host, as written or as resolved by the
     * connection itself. A configured server's address is the project's choice, and is not.
     */
    const base = server.source.plugin !== undefined ? addressGuardedFetch({ allowLoopback: localSourcesAllowed() }) : fetch;
    transport = buildTransport(server, captureStderr, { ...options, fetch: guardedFetch(guard, base) });
  } catch (error) {
    throw new UnreachableServerError(server.name, `could not prepare transport: ${(error as Error).message}`, error);
  }
  guardMessages(transport, guard);

  const built = transport;
  if (built instanceof StdioClientTransport) {
    /*
     * The SDK starts the server's own process only once its probe has finished, which can be after
     * the caller gave up: the deadline passing during the probe left nothing to stop yet, and then a
     * process was started that nobody would.
     */
    const start = built.start.bind(built);
    built.start = async () => {
      await start();
      if (options.signal?.aborted) {
        stop();
        throw new UnreachableServerError(server.name, "stopped: the deadline passed while it was starting");
      }
    };
  }
  options.signal?.addEventListener("abort", stop, { once: true });
  /*
   * The SDK's own close, which asks the server to leave by ending its input. Whatever has not left
   * by the time the SDK would signal the server is ended, the processes the server started
   * included: the SDK signals only its own child, so a server behind a launcher that does not pass
   * SIGTERM on was left running, and the SDK waited on it for another two seconds besides.
   */
  const close = async (): Promise<void> => {
    options.signal?.removeEventListener("abort", stop);
    const pid = serverPid(built);
    const closing = client.close().catch(() => {});
    if (pid !== undefined) {
      await settledWithin(closing, CLOSE_GRACE_MS);
      endServer(pid);
    }
    await closing;
  };

  try {
    await client.connect(transport, { timeout: timeoutMs });
  } catch (error) {
    if (options.signal?.aborted) stop();
    await close();
    if (guard.refusal !== undefined) throw new UnreachableServerError(server.name, guard.refusal, error);
    // Said as the plugin's own address is said when it is refused as written, not as a failed probe.
    const forbidden = forbiddenIn(error);
    if (forbidden !== undefined) throw new UnreachableServerError(server.name, `${forbidden.message}: the plugin chose it, not the project`, error);
    const detail = stderrBuffer.trim();
    // The network's own reason, when there is one: "fetch failed" alone does not say what to fix.
    const network = describeNetworkFailure(error);
    // Half the bound at most, so a long error body leaves room for the stderr that explains it.
    throw new UnreachableServerError(
      server.name,
      `${boundReason((error as Error).message, MAX_REASON_CHARS / 2)}${network ? ` (${network})` : ""}${detail ? `\n  server stderr: ${stderrForReason(detail).join("\n  ")}` : ""}`,
      error,
    );
  }

  return {
    client,
    stderr: () => stderrBuffer,
    refused: () => guard.refusal,
    watchChanges: () => changes.clear(),
    changed: () => [...changes].sort(),
    close,
  };
}
