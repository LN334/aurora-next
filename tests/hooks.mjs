/*
 * node --test 直跑 electron/ 源码时的解析兜底。
 *
 * electron/ 内部互引不写 .ts 扩展名（tsc node16 编译产物交给 Node 补全），
 * 但 Node 直跑 TS 源码要求扩展名。这个 hook 只补一种情况：无扩展名的相对
 * 导入、且补 .ts 后文件真实存在；其余原样交给默认解析。
 */
import { existsSync, statSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, extname, resolve as resolvePath } from "node:path";

export async function resolve(specifier, context, nextResolve) {
  if ((specifier.startsWith("./") || specifier.startsWith("../")) && !extname(specifier)) {
    const parent = fileURLToPath(context.parentURL);
    const candidate = resolvePath(dirname(parent), specifier) + ".ts";
    if (existsSync(candidate) && statSync(candidate).isFile()) {
      return { url: pathToFileURL(candidate).href, shortCircuit: true };
    }
  }
  return nextResolve(specifier, context);
}
