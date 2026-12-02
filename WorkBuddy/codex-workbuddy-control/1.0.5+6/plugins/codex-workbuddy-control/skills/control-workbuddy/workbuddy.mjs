import { fileURLToPath } from "node:url";
import { createIpcClient } from "./ipc.mjs";
import { validateDraftText } from "./dom.mjs";

// The broker owns the Electron pipes and can survive multiple Codex chats.
export function createWorkBuddy() {
  const client = createIpcClient(fileURLToPath(new URL("./broker.mjs", import.meta.url)));
  return {
    open: ({ executablePath, shortcut = false } = {}) =>
      client.call("open", { executablePath, shortcut }, { start: true }),
    observe: () => client.call("observe"),
    newTask: () => client.call("newTask"),
    prefillNew: async (text) => client.call("prefillNew", { text: validateDraftText(text) }),
    draft: async (text) => client.call("draft", { text: validateDraftText(text) }),
    send: (expectedDraft) => client.call("send", { expectedDraft }),
    stop: () => client.call("stop"),
    clearDraft: (expectedDraft) => client.call("clearDraft", { expectedDraft }),
    inspectPastedText: () => client.call("inspectPastedText"),
    clearPastedText: (sha256) => client.call("clearPastedText", { sha256 }),
    click: (id) => client.call("click", { id }),
  };
}
