const REFRESH_MS = 160;
const TRANSITION_MS = 3500;

// Each call runs in the selected WorkBuddy page. Keep all dependencies in this
// function so the transport can serialize it without exposing an eval tool.
async function workbenchPage(action, args = {}) {
  const visible = (element) => element && element.getClientRects().length > 0 &&
    !element.closest('[hidden], [inert], [aria-hidden="true"]') &&
    getComputedStyle(element).visibility === "visible";
  const find = (root, selector) => Array.from(root?.querySelectorAll(selector) ?? []).filter(visible);
  const only = (items) => items.length === 1 ? items[0] : null;
  const enabled = (element) => Boolean(element && !element.matches(':disabled, [aria-disabled="true"]'));
  const selected = (element) => Boolean(element?.matches(
    '[aria-selected="true"], [aria-checked="true"], [data-selected="true"]'));
  const clean = (text) => text.replace(/\r\n?/g, "\n");
  const redact = (text) => text.replace(/file:\/\/\/[^\s)]+/gi, "[本地页面]")
    .replace(/(\bwbSeedToken=)[^&#\s)]+/gi, "$1[已隐藏]");
  const label = (element) => (element.getAttribute("aria-label") || element.innerText || "")
    .replace(/\s+/g, " ").trim();
  const fail = (error) => ({ error });

  const localRoute = () => location.hash.startsWith("#/") ? location.hash.slice(1) : location.pathname;
  const route = localRoute();
  const routedTask = /^\/(?:task|conversation)\/([A-Za-z0-9._~-]+)(?:[/?#]|$)/.exec(route)?.[1];
  const sidebarNewTask = only(find(document,
    'button[role="tab"][data-track-id="agent_new_task_button_clicked"]'));
  const newTask = sidebarNewTask ??
    only(find(document, '[data-testid="titlebar-row"] button[data-track-id="agent_new_task_button_clicked"]'));
  const taskCards = find(document, '[data-view-id="sidebar"] .cb-agent-card[data-conversation-id]');
  const selectedTask = only(taskCards.filter(selected));
  const newTaskSelected = selected(sidebarNewTask);

  // The workbench uses a display:contents frame on some window layouts.
  const main = only([...document.querySelectorAll('.layout-window-frame__body[data-view-id="main-content"]')]);
  const legacy = find(main ?? document, ".chat-container:not(.chat-container--share-mode)");
  const composerHostSelector = '.cr-input-editor-host [data-slate-editor="true"][contenteditable]:not([contenteditable="false"])';
  const mainEditor = only(find(main, composerHostSelector));
  const ordinaryMain = main && newTask && mainEditor;
  const chat = only(legacy) ?? (legacy.length === 0 && ordinaryMain ? main : null);
  const welcome = chat?.classList.contains("chat-container--welcome") ||
    Boolean(chat === main && main && !selectedTask && !routedTask &&
      (newTaskSelected || /^WorkBuddy[,，]\s*我帮你(?:\s|$)/i.test(main.innerText ?? "")));
  const editor = chat && (chat === main ? mainEditor :
    only(find(chat, '[data-slate-editor="true"][contenteditable="true"]')
      .filter((element) => !element.closest("[data-user-message-id]"))));
  const button = only(find(chat,
    'button.cr-send-button, button[data-track-id="agent_session_input_status"], button[data-track-id="agent_task_interrupted"]')
    .filter((element) => !element.closest("[data-user-message-id]")));
  const buttonLabel = button?.getAttribute("aria-label") ?? "";
  const sendButton = button?.matches('[data-track-id="agent_session_input_status"]') ||
    /^(发送|Send)$/i.test(buttonLabel);
  const stopButton = button?.matches('.cr-send-button--stop, [data-track-id="agent_task_interrupted"]') ||
    /^(停止|停止生成|Stop|Stop generating)$/i.test(buttonLabel);
  const sendEnabled = enabled(button) && Boolean(sendButton && !stopButton);
  const canStop = enabled(button) && Boolean(stopButton);
  const hasAttachment = Boolean(editor?.querySelector("[data-contentblock], [data-slate-void]"));

  function readSlateText(root) {
    if (!root) return "";
    return clean(Array.from(root.children, (child) =>
      Array.from(child.querySelectorAll("[data-slate-string]"), (part) => part.textContent ?? "")
        .join("")).join("\n"));
  }

  const readDraft = () => readSlateText(editor);
  const taskId = welcome || !chat ? null : routedTask ?? selectedTask?.dataset.conversationId ?? null;
  const attempt = args.attempt;
  const belongsToSend = attempt && taskId && (attempt.welcome
    ? !attempt.existingTasks.includes(taskId)
    : taskId === attempt.taskId);
  // WorkBuddy serializes each plain Slate paragraph and preserves the newline
  // between paragraphs, omitting placeholder characters and whitespace-only text.
  const submittedText = attempt?.text.split("\n").map((paragraph) => {
    const text = paragraph.replace(/\u200b/g, "");
    return text.trim() ? text : "";
  }).join("\n");
  const messageNodes = find(chat,
    ".cr-self-message[data-user-message-id], .cr-agent[data-message-id]");
  const firstUserMessage = messageNodes.find((node) => node.classList.contains("cr-self-message"));
  const previousUserIds = new Set(attempt?.previousMessages);
  const requireBaseline = belongsToSend && !attempt.welcome && previousUserIds.size > 0;
  const baseline = requireBaseline
    ? messageNodes.findLast((node) => node.classList.contains("cr-self-message") &&
        previousUserIds.has(node.dataset.userMessageId))
    : null;
  const recentNodes = new Set(messageNodes.slice(-80));
  const messages = [];
  const matchingUserIds = new Set();
  let afterBaseline = !requireBaseline;
  for (const element of messageNodes) {
    if (element === baseline) afterBaseline = true;
    if (element !== firstUserMessage && !recentNodes.has(element)) continue;
    const user = element.classList.contains("cr-self-message");
    const messageId = user ? element.dataset.userMessageId : element.dataset.messageId;
    const body = only(find(element, user
      ? ".cr-self-bubble:not(.cr-self-bubble--editing)"
      : "[data-assistant-content]"));
    if (!messageId || !body) continue;
    const notSent = user && Boolean(element.querySelector(".cr-self-message__not-sent"));
    if (belongsToSend && afterBaseline && user && !notSent && !element.classList.contains("cr-self-message--discarded") &&
        (!attempt.welcome || element === firstUserMessage) && !previousUserIds.has(messageId)) {
      const sentEditor = only(find(body, '.cr-user-content [data-slate-editor="true"][contenteditable="false"]'));
      // innerText includes CSS paragraph spacing. Read the same Slate text
      // structure used by the active composer and keep the result in this page.
      if (sentEditor && !sentEditor.querySelector("[data-contentblock], [data-slate-void]") &&
          readSlateText(sentEditor) === submittedText) {
        matchingUserIds.add(messageId);
      }
    }
    if (!recentNodes.has(element)) continue;
    messages.push({
      id: messageId,
      role: user ? "user" : "assistant",
      text: clean(body.innerText ?? "").trim().slice(0, 12000),
      ...(user ? { notSent } : {
        userMessageId: element.dataset.userMessageId ?? null,
        processing: element.dataset.messageProcessing === "true",
      }),
    });
  }

  const recentUser = messages.findLast((message) => message.role === "user")?.id ?? "";
  const scope = chat ? (welcome ? "welcome" : taskId ? "task/" + taskId : "workbench/" + recentUser) :
    newTask && legacy.length === 0 ? "navigation" : null;
  const draft = readDraft();
  const running = canStop || messages.some((message) => message.processing);
  const controls = [];
  const addControls = (kind, elements) => {
    for (const element of elements) {
      const name = label(element);
      if (name) controls.push({
        element,
        kind,
        label: name,
        task: kind === "task" ? element.dataset.conversationId : null,
        enabled: enabled(element),
        selected: selected(element),
      });
    }
  };
  if (newTask) addControls("newTask", [newTask]);
  addControls("task", taskCards);
  addControls("model", find(chat, "button.cr-model-selector__trigger"));
  addControls("modelOption", find(document,
    '.cr-model-selector__popover .cr-model-selector__item[role="option"]'));
  addControls("group", find(chat, "button.cr-workspace-picker, button.cr-workspace-picker__main-trigger"));
  addControls("groupOption", find(document,
    '.cr-workspace-picker-dropdown .cr-workspace-picker-popover__item'));

  const describeControl = ({ element, ...descriptor }) => descriptor;
  const snapshot = () => ({
    readable: Boolean(scope),
    taskId,
    scope,
    welcome,
    running,
    composer: editor ? { draft: redact(draft), hasAttachment, sendEnabled, canStop } :
      button ? { draft: "", hasAttachment: false, sendEnabled: false, canStop } : null,
    messages: messages.map((message) => ({ ...message, text: redact(message.text) })),
    visibleText: messages.map((message) => redact(message.text)).filter(Boolean).join("\n").slice(-20000),
    controls: controls.slice(0, 240).map(describeControl),
  });

  if (action === "observe") return {
    ...snapshot(),
    existingTasks: welcome ? taskCards.map((card) => card.dataset.conversationId) : [],
    draftMatches: typeof args.expectedDraft === "string" && draft === args.expectedDraft,
    matchedUserMessageId: only([...matchingUserIds]),
  };
  if (!scope || scope !== args.scope) return fail("WorkBuddy 当前任务已变化，请重新观察。");
  if (action === "inspectPastedText" || action === "clearPastedText") {
    // WorkBuddy serializes its own long-text paste chip into the active Slate editor.
    // Check the raw locally generated payload without returning any of the text.
    const visibleDraft = () => readDraft().replace(/[\u200b\ufeff]/g, "").trim();
    if (!editor || running || visibleDraft()) return fail("当前编辑区不只是单个未提交的长文本附件。");
    const blocks = [...editor.querySelectorAll("[data-contentblock]")];
    const chip = only(blocks);
    if (!chip || [...editor.querySelectorAll("[data-slate-void]")].some(
      node => !node.contains(chip) && !chip.contains(node))) {
      return fail("未找到唯一的长文本附件。");
    }

    const serialized = chip.getAttribute("data-contentblock");
    let value;
    try { value = JSON.parse(serialized); }
    catch { return fail("不能核实 WorkBuddy 长文本附件。"); }
    const payload = value?._meta?.fullText;
    if (value?.type !== "resource_link" || !value.uri?.startsWith("longtext://") ||
        value._meta?.mentionType !== "long-text" || typeof payload !== "string" || !payload.trim()) {
      return fail("该附件无法识别为 WorkBuddy 自动折叠的长文本。");
    }

    const normalized = clean(payload);
    const bytes = new TextEncoder().encode(normalized);
    const digest = await crypto.subtle.digest("SHA-256", bytes);
    const sha256 = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
    if (action === "inspectPastedText") return { scope, sha256, characters: normalized.length };

    if (args.sha256 !== sha256 || localRoute() !== route || !chip.isConnected || !visible(editor) ||
        chip.getAttribute("data-contentblock") !== serialized || visibleDraft() ||
        only([...editor.querySelectorAll("[data-contentblock]")]) !== chip ||
        [...editor.querySelectorAll("[data-slate-void]")].some(node => !node.contains(chip) && !chip.contains(node))) {
      return fail("未能确认同一编辑框中的附件指纹和编辑状态，附件未移除。");
    }

    const remove = only([...chip.querySelectorAll('.slate-long-text-sceneTag [aria-label^="Remove "]')]);
    if (!enabled(remove)) return fail("WorkBuddy 未提供唯一可用的长文本附件移除控件。");
    remove.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    return { issued: true };
  }
  if (action === "newTask") {
    if (draft || hasAttachment) return fail("当前输入框有草稿或附件，请先处理。");
    if (welcome && !running) return { issued: false };
    if (!enabled(newTask)) return fail("当前界面没有唯一可操作的「新建任务」。");
    newTask.click();
    return { issued: true };
  }
  if (action === "draft") {
    if (!editor || draft || hasAttachment || running) return fail("需要处于空白且闲置的任务编辑框。");
    editor.focus({ preventScroll: true });
    if (document.activeElement !== editor || readDraft() || localRoute() !== route) {
      return fail("任务编辑框、焦点或草稿发生变化。");
    }
    // Slate handles a plain-text paste through its normal editor callback.
    // A synthetic DataTransfer does not read or modify the system clipboard.
    const data = new DataTransfer();
    data.setData("text/plain", args.text);
    editor.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
    return { issued: true };
  }
  if (action === "clearDraft") {
    if (!editor || draft !== args.text || hasAttachment) return fail("完整草稿已变化，未清空。");
    editor.focus({ preventScroll: true });
    const parts = Array.from(editor.querySelectorAll("[data-slate-string]"));
    const first = parts[0]?.firstChild;
    const end = parts.at(-1)?.firstChild;
    const selection = document.getSelection();
    if (!selection || first?.nodeType !== Node.TEXT_NODE || end?.nodeType !== Node.TEXT_NODE ||
        document.activeElement !== editor) {
      return fail("无法选中 WorkBuddy 编辑框里的草稿。");
    }
    const range = document.createRange();
    range.setStart(first, 0);
    range.setEnd(end, end.length);
    selection.removeAllRanges();
    selection.addRange(range);
    // Slate applies the real DOM selection through its selectionchange listener.
    await new Promise((resolve) => setTimeout(resolve, 60));
    const selected = selection.rangeCount === 1 && selection.getRangeAt(0);
    if (!editor.isConnected || document.activeElement !== editor || localRoute() !== route ||
        !selected || selected.startContainer !== first || selected.startOffset !== 0 ||
        selected.endContainer !== end || selected.endOffset !== end.length ||
        readDraft() !== args.text || editor.querySelector("[data-contentblock], [data-slate-void]")) {
      return fail("未能核实只选中了完整草稿，未清空。");
    }
    editor.dispatchEvent(new ClipboardEvent("cut", {
      clipboardData: new DataTransfer(), bubbles: true, cancelable: true,
    }));
    return { issued: true };
  }
  if (action === "send") {
    if (!editor || !sendEnabled || running || hasAttachment || draft !== args.text) {
      return fail("草稿、附件或发送状态已变化，未点击发送。");
    }
    button.click();
    return { issued: true };
  }
  if (action === "stop") {
    if (!canStop) return fail("当前任务没有可操作的停止按钮。");
    button.click();
    return { issued: true };
  }
  if (action === "click") {
    const descriptor = args.control;
    const control = only(controls.filter((candidate) =>
      candidate.kind === descriptor.kind && candidate.label === descriptor.label &&
      candidate.task === descriptor.task));
    if (!control?.enabled || descriptor.kind === "newTask") {
      return fail("控件不可用或发生变化，请重新观察。");
    }
    if (descriptor.kind === "task" && (draft || hasAttachment)) {
      return fail("当前输入框有草稿或附件，请先处理。");
    }
    control.element.click();
    return { issued: true };
  }
  return fail("WorkBuddy 界面操作不可用。");
}

function requiredText(text) {
  if (typeof text !== "string" || !text.trim()) throw new Error("请输入非空的完整提示文本。");
  return text.replace(/\r\n?/g, "\n");
}

export function validateDraftText(text) {
  const normalized = requiredText(text);
  // The alternate WorkBuddy editor folds pastes greater than 3000 UTF-16 units.
  if (normalized.length > 3000) {
    throw new Error("WorkBuddy 会折叠超过 3000 字符的粘贴文本。请改用短消息并引用本地完整文件路径。");
  }
  return normalized;
}

export function createWorkbench(evaluate) {
  if (typeof evaluate !== "function") throw new TypeError("需要 WorkBuddy 页面连接。");
  let last;
  let nextId = 0;
  let pendingSend;
  let lastSendReceipt = null;
  let existingTasks = [];

  async function execute(action, args) {
    const result = await evaluate(workbenchPage, action, args ?? {});
    if (result?.error) throw Object.assign(new Error(result.error), { code: "WORKBENCH_ACTION_REJECTED" });
    return result;
  }

  async function observe(expectedDraft) {
    last = undefined;
    const { draftMatches, matchedUserMessageId, existingTasks: tasks, ...state } =
      await execute("observe", { attempt: pendingSend, expectedDraft });
    existingTasks = tasks;
    if (pendingSend && matchedUserMessageId) {
      lastSendReceipt = { taskId: state.taskId, userMessageId: matchedUserMessageId };
      pendingSend = undefined;
    }
    const controls = state.controls.map((control) => ({ ...control, id: ++nextId }));
    last = { ...state, controls, sendReceipt: lastSendReceipt };
    return expectedDraft === undefined ? last : { ...last, draftMatches };
  }

  async function waitFor(predicate, issued, expectedDraft) {
    const deadline = Date.now() + TRANSITION_MS;
    for (;;) {
      const { draftMatches, ...state } = await observe(expectedDraft);
      if (predicate(state, draftMatches)) return { ...state, issued, transition: "confirmed" };
      if (Date.now() >= deadline) return { ...state, issued, transition: "unconfirmed" };
      await new Promise((resolve) => setTimeout(resolve, REFRESH_MS));
    }
  }

  async function act(action, args = {}) {
    if (!last?.readable) throw new Error("请先观察 WorkBuddy 任务页面。");
    const { scope } = last;
    last = undefined;
    return execute(action, { ...args, scope });
  }

  return {
    observe,
    async newTask() {
      const { issued } = await act("newTask");
      return waitFor((state) => state.welcome && state.composer && !state.composer.draft && !state.running, issued);
    },
    async draft(text) {
      const expected = validateDraftText(text);
      const scope = last?.scope;
      const { issued } = await act("draft", { text: expected });
      return waitFor((state, draftMatches) => state.scope === scope && draftMatches &&
        state.composer?.sendEnabled, issued, expected);
    },
    async inspectPastedText() {
      if (!last?.readable || !last.composer?.hasAttachment) throw new Error("请先观察含附件的未提交编辑区。");
      return execute("inspectPastedText", { scope: last.scope });
    },
    async clearPastedText(sha256) {
      if (typeof sha256 !== "string" || !/^[a-f0-9]{64}$/.test(sha256)) {
        throw new Error("请提供要撤销的附件 SHA-256。");
      }
      if (!last?.composer?.hasAttachment) throw new Error("当前编辑区没有观察到附件。");
      const { scope } = last;
      const { issued } = await act("clearPastedText", { sha256 });
      return waitFor((state) => state.scope === scope && state.composer &&
        !state.composer.hasAttachment && !state.composer.draft.replace(/[\u200b\ufeff]/g, "").trim() &&
        !state.composer.sendEnabled, issued);
    },
    async clearDraft(text) {
      const expected = requiredText(text);
      if (last?.composer?.draft !== expected) throw new Error("请先观察并核对要清空的完整草稿。");
      const { scope } = last;
      const { issued } = await act("clearDraft", { text: expected });
      return waitFor((state) => state.scope === scope && state.composer && !state.composer.draft &&
        !state.composer.hasAttachment && !state.composer.sendEnabled, issued);
    },
    async send(text) {
      const expected = requiredText(text);
      if (pendingSend) throw new Error("上一条消息的发送结果未确认，请检查任务中是否出现这条消息。");
      if (!last?.composer?.sendEnabled) {
        throw new Error("请先观察并核对要发送的完整草稿。");
      }
      if (!last.welcome && !last.taskId) throw new Error("无法核实当前任务标识，未发送。");
      const previousReceipt = lastSendReceipt;
      pendingSend = {
        text: expected,
        welcome: last.welcome,
        taskId: last.taskId,
        existingTasks,
        previousMessages: last.messages.filter(({ role }) => role === "user").map(({ id }) => id),
      };
      lastSendReceipt = null;
      try {
        const { issued } = await act("send", { text: expected });
        return await waitFor((state) => Boolean(state.sendReceipt), issued);
      } catch (error) {
        if (error?.code === "WORKBENCH_ACTION_REJECTED") {
          pendingSend = undefined;
          lastSendReceipt = previousReceipt;
        }
        throw error;
      }
    },
    async stop() {
      const scope = last?.scope;
      const { issued } = await act("stop");
      return waitFor((state) => state.scope === scope && !state.running, issued);
    },
    async click(id, { until } = {}) {
      if (until != null && typeof until !== "function") throw new Error("until 必须是任务页状态判断函数。");
      const control = last?.controls.find((candidate) => candidate.id === id);
      if (!control) throw new Error("控件 ID 已失效，请重新观察。");
      if (until?.(last)) return { ...last, issued: false, transition: "confirmed" };
      if (control.kind === "newTask") {
        const { issued } = await act("newTask");
        return waitFor((state) => state.welcome && state.composer && !state.composer.draft && !state.running, issued);
      }
      const { issued } = await act("click", { control });
      if (typeof until === "function") return waitFor(until, issued);
      return { ...await observe(), issued, transition: "unconfirmed" };
    },
  };
}
