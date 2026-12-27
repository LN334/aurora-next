import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerHooks } from "node:module";

/* 真实 provider/诊断代码 + 临时数据目录。不启动 Electron、不访问汽水网络。 */
const root = mkdtempSync(join(tmpdir(), "aurora-qishui-"));
const defaultDir = join(root, "default");
const configuredDir = join(root, "Aurora2");
mkdirSync(defaultDir);
mkdirSync(configuredDir);
const handlers = new Map<string, () => Promise<string>>();
let userData = defaultDir;
const fixture = { deviceId: "saved-device", session: { fixture: true } };
const bindings = {
  app: { getPath: () => userData, getVersion: () => "test" },
  ipcMain: { handle: (channel: string, handler: () => Promise<string>) => handlers.set(channel, handler) },
  shell: { showItemInFolder: () => {} },
  createQishuiDeviceId: () => "new-device",
  isQishuiDeviceId: (id: string) => id === "saved-device" || id === "new-device",
  createQishuiApi: ({ deviceId, sessions }: { deviceId: string; sessions: { get(): unknown; set(value: unknown): void } }) => ({
    request: async (endpoint: string) => {
      if (endpoint === "login_qr_check") {
        sessions.set(fixture.session);
        return { ok: true, data: { state: "confirmed" } };
      }
      return { ok: true, data: deviceId === fixture.deviceId && sessions.get() ? { nickname: "fixture" } : null };
    },
  }),
  mediaCache: () => ({ stats: async () => ({ entries: 0, bytes: 0 }) }),
  mediaCacheDir: () => join(userData, "media-cache"),
};
const key = "__auroraQishuiTest";
Object.assign(globalThis, { [key]: bindings });
const stub = (exports: string[]) => ({ url: "data:text/javascript," + encodeURIComponent(exports.map((name) => `export const ${name} = globalThis.${key}.${name};`).join("\n")), shortCircuit: true as const });
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "electron") return stub(["app", "ipcMain", "shell"]);
    if (specifier === "qishui-music-api") return stub(["createQishuiApi", "createQishuiDeviceId", "isQishuiDeviceId"]);
    if (specifier === "../cache/warm") return { url: "data:text/javascript,export const cacheKey=()=>'';export const cachedUrl=()=>null;export const warmCache=()=>{};", shortCircuit: true };
    if (specifier === "./cache" && context.parentURL?.endsWith("/diagnostics.ts")) return stub(["mediaCache", "mediaCacheDir"]);
    if (specifier.startsWith(".") && !/\.[a-z]+$/i.test(specifier)) return nextResolve(specifier + ".ts", context);
    return nextResolve(specifier, context);
  },
});

try {
  writeFileSync(join(configuredDir, "qishui.json"), JSON.stringify(fixture));
  // 模拟 main.ts 的顺序：静态导入 provider，然后才设置 userData。
  const { qishuiProvider } = await import("../electron/providers/qishui.ts");
  const { initDiagnosticsIpc } = await import("../electron/diagnostics.ts");
  userData = configuredDir;
  initDiagnosticsIpc();
  await test("汽水首次请求从主进程配置后的目录恢复设备 ID 与会话", async () => {
    const account = await qishuiProvider.account!();
    assert.equal(account.loggedIn, true);
    assert.equal(account.nickname, "fixture");
  });
  await test("退出登录、重新扫码后保存到配置目录，模拟重启仍恢复", async () => {
    await qishuiProvider.logout!();
    assert.equal(JSON.parse(readFileSync(join(configuredDir, "qishui.json"), "utf8")).session, null);
    const result = await qishuiProvider.qrPoll!("fixture-key");
    assert.equal(result.status, "confirmed");
    assert.deepEqual(JSON.parse(readFileSync(join(configuredDir, "qishui.json"), "utf8")), fixture);
    userData = defaultDir;
    const restarted = await import("../electron/providers/qishui.ts?restart");
    userData = configuredDir;
    assert.equal((await restarted.qishuiProvider.account!()).loggedIn, true);
  });
  await test("诊断只识别汽水实际会话文件，不误报旧前缀或备份", async () => {
    async function reportHasSession(expected: boolean) {
      const report = readFileSync(await handlers.get("app:diagnostics")!(), "utf8");
      assert.equal(report.includes("  汽水：有"), expected);
      assert.equal(report.includes("  汽水：无"), !expected);
      assert.ok(!report.includes("saved-device"));
    }
    await reportHasSession(true);
    rmSync(join(configuredDir, "qishui.json"));
    await reportHasSession(false);
    writeFileSync(join(configuredDir, "qishui-session.old"), "fixture");
    await reportHasSession(false);
    writeFileSync(join(configuredDir, "qishui.json.bak"), "fixture");
    await reportHasSession(false);
  });
} finally {
  hooks.deregister();
  Reflect.deleteProperty(globalThis, key);
  rmSync(root, { recursive: true, force: true });
}
