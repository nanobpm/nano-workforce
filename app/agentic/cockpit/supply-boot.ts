// The SUPPLY-only cockpit boot/orchestration layer (ADR 0056, H5 / #148).
//
// Wires the supply cockpit together from injected capabilities, with NO direct dependency on the
// browser, a socket implementation, or xterm.js — everything is passed in ({@link SupplyCockpitEnv}).
// That is what lets the same page render identically embedded (console App View, ADR 0057) and
// standalone (the shells differ only in the `host` element and the concrete capabilities), and what
// makes the live-refresh + drill-in + resume-on-reconnect path unit-testable on Node.
//
// It mirrors the packaged `@nanobpm/agentic/cockpit` boot DISCIPLINE (a self-scheduling poll; a
// persistent terminal region a refresh never wipes; drill-in that resumes-from-offset on every
// reconnect) but renders the SUPPLY-only worker list ({@link ./supply-render.ts}) instead of the
// demand×supply matrix. The genuinely reusable, correctness-critical parts — the relay client and the
// resume-from-offset terminal session — are REUSED from the package ({@link RelayChannelClient},
// {@link TerminalSession}); only the supply projection the package does not provide is authored here.
//
// Responsibilities:
//  - a self-scheduling poll of the app's SUPPLY report that re-renders the worker list each pass (a
//    slow fetch can't overlap the next — mirrors the nano-workforce review-poller discipline);
//  - drill-into-a-worker: open a {@link RelayChannelClient} + {@link TerminalSession} for the selected
//    stream, mount its output into a PERSISTENT terminal region (so a list refresh never wipes it),
//    and re-attach on every reconnect so the terminal SURVIVES a cockpit reconnect via resume-from-offset.
import {
  type DocumentLike,
  type ElementLike,
  RelayChannelClient,
  type Scheduler,
  type SocketFactory,
  TerminalSession,
  type TerminalSink,
} from "@nanobpm/agentic/cockpit";
import { agentHistoryPanelText, renderAgentHistory, renderAgentSessions } from "./agent-history-render.ts";
import {
  type AgentHistoryReport,
  type AgentInstanceListReport,
  agentHistoryView,
  agentRunFinished,
  agentRunRevision,
  agentSessionsView,
  openHistoryOutdated,
} from "./agent-history-view.ts";
import type { CockpitRoute } from "./cockpit-route.ts";
import { renderSupply } from "./supply-render.ts";
import type { SupplyReport, SupplyView } from "./supply-view.ts";
import { supplyView } from "./supply-view.ts";
import { renderWorkerDetail } from "./worker-detail-render.ts";
import { workerDetailView } from "./worker-detail-view.ts";

/** Mounts a terminal into `host` and returns the sink relay output is written to. */
export type CreateTerminal = (host: ElementLike) => TerminalSink;

/** The terminal region's mode. It only ever shows a LIVE relay stream; settled runs are read from the engine. */
export type TerminalMode = "live";

/** An opaque poll-timer handle (a Node `Timeout` or a browser timer id). */
export type TimerHandle = unknown;

export interface SupplyCockpitEnv {
  /** The element the cockpit renders into (standalone: `document.body`; embedded: the App View host). */
  readonly host: ElementLike;
  /** The document the renderer creates elements from. */
  readonly doc: DocumentLike;
  /** Fetches the latest SUPPLY report (e.g. over HTTP from the app's `/agentic/supply` endpoint). */
  readonly fetchSupply: () => Promise<SupplyReport>;
  /**
   * Fetches the engine-native AgentInstance list (`GET /agentic/agent-instances`, served from
   * `@nanobpm/urban`'s EngineClient `searchAgentInstances`) for the "past sessions" panel (issue
   * #745/#747/#755). On a worker's detail page it is called with that worker's `instance`, and the
   * panel becomes its "job history". Optional: when omitted the panel is not rendered. Must be
   * provided together with {@link fetchAgentHistory}.
   */
  readonly fetchAgentInstances?: (instance?: string) => Promise<AgentInstanceListReport>;
  /**
   * Fetches one AgentInstance's durable conversation history (turns + per-turn metrics) from engine
   * `searchAgentInstanceHistory` (`GET /agentic/agent-instances/{agentInstanceKey}/history`), for the
   * historical transcript view. Required for the agent-history panel's drill-in to work; must be
   * provided together with {@link fetchAgentInstances}.
   */
  readonly fetchAgentHistory?: (agentInstanceKey: string) => Promise<AgentHistoryReport>;
  /** Opens a socket to the app relay channel (one per drill-in connection). */
  readonly connectRelay: SocketFactory;
  /** Mounts the terminal widget (xterm.js in the browser) and returns its write sink. */
  readonly createTerminal: CreateTerminal;
  /** Reconnect scheduler for the relay client. Default `setTimeout(run, 0)`. */
  readonly schedule?: Scheduler;
  /** Poll scheduler. Default `setTimeout`. Injected so tests drive it by hand. Must pair with {@link clearTimer}. */
  readonly setTimer?: (run: () => void, ms: number) => TimerHandle;
  /** Cancels a poll timer. Default `clearTimeout`. Must pair with {@link setTimer}. */
  readonly clearTimer?: (handle: TimerHandle) => void;
  /** Poll interval in ms. Default 2000. */
  readonly refreshMs?: number;
  /** Bulk credit granted per terminal (re)subscribe. Default 1024. */
  readonly credit?: number;
  /** A live worker idle longer than this (ms) grades `stale`. Default 15000. */
  readonly staleAfterMs?: number;
  /**
   * Upper bound (ms) on a single engine history fetch. Default 15000. The list refresh is
   * single-flight, so a fetch that HANGS (never settles) would otherwise wedge the panel forever;
   * this timeout guarantees the wait settles so the flag clears and the next poll retries.
   */
  readonly pastFetchTimeoutMs?: number;
  /** Notified of a fetch/render/relay error (the poll keeps going). */
  readonly onError?: (err: unknown) => void;
}

/** The running supply cockpit; dispose to stop polling and tear down the terminal. */
export interface SupplyCockpitHandle {
  /** Run one fetch→render pass now (also the poll body). Resolves when rendered. */
  refresh(): Promise<void>;
  /** Start the self-scheduling poll loop (runs one pass immediately). */
  start(): void;
  /** Stop the poll loop (leaves the last render in place). */
  stop(): void;
  /** Drill into a worker's relay stream, opening a resumable LIVE terminal. */
  drill(stream: string): void;
  /** View one engine-native agent instance's settled conversation history in the agent-history panel. */
  viewAgentHistory(agentInstanceKey: string): Promise<void>;
  /** Open a worker's dedicated detail page. */
  openWorker(instance: string): void;
  /** Return to the main worker list. */
  back(): void;
  /** The current cockpit route. */
  readonly currentRoute: CockpitRoute;
  /** The stream currently drilled into, if any. */
  readonly currentStream: string | undefined;
  /** The agent instance whose settled history is currently shown in the agent-history panel, if any. */
  readonly currentAgentInstanceKey: string | undefined;
  /** Whether the terminal is showing a LIVE stream (undefined when idle). */
  readonly currentMode: TerminalMode | undefined;
  /** Stop everything and release the terminal connection. */
  dispose(): void;
}

const DEFAULT_REFRESH_MS = 2000;
const DEFAULT_PAST_FETCH_TIMEOUT_MS = 15000;

function isPosInt(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0;
}

interface Drill {
  readonly stream: string;
  readonly client: RelayChannelClient;
}

class SupplyCockpit implements SupplyCockpitHandle {
  readonly #env: SupplyCockpitEnv;
  readonly #listRegion: ElementLike;
  // The engine-native SETTLED agent-history panel (issue #745): a list region (the AgentInstance runs)
  // and a detail region (a selected instance's ordered conversation turns + metrics). Present only when
  // the engine agent-history read endpoints are wired.
  readonly #agentRegion: ElementLike | undefined;
  readonly #agentDetailRegion: ElementLike | undefined;
  readonly #terminalHost: ElementLike;
  readonly #terminalTitle: ElementLike;
  readonly #terminalNote: ElementLike;
  readonly #terminalPanel: ElementLike;
  readonly #refreshMs: number;
  readonly #pastFetchTimeoutMs: number;
  readonly #setTimer: (run: () => void, ms: number) => TimerHandle;
  readonly #clearTimer: (handle: TimerHandle) => void;
  readonly #timeouts = new Map<number, ReturnType<typeof setTimeout>>();
  #nextTimerId = 0;
  #timer: TimerHandle | undefined;
  #running = false;
  #disposed = false;
  #drill: Drill | undefined;
  // The currently mounted terminal, tracked so switching streams (and dispose) tears down the prior
  // xterm instance instead of leaking it + its listeners.
  #terminal: TerminalSink | undefined;
  // The terminal region's mode and the stream it is showing.
  #mode: TerminalMode | undefined;
  #shownStream: string | undefined;
  // Single-flight latch for the agent-history list refresh, so the poll can never stack engine
  // agent-instance fetches against a slow/unresponsive read endpoint.
  #agentRefreshing = false;
  #agentRefreshPending = false;
  // The agent instance whose settled history is currently rendered in the detail region, if any.
  #shownAgentInstanceKey: string | undefined;
  // Whether the shown history is final (its run had finished before its turns were read), and its
  // content, so re-reading an unfinished one redraws only when something changed.
  #shownHistoryFinal = false;
  #shownHistoryRevision: string | undefined;
  #shownHistoryContent: string | undefined;
  // True while the newest detail read is in flight: a list refresh then starts none of its own.
  #detailReading = false;
  // Identifies the newest detail selection. A newer selection or a route change bumps it, so a slower
  // read for the previous one is dropped instead of rendering over it.
  #detailToken = 0;
  #route: CockpitRoute = { kind: "main" };
  #view: SupplyView | undefined;
  // Bumped by every start()/stop() so an in-flight #tick() from a previous start cycle can't
  // reschedule after a stop→start race and leave two overlapping poll chains running.
  #generation = 0;

  constructor(env: SupplyCockpitEnv) {
    this.#env = env;
    this.#refreshMs = env.refreshMs ?? DEFAULT_REFRESH_MS;
    // refreshMs feeds setTimeout as a poll delay. A negative/NaN/fractional/unsafe value silently
    // collapses to a ~0ms delay, turning the poll into a hot loop that hammers the endpoint. Require
    // a positive safe integer up-front so a bad env option fails loudly instead.
    if (!isPosInt(this.#refreshMs)) {
      throw new RangeError(`SupplyCockpitEnv.refreshMs must be a positive safe integer, got ${this.#refreshMs}`);
    }
    this.#pastFetchTimeoutMs = env.pastFetchTimeoutMs ?? DEFAULT_PAST_FETCH_TIMEOUT_MS;
    if (!isPosInt(this.#pastFetchTimeoutMs)) {
      throw new RangeError(
        `SupplyCockpitEnv.pastFetchTimeoutMs must be a positive safe integer, got ${this.#pastFetchTimeoutMs}`,
      );
    }
    // setTimer/clearTimer are a matched pair: a caller-supplied setTimer returns opaque handles the
    // default clearTimer (which only understands the internal numeric-handle Map) cannot cancel,
    // leaving an un-stoppable poll loop. Fail fast rather than silently accept one without the other.
    if ((env.setTimer === undefined) !== (env.clearTimer === undefined)) {
      throw new Error("SupplyCockpitEnv.setTimer and clearTimer must be provided together (or neither)");
    }
    // The engine agent-history LIST source and the per-instance HISTORY source are a matched
    // pair: the panel renders whenever the list source is present, but its rows route through
    // viewAgentHistory(), which no-ops without the history source. Require both together (or neither).
    if ((env.fetchAgentInstances === undefined) !== (env.fetchAgentHistory === undefined)) {
      throw new Error("SupplyCockpitEnv.fetchAgentInstances and fetchAgentHistory must be provided together (or neither)");
    }
    this.#setTimer =
      env.setTimer ??
      ((run, ms) => {
        const id = this.#nextTimerId++;
        const timeout = setTimeout(() => {
          this.#timeouts.delete(id);
          run();
        }, ms);
        // A pending default timer (poll delay or the bounded-fetch timeout below) must never keep the
        // process alive on its own — a no-op in the browser, where timer handles have no `unref`.
        timeout.unref?.();
        this.#timeouts.set(id, timeout);
        return id;
      });
    this.#clearTimer =
      env.clearTimer ??
      ((handle) => {
        if (typeof handle !== "number") return;
        const timeout = this.#timeouts.get(handle);
        if (timeout !== undefined) {
          clearTimeout(timeout);
          this.#timeouts.delete(handle);
        }
      });

    // Build the stable skeleton once: a volatile list region the poll re-renders, and a
    // PERSISTENT terminal region a refresh never touches (so a drilled-in terminal survives).
    env.host.replaceChildren();
    const shell = env.doc.createElement("div");
    shell.className = "cockpit-shell";
    this.#listRegion = env.doc.createElement("div");
    this.#listRegion.className = "cockpit-supply-region";
    // The engine-native agent-history panel: a list region + a detail region, present only when the
    // engine agent-history read endpoints are wired.
    if (env.fetchAgentInstances !== undefined) {
      this.#agentRegion = env.doc.createElement("div");
      this.#agentRegion.className = "cockpit-agent-region";
      this.#agentDetailRegion = env.doc.createElement("div");
      this.#agentDetailRegion.className = "cockpit-agent-detail-region";
    }
    this.#terminalPanel = env.doc.createElement("section");
    this.#terminalPanel.className = "cockpit-terminal";
    this.#terminalPanel.setAttribute("data-terminal-mode", "idle");
    this.#terminalTitle = env.doc.createElement("h2");
    this.#terminalTitle.className = "cockpit-panel-title";
    this.#terminalTitle.textContent = "Worker terminal";
    this.#terminalPanel.appendChild(this.#terminalTitle);
    this.#terminalHost = env.doc.createElement("div");
    this.#terminalHost.className = "cockpit-terminal-host";
    this.#terminalHost.setAttribute("data-terminal", "host");
    this.#terminalPanel.appendChild(this.#terminalHost);
    // A status note under the terminal, shown while a LIVE drill has connected but no output has
    // arrived yet (a quiet job between frames): without it the panel is an indistinguishable blank
    // black rectangle, so the operator can't tell "connected, waiting" from "broken". Cleared the
    // instant the first frame is written, and on every mode change.
    this.#terminalNote = env.doc.createElement("p");
    this.#terminalNote.className = "cockpit-terminal-note";
    this.#terminalNote.setAttribute("data-terminal-note", "none");
    this.#terminalPanel.appendChild(this.#terminalNote);
    // Order MUST match the browser twin (pages/cockpit/mount.js) and its tests: the terminal sits
    // directly beneath the supply list, since cockpit.css keys layout off DOM order (no grid areas).
    // supply list → terminal → agent list → agent detail.
    shell.appendChild(this.#listRegion);
    shell.appendChild(this.#terminalPanel);
    if (this.#agentRegion !== undefined) shell.appendChild(this.#agentRegion);
    if (this.#agentDetailRegion !== undefined) shell.appendChild(this.#agentDetailRegion);
    env.host.appendChild(shell);
  }

  get currentStream(): string | undefined {
    return this.#shownStream;
  }

  get currentAgentInstanceKey(): string | undefined {
    return this.#shownAgentInstanceKey;
  }

  get currentMode(): TerminalMode | undefined {
    return this.#mode;
  }

  get currentRoute(): CockpitRoute {
    return this.#route;
  }

  /** Reflect the terminal region's mode on the panel (title + `data-terminal-mode`). */
  #setMode(mode: TerminalMode | undefined, stream: string | undefined): void {
    this.#mode = mode;
    this.#shownStream = stream;
    this.#terminalPanel.setAttribute("data-terminal-mode", mode ?? "idle");
    if (mode === "live") this.#terminalTitle.textContent = "Worker terminal — live";
    else this.#terminalTitle.textContent = "Worker terminal";
    // Any mode change replaces what's behind the panel, so the prior "waiting for output" note is
    // stale — clear it. A live drill re-arms it (below) once its fresh terminal is mounted.
    this.#setNote(undefined);
  }

  /** Show (or clear) the terminal status note — the "connecting" / "waiting for output" affordance. */
  #setNote(text: string | undefined, state: "connecting" | "waiting" = "waiting"): void {
    if (text === undefined) {
      this.#terminalNote.textContent = "";
      this.#terminalNote.setAttribute("data-terminal-note", "none");
      return;
    }
    this.#terminalNote.textContent = text;
    this.#terminalNote.setAttribute("data-terminal-note", state);
  }

  async refresh(): Promise<void> {
    if (this.#disposed) return;
    let report: SupplyReport;
    try {
      report = await this.#env.fetchSupply();
    } catch (err) {
      if (this.#disposed) return;
      this.#env.onError?.(err);
      return;
    }
    if (this.#disposed) return;
    try {
      this.#view = supplyView(report, { staleAfterMs: this.#env.staleAfterMs });
      this.#renderRoute();
    } catch (err) {
      this.#env.onError?.(err);
    }
    // Fire-and-forget: a slow/hung history endpoint must never gate the supply poll's next tick.
    // #refreshAgentHistory is single-flight + bounded.
    void this.#refreshAgentHistory();
  }

  #renderRoute(): void {
    const view = this.#view;
    if (view === undefined) return;
    if (this.#route.kind === "worker") {
      renderWorkerDetail(this.#listRegion, this.#env.doc, workerDetailView(view, this.#route.instance), {
        onBack: () => this.back(),
        onDrill: (stream) => this.drill(stream),
      });
      return;
    }
    renderSupply(this.#listRegion, this.#env.doc, view, {
      onDrill: (stream) => this.drill(stream),
      onOpenWorker: (instance) => this.openWorker(instance),
    });
  }

  /** Move to `route`. A different worker (or none) drops the previous route's list, detail, selection
   * and in-flight detail read, so one worker's conversation never shows under another's header. */
  #navigate(route: CockpitRoute): void {
    const previous = this.#routeInstance();
    this.#route = route;
    if (this.#routeInstance() !== previous) {
      this.#detailToken++;
      this.#detailReading = false;
      this.#shownAgentInstanceKey = undefined;
      this.#agentRegion?.replaceChildren();
      this.#agentDetailRegion?.replaceChildren();
    }
    try {
      this.#renderRoute();
    } catch (err) {
      this.#env.onError?.(err);
    }
    void this.#refreshAgentHistory();
  }

  /** The worker instance the current route is about, if any. */
  #routeInstance(): string | undefined {
    return this.#route.kind === "worker" ? this.#route.instance : undefined;
  }

  /** Fetch + render the engine-native SETTLED agent runs, when the read endpoints are wired: every run
   * on the main page ("Past sessions"), the worker's own runs on its detail page ("Job history").
   * Single-flight + bounded: an engine read fault/hang never blocks the live worker list. */
  async #refreshAgentHistory(): Promise<void> {
    const fetchAgentInstances = this.#env.fetchAgentInstances;
    if (fetchAgentInstances === undefined || this.#agentRegion === undefined) return;
    if (this.#agentRefreshing) {
      this.#agentRefreshPending = true;
      return;
    }
    this.#agentRefreshing = true;
    const instance = this.#routeInstance();
    try {
      let report: AgentInstanceListReport;
      try {
        report = await this.#bounded(() => fetchAgentInstances(instance), "agent-instances");
      } catch (err) {
        if (this.#disposed) return;
        this.#env.onError?.(err);
        return;
      }
      if (this.#disposed || this.#agentRegion === undefined) return;
      // The operator navigated while this read was in flight: drop it, and read the new route's runs.
      if (this.#routeInstance() !== instance) {
        this.#agentRefreshPending = true;
        return;
      }
      try {
        const view = agentSessionsView(report);
        renderAgentSessions(this.#agentRegion, this.#env.doc, view, {
          onSelect: (agentInstanceKey) => void this.viewAgentHistory(agentInstanceKey),
          ...(this.#shownAgentInstanceKey !== undefined ? { activeInstanceKey: this.#shownAgentInstanceKey } : {}),
          ...agentHistoryPanelText(instance),
        });
        // The open run finished or parked after its history was read: read it again until that is up to date.
        const shown = this.#shownAgentInstanceKey;
        const outdated = openHistoryOutdated(view.sessions, {
          agentInstanceKey: shown,
          final: this.#shownHistoryFinal,
          revision: this.#shownHistoryRevision,
        });
        if (shown !== undefined && outdated && !this.#detailReading) void this.viewAgentHistory(shown);
      } catch (err) {
        this.#env.onError?.(err);
      }
    } finally {
      this.#agentRefreshing = false;
      if (this.#agentRefreshPending && !this.#disposed) {
        this.#agentRefreshPending = false;
        void this.#refreshAgentHistory();
      }
    }
  }

  /**
   * Fetch + render one engine-native agent instance's SETTLED conversation history (turns + per-turn /
   * instance metrics) into the detail region, keyed by `agentInstanceKey` — the CONSUMER read path
   * (issue #745/#747). Bounded so a hung engine read can't wedge the panel. Read-as-absence: an unknown
   * key renders an explicit empty history, never an error.
   */
  async viewAgentHistory(agentInstanceKey: string): Promise<void> {
    if (this.#disposed) return;
    const fetchAgentHistory = this.#env.fetchAgentHistory;
    if (fetchAgentHistory === undefined || this.#agentDetailRegion === undefined) return;
    const token = ++this.#detailToken;
    this.#detailReading = true;
    let report: AgentHistoryReport;
    try {
      report = await this.#bounded(() => fetchAgentHistory(agentInstanceKey), "agent-history");
    } catch (err) {
      if (this.#disposed) return;
      this.#env.onError?.(err);
      return;
    } finally {
      if (token === this.#detailToken) this.#detailReading = false;
    }
    if (this.#disposed || token !== this.#detailToken) return;
    try {
      const reread = this.#shownAgentInstanceKey === agentInstanceKey;
      const content = JSON.stringify([report.items, report.page, report.instance]);
      // An unchanged re-read keeps the DOM, and with it the turns the operator expanded.
      if (!reread || content !== this.#shownHistoryContent) {
        renderAgentHistory(this.#agentDetailRegion, this.#env.doc, agentHistoryView(report));
      }
      this.#shownAgentInstanceKey = agentInstanceKey;
      this.#shownHistoryContent = content;
      this.#shownHistoryFinal = agentRunFinished(report.instance);
      this.#shownHistoryRevision = agentRunRevision(report.instance);
      // Re-render the list so a newly selected run shows as active (best-effort). A re-read must not:
      // the list refresh is what starts it, so the two would chase each other without a pause.
      if (!reread) void this.#refreshAgentHistory();
    } catch (err) {
      this.#env.onError?.(err);
    }
  }

  /**
   * Race an injected fetch against a timeout so the returned promise ALWAYS settles, even if the fetch
   * HANGS (never settles, not merely rejects). The single-flight list refresh depends on this: a hung
   * fetch would leave `#agentRefreshing` stuck `true` forever, permanently disabling the panel. The
   * wait settles (here, rejects), so the caller's `finally`/`catch` runs and the next poll can retry.
   * A hung fetch that resolves late is ignored (the `settled` latch drops it).
   */
  #bounded<T>(fetch: () => Promise<T>, what: string): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const handle = this.#setTimer(() => {
        if (settled) return;
        settled = true;
        // Clear our own handle on the timeout arm too, symmetric with the fetch arms below: a
        // caller-supplied clearTimer may reclaim a handle a fired timer still holds, and clearing here
        // guards against a custom scheduler re-invoking the callback (the settled latch is belt-and-braces).
        this.#clearTimer(handle);
        reject(new Error(`${what} fetch timed out after ${this.#pastFetchTimeoutMs}ms`));
      }, this.#pastFetchTimeoutMs);
      // Invoke the fetch inside try/catch so a SYNCHRONOUS throw (not a rejected promise) is handled on the
      // same arms as an async rejection: clear our timer and reject once. Without this, a sync throw escapes
      // the executor (rejecting the promise) but leaves the timeout handle scheduled — a leak that fires
      // (and, under a custom scheduler, could re-fire) long after the wait has already settled.
      let pending: Promise<T>;
      try {
        pending = fetch();
      } catch (err) {
        settled = true;
        this.#clearTimer(handle);
        reject(err);
        return;
      }
      pending.then(
        (report) => {
          if (settled) return;
          settled = true;
          this.#clearTimer(handle);
          resolve(report);
        },
        (err) => {
          if (settled) return;
          settled = true;
          this.#clearTimer(handle);
          reject(err);
        },
      );
    });
  }

  start(): void {
    if (this.#disposed || this.#running) return;
    this.#running = true;
    const generation = ++this.#generation;
    this.#tick(generation);
  }

  stop(): void {
    this.#running = false;
    // Invalidate any in-flight tick so its finally can't reschedule after this.
    this.#generation++;
    if (this.#timer !== undefined) {
      this.#clearTimer(this.#timer);
      this.#timer = undefined;
    }
  }

  #tick(generation: number): void {
    // Self-scheduling: schedule the NEXT pass only after this one settles, so a slow fetch can never
    // overlap its successor. The generation guard drops a stale tick whose start cycle was already
    // stopped (and possibly restarted), so a stop→start race never leaves two poll chains scheduling.
    void this.refresh().finally(() => {
      if (generation !== this.#generation || !this.#running || this.#disposed) return;
      this.#timer = this.#setTimer(() => this.#tick(generation), this.#refreshMs);
    });
  }

  drill(stream: string): void {
    if (this.#disposed) return;
    if (this.#mode === "live" && this.#drill?.stream === stream) return;
    // Close and drop the prior drill up-front so a synchronous failure while building the new one
    // (createTerminal, an invalid TerminalSession credit, or connect throwing) can't leave #drill
    // pointing at an already-closed client. #drill is re-set only once the new client is fully wired.
    this.#drill?.client.close();
    this.#drill = undefined;
    // Tear down the prior terminal before mounting a fresh one so repeated drills don't leak xterm
    // instances/listeners (replaceChildren only drops the DOM node, not the widget).
    this.#terminal?.dispose?.();
    this.#terminal = undefined;

    try {
      // Fresh terminal for the newly selected worker.
      this.#terminalHost.replaceChildren();
      const rawSink = this.#env.createTerminal(this.#terminalHost);
      this.#terminal = rawSink;

      // Wrap the sink so the FIRST byte of live output clears the "waiting for output" note. A drill
      // that connects to a quiet stream (a job between frames) otherwise shows a blank panel with no
      // signal it is working; the note stays until output flows, then vanishes on the first write.
      // Only `write` is proxied — TerminalSession never disposes the sink (teardown goes through
      // #terminal, which holds the raw sink), so the wrapper needs nothing else.
      let cleared = false;
      const sink: TerminalSink = {
        write: (chunk) => {
          if (!cleared) {
            cleared = true;
            this.#setNote(undefined);
          }
          rawSink.write(chunk);
        },
      };

      let session: TerminalSession | undefined;
      const client = new RelayChannelClient({
        connect: this.#env.connectRelay,
        onRelay: (message) => {
          // Promote the note to "waiting for live output" only once the hub ACKs the subscribe. Until
          // then it honestly reads "connecting", so a socket that never opens/subscribes stops
          // masquerading as a connected-but-quiet stream (#600). Gate on `!cleared` so a reconnect's
          // resubscribe ack does not re-arm the note after real output has already flowed.
          if (!cleared && "op" in message && message.op === "subscribed") {
            this.#setNote("Waiting for live output…", "waiting");
          }
          session?.handle(message);
        },
        // Re-attach on EVERY (re)connect → resume-from-offset: the terminal survives a cockpit
        // reconnect without losing or double-writing output.
        onOpen: () => session?.attach(),
        schedule: this.#env.schedule,
        onError: (err) => this.#env.onError?.(err),
      });
      session = new TerminalSession({
        stream,
        sink,
        send: (message) => client.sendRelay(message),
        credit: this.#env.credit,
      });
      client.open();
      this.#drill = { stream, client };
      this.#setMode("live", stream);
      // Arm the note as "connecting" (after #setMode, which clears it) BEFORE the socket opens. It only
      // becomes "waiting for live output" when the subscribe is ACKed (onRelay above) and clears on the
      // first byte, so a dead socket reads as "connecting", never a falsely-"connected" quiet stream (#600).
      this.#setNote("Connecting…", "connecting");
    } catch (err) {
      // Building the new terminal failed AFTER the prior drill + terminal were already torn down
      // above. Leaving #mode/#shownStream at their prior value would keep the panel showing a stale
      // "live" indicator backing a terminal that no longer exists, and a partially-built
      // #terminal (createTerminal returned before a later step threw) would leak. Reset the region to
      // idle before surfacing the error.
      this.#drill?.client.close();
      this.#drill = undefined;
      this.#terminal?.dispose?.();
      this.#terminal = undefined;
      this.#setMode(undefined, undefined);
      this.#env.onError?.(err);
    }
  }

  openWorker(instance: string): void {
    if (this.#disposed) return;
    this.#navigate({ kind: "worker", instance });
  }

  back(): void {
    if (this.#disposed) return;
    this.#navigate({ kind: "main" });
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.stop();
    this.#drill?.client.close();
    this.#drill = undefined;
    this.#terminal?.dispose?.();
    this.#terminal = undefined;
    this.#setMode(undefined, undefined);
  }
}

/** Boot the supply cockpit against an injected environment. Call {@link SupplyCockpitHandle.start} to poll. */
export function bootSupplyCockpit(env: SupplyCockpitEnv): SupplyCockpitHandle {
  return new SupplyCockpit(env);
}
