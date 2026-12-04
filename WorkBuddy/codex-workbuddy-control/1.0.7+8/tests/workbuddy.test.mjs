import { strict as assert } from "node:assert";
import { createHash, webcrypto } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { createWorkbench } from "../plugins/codex-workbuddy-control/skills/control-workbuddy/dom.mjs";
import { resolveWorkBuddyRuntime } from "../plugins/codex-workbuddy-control/skills/control-workbuddy/workbuddy-host.mjs";

const initialTask = {
  readable: true,
  taskId: null,
  scope: "welcome",
  welcome: true,
  running: false,
  composer: { draft: "", sendEnabled: false, canStop: false },
  messages: [],
  controls: [{ kind: "newTask", label: "新建任务", enabled: true, task: null }],
};

function simulatedWorkbench() {
  const actions = [];
  const state = structuredClone(initialTask);
  const evaluate = async (fn, action, args) => {
    if (action === "observe") return structuredClone({
      ...state,
      existingTasks: [],
      draftMatches: state.composer.draft === args.expectedDraft,
      matchedUserMessageId: args.attempt?.text === state.messages.at(-1)?.text && state.taskId
        ? state.messages.at(-1).id : null,
    });
    if (args.scope !== state.scope) return { error: "WorkBuddy 当前任务已变化" };
    if (action === "send" && state.composer.draft !== args.text) return { error: "草稿已变化" };
    actions.push({ action, args });
    if (action === "newTask") return { issued: false };
    if (action === "draft") {
      state.composer.draft = args.text;
      state.composer.sendEnabled = true;
    }
    if (action === "send") {
      state.composer.draft = "";
      state.composer.sendEnabled = false;
      state.scope = "task/test";
      state.taskId = "test";
      state.welcome = false;
      state.messages.push({ id: "1", role: "user", text: args.text });
    }
    return { issued: true };
  };
  return { actions, state, board: createWorkbench(evaluate) };
}

test("new task, exact draft and one send are confirmed by the current message list", async () => {
  const { board, actions } = simulatedWorkbench();
  await board.observe();
  assert.equal((await board.newTask()).transition, "confirmed");
  assert.equal((await board.draft("本机任务")).composer.draft, "本机任务");
  await assert.rejects(board.send("错误草稿"), /草稿/);
  await board.observe();
  const sent = await board.send("本机任务");
  assert.equal(sent.transition, "confirmed");
  assert.deepEqual(sent.messages, [{ id: "1", role: "user", text: "本机任务" }]);
  assert.equal(actions.filter(({ action }) => action === "send").length, 1);
  await assert.rejects(board.send("本机任务"), /草稿/);
});

test("changed task scope does not send the previously read draft", async () => {
  const { board, state } = simulatedWorkbench();
  await board.observe();
  await board.draft("本机任务");
  state.scope = "task/another";
  await assert.rejects(board.send("本机任务"), /任务已变化/);
  assert.deepEqual(state.messages, []);
  assert.equal(state.composer.draft, "本机任务");
});

test("a fresh observation invalidates previous control IDs", async () => {
  const { board, actions } = simulatedWorkbench();
  const old = await board.observe();
  await board.observe();
  await assert.rejects(board.click(old.controls[0].id), /失效/);
  assert.deepEqual(actions, []);
});

function mainPanelFixture() {
  function element({ attributes = {}, classes = [], text = "", children = [] } = {}) {
    return {
      children,
      innerText: text,
      textContent: text,
      dataset: {},
      getAttribute: (name) => attributes[name] ?? null,
      getClientRects: () => [{}],
      classList: { contains: (name) => classes.includes(name) },
      matches: (selector) => selector.split(", ").some((part) => {
        if (part === ":disabled") return false;
        if (part.startsWith(".")) return classes.includes(part.slice(1));
        const pair = /\[([^=]+)="([^"]+)"\]/.exec(part);
        return pair && attributes[pair[1]] === pair[2];
      }),
      closest: () => null,
      querySelector: () => null,
      querySelectorAll: () => [],
    };
  }
  const newTask = element({ attributes: { "data-selected": "true" }, text: "新建任务" });
  const main = element({ classes: ["layout-window-frame__body"] });
  main.getClientRects = () => [];
  let attached = [];
  let attachmentsRemoved = 0;
  let taskId = null;
  let messageNodes = [];
  let clickCount = 0;
  let afterClick;
  let responseLost = false;
  const knownCards = [];
  const editor = element();
  editor.querySelectorAll = (selector) => selector === "[data-contentblock]" ? attached : [];
  editor.querySelector = (selector) => selector.startsWith("[data-contentblock]") ? attached[0] ?? null : null;
  const send = element({ attributes: { "aria-label": "发送", "aria-disabled": "true" } });
  send.matches = (selector) => selector.includes("[aria-disabled") && !attached.length && !editor.children.length;
  send.click = () => {
    clickCount++;
    afterClick?.();
  };
  newTask.click = () => setTask(null);
  main.querySelectorAll = (selector) => {
    if (selector.startsWith(".cr-input-editor-host")) return [editor];
    if (selector.startsWith("button.cr-send-button")) return [send];
    if (selector.startsWith(".cr-self-message")) return messageNodes;
    return [];
  };
  const document = {
    querySelectorAll: (selector) => {
      if (selector.startsWith("button[role=")) return [newTask];
      if (selector === '.layout-window-frame__body[data-view-id="main-content"]') return [main];
      if (selector.startsWith('[data-view-id="sidebar"]')) return knownCards;
      return [];
    },
  };
  async function evaluate(fn, ...args) {
    const result = await runInNewContext(`(${fn})(...${JSON.stringify(args)})`, {
      document, crypto: webcrypto, TextEncoder, Uint8Array,
      MouseEvent: class { constructor(type) { this.type = type; } },
      getComputedStyle: () => ({ visibility: "visible" }),
      location: { hash: taskId ? "#/task/" + taskId : "", pathname: "/renderer/index.html" },
    });
    if (args[0] === "send" && result.issued && responseLost) throw new Error("Runtime.evaluate timed out");
    return result;
  }

  function paragraphs(text) {
    return text.split("\n").map((line) => ({
      querySelectorAll: (selector) => selector === "[data-slate-string]" && line ? [element({ text: line })] : [],
    }));
  }

  function addUserMessage(id, text, { rendered = text.replaceAll("\n", "\n\n"), notSent = false } = {}) {
    const children = paragraphs(text);
    const sentEditor = element({ children });
    const bubble = element({ text: rendered });
    bubble.querySelectorAll = (selector) => selector.startsWith(".cr-user-content") ? [sentEditor] : [];
    const message = element({ classes: ["cr-self-message"] });
    message.dataset.userMessageId = id;
    message.querySelectorAll = (selector) => selector.startsWith(".cr-self-bubble") ? [bubble] : [];
    message.querySelector = (selector) => selector === ".cr-self-message__not-sent" && notSent ? {} : null;
    messageNodes.push(message);
  }

  function setTask(id, draft = "") {
    taskId = id;
    editor.children = draft ? paragraphs(draft) : [];
    messageNodes = [];
  }

  function addPaste(text, mentionType = "long-text") {
    const close = element();
    close.dispatchEvent = (event) => {
      assert.equal(event.type, "click");
      attached = attached.filter((node) => node !== chip);
      attachmentsRemoved++;
    };
    const chip = {
      ...element({ attributes: { "data-contentblock": JSON.stringify({
        type: "resource_link", uri: "longtext://fixture",
        _meta: { mentionType, fullText: text },
      }) } }),
      isConnected: true,
      querySelectorAll: (selector) => selector.includes('aria-label^="Remove "') ? [close] : [],
    };
    attached.push(chip);
  }
  return {
    board: createWorkbench(evaluate),
    addPaste,
    removed: () => attachmentsRemoved,
    setTask,
    addUserMessage,
    addKnownTask: (id) => {
      const card = element({ text: id });
      card.dataset.conversationId = id;
      knownCards.push(card);
    },
    onSend: (simulate, { loseResponse = false } = {}) => {
      afterClick = simulate;
      responseLost = loseResponse;
    },
    sentCount: () => clickCount,
  };
}

test("5.11.3 can use the main panel and a data-selected tab without a chat-container", async () => {
  const { board } = mainPanelFixture();
  const state = await board.observe();
  assert.equal(state.welcome, true);
  assert.equal(state.scope, "welcome");
  assert.equal(state.composer.draft, "");
  assert.equal(state.composer.sendEnabled, false);
});

test("an over-limit draft does not reach the page", async () => {
  const { board, actions } = simulatedWorkbench();
  await board.observe();
  await assert.rejects(board.draft("审".repeat(12416)), /文件路径/);
  assert.deepEqual(actions, []);
  const boundary = "审".repeat(3000);
  assert.equal((await board.draft(boundary)).composer.draft, boundary);
});

test("the exact fingerprint clears only the single matching long paste without exposing text", async () => {
  const { board, addPaste, removed } = mainPanelFixture();
  const source = "WorkBuddy paste test\r\n" + "审".repeat(12394);
  addPaste(source);
  const normalized = source.replace(/\r\n/g, "\n");
  const sha256 = createHash("sha256").update(normalized).digest("hex");
  await board.observe();
  const observed = await board.inspectPastedText();
  assert.equal(JSON.stringify(observed), JSON.stringify({ scope: "welcome", sha256, characters: normalized.length }));
  await assert.rejects(board.clearPastedText("0".repeat(64)), /指纹/);
  assert.equal(removed(), 0);
  await board.observe();
  assert.equal((await board.clearPastedText(sha256)).transition, "confirmed");
  assert.equal(removed(), 1);
  await assert.rejects(board.inspectPastedText(), /含附件/);
});

test("another attachment or an unknown attachment blocks cleanup", async () => {
  const src = "审".repeat(12416);
  const sha256 = createHash("sha256").update(src).digest("hex");
  const mixed = mainPanelFixture();
  mixed.addPaste(src);
  mixed.addPaste("other-file", "file");
  await mixed.board.observe();
  await assert.rejects(mixed.board.clearPastedText(sha256), /唯一/);
  assert.equal(mixed.removed(), 0);
  const file = mainPanelFixture();
  file.addPaste(src, "file");
  await file.board.observe();
  await assert.rejects(file.board.clearPastedText(sha256), /无法识别/);
  assert.equal(file.removed(), 0);
});

test("confirm a multiline new task and its successor using Slate paragraphs", async () => {
  const ui = mainPanelFixture();
  const text = "A".repeat(251) + "\n" + "B".repeat(252);
  const next = "line one\n\nline three file:///C:/test/value";
  for (const [id, draft] of [["first", text], ["next", next]]) {
    ui.setTask(null, draft);
    await ui.board.observe();
    ui.onSend(() => {
      ui.setTask(id);
      ui.addUserMessage(id + "-message", draft);
      ui.addKnownTask(id);
    });
    const sent = await ui.board.send(draft);
    assert.equal(sent.transition, "confirmed");
    assert.deepEqual(sent.sendReceipt, { taskId: id, userMessageId: id + "-message" });
    assert.match(sent.messages[0].text, /\n\n/);
    assert.doesNotMatch(sent.messages[0].text, /file:\/\/\//);
    await assert.rejects(ui.board.send(draft), /草稿/);
  }
  assert.equal(ui.sentCount(), 2);
});

test("a lost send response stays locked until the right task shows the new exact paragraphs", async () => {
  const ui = mainPanelFixture();
  const text = "one\ntwo";
  ui.addKnownTask("unrelated");
  ui.setTask(null, text);
  await ui.board.observe();
  ui.onSend(() => ui.setTask("original"), { loseResponse: true });
  await assert.rejects(ui.board.send(text), /timed out/);
  ui.setTask("unrelated", text);
  ui.addUserMessage("other-message", text);
  assert.equal((await ui.board.observe()).sendReceipt, null);
  await assert.rejects(ui.board.send(text), /发送结果未确认/);
  ui.setTask("original");
  ui.addUserMessage("sent", "one\n\ntwo", { rendered: "one\n\ntwo" });
  assert.equal((await ui.board.observe()).sendReceipt, null);
  ui.setTask("original");
  ui.addUserMessage("sent", text, { notSent: true });
  assert.equal((await ui.board.observe()).sendReceipt, null);
  ui.setTask("original");
  ui.addUserMessage("sent", text);
  const state = await ui.board.observe();
  assert.deepEqual(state.sendReceipt, { taskId: "original", userMessageId: "sent" });
  assert.equal(ui.sentCount(), 1);
  await ui.board.newTask();
  ui.setTask(null, "next");
  await ui.board.observe();
  ui.onSend(() => {
    ui.setTask("next-task");
    ui.addUserMessage("next-message", "next");
  });
  assert.equal((await ui.board.send("next")).transition, "confirmed");
  assert.equal(ui.sentCount(), 2);
});

test("an unconfirmed transition can receive its receipt on a later observation", async () => {
  const ui = mainPanelFixture();
  const text = "first\nsecond";
  ui.setTask(null, text);
  await ui.board.observe();
  ui.onSend(() => ui.setTask("delayed"));
  const sent = await ui.board.send(text);
  assert.equal(sent.transition, "unconfirmed");
  assert.equal(sent.sendReceipt, null);
  ui.addUserMessage("delayed-message", text);
  assert.deepEqual((await ui.board.observe()).sendReceipt, { taskId: "delayed", userMessageId: "delayed-message" });
  assert.equal(ui.sentCount(), 1);
});

test("an existing task requires a fresh message after its observed history", async () => {
  const ui = mainPanelFixture();
  const text = "one\ntwo";
  ui.setTask("original", text);
  ui.addUserMessage("old", text);
  await ui.board.observe();
  ui.onSend(() => {
    ui.setTask("original");
    ui.addUserMessage("older", text);
    ui.addUserMessage("old", text);
  }, { loseResponse: true });
  await assert.rejects(ui.board.send(text), /timed out/);
  assert.equal((await ui.board.observe()).sendReceipt, null);
  ui.addUserMessage("new", text);
  assert.deepEqual((await ui.board.observe()).sendReceipt, { taskId: "original", userMessageId: "new" });
  assert.equal(ui.sentCount(), 1);
});

test("launch the direct desktop or the healthy active version from the registered installation", async (t) => {
  const temp = await realpath(tmpdir());
  const root = await mkdtemp(join(temp, "workbuddy-layout-"));
  assert.equal(dirname(await realpath(root)), temp);
  t.after(() => rm(root, { recursive: true, force: true }));
  const launcher = join(root, "WorkBuddy.exe");
  const active = join(root, "versions", "5.12.3");
  const runtime = join(active, "WorkBuddy-app.exe");
  const record = join(root, "activation.record");
  await mkdir(join(root, "resources"));
  await writeFile(launcher, "");
  await writeFile(join(root, "resources", "app.asar"), "");
  assert.equal(await resolveWorkBuddyRuntime(launcher), launcher);
  await mkdir(join(active, "resources"), { recursive: true });
  await writeFile(runtime, "");
  await writeFile(join(active, "resources", "app.asar"), "");
  await writeFile(record, "WB-ACTIVATION-1\n2\nhealthy\n5.12.3\n-\n0\n");
  assert.equal(await resolveWorkBuddyRuntime(launcher), runtime);
  await writeFile(record, "WB-ACTIVATION-1\n3\npending\n5.12.4\n5.12.3\n0\n");
  await assert.rejects(resolveWorkBuddyRuntime(launcher), /激活状态/);
  await writeFile(record, "WB-ACTIVATION-1\n4\nhealthy\n../5.12.3\n-\n0\n");
  await assert.rejects(resolveWorkBuddyRuntime(launcher), /激活状态/);
});
