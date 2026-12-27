/* dsh-clear-command client bundle — hides transcript rows already cleared by /clear.
 *
 * Why this exists: Chat builds its human transcript from append-origin surface
 * events only (a landed replacement is model-only, by design), so a /clear
 * replacement erases the model context but leaves the old rows on screen.
 * This module wraps the Chat view builder and marks every node anchored at or
 * before the latest successful /clear marker as `visibility: "hidden"`, and
 * keeps the /clear command row itself as visible feedback.
 */
window.__ModuleLoader__.load({
  id: "dsh-clear-command",
  factory: (require) => {
    var module = { exports: {} };
    "use strict";

    const name = "clear-command";
    /* Only the two services the transcript hiding cannot work without are
     * declared here; the preset picker's services are looked up with ctx.get()
     * (the same pattern dsh-better-sidebar uses), so a build without them
     * degrades to in-place clearing instead of failing this bundle. */
    const inject = ["uiConversation", "sessions"];

    function tryService(ctx, path) {
      try {
        return ctx.get(path);
      } catch {
        return undefined;
      }
    }

    /* Remote namespaces are themselves services, so a namespace has to be
     * looked up directly: reading `ctx.get("remote").<ns>` trips the inject
     * guard. DSH 0.4.0+ canonicalises the associate key to `remote:<ns>`;
     * older hosts expose it as the dotted `remote.<ns>`. */
    function tryRemoteService(ctx, namespace) {
      const canonical = tryService(ctx, "remote:" + namespace);
      if (canonical !== undefined) return canonical;
      return tryService(ctx, "remote." + namespace);
    }

    function tryAgentPresets(ctx) {
      const direct = tryRemoteService(ctx, "agentPresets");
      if (direct !== undefined) return direct;
      /* Older hosts may only expose the namespace through the `remote`
       * proxy; reading it there can trip the inject guard, so it stays
       * behind a try/catch. */
      try {
        return ctx.get("remote")?.agentPresets;
      } catch {
        return undefined;
      }
    }

    const CLEAR_COMMAND = "clear";
    const CLEAR_VIEW_COMMAND = "clearview";
    const patches = new Map();
    let currentCleanup;
    /* Shared across activations: reloading the bundle can leave an older hider
     * alive for a moment, and each instance logging the same line floods the
     * host console log. */
    let railLastLog = "";

    /* The right-hand turn rail is fed by two independent sources: the visible
     * timeline and the host `turnOutline` projection, which still lists every
     * turn ever recorded. Hiding transcript rows therefore cannot remove the old
     * marks. The builder publishes the oldest surviving turn through CUT_ATTR;
     * this hider hides every rail mark below it and restores marks as soon as
     * the attribute clears (or the turn becomes visible again). */
    const RAIL_BUTTON = "button[data-index][aria-label]";
    /* Rail marks are labelled "跳转到第 N 轮" / "Jump to turn N"; requiring that
     * wording keeps unrelated buttons (tabs, composer chips) out of the sweep. */
    const TURN_LABEL_RE = /轮|turn/i;
    /* The transcript builder knows exactly which turns survived the cut, so it
     * publishes the oldest surviving turn number here. The rail hider reads this
     * attribute instead of guessing from the DOM: rows are virtualized and the
     * per-turn process button does not exist for every turn. */
    const CUT_ATTR = "data-dsh-clear-visible-turn";
    /* Footer reset hand-off. FOOTER_ATTR is present once the session has had a
     * successful /clear: the host activity/usage pills and context meter fold
     * the whole durable log, so they would keep showing pre-clear totals.
     * FRESH_ATTR flips to "1" when a post-clear assistant step has settled,
     * which is also the point where the host context projection has sampled
     * the new request again. */
    const FOOTER_ATTR = "data-dsh-clear-footer";
    const FRESH_ATTR = "data-dsh-clear-fresh";
    /* Ownership: only the mounted composer of the active session may write
     * cut/footer attributes. Background/released view builders never touch
     * the DOM, so an empty rebuild of an old session cannot clear the active
     * session's state. The hidden anchor lets the hider find that session's
     * own dock instead of sweeping the whole document. */
    const OWNER_ATTR = "data-dsh-clear-owner";
    const ANCHOR_ATTR = "data-dsh-clear-session";

    function isTurnLabel(label) {
      return TURN_LABEL_RE.test(typeof label === "string" ? label : "");
    }

    function parseTurnLabel(label) {
      const match = /\d+/.exec(typeof label === "string" ? label : "");
      if (match === null) return undefined;
      const turn = Number(match[0]);
      return Number.isSafeInteger(turn) && turn >= 0 ? turn : undefined;
    }

    function installTurnRailHider() {
      if (typeof document === "undefined" || typeof MutationObserver === "undefined") return () => {};
      const saved = new Map();
      const footerSaved = new Map();
      let frame = 0;
      let stopped = false;
      let observer;

      const findAnchor = (body, sessionId) => {
        if (sessionId === null || typeof body?.querySelectorAll !== "function") return null;
        for (const anchor of body.querySelectorAll(`[${ANCHOR_ATTR}]`)) {
          if (anchor.getAttribute?.(ANCHOR_ATTR) === sessionId) return anchor;
        }
        return null;
      };
      const findRailRoot = (dock, body) => {
        if (dock === null || dock === undefined) return null;
        let node = dock;
        while (node !== null && node !== undefined && node !== body) {
          const parent = node.parentElement;
          if (parent === null || parent === undefined) break;
          if (typeof parent.querySelectorAll === "function" && parent.querySelectorAll(RAIL_BUTTON).length > 0) return parent;
          node = parent;
        }
        /* With an active dock but no rail buttons rendered yet, stay inside
         * its own pane instead of sweeping other sessions' rails. */
        return dock.parentElement ?? dock;
      };
      const hide = (button) => {
        if (!saved.has(button)) saved.set(button, button.style.display);
        button.style.display = "none";
      };
      const restore = (button) => {
        if (!saved.has(button)) return;
        button.style.display = saved.get(button) ?? "";
        saved.delete(button);
      };
      const restoreAll = () => {
        for (const button of [...saved.keys()]) restore(button);
      };
      const hideFooter = (el) => {
        if (!footerSaved.has(el)) footerSaved.set(el, el.style.display);
        el.style.display = "none";
      };
      const restoreFooter = (el) => {
        if (!footerSaved.has(el)) return;
        el.style.display = footerSaved.get(el) ?? "";
        footerSaved.delete(el);
      };
      const restoreAllFooter = () => {
        for (const el of [...footerSaved.keys()]) restoreFooter(el);
      };
      const isContextMeter = (el) => {
        if (el === null || el === undefined) return false;
        if (typeof el.tagName === "string" && el.tagName.toLowerCase() !== "span") return false;
        if (typeof el.hasAttribute === "function"
          && (el.hasAttribute("data-composer-stat") || el.hasAttribute("data-dsh-clear-stat"))) return false;
        if (typeof el.querySelector !== "function") return false;
        const button = el.querySelector('button[aria-haspopup="dialog"]');
        return button !== null && typeof button.querySelector === "function" && button.querySelector("svg circle") !== null;
      };

      const run = () => {
        frame = 0;
        if (stopped) return;
        const root = document.documentElement;
        const body = document.body;
        if (root === null || body === null) return;
        const owner = root.getAttribute(OWNER_ATTR);
        const anchor = findAnchor(body, owner);
        const dock = anchor?.closest?.("[data-composer-dock]") ?? null;
        const raw = root.getAttribute(CUT_ATTR);
        const seenRail = new Set();
        if (raw === null) {
          restoreAll();
        } else {
          const hideAll = raw === "none";
          const minTurn = hideAll ? Infinity : Number(raw);
          if (!hideAll && !Number.isSafeInteger(minTurn)) {
            restoreAll();
          } else {
            const railRoot = findRailRoot(dock, body);
            const buttons = typeof railRoot?.querySelectorAll === "function" ? railRoot.querySelectorAll(RAIL_BUTTON) : [];
            for (const button of buttons) {
              seenRail.add(button);
              const label = button.getAttribute("aria-label");
              if (!isTurnLabel(label)) {
                restore(button);
                continue;
              }
              const turn = parseTurnLabel(label);
              if (turn === undefined) continue;
              if (hideAll || turn < minTurn) hide(button);
              else restore(button);
            }
            const text = `cut=${raw} buttons=${buttons.length} hidden=${saved.size}`;
            if (text !== railLastLog) {
              railLastLog = text;
              console.error(`[clear-command] rail ${text}`);
            }
          }
        }
        for (const button of [...saved.keys()]) {
          if (seenRail.has(button)) continue;
          if (button.isConnected === false) saved.delete(button);
          else restore(button);
        }

        const footer = root.getAttribute(FOOTER_ATTR);
        const seenFooter = new Set();
        if (footer === null) {
          restoreAllFooter();
        } else {
          /* Host pills always read whole-log projections that /clear cannot
           * rewind; keep them hidden for the rest of this session and let the
           * plugin's own fresh-stats dock entries take their place. */
          const pills = typeof dock?.querySelectorAll === "function" ? dock.querySelectorAll("[data-composer-stat]") : [];
          for (const pill of pills) {
            seenFooter.add(pill);
            hideFooter(pill);
          }
          const fresh = root.getAttribute(FRESH_ATTR) === "1";
          const children = dock !== null && dock.children !== undefined ? Array.from(dock.children) : [];
          for (const meter of children) {
            if (!isContextMeter(meter)) continue;
            seenFooter.add(meter);
            if (fresh) restoreFooter(meter);
            else hideFooter(meter);
          }
        }
        for (const el of [...footerSaved.keys()]) {
          if (seenFooter.has(el)) continue;
          if (el.isConnected === false) footerSaved.delete(el);
          else restoreFooter(el);
        }
      };

      const schedule = () => {
        if (stopped || frame !== 0) return;
        frame = typeof requestAnimationFrame === "function" ? requestAnimationFrame(run) : setTimeout(run, 16);
      };

      try {
        observer = new MutationObserver(schedule);
        observer.observe(document.documentElement ?? document.body, {
          childList: true,
          subtree: true,
          attributes: true,
          attributeFilter: ["aria-label", "data-turn-process", OWNER_ATTR, CUT_ATTR, FOOTER_ATTR, FRESH_ATTR],
        });
      } catch {
        /* observation is best-effort; one initial pass still applies */
      }
      run();
      return () => {
        stopped = true;
        observer?.disconnect();
        if (frame !== 0) {
          if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(frame);
          else clearTimeout(frame);
          frame = 0;
        }
        restoreAll();
        restoreAllFooter();
      };
    }

    /* ------------------------------------------------------------------
     * Durable per-session clear record.
     *
     * The transcript window is paged (and its builder is released when the
     * session goes to the background), so the `/clear` marker cannot be read
     * from the view alone after a refresh. Remember the latest marker, the
     * cut turn and the host's whole-log counters at clear time under the
     * session id. Fresh readings are then host-projection deltas, independent
     * of how many history pages are loaded. Storage failures fall back to an
     * in-memory map for the lifetime of this page.
     * ------------------------------------------------------------------ */
    const RECORD_PREFIX = "dsh-clear-command:v1:";
    const memoryRecords = new Map();
    /* The side panel belongs to dsh-claude-style and reads whole-log host
     * projections. Keep its last host snapshot and route payloads here so the
     * clear plugin can show the same post-clear deltas as its footer. */
    const rightPanelSnapshots = new Map();
    const rightPanelData = new Map();
    const sidePanelInFlight = new Set();
    const costBaselineInFlight = new Set();
    let rightPanelKick = () => {};

    function nonNeg(value) {
      return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
    }

    function finiteNonNeg(value) {
      return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
    }

    function normalizeContextBaseline(source) {
      if (source === null || typeof source !== "object") return undefined;
      const window = source.window;
      const used = source.used;
      if (typeof window !== "number" || !Number.isFinite(window) || window <= 0) return undefined;
      if (typeof used !== "number" || !Number.isFinite(used) || used < 0) return undefined;
      return { used: Math.min(used, window), window };
    }

    function normalizeCostBaseline(source) {
      if (source === null || typeof source !== "object") return undefined;
      const cny = finiteNonNeg(source.cny);
      const usd = finiteNonNeg(source.usd);
      if (cny === undefined && usd === undefined) return undefined;
      return {
        ...(cny !== undefined ? { cny } : {}),
        ...(usd !== undefined ? { usd } : {}),
      };
    }

    /* Host contextPressure is shaped { projectedTokens|pressureTokens, contextWindow };
     * tests and the side-panel route use the smaller { used, window } shape. */
    function pressureOf(snapshot) {
      if (snapshot === null || snapshot === undefined) return undefined;
      if (typeof snapshot.getSnapshot === "function") {
        try {
          return pressureOf(snapshot.getSnapshot());
        } catch {
          return undefined;
        }
      }
      const direct = snapshot.value !== null && typeof snapshot.value === "object"
        && !("projectedTokens" in snapshot) && !("pressureTokens" in snapshot)
        && !("contextWindow" in snapshot) && !("used" in snapshot)
        ? snapshot.value
        : snapshot;
      if (direct === null || typeof direct !== "object") return undefined;
      const usedRaw = direct.projectedTokens !== undefined ? direct.projectedTokens : direct.pressureTokens;
      if (usedRaw !== undefined) {
        const used = finiteNonNeg(usedRaw);
        const window = direct.contextWindow !== undefined ? direct.contextWindow : direct.window;
        if (used === undefined || typeof window !== "number" || !Number.isFinite(window) || window <= 0) return undefined;
        return { used: Math.min(used, window), window };
      }
      return normalizeContextBaseline({ used: direct.used, window: direct.window });
    }

    function normalizeBaseline(source) {
      const value = source !== null && typeof source === "object" ? source : {};
      return {
        turns: nonNeg(value.turns),
        steps: nonNeg(value.steps),
        decodeMs: nonNeg(value.decodeMs),
        decodeTokens: nonNeg(value.decodeTokens),
        llmMs: nonNeg(value.llmMs),
        toolMs: nonNeg(value.toolMs),
        ttftMs: nonNeg(value.ttftMs),
        ttftSteps: nonNeg(value.ttftSteps),
        uncachedInputTokens: nonNeg(value.uncachedInputTokens),
        outputTokens: nonNeg(value.outputTokens),
        cacheReadTokens: nonNeg(value.cacheReadTokens),
        cacheWriteTokens: nonNeg(value.cacheWriteTokens),
      };
    }

    function normalizeClearRecord(raw) {
      if (raw === null || typeof raw !== "object" || (raw.v !== 1 && raw.v !== 2)) return undefined;
      if (!Number.isSafeInteger(raw.marker) || raw.marker < 0) return undefined;
      const record = {
        v: raw.v,
        marker: raw.marker,
        cutTurn: Number.isSafeInteger(raw.cutTurn) && raw.cutTurn >= 0 ? raw.cutTurn : null,
        baseline: normalizeBaseline(raw.baseline),
      };
      if (raw.v === 2) {
        const context = normalizeContextBaseline(raw.context);
        const cost = normalizeCostBaseline(raw.cost);
        if (context !== undefined) record.context = context;
        if (cost !== undefined) record.cost = cost;
        if (raw.currency === "CNY" || raw.currency === "USD") record.currency = raw.currency;
      }
      return record;
    }

    function readClearRecord(sessionId) {
      if (typeof sessionId !== "string" || sessionId.length === 0) return undefined;
      if (memoryRecords.has(sessionId)) return memoryRecords.get(sessionId);
      try {
        if (typeof localStorage === "undefined") return undefined;
        const raw = localStorage.getItem(RECORD_PREFIX + sessionId);
        if (typeof raw !== "string") return undefined;
        const record = normalizeClearRecord(JSON.parse(raw));
        if (record !== undefined) memoryRecords.set(sessionId, record);
        return record;
      } catch {
        return undefined;
      }
    }

    function saveClearRecord(sessionId, record) {
      if (typeof sessionId !== "string" || sessionId.length === 0) return;
      const normalized = normalizeClearRecord(record);
      if (normalized === undefined) return;
      memoryRecords.set(sessionId, normalized);
      try {
        if (typeof localStorage !== "undefined") localStorage.setItem(RECORD_PREFIX + sessionId, JSON.stringify(normalized));
      } catch {
        /* private mode / quota: the in-memory record still covers this page */
      }
    }

    function projectionsAvailable(stats, usage) {
      return stats !== null && typeof stats === "object" && usage !== null && typeof usage === "object";
    }

    function projectionBaseline(stats, usage) {
      return normalizeBaseline({
        turns: stats?.turns,
        steps: stats?.steps,
        decodeMs: stats?.decodeMs,
        decodeTokens: stats?.decodeTokens,
        llmMs: stats?.llmMs,
        toolMs: stats?.toolMs,
        ttftMs: stats?.ttftMs,
        ttftSteps: stats?.ttftSteps,
        uncachedInputTokens: usage?.uncachedInputTokens,
        outputTokens: usage?.outputTokens,
        cacheReadTokens: usage?.cacheReadTokens,
        cacheWriteTokens: usage?.cacheWriteTokens,
      });
    }

    function newClearRecord(marker, stats, usage, pressure) {
      const record = { v: 2, marker, cutTurn: null, baseline: projectionBaseline(stats, usage) };
      const context = normalizeContextBaseline(pressureOf(pressure));
      if (context !== undefined) record.context = context;
      return record;
    }

    function resolveClearRecord(sessionId, nodeMarker, stats, usage, pressure) {
      let record = readClearRecord(sessionId);
      if (!projectionsAvailable(stats, usage)) return record;
      if (record === undefined) {
        if (nodeMarker === undefined) return undefined;
        record = newClearRecord(nodeMarker, stats, usage, pressure);
        const currency = panelCurrencyFromDom();
        if (currency !== undefined) record.currency = currency;
        saveClearRecord(sessionId, record);
        return memoryRecords.get(sessionId);
      }
      if (nodeMarker !== undefined && nodeMarker > record.marker) {
        record = newClearRecord(nodeMarker, stats, usage, pressure);
        const currency = panelCurrencyFromDom();
        if (currency !== undefined) record.currency = currency;
        saveClearRecord(sessionId, record);
        return memoryRecords.get(sessionId);
      }
      return record;
    }

    function freshInfoFromProjection(stats, usage, baseline) {
      const base = normalizeBaseline(baseline);
      const delta = (current, previous) => Math.max(0, nonNeg(current) - previous);
      const turns = delta(stats?.turns, base.turns);
      const steps = delta(stats?.steps, base.steps);
      const decodeMs = delta(stats?.decodeMs, base.decodeMs);
      const decodeTokens = delta(stats?.decodeTokens, base.decodeTokens);
      return {
        active: true,
        activity: {
          turns,
          steps,
          speed: decodeMs > 0 ? formatTokensPerSecond(decodeTokens / (decodeMs / 1_000)) : null,
        },
        usage: {
          uncachedInputTokens: delta(usage?.uncachedInputTokens, base.uncachedInputTokens),
          outputTokens: delta(usage?.outputTokens, base.outputTokens),
          cacheReadTokens: delta(usage?.cacheReadTokens, base.cacheReadTokens),
          cacheWriteTokens: delta(usage?.cacheWriteTokens, base.cacheWriteTokens),
        },
      };
    }

    function publishOverlay(sessionId, state) {
      if (typeof document === "undefined") return false;
      const root = document.documentElement;
      if (root === null || root === undefined || typeof root.setAttribute !== "function") return false;
      if (typeof sessionId !== "string" || sessionId.length === 0) return false;
      root.setAttribute(OWNER_ATTR, sessionId);
      if (state?.rail === undefined) root.removeAttribute(CUT_ATTR);
      else root.setAttribute(CUT_ATTR, String(state.rail));
      if (state?.footer === true) {
        root.setAttribute(FOOTER_ATTR, "1");
        root.setAttribute(FRESH_ATTR, state.fresh === true ? "1" : "0");
      } else {
        root.removeAttribute(FOOTER_ATTR);
        root.removeAttribute(FRESH_ATTR);
      }
      return true;
    }

    function releaseOverlay(sessionId) {
      if (typeof document === "undefined") return;
      const root = document.documentElement;
      if (root === null || root === undefined || typeof root.getAttribute !== "function") return;
      if (root.getAttribute(OWNER_ATTR) !== sessionId) return;
      root.removeAttribute(OWNER_ATTR);
      root.removeAttribute(CUT_ATTR);
      root.removeAttribute(FOOTER_ATTR);
      root.removeAttribute(FRESH_ATTR);
    }

    /* ------------------------------------------------------------------
     * Preset picker: a bare `/clear` opens a popup listing the Agent presets.
     * Picking one clears this session and then starts a *new* blank session in
     * the same workspace under that preset, reusing the old title and sidebar
     * position; the old session is archived (recoverable). Picking the first
     * row keeps the historical in-place behaviour.
     *
     * Why a new session instead of switching in place: the Host locks the
     * preset once a session has run its first turn
     * (`agent-preset/locked: This session has already started`), and /clear
     * cannot rewind turn bookkeeping, so the only way to apply a preset is a
     * fresh blank session.
     * ------------------------------------------------------------------ */
    const KEEP_IN_PLACE = "__inplace__";

    function presetOptionsFromRoster(result, failure) {
      const keep = {
        id: KEEP_IN_PLACE,
        label: "仅清空当前会话",
        detail: typeof failure === "string" && failure.length > 0 ? `预设列表读取失败：${failure}` : "不新建会话，保留当前预设",
      };
      const presets = Array.isArray(result?.presets) ? result.presets : [];
      const options = presets
        .filter((preset) => typeof preset?.id === "string" && preset.id.length > 0 && preset.broken === undefined)
        .map((preset) => ({
          id: preset.id,
          label: preset.name ?? preset.id,
          detail: preset.description ?? (preset.isDefault === true ? "默认预设" : ""),
        }));
      return [keep, ...options];
    }

    /* Session titles live on the bound session / remote namespace, not on
     * the `sessions` list facade. Try the durable Remote call first, then
     * the workspace binding, and only then the legacy facade. */
    /* A list row carries the durable title in `title`; sessions whose title
     * projection has not been folded into the row yet still expose it through
     * `projectionValues`. Never copy the derived `displayTitle` (it is a UI
     * placeholder such as "New session"). */
    function titleOf(summary) {
      for (const candidate of [summary?.title, summary?.projectionValues?.title]) {
        if (typeof candidate === "string" && candidate.length > 0) return candidate;
      }
      return undefined;
    }

    async function renameSession(ctx, sessions, uiWorkspace, sessionId, title) {
      const remoteSession = tryRemoteService(ctx, "session");
      const attempts = [
        /* The client SessionManager owns the same durable rename and updates the
         * title projection locally, so the sidebar row changes immediately. */
        () => sessions?.manager?.rename?.(sessionId, title),
        () => remoteSession?.rename?.({ sessionId, title }),
        () => uiWorkspace?.binding?.(sessionId)?.session?.rename?.(title),
        () => sessions?.rename?.(sessionId, title),
      ];
      for (const attempt of attempts) {
        let pending;
        try {
          pending = attempt();
        } catch {
          continue;
        }
        if (pending === undefined) continue;
        let result;
        try {
          result = await pending;
        } catch {
          continue;
        }
        if (result === undefined || result?.ok !== false) return true;
      }
      return false;
    }

    /* Workspace attachment lands asynchronously after `sessions.create`, so
     * the new id may be missing from the workspace snapshot for a moment. */
    async function waitForWorkspaceMember(workspaces, workspaceId, sessionId, timeoutMs = 1500) {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        try {
          const snapshot = workspaces?.list?.getSnapshot?.();
          const row = (snapshot?.items ?? []).find((item) => item?.workspaceId === workspaceId);
          if (row === undefined) return false;
          if ((row.sessionIds ?? []).includes(sessionId)) return true;
        } catch {
          return false;
        }
        if (Date.now() >= deadline) return false;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    }

    let pinSnapshotWarned = false;

    function isPinned(workspaces, sessionId) {
      try {
        const snapshot = workspaces?.list?.getSnapshot?.();
        if (!Array.isArray(snapshot?.pinnedSessionIds)) {
          if (!pinSnapshotWarned) {
            pinSnapshotWarned = true;
            console.error("[clear-command] workspace snapshot has no pinnedSessionIds");
          }
          return false;
        }
        return snapshot.pinnedSessionIds.includes(sessionId);
      } catch {
        return false;
      }
    }

    /* ------------------------------------------------------------------
     * Right-hand session panel deltas.
     *
     * dsh-claude-style derives its Context / Session stats / Token usage
     * sections from whole-log host projections and its own side-panel route.
     * After /clear those totals still include pre-clear history, just like the
     * footer pills did before FRESH_ATTR. We keep the panel in sync with the
     * same durable record, patching only its numeric text/CSS values (labels,
     * structure and inline editors remain owned by dsh-claude-style).
     * ------------------------------------------------------------------ */
    function canFetchSidePanel() {
      return typeof fetch === "function" && typeof document !== "undefined" && typeof document.querySelector === "function";
    }

    async function fetchSidePanelCost(sessionId) {
      if (!canFetchSidePanel() || typeof sessionId !== "string" || sessionId.length === 0) return undefined;
      try {
        const response = await fetch(`dsh-claude-style/session-cost?id=${encodeURIComponent(sessionId)}`, { credentials: "same-origin" });
        if (!response.ok) return undefined;
        const body = await response.json();
        if (body?.ok !== true || body.value === null || typeof body.value !== "object") return undefined;
        return normalizeCostBaseline(body.value);
      } catch {
        return undefined;
      }
    }

    async function fetchSidePanelContext(sessionId) {
      if (!canFetchSidePanel() || typeof sessionId !== "string" || sessionId.length === 0) return undefined;
      try {
        const response = await fetch(`dsh-claude-style/session-panel?id=${encodeURIComponent(sessionId)}`, { credentials: "same-origin" });
        if (!response.ok) return undefined;
        const body = await response.json();
        if (body?.ok !== true || body.value?.context === null || typeof body.value?.context !== "object") return undefined;
        const context = body.value.context;
        const base = normalizeContextBaseline({ used: context.used, window: context.window });
        if (base === undefined) return undefined;
        const parts = Array.isArray(context.parts)
          ? context.parts
            .filter((part) => part !== null && typeof part === "object" && typeof part.kind === "string"
              && typeof part.tokens === "number" && Number.isFinite(part.tokens) && part.tokens >= 0)
            .map((part) => ({ kind: part.kind, tokens: part.tokens }))
          : [];
        return { used: base.used, window: base.window, parts };
      } catch {
        return undefined;
      }
    }

    function rightPanelEntry(sessionId) {
      let entry = rightPanelData.get(sessionId);
      if (entry === undefined) {
        entry = {};
        rightPanelData.set(sessionId, entry);
      }
      return entry;
    }

    function scheduleRightPanelSync() {
      try {
        rightPanelKick();
      } catch {
        /* best effort: the periodic pass still runs */
      }
    }

    async function ensureCostBaseline(sessionId, marker) {
      if (!canFetchSidePanel() || typeof sessionId !== "string" || sessionId.length === 0) return;
      const key = `${sessionId}:${marker}`;
      if (costBaselineInFlight.has(key)) return;
      costBaselineInFlight.add(key);
      try {
        const cost = await fetchSidePanelCost(sessionId);
        if (cost === undefined) return;
        const latest = readClearRecord(sessionId);
        if (latest?.v !== 2 || latest.marker !== marker || latest.cost !== undefined) return;
        const currency = panelCurrencyFromDom();
        saveClearRecord(sessionId, {
          ...latest,
          cost,
          ...(latest.currency === undefined && currency !== undefined ? { currency } : {}),
        });
        const entry = rightPanelEntry(sessionId);
        if (entry.marker === undefined || entry.marker === marker) {
          entry.marker = marker;
          if (entry.cost === undefined) entry.cost = cost;
        }
        scheduleRightPanelSync();
      } finally {
        costBaselineInFlight.delete(key);
      }
    }

    function ensureContextBaseline(sessionId, marker, pressure) {
      const latest = readClearRecord(sessionId);
      if (latest?.v !== 2 || latest.marker !== marker || latest.context !== undefined) return;
      const context = normalizeContextBaseline(pressure);
      if (context === undefined) return;
      saveClearRecord(sessionId, { ...latest, context });
      scheduleRightPanelSync();
    }

    function noteRightPanelSnapshot(sessionId, stats, usage, pressure, fresh) {
      if (typeof sessionId !== "string" || sessionId.length === 0) return;
      if (!projectionsAvailable(stats, usage)) {
        rightPanelSnapshots.delete(sessionId);
        return;
      }
      rightPanelSnapshots.set(sessionId, {
        stats,
        usage,
        pressure: pressureOf(pressure),
        fresh: fresh === true,
      });
    }

    function projectionValuesOf(ctx, sessionId) {
      try {
        const sessions = tryService(ctx, "sessions");
        return sessions?.list?.getSnapshot?.()?.projectionsBySession?.[sessionId]?.values;
      } catch {
        return undefined;
      }
    }

    function livePanelSnapshot(ctx, sessionId) {
      const existing = rightPanelSnapshots.get(sessionId);
      const values = projectionValuesOf(ctx, sessionId);
      if (projectionsAvailable(values?.sessionStats, values?.tokenUsage)) {
        return {
          stats: values.sessionStats,
          usage: values.tokenUsage,
          pressure: pressureOf(values.contextPressure) ?? existing?.pressure,
          fresh: existing?.fresh === true,
        };
      }
      return existing;
    }

    function panelDelta(current, previous) {
      return Math.max(0, nonNeg(current) - nonNeg(previous));
    }

    function contextChanged(current, previous) {
      return current !== undefined && previous !== undefined
        && (current.used !== previous.used || current.window !== previous.window);
    }

    function panelIsLive(record, snapshot) {
      if (snapshot.fresh === true) return true;
      if (panelDelta(snapshot.stats?.steps, record.baseline.steps) > 0) return true;
      return contextChanged(snapshot.pressure, record.context);
    }

    function panelLanguageZh() {
      const language = typeof navigator !== "undefined" && typeof navigator.language === "string" ? navigator.language : "zh";
      return !language.toLowerCase().startsWith("en");
    }

    const PANEL_UNIT_STEPS = [1_000, 1_000_000, 1_000_000_000, 1_000_000_000_000];

    /* Mirrors dsh-claude-style oC(): choose the largest unit, keep one decimal,
     * then promote when the rounded tenths reach 1000 (999999 -> 1M). */
    function panelCompactParts(value) {
      const rounded = Math.round(Number(value) || 0);
      if (rounded < 1_000) return { small: String(rounded), unit: 0, tenths: rounded * 10 };
      let unit = 0;
      while (unit + 1 < PANEL_UNIT_STEPS.length && rounded >= PANEL_UNIT_STEPS[unit + 1]) unit++;
      let tenths = Math.round(rounded / PANEL_UNIT_STEPS[unit] * 10);
      if (tenths >= 10_000 && unit + 1 < PANEL_UNIT_STEPS.length) {
        unit++;
        tenths = Math.round(rounded / PANEL_UNIT_STEPS[unit] * 10);
      }
      return { small: undefined, unit, tenths };
    }

    /* Mirrors vt(): lowercase compact context figures, e.g. 142.8k / 1M. */
    function panelContextValue(value) {
      const parts = panelCompactParts(value);
      if (parts.small !== undefined) return parts.small;
      return `${parts.tenths / 10}${["k", "M", "B", "T"][parts.unit]}`;
    }

    /* Mirrors kc(): uppercase compact tokens with a fixed decimal, e.g. 1.0K tok. */
    function panelTokenText(value) {
      const parts = panelCompactParts(value);
      if (parts.small !== undefined) return `${parts.small} tok`;
      return `${(parts.tenths / 10).toFixed(1)}${["K", "M", "B", "T"][parts.unit]} tok`;
    }

    /* Mirrors dsh-claude-style H2(e,t): 0 below a thousandth, integer once at
     * 10%, one decimal below that, never 99.9% when it has rounded to full. */
    function panelContextPercent(used, window) {
      if (!(window > 0) || !(used > 0)) return "0";
      const pct = Math.max(0, Math.min(100, used / window * 100));
      if (pct >= 99.95) return "100";
      if (pct >= 10 && Math.round(pct) < 100) return String(Math.round(pct));
      return String(Math.round(pct * 10) / 10);
    }

    function panelContextUsedText(sample, pct, zh) {
      if (typeof sample === "string") {
        if (sample.includes("已用")) return `已用 ${pct}%`;
        if (/used/i.test(sample)) return `${pct}% used`;
      }
      return zh ? `已用 ${pct}%` : `${pct}% used`;
    }

    function panelDuration(ms, zh) {
      const seconds = Math.max(0, ms) / 1_000;
      if (seconds < 60) {
        const rounded = Math.round(seconds * 10) / 10;
        return zh ? `${rounded}秒` : `${rounded}s`;
      }
      const total = Math.round(seconds);
      const minutes = Math.floor(total / 60);
      const rest = total % 60;
      return zh ? `${minutes}分${rest}秒` : `${minutes}m${rest}s`;
    }

    /* Mirrors dsh-claude-style MI(): four significant digits (promoting tiny
     * values to fixed decimals), then sm(): the shorter of that and four
     * fixed decimals. 0 -> "0.000", 0.05770112 -> "0.0577", 0.016001 ->
     * "0.0160". */
    function panelCost(amountMicros) {
      const amount = Number.isFinite(amountMicros) && amountMicros > 0 ? amountMicros / 1_000_000 : 0;
      const precise = amount.toPrecision(4);
      let significant = precise;
      if (precise.includes("e")) {
        const exponent = Math.floor(Math.log10(amount));
        if (exponent < 0) {
          const digits = 3 - exponent;
          significant = digits <= 100 ? amount.toFixed(digits) : `0.${"0".repeat(Math.min(100, -exponent))}`;
        } else {
          const [mantissa] = precise.split("e");
          const digits = mantissa.replace(".", "");
          const zeros = exponent - (digits.length - 1);
          significant = zeros >= 0
            ? `${digits}${"0".repeat(zeros)}`
            : `${digits.slice(0, exponent + 1)}.${digits.slice(exponent + 1)}`;
        }
      }
      if (amount >= 1e21) return significant;
      const fixed = amount.toFixed(4);
      return significant.length < fixed.length ? significant : fixed;
    }

    function panelCurrencyFromDom() {
      if (typeof document === "undefined" || typeof document.querySelector !== "function") return undefined;
      const aside = document.querySelector("[data-session-panel]");
      if (aside === null || aside === undefined) return undefined;
      const section = aside.querySelector('[data-session-panel-section="claude-style-tokens"]');
      if (section === null || section === undefined) return undefined;
      for (const row of section.querySelectorAll(".dsh-claude-panel-stat")) {
        const label = panelLabelKey(row.querySelector("dt")?.textContent);
        if (label !== "费用" && label !== "cost") continue;
        const text = row.querySelector("dd")?.textContent?.trim() ?? "";
        if (text.startsWith("$")) return "USD";
        if (text.startsWith("¥") || text.startsWith("￥")) return "CNY";
        return undefined;
      }
      return undefined;
    }

    function panelSpeedValue(decodeTokens, decodeMs) {
      if (!(decodeMs > 0)) return "0";
      const speed = nonNeg(decodeTokens) / (decodeMs / 1_000);
      return speed >= 10 ? String(Math.round(speed)) : String(Math.round(speed * 10) / 10);
    }

    function panelCostText(record, entry) {
      const base = record.cost;
      if (base === undefined) return "—";
      const currency = record.currency === "USD"
        || (record.currency === undefined && base.cny === undefined && base.usd !== undefined)
        ? "USD"
        : "CNY";
      const baseAmount = currency === "USD" ? base.usd : base.cny;
      if (baseAmount === undefined) return "—";
      const current = entry !== undefined && entry.marker === record.marker ? entry.cost : undefined;
      const now = finiteNonNeg(currency === "USD" ? current?.usd : current?.cny);
      const delta = Math.max(0, (now === undefined ? 0 : now) - baseAmount);
      return `${currency === "USD" ? "$" : "¥"}${panelCost(delta)}`;
    }

    function panelAggregateParts(parts, used) {
      const bucket = {
        system: 0,
        capability: 0,
        conversation: 0,
        reasoning: 0,
        "tool-call": 0,
        "tool-result": 0,
        attachment: 0,
        injection: 0,
      };
      for (const part of Array.isArray(parts) ? parts : []) {
        if (part === null || typeof part !== "object" || typeof part.kind !== "string") continue;
        const tokens = nonNeg(part.tokens);
        const key = part.kind === "tools" || part.kind === "mcp" || part.kind === "skills" ? "capability" : part.kind;
        if (Object.prototype.hasOwnProperty.call(bucket, key)) bucket[key] += tokens;
      }
      const order = ["system", "capability", "conversation", "reasoning", "tool-call", "tool-result", "attachment", "injection"];
      const total = order.reduce((sum, key) => sum + bucket[key], 0);
      const roundedUsed = Math.max(0, Math.round(used));
      const byKind = new Map();
      if (!(total > 0)) {
        if (roundedUsed > 0) byKind.set("injection", roundedUsed);
        return byKind;
      }
      let cumulative = 0;
      let previous = 0;
      for (const key of order) {
        if (!(bucket[key] > 0)) continue;
        cumulative += bucket[key];
        const boundary = Math.round(roundedUsed * cumulative / total);
        byKind.set(key, Math.max(0, boundary - previous));
        previous = boundary;
      }
      return byKind;
    }

    function panelClassString(el) {
      const value = el?.className;
      if (typeof value === "string") return value;
      if (typeof value?.baseVal === "string") return value.baseVal;
      return "";
    }

    function panelClassKind(el) {
      for (const token of panelClassString(el).split(/\s+/)) {
        if (token.startsWith("is-")) return token.slice(3);
      }
      return undefined;
    }

    function panelSetText(el, text) {
      if (el === null || el === undefined) return;
      if (el.textContent !== text) el.textContent = text;
    }

    function panelSetWidth(el, value) {
      if (el === null || el === undefined) return;
      if (el.style !== null && el.style !== undefined) {
        const current = el.style.width;
        if (current === value) return;
        /* CSSOM normalizes "4.10%" to "4.1%".  Re-writing it on every sync
         * would make the panel MutationObserver chase its own tail. */
        if (typeof current === "string" && typeof value === "string"
          && current.endsWith("%") && value.endsWith("%")
          && Math.abs(parseFloat(current) - parseFloat(value)) < 1e-6) return;
        el.style.width = value;
      } else if (typeof el.setAttribute === "function") {
        const style = `width:${value}`;
        if (typeof el.getAttribute !== "function" || el.getAttribute("style") !== style) el.setAttribute("style", style);
      }
    }

    function panelReading(aside, sectionId) {
      for (const candidate of aside.querySelectorAll(".dsh-claude-panel-section-reading")) {
        const owner = typeof candidate.closest === "function" ? candidate.closest("[data-session-panel-section]") : null;
        if (owner?.getAttribute?.("data-session-panel-section") === sectionId) return candidate;
      }
      const section = aside.querySelector(`[data-session-panel-section="${sectionId}"]`);
      return section?.querySelector?.(".dsh-claude-panel-section-reading") ?? undefined;
    }

    function applyContextPanel(aside, model, zh) {
      const section = aside.querySelector('[data-session-panel-section="claude-style-context"]');
      if (section === null || section === undefined) return;
      const pct = panelContextPercent(model.used, model.window);
      const percentEl = section.querySelector(".dsh-claude-panel-percent");
      const sample = percentEl?.textContent ?? "";
      const usedText = panelContextUsedText(sample, pct, zh);
      panelSetText(percentEl, usedText);
      const figures = section.querySelector(".dsh-claude-panel-figures");
      panelSetText(figures, `${panelContextValue(model.used)} / ${panelContextValue(model.window)}`);
      const bar = section.querySelector(".dsh-claude-panel-bar");
      if (bar !== null && bar !== undefined) {
        if (typeof bar.setAttribute === "function" && bar.getAttribute?.("aria-label") !== usedText) {
          bar.setAttribute("aria-label", usedText);
        }
        if (model.byKind !== undefined) {
          for (const segment of bar.querySelectorAll(".dsh-claude-panel-segment")) {
            const kind = panelClassKind(segment);
            if (kind === undefined) continue;
            const tokens = model.byKind.get(kind) ?? 0;
            const share = model.window > 0 ? Math.max(0, Math.min(100, tokens / model.window * 100)) : 0;
            panelSetWidth(segment, `${share.toFixed(2)}%`);
          }
        }
      }
      if (model.byKind !== undefined) {
        for (const row of section.querySelectorAll(".dsh-claude-panel-legend-row")) {
          const kind = panelClassKind(row.querySelector(".dsh-claude-panel-dot") ?? row);
          if (kind === undefined) continue;
          const tokenEl = row.querySelector("dd:not(.dsh-claude-panel-share)") ?? row.querySelector("dd");
          const shareEl = row.querySelector(".dsh-claude-panel-share") ?? row.querySelectorAll("dd")[1];
          if (tokenEl === null || tokenEl === undefined) continue;
          let tokens;
          if (kind === "free") tokens = Math.max(0, model.window - model.used);
          else tokens = model.byKind.get(kind) ?? 0;
          panelSetText(tokenEl, panelContextValue(tokens));
          if (shareEl !== null && shareEl !== undefined) {
            const share = model.window > 0 ? tokens / model.window * 100 : 0;
            panelSetText(shareEl, `${share.toFixed(1)}%`);
          }
        }
      }
      const reading = panelReading(aside, "claude-style-context");
      if (reading !== null && reading !== undefined) {
        const label = reading.querySelector("span") ?? reading;
        panelSetText(label, `${pct}%`);
        const mini = reading.querySelector(".dsh-claude-panel-context-mini");
        const fill = mini?.querySelector("span") ?? mini?.firstElementChild ?? null;
        const ratio = model.window > 0 ? Math.max(0, Math.min(100, model.used / model.window * 100)) : 0;
        panelSetWidth(fill, `${ratio}%`);
      }
    }

    const PANEL_STAT_LABELS = {
      "回合": "turns",
      "turns": "turns",
      "turn": "turns",
      "步骤": "steps",
      "steps": "steps",
      "step": "steps",
      "输出速度": "speed",
      "output speed": "speed",
      "首 token 平均": "ttft",
      "first token avg": "ttft",
      "模型用时": "model",
      "model time": "model",
      "工具调用用时": "tool",
      "tool time": "tool",
    };

    const PANEL_TOKEN_LABELS = {
      "费用": "cost",
      "cost": "cost",
      "缓存命中": "cacheHit",
      "cache hit": "cacheHit",
      "未缓存输入": "uncached",
      "uncached input": "uncached",
      "缓存读取": "cacheRead",
      "cache read": "cacheRead",
      "缓存写入": "cacheWrite",
      "cache write": "cacheWrite",
      "输出": "output",
      "output": "output",
    };

    function panelLabelKey(label) {
      return String(label ?? "").trim().toLowerCase().replace(/\s+/g, " ");
    }

    function panelStatValues(aside, sectionId, labelMap, values) {
      const section = aside.querySelector(`[data-session-panel-section="${sectionId}"]`);
      if (section === null || section === undefined) return;
      for (const row of section.querySelectorAll(".dsh-claude-panel-stat")) {
        const key = labelMap[panelLabelKey(row.querySelector("dt")?.textContent)];
        if (key === undefined) continue;
        panelSetText(row.querySelector("dd"), values[key] ?? "—");
      }
    }

    function applyStatsPanel(aside, snapshot, record, d, zh) {
      const speed = d.decodeMs > 0 ? `${panelSpeedValue(d.decodeTokens, d.decodeMs)} tok/s` : "—";
      const ttft = d.ttftSteps > 0 ? panelDuration(d.ttftMs / d.ttftSteps, zh) : "—";
      const values = {
        turns: String(Math.round(d.turns)),
        steps: String(Math.round(d.steps)),
        speed,
        ttft,
        model: panelDuration(d.llmMs, zh),
        tool: panelDuration(d.toolMs, zh),
      };
      panelStatValues(aside, "claude-style-stats", PANEL_STAT_LABELS, values);
      const reading = panelReading(aside, "claude-style-stats");
      if (reading !== null && reading !== undefined) {
        const turns = Math.round(d.turns);
        panelSetText(reading, d.decodeMs > 0
          ? speed
          : (zh ? `${turns} 回合` : `${turns} turn${turns === 1 ? "" : "s"}`));
      }
    }

    function applyTokensPanel(aside, snapshot, record, d, zh, entry) {
      const billed = d.uncachedInputTokens + d.cacheReadTokens + d.cacheWriteTokens;
      const total = billed + d.outputTokens;
      const cachePct = formatCacheHitPercent(d.cacheReadTokens, billed);
      const costText = panelCostText(record, entry);
      const values = {
        cost: costText,
        cacheHit: cachePct === null ? "—" : `${cachePct}%`,
        uncached: panelTokenText(d.uncachedInputTokens),
        cacheRead: panelTokenText(d.cacheReadTokens),
        cacheWrite: panelTokenText(d.cacheWriteTokens),
        output: panelTokenText(d.outputTokens),
      };
      panelStatValues(aside, "claude-style-tokens", PANEL_TOKEN_LABELS, values);
      const reading = panelReading(aside, "claude-style-tokens");
      if (reading !== null && reading !== undefined) {
        panelSetText(reading, costText !== "—" ? costText : panelTokenText(total));
      }
    }

    async function refreshSidePanelData(sessionId, record, live) {
      if (!canFetchSidePanel() || sidePanelInFlight.has(sessionId)) return;
      sidePanelInFlight.add(sessionId);
      try {
        const needCost = record.cost !== undefined || !live;
        const needContext = live || record.context === undefined;
        const [cost, context] = await Promise.all([
          needCost ? fetchSidePanelCost(sessionId) : Promise.resolve(undefined),
          needContext ? fetchSidePanelContext(sessionId) : Promise.resolve(undefined),
        ]);
        const latest = readClearRecord(sessionId);
        if (latest?.v !== 2 || latest.marker !== record.marker) return;
        const entry = rightPanelEntry(sessionId);
        entry.marker = record.marker;
        if (cost !== undefined) entry.cost = cost;
        if (context !== undefined) {
          entry.context = context;
          if (latest.context === undefined && !live) {
            saveClearRecord(sessionId, { ...latest, context: { used: context.used, window: context.window } });
          }
        }
        if (cost !== undefined && latest.cost === undefined && !live) {
          saveClearRecord(sessionId, { ...latest, cost });
        }
      } finally {
        sidePanelInFlight.delete(sessionId);
      }
      scheduleRightPanelSync();
    }

    function panelSessionId(aside) {
      const id = aside?.id;
      if (typeof id !== "string" || !id.startsWith("dsh-session-panel-")) return "";
      const sessionId = id.slice("dsh-session-panel-".length);
      if (sessionId.length === 0 || sessionId.startsWith("toggle-")) return "";
      return sessionId;
    }

    function syncRightPanelDom(ctx) {
      if (typeof document === "undefined" || typeof document.querySelector !== "function") return;
      const aside = document.querySelector("[data-session-panel]");
      if (aside === null || aside === undefined) return;
      const sessionId = panelSessionId(aside);
      if (sessionId.length === 0) return;
      const record = readClearRecord(sessionId);
      if (record?.v !== 2) return;
      if (record.currency === undefined) {
        const currency = panelCurrencyFromDom();
        if (currency !== undefined) {
          record.currency = currency;
          saveClearRecord(sessionId, { ...record, currency });
        }
      }
      const snapshot = livePanelSnapshot(ctx, sessionId);
      if (snapshot === undefined) return;
      const base = record.baseline;
      const d = {
        turns: panelDelta(snapshot.stats?.turns, base.turns),
        steps: panelDelta(snapshot.stats?.steps, base.steps),
        decodeMs: panelDelta(snapshot.stats?.decodeMs, base.decodeMs),
        decodeTokens: panelDelta(snapshot.stats?.decodeTokens, base.decodeTokens),
        llmMs: panelDelta(snapshot.stats?.llmMs, base.llmMs),
        toolMs: panelDelta(snapshot.stats?.toolMs, base.toolMs),
        ttftMs: panelDelta(snapshot.stats?.ttftMs, base.ttftMs),
        ttftSteps: panelDelta(snapshot.stats?.ttftSteps, base.ttftSteps),
        uncachedInputTokens: panelDelta(snapshot.usage?.uncachedInputTokens, base.uncachedInputTokens),
        outputTokens: panelDelta(snapshot.usage?.outputTokens, base.outputTokens),
        cacheReadTokens: panelDelta(snapshot.usage?.cacheReadTokens, base.cacheReadTokens),
        cacheWriteTokens: panelDelta(snapshot.usage?.cacheWriteTokens, base.cacheWriteTokens),
      };
      const zh = panelLanguageZh();
      if (record.context !== undefined) {
        const live = panelIsLive(record, snapshot);
        let model = { used: 0, window: record.context.window, byKind: new Map() };
        if (live) {
          const entry = rightPanelData.get(sessionId);
          const route = entry !== undefined && entry.marker === record.marker ? entry.context : undefined;
          let observed;
          if (contextChanged(route, record.context)) observed = route;
          else if (contextChanged(snapshot.pressure, record.context)) observed = snapshot.pressure;
          if (observed !== undefined) {
            model = {
              used: observed.used,
              window: observed.window,
              byKind: observed === route && Array.isArray(route.parts) && route.parts.length > 0
                ? panelAggregateParts(route.parts, observed.used)
                : undefined,
            };
          }
        }
        applyContextPanel(aside, model, zh);
      }
      applyStatsPanel(aside, snapshot, record, d, zh);
      const entry = rightPanelData.get(sessionId);
      applyTokensPanel(aside, snapshot, record, d, zh, entry);
    }

    function installRightPanelSync(ctx) {
      if (typeof document === "undefined" || typeof MutationObserver === "undefined") return () => {};
      let stopped = false;
      let timer;
      let observer;
      const runSync = () => {
        if (stopped) return;
        try { syncRightPanelDom(ctx); } catch { /* best effort: the periodic pass still runs */ }
      };
      const schedule = runSync;
      const tick = () => {
        if (stopped) return;
        if (typeof document.querySelector !== "function") return;
        const aside = document.querySelector("[data-session-panel]");
        const sessionId = panelSessionId(aside);
        if (sessionId.length === 0) return;
        const record = readClearRecord(sessionId);
        if (record?.v !== 2) return;
        const snapshot = livePanelSnapshot(ctx, sessionId);
        if (snapshot === undefined) return;
        const live = panelIsLive(record, snapshot);
        if (live || record.cost === undefined || record.context === undefined) {
          refreshSidePanelData(sessionId, record, live);
        }
        runSync();
      };
      try {
        observer = new MutationObserver(() => { runSync(); });
        observer.observe(document.body ?? document.documentElement, {
          childList: true,
          subtree: true,
          characterData: true,
          attributes: true,
          attributeFilter: ["style", "class", "id"],
        });
      } catch {
        /* observation is best-effort; the periodic pass still applies */
      }
      rightPanelKick = runSync;
      runSync();
      timer = setInterval(tick, 1_500);
      return () => {
        stopped = true;
        observer?.disconnect?.();
        if (timer !== undefined) clearInterval(timer);
        if (rightPanelKick === runSync) rightPanelKick = () => {};
      };
    }

    function installPresetPicker(ctx) {
      if (typeof ctx?.get !== "function") return () => {};
      const commandUi = tryService(ctx, "commandUi");
      const sessions = tryService(ctx, "sessions");
      const workspaces = tryService(ctx, "workspaces");
      const uiWorkspace = tryService(ctx, "uiWorkspace");
      if (commandUi === undefined || typeof commandUi.decorate !== "function" || sessions === undefined) {
        return () => {};
      }

      const workspaceOf = (sessionId) => {
        try {
          const snapshot = workspaces?.list?.getSnapshot?.();
          for (const item of snapshot?.items ?? []) {
            if ((item?.sessionIds ?? []).includes(sessionId)) return item.workspaceId;
          }
        } catch {
          /* workspace list is best effort */
        }
        return undefined;
      };

      const rememberBaseline = async (sessionId, result) => {
        const marker = result?.sourceEventSeq;
        if (!Number.isSafeInteger(marker) || marker < 0) return;
        try {
          const snapshot = sessions.list?.getSnapshot?.();
          const values = snapshot?.projectionsBySession?.[sessionId]?.values;
          if (!projectionsAvailable(values?.sessionStats, values?.tokenUsage)) return;
          const currency = panelCurrencyFromDom();
          const pendingCost = fetchSidePanelCost(sessionId);
          let context = pressureOf(values.contextPressure);
          if (context === undefined) {
            const routeContext = await fetchSidePanelContext(sessionId);
            if (routeContext !== undefined) context = { used: routeContext.used, window: routeContext.window };
          }
          const cost = await pendingCost;
          const record = newClearRecord(marker, values.sessionStats, values.tokenUsage, context);
          if (cost !== undefined) record.cost = cost;
          if (currency !== undefined) record.currency = currency;
          saveClearRecord(sessionId, record);
          if (cost !== undefined) {
            const entry = rightPanelEntry(sessionId);
            entry.marker = marker;
            entry.cost = cost;
          }
          scheduleRightPanelSync();
        } catch {
          /* the fresh-stats component also records the baseline when it sees the marker */
        }
      };

      /* commandUi.execute normalises a handler error to `{kind:"success"}` when
       * there are no attachments, so it cannot gate a destructive switch. Use
       * the remote command RPC directly and require the handler's success. */
      const executeClear = async (sessionId) => {
        const remoteCommands = tryRemoteService(ctx, "commands");
        if (typeof remoteCommands?.execute !== "function") {
          return { ok: false, error: "remote command execute is unavailable" };
        }
        let response;
        try {
          response = await remoteCommands.execute(sessionId, "/clear", []);
        } catch (error) {
          return { ok: false, error: error?.message ?? String(error) };
        }
        if (response?.ok !== true) {
          return { ok: false, error: response?.error?.message ?? response?.error?.code ?? "command refused" };
        }
        const result = response.value?.result;
        if (result?.kind !== "success") {
          return { ok: false, error: result?.text ?? result?.kind ?? "unexpected command result" };
        }
        return { ok: true, result };
      };

      const run = async (option, session) => {
        const oldId = session?.sessionId;
        if (typeof oldId !== "string" || oldId.length === 0) return;
        const cleared = await executeClear(oldId);
        if (!cleared.ok) {
          console.error("[clear-command] clear failed; aborting preset switch", cleared.error);
          return;
        }
        await rememberBaseline(oldId, cleared.result);
        if (option === undefined || option.id === KEEP_IN_PLACE) return;
        try {
          const summary = sessions.list?.getSnapshot?.()?.byId?.[oldId];
          const title = titleOf(summary);
          const workspaceId = workspaceOf(oldId);
          const wasPinned = isPinned(workspaces, oldId);
          if (workspaceId === undefined && typeof summary?.cwd !== "string") {
            console.error("[clear-command] cannot place a new session for", oldId);
            return;
          }
          const newId = await sessions.create({
            ...(workspaceId === undefined ? { cwd: summary.cwd } : { workspaceId }),
            agentPreset: option.id,
          });
          if (workspaceId !== undefined) {
            const attached = await waitForWorkspaceMember(workspaces, workspaceId, newId);
            if (!attached) console.error("[clear-command] new session is not listed yet", newId);
            if (typeof workspaces?.insertSessionBefore !== "function") {
              console.error("[clear-command] workspace controller has no insertSessionBefore");
            } else {
              try {
                await workspaces.insertSessionBefore(workspaceId, newId, oldId);
              } catch (error) {
                console.error("[clear-command] sidebar position copy failed", error);
              }
            }
          }
          if (title !== undefined && !(await renameSession(ctx, sessions, uiWorkspace, newId, title))) {
            console.error("[clear-command] title copy failed for", newId);
          }
          if (wasPinned) {
            if (typeof workspaces?.pinSession !== "function") {
              console.error("[clear-command] workspace controller has no pinSession");
            } else {
              try {
                const pinned = await workspaces.pinSession(newId);
                if (pinned !== undefined && pinned?.ok === false) {
                  console.error("[clear-command] pin copy refused", pinned.error);
                }
              } catch (error) {
                console.error("[clear-command] pin copy failed", error);
              }
            }
          }
          uiWorkspace?.openSession?.(newId);
          try {
            await uiWorkspace?.archiveSession?.(oldId, { stopActivity: false });
          } catch (error) {
            console.error("[clear-command] archiving the previous session failed", error);
          }
        } catch (error) {
          console.error("[clear-command] preset switch failed", error);
        }
      };

      const options = async () => {
        try {
          /* The Remote namespace answers with a Result wrapper
           * (`{ ok: true, value }`), not the payload itself. */
          const result = await tryAgentPresets(ctx)?.list?.();
          if (result === undefined) return presetOptionsFromRoster(undefined, "远端服务不可用");
          if (result?.ok === true) return presetOptionsFromRoster(result.value);
          if (result?.error?.code === "gateway/invocation-unavailable") return presetOptionsFromRoster(undefined);
          console.error("[clear-command] preset roster refused", result?.error);
          return presetOptionsFromRoster(undefined, result?.error?.message ?? result?.error?.code);
        } catch (error) {
          console.error("[clear-command] preset roster failed", error);
          return presetOptionsFromRoster(undefined, error?.message ?? String(error));
        }
      };

      try {
        const dispose = commandUi.decorate({
          name: CLEAR_COMMAND,
          available: (session) => typeof session?.sessionId === "string" && session.sessionId.length > 0,
          ui: {
            kind: "popupSelect",
            options,
            onSelect: (option, session) => run(option, session),
          },
        });
        return typeof dispose === "function" ? dispose : () => {};
      } catch (error) {
        console.error("[clear-command] preset picker decoration failed", error);
        return () => {};
      }
    }

    function apply(ctx) {
      const start = () => {
        const stopRail = installTurnRailHider();
        let stopPicker = () => {};
        let stopStats = () => {};
        try {
          stopPicker = installPresetPicker(ctx);
        } catch (error) {
          console.error("[clear-command] preset picker install failed", error);
        }
        try {
          stopStats = installFreshStats(ctx);
        } catch (error) {
          console.error("[clear-command] fresh stats install failed", error);
        }
        let stopPanel = () => {};
        try {
          stopPanel = installRightPanelSync(ctx);
        } catch (error) {
          console.error("[clear-command] right panel install failed", error);
        }
        let scope;
        const install = (ui) => {
          if (ui?.views !== undefined) installOn(ui, tryService(ctx, "sessions"));
        };
        if (typeof ctx.inject === "function") {
          scope = ctx.inject(["uiConversation"], (child) => install(child.get("uiConversation")));
        } else {
          install(ctx.get("uiConversation"));
        }
        return () => {
          stopRail();
          stopPicker();
          stopStats();
          stopPanel();
          currentCleanup?.();
          currentCleanup = undefined;
          if (typeof document !== "undefined") {
            const root = document.documentElement;
            root?.removeAttribute(CUT_ATTR);
            root?.removeAttribute(FOOTER_ATTR);
            root?.removeAttribute(FRESH_ATTR);
            root?.removeAttribute(OWNER_ATTR);
          }
          if (typeof scope === "function") scope();
        };
      };
      if (typeof ctx.effect === "function") ctx.effect(start, "dsh-clear-command chat visibility");
      else start();
    }

    function installOn(ui, sessions) {
      currentCleanup?.();
      currentCleanup = undefined;
      const views = ui.views;
      const ensure = () => {
        try {
          const definition = views.entries().find((candidate) => candidate.target === "chat");
          if (definition === undefined || typeof definition.create !== "function") return;
          const record = patches.get(definition);
          const create = definition.create;
          if (record !== undefined && create === record.wrapper) return;
          const wrapper = function wrappedChatBuilder() {
            return new ClearVisibilityBuilder(create.call(definition));
          };
          definition.create = wrapper;
          patches.set(definition, { original: create, wrapper });
          rebuildOpenSessions(ui, sessions);
        } catch {
          /* the Chat view may not be registered yet; views.subscribe retries */
        }
      };
      let unsubscribe;
      try {
        unsubscribe = views.subscribe?.(ensure);
      } catch {
        /* optional subscription */
      }
      ensure();
      currentCleanup = () => {
        unsubscribe?.();
        restorePatches();
        rebuildOpenSessions(ui, sessions);
      };
    }

    function restorePatches() {
      for (const [definition, record] of patches) {
        if (definition.create === record.wrapper) definition.create = record.original;
      }
      patches.clear();
    }

    function rebuildOpenSessions(ui, sessions) {
      const state = sessions?.list?.getSnapshot();
      if (state === undefined) return;
      const ids = new Set([...(state.ids ?? []), ...Object.keys(state.byId ?? {})]);
      for (const id of ids) {
        const retained = state.byId?.[id]?.retainedBy;
        if (retained === undefined || !Object.values(retained).some((count) => (count ?? 0) > 0)) continue;
        try {
          ui.binding?.(id)?.rebuild?.();
        } catch {
          /* one broken session must not stop the others */
        }
      }
    }

    /**
     * Cut seq of the newest view-clearing command, read from command nodes.
     *
     * `/clear` carries its replacement event seq (the surface marker); `/clearview`
     * changes nothing in the log, so its own command/run seq is the cut — every node
     * anchored at or before it disappears from the human view while the model keeps
     * the full history.
     */
    function cutOf(commands) {
      let cut;
      for (const node of commands.values()) {
        const data = node.data;
        const outcome = data?.outcome;
        if (outcome?.kind !== "success") continue;
        let seq;
        if (data.name === CLEAR_COMMAND) {
          seq = outcome.sourceEventSeq;
        } else if (data.name === CLEAR_VIEW_COMMAND) {
          seq = typeof node.seq === "number" ? node.seq : node.anchorSeq;
        } else {
          continue;
        }
        if (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 0) continue;
        cut = cut === undefined || seq > cut ? seq : cut;
      }
      return cut;
    }

    /* Latest `/clear` marker only: `/clearview` never touches model memory,
     * so the footer reset must not follow a later view-only cut. */
    function latestClearSeq(commands) {
      let cut;
      for (const node of commands.values()) {
        const data = node.data;
        if (data?.name !== CLEAR_COMMAND || data?.outcome?.kind !== "success") continue;
        const seq = data.outcome.sourceEventSeq;
        if (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 0) continue;
        cut = cut === undefined || seq > cut ? seq : cut;
      }
      return cut;
    }

    function nonNegative(value) {
      return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
    }

    function formatTokens(value) {
      const scaled = (candidate) =>
        candidate >= 100 ? String(Math.round(candidate)) : String(Math.round(candidate * 10) / 10);
      if (value < 1_000) return String(value);
      if (value < 1_000_000) return `${scaled(value / 1_000)}K`;
      return `${scaled(value / 1_000_000)}M`;
    }

    function formatTokensPerSecond(tps) {
      const clamped = Math.max(0, tps);
      return clamped >= 10 ? String(Math.round(clamped)) : String(Math.round(clamped * 10) / 10);
    }

    /* Same cache-hit rounding as the host pill: an integer percent unless
     * that would round a partial hit up to 100. */
    function formatCacheHitPercent(cacheReadTokens, denominator) {
      if (!(denominator > 0)) return null;
      const missed = denominator - cacheReadTokens;
      if (missed <= 0) return "100";
      const whole = Math.floor(cacheReadTokens / denominator * 100);
      const ratio = cacheReadTokens / denominator * 100 - whole;
      if (whole >= 100) return "100";
      if (ratio < 0.5) return String(whole);
      if (whole + 1 < 100) return String(whole + 1);
      for (let places = 1; places <= 6; places += 1) {
        const factor = 10 ** places;
        const rounded = Math.floor(cacheReadTokens * factor / denominator * 100 + 0.5) / factor;
        if (rounded < 100) return rounded.toFixed(places).replace(/0+$/, "").replace(/\.$/, "");
      }
      return "99.9";
    }

    /**
     * Statistics for what happened *after* the newest /clear. The host
     * `sessionStats` / `tokenUsage` / `contextPressure` projections fold the
     * whole durable log, so a cleared session needs its own window:
     * visible, settled assistant steps anchored past the latest /clear.
     */
    function computeFreshStats(nodes) {
      const commands = new Map();
      for (const node of nodes) if (node?.kind === "command") commands.set(node.key ?? node, node);
      const clearMarker = latestClearSeq(commands);
      if (clearMarker === undefined) return { active: false };
      const turns = new Set();
      let steps = 0;
      let decodeMs = 0;
      let decodeTokens = 0;
      const usage = { uncachedInputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
      for (const node of nodes) {
        if (node === null || node === undefined) continue;
        /* Visibility is deliberately ignored here: the host marks tool-only
         * or empty settled steps hidden while still counting them, and
         * /clearview hides rows without touching model memory. Anchor order
         * alone separates pre-/clear steps from post-/clear ones. */
        if (node.kind !== "assistant-step") continue;
        if (typeof node.anchorSeq !== "number" || node.anchorSeq <= clearMarker) continue;
        const data = node.data;
        if (data === null || typeof data !== "object" || data.status === "running") continue;
        const fin = data.finalNode;
        if (fin === undefined || fin === null) continue;
        const turn = typeof fin.turn === "number" ? fin.turn : data.turn;
        if (Number.isSafeInteger(turn)) turns.add(turn);
        steps += 1;
        /* DSH 0.4.0+ dropped timing from the assistant-step finalNode
         * (trajectory owns it; live speed comes from the sessionStats
         * projection), so decode speed degrades to null when it is absent. */
        const timing = fin.timing;
        const output = fin.usage && typeof fin.usage.outputTokens === "number"
          && Number.isFinite(fin.usage.outputTokens) && fin.usage.outputTokens >= 0
          ? fin.usage.outputTokens : null;
        if (timing !== undefined && timing !== null
          && typeof timing.firstTokenTime === "number" && typeof timing.completedTime === "number") {
          const ms = Math.max(0, timing.completedTime - timing.firstTokenTime);
          if (output !== null) {
            decodeMs += ms;
            decodeTokens += output;
          }
        }
        const u = fin.usage;
        if (u !== undefined && u !== null && typeof u === "object") {
          usage.uncachedInputTokens += nonNegative(u.inputTokens);
          usage.outputTokens += nonNegative(u.outputTokens);
          usage.cacheReadTokens += nonNegative(u.cacheReadTokens);
          usage.cacheWriteTokens += nonNegative(u.cacheWriteTokens);
        }
      }
      return {
        active: true,
        clearMarker,
        activity: {
          turns: turns.size,
          steps,
          speed: decodeMs > 0 ? formatTokensPerSecond(decodeTokens / (decodeMs / 1_000)) : null,
        },
        usage,
      };
    }

    function freshFooterReadings(info, options = {}) {
      if (info === null || info === undefined || info.active !== true) return null;
      const parts = [];
      const compact = options.compact === true;
      const language = typeof options.language === "string" ? options.language.toLowerCase() : "zh";
      const zh = !language.startsWith("en");
      const activity = info.activity;
      const speed = activity !== undefined && activity.speed !== null && activity.speed !== undefined ? `${activity.speed} tok/s` : null;
      if (compact) {
        if (speed !== null) parts.push({ stat: "activity", text: speed });
      } else if (activity !== undefined && activity.steps > 0) {
        const counts = zh
          ? `${activity.turns} 轮 ${activity.steps} 步`
          : `${activity.turns} turn${activity.turns === 1 ? "" : "s"} ${activity.steps} step${activity.steps === 1 ? "" : "s"}`;
        parts.push({ stat: "activity", text: speed === null ? counts : `${counts} · ${speed}` });
      }
      const u = info.usage;
      if (u !== undefined && u !== null) {
        const billed = u.uncachedInputTokens + u.cacheReadTokens + u.cacheWriteTokens;
        const total = billed + u.outputTokens;
        if (total > 0) {
          const pct = formatCacheHitPercent(u.cacheReadTokens, billed);
          const cacheText = pct === null ? null : (zh ? `缓存命中 ${pct}%` : `cache hit ${pct}%`);
          const head = `${formatTokens(total)} tok`;
          if (compact) {
            if (cacheText !== null) parts.push({ stat: "usage", text: cacheText });
          } else {
            parts.push({ stat: "usage", text: cacheText === null ? head : `${head} · ${cacheText}` });
          }
        }
      }
      return parts;
    }

    /**
     * Everything the active composer needs to publish, derived from the paged
     * snapshot plus the whole-log host projections. Pure apart from the
     * durable record it may create/update for `sessionId`.
     */
    function computeSessionOverlay(sessionId, nodes, stats, usage, options = {}) {
      const list = Array.isArray(nodes) ? nodes : [];
      const commands = new Map();
      for (const node of list) if (node?.kind === "command") commands.set(node.key ?? node, node);
      const nodeCut = cutOf(commands);
      const nodeMarker = latestClearSeq(commands);
      const windowInfo = computeFreshStats(list);
      const hasProjection = projectionsAvailable(stats, usage);
      const record = typeof sessionId === "string" && sessionId.length > 0
        ? resolveClearRecord(sessionId, nodeMarker, stats, usage, pressureOf(options.pressure))
        : undefined;
      let info = { active: false };
      if (record !== undefined && hasProjection) info = freshInfoFromProjection(stats, usage, record.baseline);
      else if (nodeMarker !== undefined) info = windowInfo;
      let effectiveCut;
      for (const candidate of [nodeCut, record?.marker]) {
        if (typeof candidate !== "number") continue;
        if (effectiveCut === undefined || candidate > effectiveCut) effectiveCut = candidate;
      }
      let cutTurn;
      if (effectiveCut !== undefined) {
        for (const node of list) {
          if (node?.visibility === "hidden") continue;
          if (typeof node?.anchorSeq === "number" && node.anchorSeq <= effectiveCut) {
            const data = node.data;
            const outcome = data?.outcome;
            let stays = false;
            if (node.kind === "command" && outcome?.kind === "success") {
              if (data.name === CLEAR_COMMAND && outcome.sourceEventSeq === effectiveCut) stays = true;
              if (data.name === CLEAR_VIEW_COMMAND) {
                const own = typeof node.seq === "number" ? node.seq : node.anchorSeq;
                if (own === effectiveCut) stays = true;
              }
            }
            if (!stays) continue;
          }
          const turn = node.location?.turn?.turn;
          if (!Number.isSafeInteger(turn) || turn < 0) continue;
          if (cutTurn === undefined || turn < cutTurn) cutTurn = turn;
        }
      }
      if (cutTurn === undefined && Number.isSafeInteger(record?.cutTurn)) cutTurn = record.cutTurn;
      return {
        record,
        info,
        readings: freshFooterReadings(info, options),
        rail: effectiveCut === undefined ? undefined : (cutTurn === undefined ? "none" : cutTurn),
        cutTurn,
        footer: record !== undefined || nodeMarker !== undefined,
        fresh: info.active === true && (info.activity?.steps ?? 0) > 0,
      };
    }

    function createFreshStatsComponent(React) {
      const h = React.createElement;
      const useIsoLayoutEffect = typeof React.useLayoutEffect === "function" ? React.useLayoutEffect : React.useEffect;
      const anchorStyle = {
        display: "inline-flex",
        minWidth: 0,
        fontSize: "calc(var(--dsh-content-font-size-secondary, 13px) - 1px)",
        lineHeight: "calc(20px + var(--dsh-content-font-delta-secondary, 0px))",
      };
      const pillStyle = {
        display: "inline-flex",
        alignItems: "center",
        gap: "6px",
        boxSizing: "border-box",
        maxWidth: "100%",
        padding: "1px 8px",
        border: "none",
        borderRadius: "var(--dsw-radius-sm)",
        background: "transparent",
        color: "var(--dsw-alias-label-tertiary)",
        font: "inherit",
        fontVariantNumeric: "tabular-nums",
        lineHeight: "inherit",
        whiteSpace: "nowrap",
      };
      const labelStyle = { minWidth: 0, overflow: "hidden", textOverflow: "ellipsis" };
      const activityIcon = () => h("svg", { width: 14, height: 14, viewBox: "0 0 16 16", fill: "none", "aria-hidden": true, style: { flex: "none" } },
        h("circle", { cx: 8, cy: 9, r: 5.5, stroke: "currentColor", strokeWidth: 1.4 }),
        h("path", { d: "M8 9l2.6-3.2", stroke: "currentColor", strokeWidth: 1.4, strokeLinecap: "round" }));
      const usageIcon = () => h("svg", { width: 14, height: 14, viewBox: "0 0 16 16", fill: "none", "aria-hidden": true, style: { flex: "none" } },
        h("ellipse", { cx: 8, cy: 4, rx: 5, ry: 2.2, stroke: "currentColor", strokeWidth: 1.3 }),
        h("path", { d: "M3 4v4c0 1.2 2.2 2.2 5 2.2s5-1 5-2.2V4M3 8v4c0 1.2 2.2 2.2 5 2.2s5-1 5-2.2V8", stroke: "currentColor", strokeWidth: 1.3 }));
      return function FreshStats(props) {
        const snapshot = typeof props.useChat === "function" ? props.useChat((value) => value) : undefined;
        const stats = typeof props.useProjection === "function" ? props.useProjection("sessionStats") : undefined;
        const usage = typeof props.useProjection === "function" ? props.useProjection("tokenUsage") : undefined;
        const pressure = typeof props.useProjection === "function" ? props.useProjection("contextPressure") : undefined;
        const mode = typeof props.usePerformanceUsage === "function" ? props.usePerformanceUsage((value) => value) : undefined;
        let nodes = [];
        try {
          nodes = snapshot?.nodes !== undefined ? Array.from(snapshot.nodes.values()) : [];
        } catch {
          nodes = [];
        }
        const sessionId = typeof props.sessionId === "string" && props.sessionId.length > 0 ? props.sessionId : undefined;
        const language = typeof props.language === "string"
          ? props.language
          : (typeof props.i18n?.language === "string"
            ? props.i18n.language
            : (typeof navigator !== "undefined" && typeof navigator.language === "string" ? navigator.language : "zh"));
        let state = { record: undefined, info: { active: false }, readings: null, rail: undefined, cutTurn: undefined, footer: false, fresh: false };
        try {
          state = computeSessionOverlay(sessionId, nodes, stats, usage, { compact: mode === "compact", language, pressure });
        } catch (error) {
          console.error("[clear-command] fresh stats calculation failed", error);
        }
        const recordMarker = state.record?.marker;
        useIsoLayoutEffect(() => {
          if (sessionId === undefined) return undefined;
          if (state.record !== undefined && state.cutTurn !== undefined
            && (state.record.cutTurn === null || state.cutTurn < state.record.cutTurn)) {
            saveClearRecord(sessionId, { ...state.record, cutTurn: state.cutTurn });
          }
          publishOverlay(sessionId, { rail: state.rail, footer: state.footer, fresh: state.fresh });
          noteRightPanelSnapshot(sessionId, stats, usage, pressure, state.fresh === true);
          if (state.record !== undefined && state.record.v === 2 && state.fresh !== true) {
            ensureContextBaseline(sessionId, state.record.marker, pressure);
            if (state.record.cost === undefined) ensureCostBaseline(sessionId, state.record.marker);
          }
          scheduleRightPanelSync();
          return () => releaseOverlay(sessionId);
        }, [sessionId, state.rail, state.footer, state.fresh, state.cutTurn, recordMarker, pressure]);
        const parts = state.readings;
        if ((parts === null || parts.length === 0) && state.footer !== true && state.rail === undefined) return null;
        /* The hidden anchor tags this session's dock for the DOM hider; without
         * it the hider cannot tell the active composer from stale panes. */
        const anchor = h("span", { key: "__dsh_clear_anchor", [ANCHOR_ATTR]: sessionId ?? "", style: { display: "none" }, "aria-hidden": true });
        if (parts === null || parts.length === 0) return anchor;
        return h(React.Fragment, null, anchor, ...parts.map((part) =>
          h("span", { key: part.stat, "data-dsh-clear-stat": part.stat, style: anchorStyle },
            h("span", { style: pillStyle },
              part.stat === "activity" ? activityIcon() : usageIcon(),
              h("span", { style: labelStyle }, part.text)))));
      };
    }

    function performanceUsageObservable(chatSettings) {
      return {
        getSnapshot() {
          try {
            const mode = chatSettings?.getSnapshot?.()?.value?.performanceUsage;
            return mode === "compact" ? "compact" : "detailed";
          } catch {
            return "detailed";
          }
        },
        subscribe(listener) {
          try {
            return typeof chatSettings?.subscribe === "function" ? chatSettings.subscribe(listener) : () => {};
          } catch {
            return () => {};
          }
        },
      };
    }

    function installFreshStats(ctx) {
      const slots = tryService(ctx, "slots");
      if (slots === undefined || typeof slots.inject !== "function" || typeof slots.register !== "function") return () => {};
      let React;
      try {
        React = require("react");
      } catch (error) {
        console.error("[clear-command] fresh stats needs react", error);
        return () => {};
      }
      if (React === undefined || React === null || typeof React.createElement !== "function") return () => {};
      const FreshStats = createFreshStatsComponent(React);
      /* The dock passes only standard slot props; the host's performance/usage
       * preference is not one of them. Read the same `ui-chat` config form the
       * host uses, and expose it to our own slot through its `inject` contract. */
      let chatSettings;
      try {
        const configForms = tryService(ctx, "configForms");
        chatSettings = configForms && typeof configForms.get === "function" ? configForms.get("ui-chat") : undefined;
      } catch {
        chatSettings = undefined;
      }
      const performanceUsage = performanceUsageObservable(chatSettings);
      try {
        const dispose = slots.inject("conversation.composer.dock", () => slots.register({
          name: "conversation.composer.dock",
          id: "clear-fresh-stats",
          order: 2,
          inject: () => ({ hooks: { performanceUsage } }),
        }, FreshStats));
        return typeof dispose === "function" ? dispose : () => {};
      } catch (error) {
        console.error("[clear-command] fresh stats registration failed", error);
        return () => {};
      }
    }

    function hidden(node) {
      return node.visibility === "hidden" ? node : { ...node, visibility: "hidden" };
    }

    function changed(input) {
      return input.changedTurns === undefined ? {} : { changedTurns: input.changedTurns };
    }

    class ClearVisibilityBuilder {
      constructor(inner) {
        this.inner = inner;
        this.originals = new Map();
        this.commands = new Map();
        this.derived = new Map();
        this.marker = undefined;
        this.clearMarker = undefined;
        this.markerSignature = "";
      }

      get empty() {
        return this.inner.empty;
      }

      replace(input) {
        this.setAll(input.nodes);
        this.markerSignature = this.signature();
        const nodes = this.deriveAll();
        return this.inner.replace({ nodes, timeline: input.timeline, ...changed(input) });
      }

      apply(input) {
        let commandsChanged = false;
        for (const node of input.upserts) {
          if (node.kind === "command") commandsChanged = true;
          this.setOriginal(node);
        }
        if (commandsChanged) this.refreshMarker();
        if (this.signature() !== this.markerSignature) {
          this.markerSignature = this.signature();
          const nodes = this.deriveAll();
          return this.inner.replace({ nodes, timeline: input.timeline, ...changed(input) });
        }
        const upserts = input.upserts.map((node) => this.deriveOne(node));
        for (const node of upserts) this.derived.set(node.key, node);
        return this.inner.apply({ upserts, timeline: input.timeline, ...changed(input) });
      }

      groupInput() {
        return this.inner.groupInput?.();
      }

      publish() {
        this.inner.publish?.();
      }

      setAll(nodes) {
        this.originals.clear();
        this.commands.clear();
        this.derived.clear();
        for (const node of nodes) this.setOriginal(node);
        this.refreshMarker();
      }

      setOriginal(node) {
        this.originals.set(node.key, node);
        if (node.kind === "command") this.commands.set(node.key, node);
      }

      refreshMarker() {
        this.marker = cutOf(this.commands);
        this.clearMarker = latestClearSeq(this.commands);
      }

      signature() {
        return `${this.marker ?? ""}|${this.clearMarker ?? ""}`;
      }

      deriveAll() {
        const derived = new Map();
        for (const node of this.originals.values()) derived.set(node.key, this.deriveOne(node));
        this.derived = derived;
        return [...derived.values()];
      }

      deriveOne(node) {
        const base = this.originals.get(node.key) ?? node;
        const marker = this.marker;
        if (marker === undefined) return base;
        if (base.kind === "command") {
          const data = base.data;
          if (data?.outcome?.kind === "success") {
            if (data.name === CLEAR_COMMAND && data.outcome.sourceEventSeq === marker) return base;
            const own = typeof base.seq === "number" ? base.seq : base.anchorSeq;
            if (data.name === CLEAR_VIEW_COMMAND && own === marker) return base;
          }
        }
        return typeof base.anchorSeq === "number" && base.anchorSeq <= marker ? hidden(base) : base;
      }
    }

    module.exports = { name, inject, apply, __test: {
      parseTurnLabel, isTurnLabel, presetOptionsFromRoster, titleOf, computeFreshStats, freshFooterReadings,
      formatTokens, formatTokensPerSecond, formatCacheHitPercent, latestClearSeq,
      freshInfoFromProjection, computeSessionOverlay, publishOverlay, releaseOverlay,
      readClearRecord, saveClearRecord, clearMemoryRecords: () => memoryRecords.clear(),
      normalizeClearRecord, pressureOf, newClearRecord, noteRightPanelSnapshot,
      panelContextPercent, panelContextValue, panelCost, panelDuration, panelTokenText,
      panelAggregateParts, panelCostText, panelSessionId, panelSetWidth, syncRightPanelDom,
      installTurnRailHider, createFreshStatsComponent, performanceUsageObservable,
      tryRemoteService,
    } };
    return module.exports;
  },
});
