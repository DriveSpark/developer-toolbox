import { newQuickJSWASMModuleFromVariant, Scope } from 'quickjs-emscripten-core';
import variant from '@jitl/quickjs-wasmfile-release-sync';

const timeLimitMs = 3000;
const memoryLimit = 128 * 1024 * 1024;
let modulePromise;

function compile(vm, script) {
  const source = script.replace(/^\.(?![\d.])/, 'data.').replace(/;$/, '');
  const expression = vm.evalCode(`(function (data) { 'use strict'; return (\n${source}\n); })`, 'filter.js');
  if (!expression.error) return expression.value;
  expression.error.dispose();
  return vm.unwrapResult(vm.evalCode(`(function (data) { 'use strict';\n${script}\n})`, 'filter.js'));
}

export async function filterJson(text, code, indentation, maxOutputLength, outputTooLarge) {
  const script = code.trim();
  if (!script) throw new Error('请输入 JS 表达式或带 return 的代码。');
  if (script.length > 64 * 1024) throw new Error('筛选脚本超过 64 KB。');
  modulePromise ??= newQuickJSWASMModuleFromVariant(variant).catch((error) => {
    modulePromise = null;
    console.error('QuickJS initialization failed:', error);
    throw new Error('JS 筛选引擎初始化失败。');
  });
  const quickJS = await modulePromise;
  const deadline = performance.now() + timeLimitMs;
  let timedOut = false;

  try {
    return Scope.withScope((scope) => {
      const runtime = scope.manage(quickJS.newRuntime());
      runtime.setMemoryLimit(memoryLimit);
      runtime.setMaxStackSize(512 * 1024);
      runtime.setInterruptHandler(() => {
        timedOut = performance.now() >= deadline;
        return timedOut;
      });

      const vm = scope.manage(runtime.newContext());
      const stringify = scope.manage(vm.unwrapResult(vm.evalCode(`
        ((encode, PromiseType) => (value) => {
          if (value instanceof PromiseType) throw new Error('筛选需要同步返回结果。');
          const output = encode(value, null, ${indentation});
          if (output === undefined) throw new Error('脚本没有返回可转换成 JSON 的值。');
          if (output.length > ${maxOutputLength}) throw new Error(${JSON.stringify(outputTooLarge)});
          return output;
        })(JSON.stringify, Promise)
      `)));
      const parse = scope.manage(vm.unwrapResult(vm.evalCode('JSON.parse')));
      const input = scope.manage(vm.newString(text));
      let data;
      try {
        data = scope.manage(vm.unwrapResult(vm.callFunction(parse, vm.undefined, input)));
      } catch (error) {
        error.invalidJsonInput = true;
        throw error;
      }
      const filter = scope.manage(compile(vm, script));
      const result = scope.manage(vm.unwrapResult(vm.callFunction(filter, data, data)));
      const serialized = scope.manage(vm.unwrapResult(vm.callFunction(stringify, vm.undefined, result)));
      return vm.getString(serialized);
    });
  } catch (error) {
    if (timedOut) throw new Error('JS 筛选超过 3 秒，已停止。');
    if (error.message === 'out of memory') throw new Error('JS 筛选超过沙箱内存限制。');
    throw error;
  }
}
