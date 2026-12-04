import { spawn, execFile } from "node:child_process";
import { readFile, realpath, stat } from "node:fs/promises";
import { join, dirname, win32 } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { createCdpClient } from "./cdp.mjs";
import { createWorkbench, validateDraftText } from "./dom.mjs";

const execFileAsync = promisify(execFile);
const startWaitMs = 30000;

function systemTool(name) {
  return join(process.env.SystemRoot ?? "C:\\Windows", "System32", name);
}

async function resolveWorkBuddy(executablePath) {
  if (process.platform !== "win32") throw new Error("WorkBuddy Control 目前支持 Windows。");
  if (executablePath == null) {
    try {
      const { stdout } = await execFileAsync(systemTool("reg.exe"), [
        "query", "HKCR\\workbuddy\\shell\\open\\command", "/ve",
      ], { windowsHide: true, timeout: 4000 });
      executablePath = stdout.match(/REG_(?:EXPAND_)?SZ\s+"([^"\r\n]+\\WorkBuddy\.exe)"/i)?.[1];
    } catch (error) {
      throw new Error("未能从 Windows 协议登记找到 WorkBuddy，请提供 WorkBuddy.exe 的完整路径。", { cause: error });
    }
  }
  if (typeof executablePath !== "string" || !/^(?:[a-z]:[\\/]|\\\\)/i.test(executablePath) ||
      !/^WorkBuddy\.exe$/i.test(win32.basename(executablePath))) {
    throw new Error("请提供已安装 WorkBuddy.exe 的完整路径。");
  }
  const resolved = await realpath(executablePath);
  if (!/^WorkBuddy\.exe$/i.test(win32.basename(resolved)) || !(await stat(resolved)).isFile()) {
    throw new Error("无法确认已安装 WorkBuddy.exe 的位置。");
  }
  return resolveWorkBuddyRuntime(resolved);
}

// Recent WorkBuddy installers register a launcher. Electron needs to inherit
// our pipes directly from the broker, so follow the vendor's active version.
export async function resolveWorkBuddyRuntime(launcher) {
  const installRoot = dirname(launcher);
  let activation;
  try {
    activation = await readFile(join(installRoot, "activation.record"), "utf8");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  let runtime = launcher;
  if (activation !== undefined) {
    const active = /^WB-ACTIVATION-1\n[1-9]\d*\nhealthy\n(\d+\.\d+\.\d+(?:[-+][\w.-]+)?)\n-\n0\n$/
      .exec(activation.replace(/\r\n/g, "\n"))?.[1];
    if (!active) {
      throw new Error("WorkBuddy 的版本激活状态未就绪。请先通过原客户端入口完成更新。");
    }
    runtime = join(installRoot, "versions", active, "WorkBuddy-app.exe");
  }
  try {
    if ((await realpath(runtime)).toLowerCase() === runtime.toLowerCase() &&
        (await stat(runtime)).isFile() && (await stat(join(dirname(runtime), "resources", "app.asar"))).isFile()) {
      return runtime;
    }
  } catch (error) {
    throw new Error("无法确认当前版本的 WorkBuddy 客户端及其渲染资源。", { cause: error });
  }
  throw new Error("无法确认当前版本的 WorkBuddy 客户端及其渲染资源。");
}

async function isWorkBuddyRunning() {
  const { stdout } = await execFileAsync(systemTool("tasklist.exe"), [
    "/FO", "CSV", "/NH",
  ], { windowsHide: true, timeout: 5000 });
  return /^"WorkBuddy(?:-app)?\.exe",/im.test(stdout);
}

function createDesktop(executable, onExit) {
  const child = spawn(executable, ["--remote-debugging-pipe"], {
    cwd: dirname(executable),
    detached: false,
    windowsHide: true,
    stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"],
  });
  const expectedPath = pathToFileURL(join(dirname(executable), "resources", "app.asar", "renderer", "index.html"))
    .pathname.toLowerCase();
  const belongsToWorkbench = (url) => {
    try {
      const candidate = new URL(url);
      return candidate.protocol === "file:" && candidate.pathname.toLowerCase() === expectedPath;
    } catch {
      return false;
    }
  };
  const cdp = createCdpClient(child.stdio[3], child.stdio[4]);
  let exited = false;
  const attached = new Map();
  let board;
  let readinessDeadline = null;

  function startupOptions() {
    return readinessDeadline === null ? {} : {
      timeoutMs: Math.max(1, Math.min(2400, readinessDeadline - Date.now())),
    };
  }

  const disconnect = (reason) => {
    if (exited) return;
    exited = true;
    cdp.dispose(reason);
    onExit();
  };
  child.once("error", disconnect);
  child.once("exit", () => disconnect("WorkBuddy 已退出。"));

  function workbenchFor(sessionId) {
    return createWorkbench((fn, ...args) => {
      const expression = `(() => {
        if (location.protocol !== "file:" || location.pathname.toLowerCase() !== ${JSON.stringify(expectedPath)}) {
          throw Error("WorkBuddy window changed");
        }
        return (${fn})(...${JSON.stringify(args)});
      })()`;
      return cdp.evaluate(sessionId, expression, startupOptions());
    });
  }

  async function findWorkbench() {
    const { targetInfos } = await cdp.request("Target.getTargets", {}, startupOptions());
    const candidates = targetInfos.filter((target) => target.type === "page" && belongsToWorkbench(target.url));
    const candidateIds = new Set(candidates.map(({ targetId }) => targetId));
    for (const [targetId, { sessionId }] of attached) {
      if (candidateIds.has(targetId)) continue;
      attached.delete(targetId);
      await cdp.request("Target.detachFromTarget", { sessionId }, startupOptions()).catch(() => {});
    }
    const ready = [];
    board = undefined;
    for (const { targetId } of candidates) {
      let session = attached.get(targetId);
      try {
        if (!session) {
          const sessionId = await cdp.attach(targetId, startupOptions());
          session = { sessionId, workbench: workbenchFor(sessionId) };
          attached.set(targetId, session);
        }
        const observation = await session.workbench.observe();
        if (observation.readable) ready.push({ ...session, observation });
      } catch (error) {
        if (exited || error?.name === "TimeoutError") throw error;
        attached.delete(targetId);
        if (session) {
          await cdp.request("Target.detachFromTarget", { sessionId: session.sessionId }, startupOptions()).catch(() => {});
        }
      }
    }
    if (ready.length > 1) {
      throw Object.assign(new Error("发现多个 WorkBuddy 任务工作台。请关闭多余的窗口再重试。"), { code: "WB_MULTIPLE_WORKBENCHES" });
    }
    board = ready[0]?.workbench;
    return { observation: ready[0]?.observation, candidateCount: candidates.length };
  }

  return {
    get exited() { return exited; },
    get board() { return board; },
    get processId() { return child.pid; },
    async open() {
      readinessDeadline = Date.now() + startWaitMs;
      let candidateCount;
      try {
        while (!exited && Date.now() < readinessDeadline) {
          try {
            const state = await findWorkbench();
            candidateCount = state.candidateCount;
            if (state.observation) return state.observation;
          } catch (error) {
            if (error?.name !== "TimeoutError") throw error;
          }
          await delay(Math.max(0, Math.min(450, readinessDeadline - Date.now())));
        }
      } finally {
        readinessDeadline = null;
      }
      if (exited) throw new Error("WorkBuddy 在工作台就绪前退出。");
      const reason = candidateCount === undefined ? "私有连接尚未响应" :
        candidateCount === 0 ? "已建立私有连接，尚未发现任务窗口" :
          `发现 ${candidateCount} 个候选任务窗口，工作台界面尚未就绪`;
      throw Object.assign(
        new Error(`WorkBuddy 已启动。${reason}。完成客户端登录或等待加载后，再调用 open()。`),
        { code: "WB_WORKBENCH_NOT_READY" },
      );
    },
  };
}

export function createDesktopHost(onExit = () => {}) {
  let desktop;
  return async (method, args) => {
    if (method === "open") {
      if (!desktop || desktop.exited) {
        if (await isWorkBuddyRunning()) {
          if (args.shortcut === true) return { managed: false };
          throw Object.assign(new Error(
            "当前 WorkBuddy 实例没有连接到本版私有桥。任务完成并保存草稿后，从托盘正常退出，再用受管快捷方式或 open() 启动。",
          ), { code: "WB_UNMANAGED" });
        }
        desktop = createDesktop(await resolveWorkBuddy(args.executablePath), onExit);
      }
      if (args.shortcut === true) {
        if (!desktop.processId) throw new Error("无法启动 WorkBuddy.exe。");
        return { managed: true, processId: desktop.processId };
      }
      return desktop.open();
    }
    if (!desktop?.board || desktop.exited) throw new Error("请先调用 open() 连接 WorkBuddy 的任务工作台。");
    const board = desktop.board;
    switch (method) {
      case "observe": return board.observe();
      case "newTask": return board.newTask();
      case "prefillNew": {
        const text = validateDraftText(args.text);
        const state = await board.newTask();
        if (state.transition !== "confirmed") return state;
        return board.draft(text);
      }
      case "draft": return board.draft(args.text);
      case "send": return board.send(args.expectedDraft);
      case "stop": return board.stop();
      case "clearDraft": return board.clearDraft(args.expectedDraft);
      case "inspectPastedText": return board.inspectPastedText();
      case "clearPastedText": return board.clearPastedText(args.sha256);
      case "click": return board.click(args.id);
      default: throw new Error("未知的 WorkBuddy 操作。");
    }
  };
}
