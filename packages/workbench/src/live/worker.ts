// This entry runs only in the disposable, permission-restricted subprocess.
// The guest receives JSON data. No host callbacks, handles or module loader cross the VM.
import variant from '@jitl/quickjs-singlefile-cjs-release-sync'
import { newQuickJSWASMModuleFromVariant } from 'quickjs-emscripten-core'
import { transform } from 'sucrase'

async function run() {
  process.stdin.setEncoding('utf8')
  let raw = ''
  for await (const chunk of process.stdin) {
    raw += chunk
    if (raw.length > 131072) throw Error('input')
  }
  const { program, state, action } = JSON.parse(raw)
  const { code } = transform(program, {
    transforms: ['jsx'], jsxPragma: 'node', jsxFragmentPragma: '"section"',
    production: true, disableESTransforms: true,
  })
  const source = `
    "use strict";
    const s = JSON.parse(${JSON.stringify(JSON.stringify(state))});
    const action = ${JSON.stringify(action ?? null)};
    const handlers = new Map();
    function node(tag, props, ...children) {
      props ??= {};
      if (typeof tag === 'function') return tag({...props,children});
      if (tag === 'button' || tag === 'input') {
        const fn = props[tag === 'button' ? 'onClick' : 'onChange'];
        if (typeof fn !== 'function' || handlers.has(props.id)) throw Error('control');
        handlers.set(props.id, fn);
      }
      return {tag, props, children: children.flat(8).filter(x=>x!=null && typeof x!=='boolean')};
    }
    const render = (() => { ${code}\n; return view; })();
    let tree = render(s);
    if (action) {
      const fn = handlers.get(action.id);
      if (!fn) throw Error('action');
      fn(action.value);
      handlers.clear();
      tree = render(s);
    }
    JSON.stringify({state:s, tree});
  `
  const engine = await newQuickJSWASMModuleFromVariant(Promise.resolve(variant))
  const rt = engine.newRuntime()
  rt.setMemoryLimit(8 * 1024 * 1024)
  rt.setMaxStackSize(256 * 1024)
  const deadline = Date.now() + 100
  rt.setInterruptHandler(() => Date.now() >= deadline)
  const vm = rt.newContext()
  try {
    const result = vm.evalCode(source)
    if (result.error) {
      result.error.dispose()
      throw Error('guest')
    }
    try {
      if (vm.typeof(result.value) !== 'string') throw Error('output')
      const output = vm.getString(result.value)
      if (Buffer.byteLength(output) > 65536) throw Error('size')
      process.stdout.write(output)
    } finally {
      result.value.dispose()
    }
  } finally {
    vm.dispose()
    rt.dispose()
  }
}

// Never print generated code, guest exceptions, or private state.
void run().catch(() => { process.exitCode = 1 })
