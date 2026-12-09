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

    /* Remote namespaces are themselves services ("remote.agentPresets"), so
     * the namespace has to be looked up by its dotted name: reading
     * `ctx.get("remote").agentPresets` still trips the inject guard. */
    function tryAgentPresets(ctx) {
      const direct = tryService(ctx, "remote.agentPresets");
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
      let frame = 0;
      let stopped = false;
      let observer;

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

      const run = () => {
        frame = 0;
        if (stopped) return;
        const root = document.documentElement;
        const body = document.body;
        if (root === null || body === null) return;
        const raw = root.getAttribute(CUT_ATTR);
        if (raw === null) {
          restoreAll();
          return;
        }
        const hideAll = raw === "none";
        const minTurn = hideAll ? Infinity : Number(raw);
        if (!hideAll && !Number.isSafeInteger(minTurn)) {
          restoreAll();
          return;
        }
        const buttons = body.querySelectorAll(RAIL_BUTTON);
        for (const button of buttons) {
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
        for (const button of [...saved.keys()]) {
          if (button.isConnected === false) saved.delete(button);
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
          attributeFilter: ["aria-label", "data-turn-process", CUT_ATTR],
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
      };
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
      const remoteSession = tryService(ctx, "remote.session");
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

      const run = async (option, session) => {
        const oldId = session?.sessionId;
        if (typeof oldId !== "string" || oldId.length === 0) return;
        try {
          await commandUi.execute(session, "/clear");
        } catch (error) {
          console.error("[clear-command] clear before preset switch failed", error);
        }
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
        try {
          stopPicker = installPresetPicker(ctx);
        } catch (error) {
          console.error("[clear-command] preset picker install failed", error);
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
          currentCleanup?.();
          currentCleanup = undefined;
          if (typeof document !== "undefined") document.documentElement?.removeAttribute(CUT_ATTR);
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
        this.markerSignature = "";
      }

      get empty() {
        return this.inner.empty;
      }

      replace(input) {
        this.setAll(input.nodes);
        this.markerSignature = this.signature();
        const nodes = this.deriveAll();
        this.publishCut(nodes);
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
          this.publishCut(nodes);
          return this.inner.replace({ nodes, timeline: input.timeline, ...changed(input) });
        }
        const upserts = input.upserts.map((node) => this.deriveOne(node));
        for (const node of upserts) this.derived.set(node.key, node);
        this.publishCut([...this.derived.values()]);
        return this.inner.apply({ upserts, timeline: input.timeline, ...changed(input) });
      }

      /**
       * Publish the oldest surviving turn for the rail hider.
       *
       * The turn rail is fed by the chat navigation index and the host
       * `turnOutline` projection, neither of which is affected by the hidden
       * rows, so it must be cut separately. Only this builder knows which nodes
       * survived, hence the DOM attribute hand-off.
       */
      publishCut(nodes) {
        if (typeof document === "undefined") return;
        if (nodes.length === 0 && this.originals.size > 0) return;
        const root = document.documentElement;
        if (root === null) return;
        if (this.marker === undefined) {
          root.removeAttribute(CUT_ATTR);
          return;
        }
        let min;
        for (const node of nodes) {
          if (node.visibility === "hidden") continue;
          const turn = node.location?.turn?.turn;
          if (!Number.isSafeInteger(turn) || turn < 0) continue;
          if (min === undefined || turn < min) min = turn;
        }
        root.setAttribute(CUT_ATTR, min === undefined ? "none" : String(min));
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
      }

      signature() {
        return this.marker === undefined ? "" : String(this.marker);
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

    module.exports = { name, inject, apply, __test: { parseTurnLabel, isTurnLabel, presetOptionsFromRoster, titleOf } };
    return module.exports;
  },
});
